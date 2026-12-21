import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyChop,
  buildChoppedDocument,
  chopCountsForLeagueSize,
  detectEliminationFlags,
  detectMatchupIdNull,
  faabRemaining,
  nflRoundContext,
  rankRoundRows,
} from '../scripts/lib/chopped.mjs';
import { toStatus } from '../scripts/lib/sleeper-status.mjs';
import { byeRosterIdsForRound, labelSeasonBrackets } from '../scripts/lib/sleeper-brackets.mjs';
import { mapPool } from '../scripts/lib/async-pool.mjs';

test('chop counts for a 10 team league match Sleeper Chopped', () => {
  assert.deepEqual(chopCountsForLeagueSize(10), [4, 2, 2, 1]);
});

test('rankRoundRows keeps matchup_id null rows', () => {
  const members = new Map([
    [1, { display_name: 'a', team_name: null }],
    [2, { display_name: 'b', team_name: null }],
    [3, { display_name: 'c', team_name: null }],
  ]);
  const ranked = rankRoundRows(
    [
      { roster_id: 1, matchup_id: null, points: 90 },
      { roster_id: 2, matchup_id: null, points: 110 },
      { roster_id: 3, matchup_id: null, points: 70 },
    ],
    members,
  );
  assert.equal(ranked.length, 3);
  assert.equal(ranked[0].roster_id, 2);
  assert.equal(ranked[2].roster_id, 3);
  assert.equal(detectMatchupIdNull(ranked), true);
});

test('applyChop marks the chop line and margin after a final round', () => {
  const ranked = [
    { rank: 1, roster_id: 1, points: 120 },
    { rank: 2, roster_id: 2, points: 100 },
    { rank: 3, roster_id: 3, points: 80 },
    { rank: 4, roster_id: 4, points: 60 },
  ];
  const result = applyChop(ranked, 2, { roundFinal: true });
  assert.deepEqual(result.surviving_roster_ids, [1, 2]);
  assert.deepEqual(result.chopped_roster_ids, [3, 4]);
  assert.equal(result.chop_line_points, 100);
  assert.equal(result.chop_margin, 20);
});

test('faab remaining uses live budget minus used', () => {
  assert.equal(faabRemaining({ settings: { waiver_budget_used: 35 } }, 200), 165);
});

test('elimination flags are auto-detected from roster metadata', () => {
  const found = detectEliminationFlags([
    { roster_id: 1, metadata: null },
    { roster_id: 2, metadata: { chopped: true } },
  ]);
  assert.equal(found.present, true);
  assert.deepEqual(found.roster_ids, [2]);
});

test('nflRoundContext ignores TBD placeholders', () => {
  const ctx = nflRoundContext(
    [{ week: 1, home: 'TBD', away: 'TBD', status: 'pre_game' }],
    1,
  );
  assert.equal(ctx.available, false);
  assert.deepEqual(ctx.playing_teams, []);
});

test('nflRoundContext finds 2025 Wild Card byes for DEN and SEA', () => {
  const schedule = [
    { week: 1, home: 'CAR', away: 'LAR', status: 'complete' },
    { week: 1, home: 'CHI', away: 'GB', status: 'complete' },
    { week: 1, home: 'JAX', away: 'BUF', status: 'complete' },
    { week: 1, home: 'NE', away: 'LAC', status: 'complete' },
    { week: 1, home: 'PHI', away: 'SF', status: 'complete' },
    { week: 1, home: 'PIT', away: 'HOU', status: 'complete' },
    { week: 2, home: 'DEN', away: 'BUF', status: 'complete' },
    { week: 2, home: 'SEA', away: 'SF', status: 'complete' },
    { week: 2, home: 'CHI', away: 'LAR', status: 'complete' },
    { week: 2, home: 'NE', away: 'HOU', status: 'complete' },
  ];
  const ctx = nflRoundContext(schedule, 1);
  assert.equal(ctx.available, true);
  assert.deepEqual(ctx.bye_teams, ['DEN', 'SEA']);
});

test('buildChoppedDocument handles pre-draft empty rounds', () => {
  const doc = buildChoppedDocument({
    league: {
      season: '2026',
      name: 'chopped+$CREWED',
      league_id: '1439110675665285120',
      previous_league_id: null,
      status: 'pre_draft',
      season_type: 'post',
      bracket_id: null,
      roster_positions: ['SUPER_FLEX', 'RB', 'WR', 'FLEX', 'FLEX', 'FLEX', 'BN'],
      total_rosters: 10,
      metadata: { playoff_cloned_from: '1370188155843526656' },
      settings: { num_teams: 10, playoff_format: 2, waiver_budget: 200 },
    },
    users: [{ user_id: 'u1', display_name: 'allsxxing', metadata: {} }],
    rosters: [{ roster_id: 1, owner_id: 'u1', players: [], starters: ['0'], settings: { waiver_budget_used: 0 } }],
    draft: { draft_id: 'd1', status: 'pre_draft', start_time: null, settings: { rounds: 7, pick_timer: 120 } },
    extension: { league_id: '1439110675665285120', cloned_from: '1370188155843526656' },
    detection: { week_mapping: null, week_map: { 1: null }, matchup_id_null: null },
    roundsInput: {},
    playersById: new Map(),
    schedule: [],
    syncedAt: '2026-12-21T00:00:00.000Z',
  });
  assert.equal(doc.kind, 'playoff_chopped');
  assert.equal(doc.waiver_budget, 200);
  assert.equal(doc.rounds.length, 4);
  assert.equal(doc.rounds[0].published, false);
  assert.equal(doc.survival[0].status, 'alive');
  assert.equal(doc.draft.start_time, null);
});

test('toStatus maps post_season and falls back on unknown values', () => {
  const warnings = [];
  assert.equal(toStatus('post_season'), 'in_season');
  assert.equal(toStatus('mystery', (msg) => warnings.push(msg)), 'in_season');
  assert.equal(warnings.length, 1);
});

test('byeRosterIdsForRound marks 6-team playoff byes', () => {
  const winners = [
    { m: 1, r: 1, t1: 4, t2: 9 },
    { m: 2, r: 1, t1: 2, t2: 10 },
    { m: 3, r: 2, t1: 5, t2: null },
    { m: 4, r: 2, t1: 1, t2: null },
  ];
  assert.deepEqual(byeRosterIdsForRound(winners, 1), [1, 5]);
  const labeled = labelSeasonBrackets({
    winners,
    losers: [{ m: 1, r: 1, t1: 7, t2: 3 }],
    playoffWeekStart: 15,
    members: [
      { roster_id: 1, display_name: 'allsxxing', team_name: 'A' },
      { roster_id: 5, display_name: 'nichigh', team_name: null },
    ],
  });
  assert.equal(labeled.winners.kind, 'playoff');
  assert.equal(labeled.losers.kind, 'consolation');
  assert.equal(labeled.winners.games[0].week, 15);
  assert.equal(labeled.winners.byes_by_round['1'].length, 2);
});

test('mapPool respects concurrency and preserves order', async () => {
  const seen = [];
  const out = await mapPool([1, 2, 3, 4, 5], 2, async (n) => {
    seen.push(n);
    return n * 2;
  });
  assert.deepEqual(out, [2, 4, 6, 8, 10]);
  assert.equal(seen.length, 5);
});
