// chopped.mjs: pure Playoff Chopped transforms. No I/O.
// Rank every roster in a round, including rows whose matchup_id is null.
// Chop counts follow Sleeper's published table. Survival, chop line, FAAB,
// waiver drops, and NFL bye / elimination exposure are derived here.

export const CHOPPED_ROUNDS = [
  { round: 1, name: 'Wild Card', nfl_week: 1 },
  { round: 2, name: 'Divisional', nfl_week: 2 },
  { round: 3, name: 'Conference', nfl_week: 3 },
  { round: 4, name: 'Super Bowl', nfl_week: 4 },
];

// Official Sleeper Playoff Chopped table: teams chopped after each round.
const CHOP_TABLE = {
  12: [4, 4, 2, 1],
  11: [4, 3, 2, 1],
  10: [4, 2, 2, 1],
  9: [3, 2, 2, 1],
  8: [3, 1, 2, 1],
  7: [2, 1, 2, 1],
  6: [1, 1, 2, 1],
  5: [1, 1, 1, 1],
};

const ELIM_KEYS = ['eliminated', 'chopped', 'is_eliminated', 'is_chopped', 'chopped_eliminated'];

export function chopCountsForLeagueSize(numTeams) {
  const n = Number(numTeams);
  if (CHOP_TABLE[n]) return [...CHOP_TABLE[n]];
  if (!Number.isInteger(n) || n < 2) return [0, 0, 0, 1];
  // Fallback: chop down toward 6, then 4, then 2, then 1.
  const after = [Math.min(6, n - 1), Math.min(4, Math.min(6, n - 1) - 1), 2, 1];
  const counts = [];
  let remaining = n;
  for (const target of after) {
    const next = Math.max(1, Math.min(remaining - 1, target));
    counts.push(Math.max(0, remaining - next));
    remaining = next;
  }
  return counts;
}

export function rosterEliminationFlag(roster) {
  const bags = [roster, roster?.metadata, roster?.settings];
  for (const bag of bags) {
    if (!bag || typeof bag !== 'object') continue;
    for (const key of ELIM_KEYS) {
      const value = bag[key];
      if (value === true || value === 1 || value === '1' || value === 'true') return true;
    }
  }
  return false;
}

export function detectEliminationFlags(rosters) {
  const flagged = (rosters ?? []).filter((r) => rosterEliminationFlag(r)).map((r) => r.roster_id);
  return {
    present: flagged.length > 0,
    roster_ids: flagged.sort((a, b) => a - b),
  };
}

export function detectMatchupIdNull(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  return rows.every((r) => r?.matchup_id == null);
}

export function faabRemaining(roster, waiverBudget) {
  const budget = Number(waiverBudget);
  const used = Number(roster?.settings?.waiver_budget_used ?? 0);
  if (!Number.isFinite(budget)) return null;
  return Math.max(0, budget - (Number.isFinite(used) ? used : 0));
}

function pointsOf(row) {
  if (row?.custom_points != null) return Number(row.custom_points);
  if (row?.points != null) return Number(row.points);
  return null;
}

export function rankRoundRows(rows, membersByRoster) {
  const ranked = (rows ?? []).map((row) => {
    const member = membersByRoster.get(row.roster_id);
    return {
      roster_id: row.roster_id,
      display_name: member?.display_name ?? null,
      team_name: member?.team_name ?? null,
      matchup_id: row.matchup_id ?? null,
      points: pointsOf(row),
      starters: Array.isArray(row.starters) ? row.starters : [],
      players: Array.isArray(row.players) ? row.players : [],
    };
  });
  ranked.sort((a, b) => {
    const ap = a.points;
    const bp = b.points;
    if (ap == null && bp == null) return a.roster_id - b.roster_id;
    if (ap == null) return 1;
    if (bp == null) return -1;
    if (bp !== ap) return bp - ap;
    return a.roster_id - b.roster_id;
  });
  return ranked.map((row, i) => ({ rank: i + 1, ...row }));
}

