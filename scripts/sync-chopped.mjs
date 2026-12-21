#!/usr/bin/env node
// sync-chopped.mjs: isolated Playoff Chopped sync.
// Writes only content/playoffs/2026-chopped.json. Never touches content/seasons/*.json,
// managers.json, or the X Champion log. League id comes from league.json extensions[]
// because Sleeper's /v1/user/{id}/leagues/nfl/2026 omits this league and
// previous_league_id is null. Link is metadata.playoff_cloned_from.
//
// Rosters, FAAB, and draft time are read live. Nothing in this file hardcodes them.

import { writeFile, mkdir, readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mapPool } from './lib/async-pool.mjs';
import {
  buildChoppedDocument,
  detectMatchupIdNull,
} from './lib/chopped.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONTENT = join(__dirname, '..', 'content');
const PLAYOFFS = join(CONTENT, 'playoffs');
const API = 'https://api.sleeper.app/v1';
const DRY_RUN = process.argv.includes('--dry-run');

const log = (...a) => console.log('[chopped]', ...a);
const warn = (...a) => console.warn('[chopped] WARN', ...a);

async function getJson(path) {
  const res = await fetch(`${API}${path}`);
  if (!res.ok) throw new Error(`GET ${path} -> ${res.status} ${res.statusText}`);
  return res.json();
}

async function getJsonAllowEmpty(path) {
  try {
    return await getJson(path);
  } catch (err) {
    warn(`${path} unavailable: ${err.message}`);
    return null;
  }
}

const VOLATILE = ['synced_at', 'generated_at'];

