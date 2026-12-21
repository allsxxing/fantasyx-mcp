#!/usr/bin/env node
// sync-sleeper.mjs — pulls live league state from the OFFICIAL Sleeper API
// (https://docs.sleeper.com, base https://api.sleeper.app/v1). Public, unauthenticated,
// no credentials, 1000 req/min.
//
// Walks the season chain back from the 2026 league via previous_league_id, resolving
// each season's champion, roster membership and draft, and writes content/seasons/<year>.json
// plus content/managers.json. For the newest (upcoming) season it diffs membership against the
// prior season to derive departures / additions / open spots — no hardcoded roster changes.
// For the current season it also appends/fills content/x-champion-log.json from final
// matchups (scripts/lib/x-champion.mjs). Lock fields and human notes are never rewritten.
//
// Everything this script writes is GENERATED. Never hand-edit content/seasons/*.json or
// content/managers.json — edit nothing, re-run this instead. Draft order in particular is
// resolved from /v1/draft and is null until Sleeper randomizes it; do NOT transcribe an order
// off a screenshot, and do NOT invent one.
//
// Does NOT fetch /players/nfl — that ~5MB map is a build-time concern (build-content.mjs),
// trimmed to {player_id, full_name, position, team} and never runtime-cached.

import { writeFile, mkdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveKeyDates } from './lib/key-dates.mjs';
import { advanceXChampion, PROTECTED_WEEK_MAX } from './lib/x-champion.mjs';
import { mapPool } from './lib/async-pool.mjs';
import { toStatus as mapStatus } from './lib/sleeper-status.mjs';
import { labelSeasonBrackets } from './lib/sleeper-brackets.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONTENT = join(__dirname, '..', 'content');
const SEASONS = join(CONTENT, 'seasons');

const API = 'https://api.sleeper.app/v1';
const START_LEAGUE = process.env.FANTASYX_LEAGUE_2026 || '1370188155843526656';
const DRY_RUN = process.argv.includes('--dry-run');
const WEEK_FETCH_CONCURRENCY = 4;

const log = (...a) => console.log('[sync]', ...a);
const warn = (...a) => console.warn('[sync] WARN', ...a);

async function getJson(path) {
  const res = await fetch(`${API}${path}`);
  if (!res.ok) throw new Error(`GET ${path} → ${res.status} ${res.statusText}`);
  return res.json();
}

// Sleeper reports the fantasy playoffs as `post_season`. Our schema has no such value, and the
// playoffs are still the live season (standings and matchups keep moving), so it maps to
// in_season. Every status check below goes through toStatus(), never the raw Sleeper value.
// Unknown statuses fall back to in_season with a warning so schema validation cannot fail.
const toStatus = (raw) => mapStatus(raw, warn);

async function fetchBundle(leagueId) {
  const [league, users, rosters] = await Promise.all([
    getJson(`/league/${leagueId}`),
    getJson(`/league/${leagueId}/users`),
    getJson(`/league/${leagueId}/rosters`),
  ]);
  const winnersBracket = await fetchBracket(leagueId, 'winners');
  const losersBracket = await fetchBracket(leagueId, 'losers');
  // A league that references a draft MUST return one. Swallowing this error would let a
  // transient Sleeper failure be written as draft_order: null — schema-valid, and therefore
  // committed by CI as a deletion of a real draft order. Fail loudly and keep the last good data.
  let draft = null;
  if (league.draft_id) {
    try {
      draft = await getJson(`/draft/${league.draft_id}`);
    } catch (err) {
      throw new Error(`draft ${league.draft_id} unavailable; refusing to write incomplete draft data: ${err.message}`);
    }
  }
  return { league, users, rosters, winnersBracket, losersBracket, draft };
}

async function fetchBracket(leagueId, which) {
  const path = `/league/${leagueId}/${which}_bracket`;
  try {
    const data = await getJson(path);
    return { data, error: null };
  } catch (err) {
    warn(`${which}_bracket fetch failed for league ${leagueId}: ${err.message}`);
    return { data: null, error: err.message };
  }
}

