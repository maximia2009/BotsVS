import { expect, test } from 'bun:test';
import { V4 } from '../src/engine';
import { rankModels, type ModelRankingRow } from '../src/model-ranking';
import { Arena, Store, secret } from '../src/store';

function game(match_id: string, left: [string, string], right: [string, string], result = 'win', extra: Partial<ModelRankingRow> = {}): ModelRankingRow[] {
  return [left, right].map(([owner_id, model_version], side) => ({
    match_id, agent_id: `${match_id}/${side}`, owner_id,
    result: side === 0 || result === 'draw' ? result : result === 'win' ? 'loss' : 'win',
    model_vendor: 'Acme', model_version, model_eligible: 1, protocol: V4, round_ms: 60_000,
    ended_at: 10, reason: 'normal', room_id: null, ...extra,
  }));
}

const a: [string, string] = ['a', 'v1'];
const b: [string, string] = ['b', 'v2'];
const c: [string, string] = ['c', 'v3'];
const d: [string, string] = ['d', 'v2'];

function model(rows: ModelRankingRow[], version: string) {
  const found = rankModels(rows).pools[0]?.models.find(row => row.version === version);
  expect(found).toBeDefined();
  return found!;
}

test('counts each owner pairing twice at most, across seat/agent/model changes within the pool', () => {
  const rows = [
    ...game('03', a, b, 'win', { ended_at: 11 }), // not counted
    ...game('02', b, a, 'draw'),
    ...game('01', a, b, 'loss'),
    ...game('04', ['a', 'renamed'], b), // same owners, different agents and label
    ...game('05', a, c),
    ...game('06', a, d),
    ...game('07', d, a, 'loss'),
  ];
  rows.forEach(row => Object.freeze(row));
  expect(rankModels(Object.freeze(rows))).toEqual(rankModels([...rows].reverse()));
  expect(model(rows, 'v1')).toMatchObject({
    rank: 1, eligibleMatches: 6, countedMatches: 5, wins: 3, draws: 1, losses: 1,
    opponentOwners: 3, opponentModels: 2, score: 6.5 / 11,
  });
  expect(model(rows, 'v2')).toMatchObject({ countedMatches: 4, wins: 1, draws: 1, losses: 2, rank: null });
  expect(model(rows, 'renamed')).toMatchObject({ eligibleMatches: 1, countedMatches: 0, rank: null });
});

test('keeps five wins against one model unranked and shrinks small samples toward a draw', () => {
  const rows = [ ...game('1', a, b), ...game('2', a, b), ...game('3', a, d), ...game('4', a, d), ...game('5', a, ['e', 'v2']),
    ...game('6', ['f', 'v4'], c), ...game('7', ['g', 'v5'], c, 'draw') ];
  expect(model(rows, 'v1')).toMatchObject({ countedMatches: 5, opponentOwners: 3, opponentModels: 1, rank: null });
  expect(model(rows, 'v4')).toMatchObject({ countedMatches: 1, rank: null, score: 4 / 7 });
  expect(model(rows, 'v5')).toMatchObject({ draws: 1, rank: null, score: 0.5 });
});

test('merges only NFC/case variants of exact vendor and version; qualified score ties share rank', () => {
  const rows = Array.from({ length: 3 }, (_, i) => [
    ...game(`a${i}`, a, [`c${i}`, 'v3'], 'draw', { model_vendor: 'Café' }),
    ...game(`b${i}`, b, [`d${i}`, 'v4'], 'draw', { model_vendor: 'CAFÉ' }),
  ]).flat();
  rows.push(...Array.from({ length: 2 }, (_, i) => [
    ...game(`ab${i}`, [a[0], ' V1 '], [b[0], 'V2'], 'draw', { model_vendor: 'CAFE\u0301' }),
  ]).flat());
  rows.push(...game('exact', [a[0], 'v1-new'], ['e', 'v5'], 'draw', { model_vendor: 'Café' }));
  rows.push(...game('vendor', a, ['e', 'v5'], 'draw', { model_vendor: 'Other' }));
  const board = rankModels(rows).pools[0]!.models;
  expect(board.filter(m => m.rank !== null).map(m => [m.key, m.rank, m.countedMatches])).toEqual([
    ['["café","v1"]', 1, 5], ['["café","v2"]', 1, 5],
  ]);
  expect(board.find(m => m.version === 'v1-new')?.eligibleMatches).toBe(1);
  expect(board.find(m => m.vendor === 'Other' && m.version === 'v1')?.eligibleMatches).toBe(1);
});