async function writeIfChanged(path, obj) {
  const stable = (o) => JSON.stringify(o, (k, v) => (VOLATILE.includes(k) ? undefined : v));
  try {
    const existing = JSON.parse(await readFile(path, 'utf8'));
    if (stable(existing) === stable(obj)) return false;
  } catch { /* missing or unparseable */ }
  if (DRY_RUN) {
    log('dry-run: would write', path);
    return true;
  }
  await writeFile(path, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  return true;
}

function choppedExtension(leagueDoc) {
  const list = Array.isArray(leagueDoc?.extensions) ? leagueDoc.extensions : [];
  return list.find((e) => e && (e.kind === 'playoff_chopped' || e.id === 'playoff-chopped')) ?? null;
}

async function probeWeeks(leagueId, weeks) {
  const rowsByWeek = {};
  await mapPool(weeks, 4, async (week) => {
    const rows = await getJsonAllowEmpty(`/league/${leagueId}/matchups/${week}`);
    rowsByWeek[week] = Array.isArray(rows) ? rows : [];
  });
  return rowsByWeek;
}

function weeksHaveRows(rowsByWeek, weeks) {
  return weeks.some((week) => (rowsByWeek[week] ?? []).length > 0);
}

async function detectWeekMapping(leagueId) {
  const sequential = [1, 2, 3, 4];
  const nflPost = [19, 20, 21, 22];
  const olderPost = [18, 19, 20, 21];
  const probed = await probeWeeks(leagueId, [...new Set([...sequential, ...nflPost, ...olderPost])]);

  let mapping = null;
  let weeks = sequential;
  if (weeksHaveRows(probed, sequential)) {
    mapping = '1-4';
    weeks = sequential;
  } else if (weeksHaveRows(probed, nflPost)) {
    mapping = '19-22';
    weeks = nflPost;
  } else if (weeksHaveRows(probed, olderPost)) {
    mapping = '18-21';
    weeks = olderPost;
  }

  const week_map = {};
  weeks.forEach((week, i) => {
    week_map[i + 1] = week;
  });

  const sampleRows = weeks.flatMap((week) => probed[week] ?? []);
  return {
    week_mapping: mapping,
    week_map: mapping ? week_map : { 1: null, 2: null, 3: null, 4: null },
    weeks,
    probed,
    matchup_id_null: detectMatchupIdNull(sampleRows),
  };
}

async function fetchPlayersTrimmed() {
  try {
    const raw = await getJson('/players/nfl?active=true');
    const map = new Map();
    for (const [id, p] of Object.entries(raw ?? {})) {
      map.set(String(id), {
        player_id: String(id),
        full_name: p?.full_name ?? ([p?.first_name, p?.last_name].filter(Boolean).join(' ') || null),
        position: p?.position ?? null,
        team: p?.team ?? null,
      });
    }
    return map;
  } catch (err) {
    warn(`players map unavailable; NFL exposure will be marked unavailable: ${err.message}`);
    return new Map();
  }
}

async function fetchPostSchedule(season) {
  try {
    const res = await fetch(`https://api.sleeper.app/schedule/nfl/post/${season}`);
    if (!res.ok) throw new Error(`GET schedule/nfl/post/${season} -> ${res.status}`);
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  } catch (err) {
    warn(`NFL post schedule unavailable: ${err.message}`);
    return [];
  }
}

async function main() {
  const leagueDoc = JSON.parse(await readFile(join(CONTENT, 'league.json'), 'utf8'));
  const extension = choppedExtension(leagueDoc);
  if (!extension?.league_id) {
    throw new Error('league.json extensions[] is missing a playoff_chopped league_id');
  }

  const leagueId = String(extension.league_id);
  log('fetch league', leagueId);

  const [league, users, rosters, state] = await Promise.all([
    getJson(`/league/${leagueId}`),
    getJson(`/league/${leagueId}/users`),
    getJson(`/league/${leagueId}/rosters`),
    getJsonAllowEmpty('/state/nfl'),
  ]);

  const clonedFrom = league?.metadata?.playoff_cloned_from ?? null;
  if (extension.cloned_from && clonedFrom && String(clonedFrom) !== String(extension.cloned_from)) {
    warn(`playoff_cloned_from ${clonedFrom} does not match league.json cloned_from ${extension.cloned_from}`);
  }
  if (!clonedFrom) {
    warn('live league metadata.playoff_cloned_from is missing');
  }

  let draft = null;
  if (league.draft_id) {
    try {
      draft = await getJson(`/draft/${league.draft_id}`);
    } catch (err) {
      throw new Error(`draft ${league.draft_id} unavailable; refusing to write incomplete chopped data: ${err.message}`);
    }
  }

  const detection = await detectWeekMapping(leagueId);
  if (!detection.week_mapping) {
    log('matchup weeks not published yet (pre-draft or pre-round). writing unpublished rounds.');
  } else {
    log(`detected matchup week mapping ${detection.week_mapping}`);
  }
  if (detection.matchup_id_null === true) log('matchup_id is null on published rows (all-vs-all)');
  if (detection.matchup_id_null === false) warn('published rows have matchup_id values; ranking still keeps every roster');

  const season = String(league.season ?? extension.season ?? '2026');
  const [playersById, schedule] = await Promise.all([
    fetchPlayersTrimmed(),
    fetchPostSchedule(season),
  ]);

  const roundsInput = {};
  for (let round = 1; round <= 4; round++) {
    const matchupWeek = detection.week_map?.[round] ?? null;
    const rows = matchupWeek != null ? (detection.probed[matchupWeek] ?? []) : [];
    let transactions = [];
    if (matchupWeek != null) {
      const tx = await getJsonAllowEmpty(`/league/${leagueId}/transactions/${matchupWeek}`);
      transactions = Array.isArray(tx) ? tx : [];
    }
    const nflWeekGames = schedule.filter((g) => Number(g.week) === round);
    const nflComplete = nflWeekGames.length > 0 && nflWeekGames
      .filter((g) => g.home !== 'TBD' && g.away !== 'TBD' && g.status !== 'canceled')
      .every((g) => g.status === 'complete');
    const scored = rows.some((r) => (r.custom_points ?? r.points ?? 0) > 0);
    const final = Boolean(rows.length && scored && (league.status === 'complete' || nflComplete || state?.season_type === 'off'));
    roundsInput[round] = {
      matchup_week: matchupWeek,
      rows,
      transactions,
      final,
    };
  }

  const out = buildChoppedDocument({
    league,
    users,
    rosters,
    draft,
    extension,
    detection,
    roundsInput,
    playersById,
    schedule,
    syncedAt: new Date().toISOString(),
  });

  if (out.season === '2026' && out.league_id === leagueDoc.season_chain?.find((s) => s.season === '2026')?.league_id) {
    throw new Error('chopped league_id collided with the HQ 2026 season league_id; refusing to write');
  }

  await mkdir(PLAYOFFS, { recursive: true });
  const path = join(PLAYOFFS, `${season}-chopped.json`);
  const changed = await writeIfChanged(path, out);
  log(changed ? (DRY_RUN ? 'dry-run change' : 'wrote') : 'unchanged', `playoffs/${season}-chopped.json`);
  log(`status=${out.status} members=${out.member_count} faab=${out.waiver_budget} draft_start=${out.draft?.start_time ?? 'null'}`);
}

main().catch((err) => {
  console.error('[chopped] FAILED', err);
  process.exit(1);
});