function membersOf({ users, rosters }) {
  const rosterByOwner = new Map(rosters.map(r => [r.owner_id, r.roster_id]));
  return users.map(u => ({
    user_id: u.user_id,
    display_name: u.display_name,
    team_name: u.metadata?.team_name ?? null,
    roster_id: rosterByOwner.get(u.user_id) ?? null,
  })).sort((a, b) => (a.roster_id ?? 99) - (b.roster_id ?? 99));
}

function resolveChampion({ league, users, rosters, winnersBracket }) {
  let rosterId = league.metadata?.latest_league_winner_roster_id
    ? Number(league.metadata.latest_league_winner_roster_id)
    : null;
  const bracketRows = Array.isArray(winnersBracket?.data) ? winnersBracket.data : winnersBracket;
  if (!rosterId && Array.isArray(bracketRows) && bracketRows.length) {
    // championship match is the highest round with a winner in slot p===1
    const final = bracketRows.filter(m => m.p === 1).sort((a, b) => b.r - a.r)[0];
    if (final?.w) rosterId = final.w;
  }
  if (!rosterId) return null;
  const roster = rosters.find(r => r.roster_id === rosterId);
  const user = roster ? users.find(u => u.user_id === roster.owner_id) : null;
  return {
    roster_id: rosterId,
    user_id: user?.user_id ?? null,
    display_name: user?.display_name ?? null,
    team_name: user?.metadata?.team_name ?? null,
    source: league.metadata?.latest_league_winner_roster_id ? 'league.metadata.latest_league_winner_roster_id' : 'winners_bracket',
  };
}

// Write only when the substantive data changed. `synced_at` / `generated_at` are rewritten on
// every run, so writing unconditionally leaves the tree permanently dirty and turns CI's
// "commit only if something changed" guard into "commit every run". Compare with the volatile
// keys stripped, and leave the file (timestamp included) untouched when nothing else moved.
const VOLATILE = ['synced_at', 'generated_at'];