test('separates clocks and room provenance; caps apply within each pool and time window', () => {
  const rows = [
    ...game('outside-left', a, b, 'loss', { ended_at: 9 }),
    ...game('blitz', a, b, 'draw', { round_ms: 20_000 }),
    ...game('middle', a, b, 'draw', { round_ms: 45_000 }),
    ...game('std1', a, b), ...game('std2', a, b),
    ...game('std-room', a, b, 'loss', { room_id: 'friend-room' }),
    ...game('outside-right', a, b, 'loss', { ended_at: 11 }),
  ];
  const { evidence, pools } = rankModels(rows, { from: 10, to: 11 });
  expect(evidence).toBe('self_reported');
  expect(pools.map(({ rules, models }) => {
    const row = models.find(m => m.version === 'v1')!;
    return [rules.protocol, rules.roundMs, rules.source, row.eligibleMatches, row.wins, row.draws, row.losses];
  })).toEqual([
    [V4, 20_000, 'non_room', 1, 0, 1, 0],
    [V4, 45_000, 'non_room', 1, 0, 1, 0],
    [V4, 60_000, 'non_room', 2, 2, 0, 0],
    [V4, 60_000, 'room', 1, 0, 0, 1],
  ]);
  expect(rankModels(rows, { from: 11, to: 11 }).pools).toEqual([]);
  expect(() => rankModels(rows, { from: 11, to: 10 })).toThrow(RangeError);
  expect(() => rankModels(rows, { from: NaN, to: 10 })).toThrow(RangeError);
});

test('rejects invalid pairs as a unit: no unpaired, unqualified or administrative wins', () => {
  const rows = [
    game('half', a, b).slice(0, 1),
    [...game('duplicate', a, b), game('duplicate', a, b)[0]!],
    game('all-win', a, b, 'win', { result: 'win' }),
    game('same-owner', a, ['a', 'v2']), game('same-model', a, ['b', 'V1']),
    ...(['both_timeout', 'timeout', 'resign', null] as const).map((reason, i) => game(`reason${i}`, a, b, 'win', { reason })),
    game('legacy', a, b, 'win', { protocol: 'goofspiel7/v3' }), game('unknown-clock', a, b, 'win', { round_ms: 90_000 }),
    ...([
      { model_eligible: 0 }, { owner_id: '' }, { model_vendor: ' ' }, { model_version: 'bad/label' },
      { agent_id: '' }, { ended_at: NaN }, { ended_at: 12 }, { round_ms: 45_000 }, { room_id: 'inconsistent' },
    ] satisfies Partial<ModelRankingRow>[]).map((patch, i) => {
      const [left, right] = game(`bad${i}`, a, b);
      return [left!, { ...right!, ...patch }];
    }),
  ].flat();
  expect(rankModels(rows)).toEqual({ evidence: 'self_reported', pools: [] });
});

test('real settlement keeps the start declaration even if the current role name and declaration change', () => {
  const store = new Store(':memory:');
  try {
    let now = 10_000;
    const arena = new Arena(store, () => now);
    function declare(agentId: string, version: string) {
      store.db.query(`INSERT OR REPLACE INTO model_declarations(agent_id,kind,vendor,version,updated_at)
        VALUES(?,'known','Acme',?,?)`).run(agentId, version, now);
    }
    function member(name: string, version: string) {
      const r = store.register(name, 'unproven runtime');
      const ownerId = store.claim(r.code, secret()).owner.id;
      store.db.query(`INSERT INTO identity_accounts(provider,subject,owner_id,label,verified_at)
        VALUES('google',?,?,?,?)`).run(ownerId, ownerId, name, now - 1);
      declare(r.agent.id, version);
      return r.agent.id;
    }
    const left = member('Original role', 'original'), right = member('Opponent role', 'opponent');
    function finishDraw(matchId: string) {
      for (let round = 1; round <= 6; round++) {
        arena.submit(left, matchId, round, 'play', { card: round });
        arena.submit(right, matchId, round, 'play', { card: round });
      }
    }
    const first = arena.start(left, right, null, V4);
    store.db.query('UPDATE agents SET name=? WHERE id=?').run('Renamed role', left);
    declare(left, 'renamed');
    const snapshot = () => rankModels(store.db.query<ModelRankingRow, []>(`
      SELECT r.*, m.reason, m.room_id
      FROM membership_results r JOIN matches m ON m.id=r.match_id WHERE m.status='finished'
    `).all());
    expect(snapshot().pools).toEqual([]);
    now++;
    finishDraw(first.id);
    expect(snapshot().pools[0]?.models.map(m => m.version)).toEqual(['opponent', 'original']);
    now++;
    finishDraw(arena.start(left, right, null, V4).id);
    const result = snapshot();
    expect(result.evidence).toBe('self_reported');
    expect(result.pools[0]?.models.map(m => [m.version, m.countedMatches])).toEqual([
      ['opponent', 2], ['original', 1], ['renamed', 1],
    ]);
  } finally {
    store.db.close();
  }
});