export function applyChop(ranked, chopCount, { roundFinal }) {
  const n = ranked.length;
  const chop = Math.max(0, Math.min(Number(chopCount) || 0, Math.max(0, n - 1)));
  const surviveCount = Math.max(0, n - chop);
  const lastSurvivor = surviveCount > 0 ? ranked[surviveCount - 1] : null;
  const firstChopped = chop > 0 ? ranked[surviveCount] : null;
  const chopLinePoints = lastSurvivor?.points ?? null;
  const firstChoppedPoints = firstChopped?.points ?? null;
  const margin =
    chopLinePoints != null && firstChoppedPoints != null
      ? Number((chopLinePoints - firstChoppedPoints).toFixed(2))
      : null;

  const rows = ranked.map((row, i) => {
    const chopped = roundFinal && i >= surviveCount;
    return {
      ...row,
      chopped,
      surviving: roundFinal ? i < surviveCount : true,
    };
  });

  return {
    chop_count: chop,
    survive_count: surviveCount,
    chop_line_points: roundFinal ? chopLinePoints : null,
    chop_margin: roundFinal ? margin : null,
    chopped_roster_ids: roundFinal ? rows.filter((r) => r.chopped).map((r) => r.roster_id) : [],
    surviving_roster_ids: roundFinal ? rows.filter((r) => r.surviving).map((r) => r.roster_id) : rows.map((r) => r.roster_id),
    rows,
  };
}

function isRealTeamCode(value) {
  return typeof value === 'string' && /^[A-Z]{2,3}$/.test(value) && value !== 'TBD';
}

export function nflRoundContext(schedule, round) {
  const games = Array.isArray(schedule) ? schedule.filter((g) => Number(g.week) === Number(round)) : [];
  const playing = new Set();
  let realGames = 0;
  for (const game of games) {
    if (isRealTeamCode(game.home) && isRealTeamCode(game.away) && game.status !== 'canceled') {
      playing.add(game.home);
      playing.add(game.away);
      realGames += 1;
    }
  }

  const field = new Set();
  for (const game of schedule ?? []) {
    if (isRealTeamCode(game.home)) field.add(game.home);
    if (isRealTeamCode(game.away)) field.add(game.away);
  }

  if (realGames === 0) {
    return {
      available: false,
      playing_teams: [],
      bye_teams: [],
      eliminated_teams: [],
      field_teams: [...field].sort(),
    };
  }

  const bye_teams = Number(round) === 1 ? [...field].filter((t) => !playing.has(t)).sort() : [];

  const laterPlaying = new Set();
  for (const game of schedule ?? []) {
    if (Number(game.week) > Number(round) && isRealTeamCode(game.home) && isRealTeamCode(game.away) && game.status !== 'canceled') {
      laterPlaying.add(game.home);
      laterPlaying.add(game.away);
    }
  }
  const roundComplete = games
    .filter((g) => isRealTeamCode(g.home) && isRealTeamCode(g.away) && g.status !== 'canceled')
    .every((g) => g.status === 'complete');
  const eliminated_teams = roundComplete && laterPlaying.size
    ? [...playing].filter((t) => !laterPlaying.has(t)).sort()
    : [];

  return {
    available: true,
    playing_teams: [...playing].sort(),
    bye_teams,
    eliminated_teams,
    field_teams: [...field].sort(),
  };
}

export function playerTeam(playerId, playersById) {
  if (playerId == null) return null;
  const id = String(playerId);
  if (isRealTeamCode(id)) return id;
  return playersById?.get(id)?.team ?? null;
}

export function exposureForRoster(row, playersById, nflCtx) {
  if (!nflCtx?.available) {
    return {
      available: false,
      bye_starters: [],
      eliminated_starters: [],
    };
  }
  const bye = new Set(nflCtx.bye_teams ?? []);
  const eliminated = new Set(nflCtx.eliminated_teams ?? []);
  const bye_starters = [];
  const eliminated_starters = [];
  for (const playerId of row.starters ?? []) {
    if (!playerId || playerId === '0') continue;
    const team = playerTeam(playerId, playersById);
    const info = playersById?.get(String(playerId));
    const entry = {
      player_id: String(playerId),
      full_name: info?.full_name ?? (isRealTeamCode(String(playerId)) ? `${playerId} DEF` : null),
      position: info?.position ?? (isRealTeamCode(String(playerId)) ? 'DEF' : null),
      team,
    };
    if (team && bye.has(team)) bye_starters.push(entry);
    if (team && eliminated.has(team)) eliminated_starters.push(entry);
  }
  return { available: true, bye_starters, eliminated_starters };
}

