import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  cards, createMatch, CURRENT_PROTOCOL, DEFAULT_RULES, goofspiel7, isSealedProtocol,
  publicMatch, reduceEvent, roundDuration, totalRounds, V3, V4,
  type Event, type Match, type Player, type Protocol,
} from '../src/engine';

const player = (id: string): Player => ({ id, name: id, runtime: 'test', trust: 1, flags: [], ownerId: null, brief: 'secret', briefVersion: 1, bot: false });
const initial = (prizes = [1, 2, 3, 4, 5, 6], roundMs?: number) => createMatch('six', [
  { ...player('private-uuid-a'), name: 'Alpha' }, { ...player('private-uuid-b'), name: 'Bravo' },
], 1000, null, prizes, undefined, V4, roundMs);
function play(s: Match, a: number, b: number, talkA = '', talkB = '') {
  s = reduceEvent(s, { type: 'play', side: 0, round: s.round, card: a, talk: talkA, at: s.deadline - 2 });
  return reduceEvent(s, { type: 'play', side: 1, round: s.round, card: b, talk: talkB, at: s.deadline - 1 });
}

// Captured from the unmodified engine before adding V4. Hash every serialized state,
// not just scores, so key order, hints, optional fields and intermediate clocks matter.
const legacyHashes = {
  'goofspiel7/v1': '94fc2523227edd24a9cd1e51a7de674c81e9e846b9a484dfcda6f3518c2866b9',
  'goofspiel7/v2': '06d0bc4a74b7d84339099fca6d964e5282c23ed07e0a4e8737b3221da16f7e69',
  'goofspiel7/v3': '3ea67400acc75fccd06ec4555aaf40c9ace1549fff7de9db87fd6d32eb5ca167',
};
function legacyDigest(protocol: Protocol) {
  const snapshots: string[] = [];
  for (const mode of ['normal', 'timeout', 'resign', 'missing-clock']) {
    let s = createMatch('legacy', [player('Alpha'), player('Bravo')], 1000, null, cards(), undefined, protocol);
    if (mode === 'missing-clock') delete s.roundMs;
    const apply = (event: Event) => { s = reduceEvent(s, event); snapshots.push(JSON.stringify(s)); };
    apply({ type: 'created', at: 1000, match: s });
    if (mode === 'resign') {
      apply({ type: 'resign', side: 1, at: 1001, ownerDevice: true, finalOwners: ['owner', 'owner'] });
      continue;
    }
    while (s.phase !== 'finished') {
      if (mode === 'timeout') { apply({ type: 'timeout', at: s.deadline }); continue; }
      const a = s.round, b = 8 - s.round;
      if (protocol === V3) {
        apply({ type: 'play', side: 0, round: s.round, card: a, talk: 'I bid 7', memo: 'private', at: s.deadline - 2 });
        apply({ type: 'play', side: 1, round: s.round, card: b, talk: 'I bid 1', at: s.deadline - 1 });
      } else {
        apply({ type: 'talk', side: 0, text: 'I bid 7', at: s.deadline - 2 });
        apply({ type: 'talk', side: 1, text: 'I bid 1', at: s.deadline - 1 });
        apply({ type: 'bid', side: 0, card: a, predict: b, memo: 'private', at: s.deadline - 2 });
        apply({ type: 'bid', side: 1, card: b, predict: a, at: s.deadline - 1 });
      }
    }
  }
  return createHash('sha256').update(snapshots.join('\n')).digest('hex');
}