async function writeIfChanged(path, obj) {
  const stable = o => JSON.stringify(o, (k, v) => (VOLATILE.includes(k) ? undefined : v));
  try {
    const existing = JSON.parse(await readFile(path, 'utf8'));
    if (stable(existing) === stable(obj)) return false;
  } catch { /* missing or unparseable — fall through and write */ }
  if (DRY_RUN) {
    log('dry-run: would write', path);
    return true;
  }
  await writeFile(path, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  return true;
}

function draftInfo(draft) {
  if (!draft) return null;
  return {
    draft_id: draft.draft_id,
    status: draft.status ?? null,
    type: draft.type ?? null,
    start_time: draft.start_time ?? null, // epoch ms as Sleeper returns it; formatting is a render concern
    rounds: draft.settings?.rounds ?? null,
    pick_timer_seconds: draft.settings?.pick_timer ?? null,
    source: 'sleeper /v1/draft',
  };
}

// Sleeper gives draft_order as user_id → slot and slot_to_roster_id as slot → roster_id.
// Join both against the members list. Returns null before the order is randomized — the
// absence of an order is itself the fact, and must never be filled in by hand.
function draftOrderOf(draft, members) {
  if (!draft?.draft_order) return null;
  const memberByUser = new Map(members.map(m => [m.user_id, m]));
  const rosterBySlot = draft.slot_to_roster_id ?? {};
  return Object.entries(draft.draft_order)
    .map(([userId, slot]) => {
      const m = memberByUser.get(userId);
      return {
        draft_position: Number(slot),
        roster_id: rosterBySlot[slot] ?? m?.roster_id ?? null,
        user_id: userId,
        display_name: m?.display_name ?? null,
        team_name: m?.team_name ?? null,
      };
    })
    .sort((a, b) => a.draft_position - b.draft_position);
}


// Standings + weekly matchups for the in-season league. Completed weeks carry final points;
// the current week carries pairings only (points null) so a mid-week run never commits
// partial live scores. display_week is the gate here: it often lags state.week, and a
// Tuesday-only cron used to snapshot the finished week before it rolled. The belt log is
// separate and uses state.week (see syncXChampion).
const pts = (whole, dec) => (whole == null ? null : Number(`${whole}.${String(dec ?? 0).padStart(2, '0')}`));

function standingsOf({ rosters }, members) {
  const byRoster = new Map(members.map(m => [m.roster_id, m]));
  return rosters
    .map(r => {
      const m = byRoster.get(r.roster_id);
      return {
        roster_id: r.roster_id,
        user_id: r.owner_id ?? null,
        display_name: m?.display_name ?? null,
        team_name: m?.team_name ?? null,
        wins: r.settings?.wins ?? 0,
        losses: r.settings?.losses ?? 0,
        ties: r.settings?.ties ?? 0,
        points_for: pts(r.settings?.fpts, r.settings?.fpts_decimal),
        points_against: pts(r.settings?.fpts_against, r.settings?.fpts_against_decimal),
      };
    })
    .sort((a, b) => b.wins - a.wins || a.losses - b.losses || (b.points_for ?? 0) - (a.points_for ?? 0))
    .map((row, i) => ({ rank: i + 1, ...row }));
}

async function matchupsOf(leagueId, currentWeek, members) {
  const byRoster = new Map(members.map(m => [m.roster_id, m]));
  const weekNums = Array.from({ length: currentWeek }, (_, i) => i + 1);
  const fetched = await mapPool(weekNums, WEEK_FETCH_CONCURRENCY, async (week) => {
    const rows = await getJson(`/league/${leagueId}/matchups/${week}`);
    return { week, rows };
  });

  return fetched.map(({ week, rows }) => {
    const final = week < currentWeek;
    const groups = new Map();
    const byes = [];
    for (const r of rows ?? []) {
      const team = {
        roster_id: r.roster_id,
        display_name: byRoster.get(r.roster_id)?.display_name ?? null,
        team_name: byRoster.get(r.roster_id)?.team_name ?? null,
        points: final ? (r.points ?? null) : null,
      };
      if (r.matchup_id == null) {
        byes.push({ ...team, bye: true });
        continue;
      }
      if (!groups.has(r.matchup_id)) groups.set(r.matchup_id, []);
      groups.get(r.matchup_id).push(team);
    }
    const games = [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([matchup_id, teams]) => {
      teams.sort((a, b) => a.roster_id - b.roster_id);
      let winner_roster_id = null;
      if (final && teams.length === 2 && teams[0].points != null && teams[1].points != null && teams[0].points !== teams[1].points) {
        winner_roster_id = teams[0].points > teams[1].points ? teams[0].roster_id : teams[1].roster_id;
      }
      return { matchup_id, teams, winner_roster_id };
    });
    const weekOut = { week, final, games };
    if (byes.length) {
      byes.sort((a, b) => a.roster_id - b.roster_id);
      weekOut.byes = byes;
    }
    return weekOut;
  });
}

async function walkChain(startId, maxDepth = 6) {
  const chain = [];
  let id = startId;
  let depth = 0;
  while (id && depth < maxDepth) {
    log('fetch league', id);
    const bundle = await fetchBundle(id);
    chain.push(bundle);
    id = bundle.league.previous_league_id;
    depth++;
  }
  return chain; // newest → oldest
}

function diffMembers(prevMembers, currMembers) {
  const prevIds = new Set(prevMembers.map(m => m.user_id));
  const currIds = new Set(currMembers.map(m => m.user_id));
  return {
    departures: prevMembers.filter(m => !currIds.has(m.user_id))
      .map(m => ({ user_id: m.user_id, display_name: m.display_name, prior_roster_id: m.roster_id, status: 'to_be_filled', note: 'In prior season, not in current roster; spot to be filled before Draft Day.' })),
    additions: currMembers.filter(m => !prevIds.has(m.user_id))
      .map(m => ({ user_id: m.user_id, display_name: m.display_name, roster_id: m.roster_id })),
  };
}

async function main() {
  await mkdir(SEASONS, { recursive: true });
  const chain = await walkChain(START_LEAGUE);
  log(`chain length: ${chain.length} season(s)`);

  const written = [];
  for (let i = 0; i < chain.length; i++) {
    const bundle = chain[i];
    const lg = bundle.league;
    const season = lg.season;
    const status = toStatus(lg.status);
    const members = membersOf(bundle);
    const champion = status === 'complete' ? resolveChampion(bundle) : null;

    const out = {
      season,
      league_id: lg.league_id,
      previous_league_id: lg.previous_league_id ?? null,
      draft_id: lg.draft_id ?? null,
      status,
      num_teams: lg.settings?.num_teams ?? null,
      member_count: members.length,
      champion,
      members,
      draft: draftInfo(bundle.draft),
      draft_order: draftOrderOf(bundle.draft, members),
      source: 'sync-sleeper.mjs — https://api.sleeper.app',
      synced_at: new Date().toISOString(),
    };

    if (bundle.draft && !out.draft_order) {
      warn(`season ${season}: draft ${bundle.draft.draft_id} has no draft_order yet (status: ${bundle.draft.status}) — writing null, NOT guessing.`);
    }

    // For the newest season, diff against the prior season to surface roster changes.
    if (i === 0 && chain[1]) {
      const prevMembers = membersOf(chain[1]);
      const { departures, additions } = diffMembers(prevMembers, members);
      out.roster_changes = {
        vs_season: chain[1].league.season,
        departures,
        additions,
        open_spots: (lg.settings?.num_teams ?? members.length) - members.length,
      };
    }

    if (i === 0 && status === 'in_season') {
      try {
        const state = await getJson('/state/nfl');
        const currentWeek = Number(state.display_week ?? state.week ?? 0);
        out.standings = standingsOf(bundle, members);
        out.matchups = currentWeek > 0 ? await matchupsOf(lg.league_id, currentWeek, members) : [];
      } catch (err) {
        // Fail loudly: a partial write would be committed by CI as a deletion of real results.
        throw new Error(`standings/matchups unavailable; refusing to write partial season data: ${err.message}`);
      }
    }

    const rawStatus = lg.status;
    const playoffsLive = rawStatus === 'post_season' || rawStatus === 'complete';
    if (bundle.winnersBracket?.error || bundle.losersBracket?.error) {
      const detail = [bundle.winnersBracket?.error, bundle.losersBracket?.error].filter(Boolean).join('; ');
      if (i === 0 && playoffsLive) {
        throw new Error(`bracket fetch failed for current season; refusing to write incomplete playoff data: ${detail}`);
      }
      warn(`season ${season}: bracket fetch incomplete (${detail})`);
    }
    out.brackets = labelSeasonBrackets({
      winners: bundle.winnersBracket?.data ?? null,
      losers: bundle.losersBracket?.data ?? null,
      playoffWeekStart: lg.settings?.playoff_week_start ?? null,
      members,
    });
    if (bundle.winnersBracket?.error) out.brackets.winners_error = bundle.winnersBracket.error;
    if (bundle.losersBracket?.error) out.brackets.losers_error = bundle.losersBracket.error;

    const changed = await writeIfChanged(join(SEASONS, `${season}.json`), out);
    written.push(`${season} (${status}${champion ? `, champ: ${champion.display_name}` : ''}${changed ? '' : ', unchanged'})`);
    log(changed ? 'wrote' : 'unchanged', `seasons/${season}.json`);
  }

  await writeManagers(chain[0]);
  await writeKeyDates(chain[0]);
  await syncXChampion(chain[0]);

  log('done:', written.join(' | '));
}

// Fill final-week belt results and append the next holder. Weeks 1–7 stay as written.
// A failure here aborts the process before CI commits, same as a partial standings write.
async function syncXChampion(bundle) {
  const status = toStatus(bundle.league.status);
  if (status !== 'in_season' && status !== 'complete') {
    log('belt skipped — league status', status);
    return;
  }

  const season = String(bundle.league.season);
  const path = join(CONTENT, 'x-champion-log.json');
  let logDoc;
  try {
    logDoc = JSON.parse(await readFile(path, 'utf8'));
  } catch (err) {
    throw new Error(`x-champion-log.json unreadable: ${err.message}`);
  }
  const loggedWeeks = logDoc.seasons?.[season]?.weeks;
  if (!loggedWeeks?.length) {
    log(`no x-champion weeks for ${season} — skipping belt`);
    return;
  }

  const playoffWeekStart = Number(bundle.league.settings?.playoff_week_start);
  if (!Number.isInteger(playoffWeekStart)) {
    throw new Error('league.settings.playoff_week_start missing — refusing to advance the belt');
  }

  let state;
  try {
    state = await getJson('/state/nfl');
  } catch (err) {
    throw new Error(`belt sync needs /state/nfl: ${err.message}`);
  }
  const stateWeek = Number(state.week ?? 0);
  const seasonOver = status === 'complete';
  const members = membersOf(bundle).filter(m => m.roster_id != null);

  const lastWeek = loggedWeeks[loggedWeeks.length - 1].week;
  const firstOpen = loggedWeeks.find(w => w.week > PROTECTED_WEEK_MAX && w.result == null)?.week ?? lastWeek;
  const from = Math.min(lastWeek, firstOpen);
  const horizon = seasonOver ? playoffWeekStart - 1 : Math.max(stateWeek, lastWeek + 1);
  const to = Math.max(from, Math.min(playoffWeekStart - 1, horizon));

  const matchupsByWeek = {};
  for (let week = from; week <= to; week++) {
    const mustExist = seasonOver || week < stateWeek;
    let rows;
    try {
      rows = await getJson(`/league/${bundle.league.league_id}/matchups/${week}`);
    } catch (err) {
      if (!mustExist) {
        warn(`belt week ${week} matchups unavailable — not walking past it: ${err.message}`);
        break;
      }
      throw new Error(`belt matchups week ${week} unavailable: ${err.message}`);
    }
    const published = Array.isArray(rows) && rows.some(r => r?.matchup_id != null);
    if (!published) {
      if (mustExist) throw new Error(`belt matchups week ${week} unpublished while that week is final`);
      warn(`belt week ${week} matchups not published — stopping`);
      break;
    }
    matchupsByWeek[week] = rows.map(r => ({
      roster_id: r.roster_id,
      matchup_id: r.matchup_id ?? null,
      points: r.points ?? null,
      // Null when the commissioner has not edited the score. Zero is a real override.
      custom_points: r.custom_points ?? null,
    }));
  }

  const { log: updated, changed, warnings } = advanceXChampion(logDoc, {
    season,
    stateWeek,
    seasonOver,
    playoffWeekStart,
    members,
    matchupsByWeek,
  });
  for (const w of warnings) warn(w);
  if (!changed) {
    log('unchanged', 'x-champion-log.json');
    return;
  }
  const wrote = await writeIfChanged(path, updated);
  log(wrote ? 'wrote' : 'unchanged', 'x-champion-log.json');
}

// content/key-dates.json — the 4 Sleeper-derived calendar events (Draft Day, Week 1
// Kickoff, Trade Deadline, Playoffs Start) that sync-calendar.mjs later pushes to Google
// Calendar. Derivation itself is pure (scripts/lib/key-dates.mjs); this function's only
// job is fetching /v1/state/nfl, passing the live bundle in, and writing the result.
async function writeKeyDates(bundle) {
  let state;
  try {
    state = await getJson('/state/nfl');
  } catch (err) {
    warn('could not fetch /v1/state/nfl — skipping key-dates.json:', err.message);
    return;
  }

  let derived;
  try {
    derived = deriveKeyDates({ state, league: bundle.league, draft: bundle.draft });
  } catch (err) {
    warn('deriveKeyDates failed — leaving existing key-dates.json untouched:', err.message);
    return;
  }

  for (const w of derived.warnings) warn(w);

  // Cross-check against the static settings import-icloud.mjs wrote into league.json —
  // that file is never refreshed by this script (exactly one authority per file), so if it
  // disagrees with live Sleeper, a human needs to reconcile it by hand.
  try {
    const staticLeague = JSON.parse(await readFile(join(CONTENT, 'league.json'), 'utf8'));
    const liveTradeDeadline = bundle.league.settings?.trade_deadline;
    const staticTradeDeadline = staticLeague.settings?.trade_deadline_week;
    if (staticTradeDeadline != null && liveTradeDeadline != null && staticTradeDeadline !== liveTradeDeadline) {
      warn(`content/league.json settings.trade_deadline_week (${staticTradeDeadline}) disagrees with live Sleeper trade_deadline (${liveTradeDeadline}) — update league.json by hand.`);
    }
    const livePlayoffStart = bundle.league.settings?.playoff_week_start;
    const staticPlayoffStart = staticLeague.settings?.playoff_week_start;
    if (staticPlayoffStart != null && livePlayoffStart != null && staticPlayoffStart !== livePlayoffStart) {
      warn(`content/league.json settings.playoff_week_start (${staticPlayoffStart}) disagrees with live Sleeper playoff_week_start (${livePlayoffStart}) — update league.json by hand.`);
    }
  } catch (err) {
    warn('could not read league.json for drift check:', err.message);
  }

  const out = {
    season: bundle.league.season,
    league_id: bundle.league.league_id,
    source: 'sync-sleeper.mjs — https://api.sleeper.app (state + league + draft)',
    generated_at: new Date().toISOString(),
    anchor: { season_start_date: state.season_start_date, start_week: bundle.league.settings?.start_week ?? 1 },
    assumptions: derived.assumptions,
    warnings: derived.warnings,
    events: derived.events,
  };

  const changed = await writeIfChanged(join(CONTENT, 'key-dates.json'), out);
  log(changed ? 'wrote' : 'unchanged', `key-dates.json (${derived.events.length} events)`);
}

// content/managers.json is the flat current-season registry. It is derived from the same live
// members list as seasons/<newest>.json so the two can never disagree — that drift is exactly
// what a hand-edited registry caused before.
async function writeManagers(bundle) {
  // Sleeper's /league/{id}/users occasionally includes a member with no roster yet
  // (an invite accepted before roster assignment finishes). managers.json is a rostered-team
  // registry, so drop those rather than writing a roster_id: null that fails validate-content.
  const allMembers = membersOf(bundle);
  const members = allMembers.filter(m => m.roster_id != null);
  if (members.length < allMembers.length) {
    warn(`dropped ${allMembers.length - members.length} member(s) with no roster assigned yet`);
  }
  let commishId = null;
  try {
    const league = JSON.parse(await readFile(join(CONTENT, 'league.json'), 'utf8'));
    commishId = league.commissioner?.user_id ?? null;
  } catch (err) {
    warn('could not read league.json for commissioner id:', err.message);
  }
  const out = {
    season: bundle.league.season,
    source_league_id: bundle.league.league_id,
    generated_at: new Date().toISOString(),
    source: 'sync-sleeper.mjs — https://api.sleeper.app',
    num_teams: bundle.league.settings?.num_teams ?? null,
    member_count: members.length,
    managers: members.map(m => ({ ...m, is_commissioner: m.user_id === commishId })),
  };
  const changed = await writeIfChanged(join(CONTENT, 'managers.json'), out);
  log(changed ? 'wrote' : 'unchanged', `managers.json (${members.length} managers)`);
}

main().catch(err => { console.error('[sync] FAILED', err); process.exit(1); });