export function waiverDropsFromTransactions(transactions, choppedRosterIds) {
  const chopped = new Set(choppedRosterIds ?? []);
  const drops = [];
  for (const tx of transactions ?? []) {
    const dropsMap = tx?.drops && typeof tx.drops === 'object' ? tx.drops : {};
    for (const [playerId, rosterId] of Object.entries(dropsMap)) {
      const rid = Number(rosterId);
      drops.push({
        player_id: playerId,
        roster_id: Number.isFinite(rid) ? rid : rosterId,
        transaction_id: tx.transaction_id ?? null,
        type: tx.type ?? null,
        status: tx.status ?? null,
        from_chopped_roster: chopped.has(rid),
      });
    }
  }
  return drops;
}

export function membersFromLeague({ users, rosters }) {
  const rosterByOwner = new Map((rosters ?? []).map((r) => [r.owner_id, r]));
  return (users ?? [])
    .map((u) => {
      const roster = rosterByOwner.get(u.user_id);
      return {
        user_id: u.user_id,
        display_name: u.display_name ?? null,
        team_name: u.metadata?.team_name ?? null,
        roster_id: roster?.roster_id ?? null,
      };
    })
    .sort((a, b) => (a.roster_id ?? 99) - (b.roster_id ?? 99));
}

export function buildChoppedDocument(input) {
  const {
    league,
    users,
    rosters,
    draft,
    extension,
    detection,
    roundsInput,
    playersById,
    schedule,
    syncedAt,
  } = input;

  const members = membersFromLeague({ users, rosters });
  const membersByRoster = new Map(members.filter((m) => m.roster_id != null).map((m) => [m.roster_id, m]));
  const rosterById = new Map((rosters ?? []).map((r) => [r.roster_id, r]));
  const numTeams = league?.settings?.num_teams ?? league?.total_rosters ?? members.length;
  const chopCounts = chopCountsForLeagueSize(numTeams);
  const waiverBudget = league?.settings?.waiver_budget ?? null;
  const elimination = detectEliminationFlags(rosters);

  let surviving = new Set(members.filter((m) => m.roster_id != null).map((m) => m.roster_id));
  const rounds = [];
  const choppedHistory = [];

  for (const spec of CHOPPED_ROUNDS) {
    const incoming = roundsInput?.[spec.round] ?? { matchup_week: null, rows: [], transactions: [], final: false };
    const rows = incoming.rows ?? [];
    const eligibleRows = rows.filter((r) => surviving.has(r.roster_id));
    const poolRows = eligibleRows.length ? eligibleRows : rows;
    const pool = rankRoundRows(poolRows, membersByRoster);
    const applied = applyChop(pool, chopCounts[spec.round - 1], { roundFinal: Boolean(incoming.final) && pool.length > 0 });
    const nflCtx = nflRoundContext(schedule, spec.nfl_week);
    const waiver_drops = waiverDropsFromTransactions(incoming.transactions, applied.chopped_roster_ids);

    const standings = applied.rows.map((row) => ({
      ...row,
      faab_remaining: faabRemaining(rosterById.get(row.roster_id), waiverBudget),
      exposure: exposureForRoster(row, playersById, nflCtx),
      elimination_flag: rosterEliminationFlag(rosterById.get(row.roster_id)),
    }));

    if (incoming.final && applied.chopped_roster_ids.length) {
      for (const rosterId of applied.chopped_roster_ids) surviving.delete(rosterId);
      choppedHistory.push({
        round: spec.round,
        name: spec.name,
        roster_ids: applied.chopped_roster_ids,
      });
    }

    rounds.push({
      round: spec.round,
      name: spec.name,
      matchup_week: incoming.matchup_week ?? detection?.week_map?.[spec.round] ?? null,
      nfl_post_week: spec.nfl_week,
      final: Boolean(incoming.final),
      published: rows.length > 0,
      matchup_id_null: detectMatchupIdNull(rows),
      chop_count: chopCounts[spec.round - 1],
      chop_line_points: applied.chop_line_points,
      chop_margin: applied.chop_margin,
      chopped_roster_ids: applied.chopped_roster_ids,
      surviving_roster_ids: incoming.final ? applied.surviving_roster_ids : [...surviving],
      nfl: nflCtx,
      waiver_drops,
      standings,
    });
  }

  const championRosterId =
    league?.status === 'complete' && surviving.size === 1 ? [...surviving][0] : null;
  const championMember = championRosterId != null ? membersByRoster.get(championRosterId) : null;

  const survival = members
    .filter((m) => m.roster_id != null)
    .map((m) => {
      const choppedRound = choppedHistory.find((h) => h.roster_ids.includes(m.roster_id));
      let status = 'alive';
      if (championRosterId === m.roster_id) status = 'champion';
      else if (choppedRound) status = 'chopped';
      else if (elimination.present && elimination.roster_ids.includes(m.roster_id)) status = 'chopped';
      const roster = rosterById.get(m.roster_id);
      return {
        roster_id: m.roster_id,
        user_id: m.user_id,
        display_name: m.display_name,
        team_name: m.team_name,
        status,
        chopped_round: choppedRound?.round ?? null,
        faab_remaining: faabRemaining(roster, waiverBudget),
        waiver_budget_used: roster?.settings?.waiver_budget_used ?? 0,
        players: Array.isArray(roster?.players) ? roster.players : [],
        starters: Array.isArray(roster?.starters) ? roster.starters : [],
      };
    });

  const draftOut = draft
    ? {
        draft_id: draft.draft_id ?? league?.draft_id ?? null,
        status: draft.status ?? null,
        type: draft.type ?? null,
        start_time: draft.start_time ?? null,
        rounds: draft.settings?.rounds ?? null,
        pick_timer_seconds: draft.settings?.pick_timer ?? null,
        draft_order: draft.draft_order ?? null,
      }
    : {
        draft_id: league?.draft_id ?? null,
        status: null,
        type: null,
        start_time: null,
        rounds: null,
        pick_timer_seconds: null,
        draft_order: null,
      };

  return {
    season: String(league?.season ?? extension?.season ?? '2026'),
    kind: 'playoff_chopped',
    name: league?.name ?? extension?.name ?? null,
    league_id: league?.league_id ?? extension?.league_id ?? null,
    cloned_from: league?.metadata?.playoff_cloned_from ?? extension?.cloned_from ?? null,
    previous_league_id: league?.previous_league_id ?? null,
    status: league?.status ?? null,
    season_type: league?.season_type ?? null,
    playoff_format: league?.settings?.playoff_format ?? null,
    bracket_id: league?.bracket_id ?? null,
    num_teams: numTeams,
    member_count: members.filter((m) => m.roster_id != null).length,
    roster_positions: league?.roster_positions ?? [],
    waiver_budget: waiverBudget,
    waiver_type: league?.settings?.waiver_type ?? null,
    members,
    draft: draftOut,
    detection: {
      week_mapping: detection?.week_mapping ?? null,
      week_map: detection?.week_map ?? null,
      matchup_id_null: detection?.matchup_id_null ?? null,
      elimination_flag: elimination,
    },
    chop_counts: chopCounts,
    rounds,
    survival,
    champion: championMember
      ? {
          roster_id: championRosterId,
          user_id: championMember.user_id,
          display_name: championMember.display_name,
          team_name: championMember.team_name,
        }
      : null,
    source: 'sync-chopped.mjs: https://api.sleeper.app',
    synced_at: syncedAt ?? new Date().toISOString(),
  };
}
