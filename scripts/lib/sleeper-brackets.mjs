// sleeper-brackets.mjs: label Sleeper winners/losers brackets for HQ season files.
// Playoff vs consolation is explicit. Bye seeds are listed per round.

function memberFields(membersByRoster, rosterId) {
  if (rosterId == null) return { roster_id: null, display_name: null, team_name: null };
  const m = membersByRoster.get(rosterId);
  return {
    roster_id: rosterId,
    display_name: m?.display_name ?? null,
    team_name: m?.team_name ?? null,
  };
}

function rosterIdsInRound(bracket, round) {
  const ids = new Set();
  for (const game of bracket) {
    if (game?.r !== round) continue;
    if (typeof game.t1 === 'number') ids.add(game.t1);
    if (typeof game.t2 === 'number') ids.add(game.t2);
  }
  return ids;
}

function rosterIdsAfterRound(bracket, round) {
  const ids = new Set();
  for (const game of bracket) {
    if (!game || !(game.r > round)) continue;
    if (typeof game.t1 === 'number') ids.add(game.t1);
    if (typeof game.t2 === 'number') ids.add(game.t2);
  }
  return ids;
}

export function byeRosterIdsForRound(bracket, round) {
  if (!Array.isArray(bracket) || !bracket.length) return [];
  const playing = rosterIdsInRound(bracket, round);
  const later = rosterIdsAfterRound(bracket, round);
  return [...later].filter((id) => !playing.has(id)).sort((a, b) => a - b);
}

function sideFrom(game, side, membersByRoster) {
  const rosterId = typeof game[side] === 'number' ? game[side] : null;
  const from = game[`${side}_from`] ?? null;
  return {
    ...memberFields(membersByRoster, rosterId),
    from,
    bye: false,
  };
}

export function labelBracket(raw, { kind, playoffWeekStart, membersByRoster }) {
  if (!Array.isArray(raw)) {
    return {
      kind,
      available: false,
      games: [],
      byes_by_round: {},
    };
  }

  const start = Number(playoffWeekStart);
  const games = raw.map((game) => {
    const round = Number(game.r);
    const week = Number.isInteger(start) && start > 0 ? start + round - 1 : null;
    return {
      kind,
      round,
      week,
      match_id: game.m ?? null,
      place: game.p ?? null,
      t1: sideFrom(game, 't1', membersByRoster),
      t2: sideFrom(game, 't2', membersByRoster),
      winner_roster_id: game.w ?? null,
      loser_roster_id: game.l ?? null,
    };
  });

  const rounds = [...new Set(games.map((g) => g.round).filter((n) => Number.isInteger(n)))].sort((a, b) => a - b);
  const byes_by_round = {};
  for (const round of rounds) {
    const ids = byeRosterIdsForRound(raw, round);
    byes_by_round[String(round)] = ids.map((roster_id) => ({
      ...memberFields(membersByRoster, roster_id),
      bye: true,
      round,
      week: Number.isInteger(start) && start > 0 ? start + round - 1 : null,
    }));
  }

  return {
    kind,
    available: true,
    games,
    byes_by_round,
  };
}

export function labelSeasonBrackets({ winners, losers, playoffWeekStart, members }) {
  const membersByRoster = new Map((members ?? []).map((m) => [m.roster_id, m]));
  return {
    playoff_week_start: playoffWeekStart ?? null,
    winners: labelBracket(winners, { kind: 'playoff', playoffWeekStart, membersByRoster }),
    losers: labelBracket(losers, { kind: 'consolation', playoffWeekStart, membersByRoster }),
  };
}