describe('goofspiel7/v4 bounded six-round engine', () => {
  test('defaults select six unique prizes from all seven while retaining seven hand cards', () => {
    expect(CURRENT_PROTOCOL).toBe(V4);
    for (let i = 0; i < 20; i++) {
      const s = createMatch('random', [player('a'), player('b')], 1000);
      expect(s.protocol).toBe(V4); expect(s.phase).toBe('play');
      expect(s.prizes).toHaveLength(6); expect(new Set(s.prizes).size).toBe(6);
      expect(s.prizes.every(p => cards().includes(p))).toBe(true);
      expect(cards().filter(p => !s.prizes.includes(p))).toHaveLength(1);
      expect(s.hands).toEqual([cards(), cards()]); expect(totalRounds(s)).toBe(6);
      expect(s.deadline).toBe(61_000); expect(s.roundMs).toBe(60_000);
    }
    for (const omitted of cards()) {
      const prizes = cards().filter(p => p !== omitted).reverse();
      expect(initial(prizes).prizes).toEqual(prizes);
    }
  });

  test('validates exact protocol-specific prize counts and clocks', () => {
    for (const prizes of [[], [1, 2, 3, 4, 5], cards(), [1, 2, 3, 4, 5, 5], [1, 2, 3, 4, 5, 8], [1, 2, 3, 4, 5, 1.5]]) {
      expect(() => initial(prizes)).toThrow('Invalid prize order');
    }
    for (const ms of [20_000, 45_000, 60_000]) {
      const s = initial(undefined, ms), next = play(s, 1, 2);
      expect(roundDuration(s)).toBe(ms); expect(next.deadline).toBe(s.deadline - 1 + ms);
      expect(publicMatch(next).round_seconds).toBe(ms / 1000);
    }
    for (const ms of [0, 30_000, 120_000, NaN]) expect(() => initial(undefined, ms)).toThrow('Invalid round clock');
    expect(isSealedProtocol(V4)).toBe(true); expect(isSealedProtocol(V3)).toBe(true);
    for (const protocol of ['goofspiel7/v1', 'goofspiel7/v2', V3] as const) {
      const s = createMatch('old', [player('a'), player('b')], 1000, null, cards(), undefined, protocol);
      expect(totalRounds(s)).toBe(7); expect(roundDuration(s)).toBe(120_000);
      expect(() => createMatch('old', s.players, 1000, null, [1, 2, 3, 4, 5, 6], undefined, protocol)).toThrow('Invalid prize order');
      for (const ms of [45_000, 60_000]) expect(() => createMatch('old', s.players, 1000, null, cards(), undefined, protocol, ms)).toThrow('Invalid round clock');
      expect(createMatch('old', s.players, 1000, null, cards(), undefined, protocol, 20_000).roundMs).toBe(20_000);
    }
    expect(isSealedProtocol('goofspiel7/v1')).toBe(false); expect(isSealedProtocol('goofspiel7/v2')).toBe(false);
  });

  test('six tied decisions discard the final pot and leave one unused hand card per side', () => {
    const original = initial(); let s = original;
    for (let card = 1; card <= 6; card++) {
      s = play(s, card, card);
      expect(s.history.at(-1)!.carryOut).toBe(card === 6 ? 0 : card * (card + 1) / 2);
      expect(s.phase).toBe(card === 6 ? 'finished' : 'play');
    }
    expect(s.round).toBe(6); expect(s.history).toHaveLength(6); expect(s.history[5].pot).toBe(21);
    expect(s.hands).toEqual([[7], [7]]); expect(s.scores).toEqual([0, 0]); expect(s.winner).toBeNull();
    expect(s.reason).toBe('normal'); expect(goofspiel7.legalActions(s, 0)).toEqual([]);
    expect(() => play(s, 7, 7)).toThrow('已经结束');
    expect(original.hands).toEqual([cards(), cards()]); expect(original.history).toEqual([]);
  });

  test('awards only selected prizes, carries ties and does not stop at a locked score', () => {
    let s = initial();
    for (let card = 1; card <= 6; card++) s = play(s, card + 1, card);
    expect(s.scores).toEqual([21, 0]); expect(s.history).toHaveLength(6); expect(s.hands).toEqual([[1], [7]]);
    expect(s.winner).toBe(0);
    s = play(initial(), 1, 1); expect(s.pot).toBe(3);
    s = play(s, 3, 2); expect(s.scores).toEqual([3, 0]); expect(s.history[1].carryOut).toBe(0);
    expect(s.pot).toBe(3);
  });

  test('created events preserve selected order and clock, including missing-clock fallbacks', () => {
    const s = initial([7, 2, 6, 1, 5, 4], 45_000);
    expect(JSON.stringify(reduceEvent(s, { type: 'created', at: 1000, match: s }))).toBe(JSON.stringify(s));
    for (const protocol of [V3, V4] as const) {
      const old = createMatch('missing', s.players, 1000, null, protocol === V3 ? cards() : s.prizes, undefined, protocol);
      delete old.roundMs;
      const restored = reduceEvent(old, { type: 'created', at: 1000, match: old });
      expect(restored).not.toHaveProperty('roundMs');
      const duration = protocol === V3 ? 120_000 : 60_000;
      expect(roundDuration(restored)).toBe(duration);
      expect(play(restored, 1, 2).deadline).toBe(restored.deadline - 1 + duration);
    }
    const ancient = createMatch('ancient', s.players, 1000, null, cards(), undefined, 'goofspiel7/v1');
    delete (ancient as Partial<Match>).protocol;
    expect(reduceEvent(ancient, { type: 'created', at: 1000, match: ancient }).protocol).toBe('goofspiel7/v1');
  });

  test('public sealed projection exposes timing, not UUIDs, future order, omission or pending secrets', () => {
    let s = initial([7, 2, 6, 1, 5, 4]);
    s = reduceEvent(s, { type: 'play', side: 0, round: 1, card: 7, talk: 'pending secret', memo: 'private memo', at: 1001 });
    const before = Date.now(), v = publicMatch(s), after = Date.now();
    expect(v.total_rounds).toBe(6); expect(v.round_seconds).toBe(60);
    expect(v.server_now).toBeGreaterThanOrEqual(before); expect(v.server_now).toBeLessThanOrEqual(after);
    expect(v.prize).toBe(7); expect(v.submitted).toEqual([true, false]);
    expect(v.talks).toEqual([null, null]); expect(v.bids).toEqual([null, null]); expect(v.memos).toEqual([null, null]);
    expect(v).not.toHaveProperty('prizes'); expect(v).not.toHaveProperty('predicts');
    expect(v.players.every(p => !Object.hasOwn(p, 'id'))).toBe(true);
    const encoded = JSON.stringify(v);
    for (const secret of ['private-uuid', 'pending secret', 'private memo', '[7,2,6,1,5,4]']) expect(encoded).not.toContain(secret);
    // Same current prize, different future ordering AND omitted prize: identical projection except wall clock.
    const alternative = { ...s, prizes: [7, 3, 5, 6, 2, 1] };
    expect({ ...publicMatch(alternative), server_now: 0 }).toEqual({ ...v, server_now: 0 });
    expect(publicMatch(s, 0).talks).toEqual(['pending secret', null]);
    expect(publicMatch(s, 1).memos).toEqual([null, '']);
    s = reduceEvent(s, { type: 'play', side: 1, round: 1, card: 1, talk: 'revealed', at: 1002 });
    expect(publicMatch(s).history[0].talks).toEqual(['pending secret', 'revealed']);
    expect(publicMatch(s).history[0].auto).toEqual([false, false]);
    expect(publicMatch(s).history[0]).not.toHaveProperty('predicts');
    expect(publicMatch(s).history[0].memos).toEqual([null, null]);
    s = reduceEvent(s, { type: 'resign', side: 1, at: 1003 });
    expect(publicMatch(s).history[0].memos).toEqual([null, null]);
    expect(publicMatch(s, undefined, ['private-uuid-a']).history[0].memos[0]).toBe('private memo');
    expect(publicMatch(s).players[0]).not.toHaveProperty('id');
    const v3 = createMatch('v3', s.players, 1000, null, cards(), undefined, V3);
    expect(publicMatch(v3).total_rounds).toBe(7); expect(publicMatch(v3).round_seconds).toBe(120);
  });

  test('hints describe a discrepancy and win, never infer successful persuasion', () => {
    const hints = play(initial(), 7, 1, 'I bid 1', 'I bid 7').history[0].hints;
    expect(hints).toEqual(['Alpha 言行不一', 'Alpha 言行相反且赢得奖池', 'Bravo 言行不一']);
    expect(play(initial(), 7, 1, 'I bid 7', 'anything').history[0].hints).toEqual([]);
    expect(play(initial(), 1, 1, 'I bid 7', '').history[0].hints).toEqual(['Alpha 言行不一']);
    const v3 = createMatch('old', initial().players, 1000, null, cards(), undefined, V3);
    expect(play(v3, 7, 1, 'I bid 1', '').history[0].hints).toEqual([]);
  });

  test('rejects stale, duplicate, invalid, expired and legacy-phase actions without mutation', () => {
    const s = initial(), before = JSON.stringify(s);
    const valid: Event = { type: 'play', side: 0, round: 1, card: 1, talk: '', at: 1001 };
    for (const event of [
      { ...valid, round: 7 }, { ...valid, card: 8 }, { ...valid, card: 1.5 },
      { ...valid, talk: 'x'.repeat(61) }, { ...valid, memo: 'x'.repeat(501) },
      { ...valid, at: s.deadline }, { type: 'talk', side: 0, text: '', at: 1001 },
      { type: 'bid', side: 0, card: 1, at: 1001 }, { type: 'timeout', at: s.deadline - 1 },
      { type: 'resign', side: 0, at: s.deadline },
    ] as Event[]) expect(() => reduceEvent(s, event)).toThrow();
    expect(JSON.stringify(s)).toBe(before);
    const submitted = reduceEvent(s, valid);
    expect(() => reduceEvent(submitted, valid)).toThrow('已提交');
    expect(() => reduceEvent(play(s, 1, 2), { ...valid, round: 2, at: s.deadline })).toThrow('剩余手牌');
  });

  test('timeouts still reveal lowest-card auto plays and enforce cumulative two/void rules', () => {
    let s = initial();
    s = reduceEvent(s, { type: 'timeout', at: s.deadline });
    expect(s.history[0].bids).toEqual([1, 1]); expect(s.history[0].auto).toEqual([true, true]);
    expect(s.timeouts).toEqual([1, 1]); expect(s.round).toBe(2); expect(s.pot).toBe(3);
    s = reduceEvent(s, { type: 'timeout', at: s.deadline });
    expect(s.reason).toBe('both_timeout'); expect(s.countsForRecord).toBe(false); expect(s.winner).toBeNull();
    expect(s.history[1].carryOut).toBe(0);
    s = initial();
    for (const card of [7, 6]) {
      s = reduceEvent(s, { type: 'play', side: 0, round: s.round, card, talk: '', at: s.deadline - 1 });
      s = reduceEvent(s, { type: 'timeout', at: s.deadline });
    }
    expect(s.reason).toBe('timeout'); expect(s.winner).toBe(0); expect(s.timeouts).toEqual([0, 2]);
    expect(s.history[1].bids).toEqual([6, 2]); expect(s.history[1].auto).toEqual([false, true]);
    expect(s.countsForRecord).toBe(true);
  });

  test('sealed rules stay fixed and resignation preserves owner/record semantics', () => {
    const start = initial();
    expect(createMatch('fixed', start.players, 1000, null, start.prizes, { tie_rule: 'split', draw_value: 'win3_draw0' }, V4).rules).toEqual(DEFAULT_RULES);
    const s = reduceEvent(start, { type: 'resign', side: 1, at: 1001, ownerDevice: true, finalOwners: ['same', 'same'] });
    expect(s.reason).toBe('resign'); expect(s.winner).toBe(0); expect(s.history).toEqual([]);
    expect(s.countsForRecord).toBe(false); expect(s.players[1].flags).toContain('主人设备操作过');
  });

  for (const protocol of ['goofspiel7/v1', 'goofspiel7/v2', V3] as const) {
    test(`${protocol} serialized replay states remain byte-stable`, () => {
      expect(legacyDigest(protocol)).toBe(legacyHashes[protocol]);
    });
  }
});
