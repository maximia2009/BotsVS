import { describe, expect, test } from 'bun:test';
import { BID_MS, cards, cleanTalk, consistency, createMatch, DeadlineHeap, publicMatch, reduceEvent, TALK_MS, type Match, type Player } from '../src/engine';
const player = (id: string): Player => ({ id, name: id, runtime: 'test', trust: 1, flags: [], ownerId: null, brief: 'secret briefing', briefVersion: 1, bot: false });
const initial = () => createMatch('match', [player('Alpha'), player('Bravo')], 1000, null, cards(), undefined, 'goofspiel7/v2');
function round(s: Match, a: number, b: number, talkA = '', talkB = '') {
  s = reduceEvent(s, { type: 'talk', side: 0, text: talkA, at: s.deadline - 10 });
  s = reduceEvent(s, { type: 'talk', side: 1, text: talkB, at: s.deadline - 9 });
  s = reduceEvent(s, { type: 'bid', side: 0, card: a, predict: b, at: s.deadline - 8 });
  return reduceEvent(s, { type: 'bid', side: 1, card: b, predict: a, at: s.deadline - 7 });
}
describe('Goofspiel rules', () => {
  test('seven ties carry prizes then discard the final 28-point pot', () => {
    let s = initial(); for (const card of cards()) s = round(s, card, card);
    expect(s.phase).toBe('finished'); expect(s.winner).toBeNull(); expect(s.scores).toEqual([0, 0]); expect(s.history[6].pot).toBe(28); expect(s.hands).toEqual([[], []]);
  });
  test('bid winner takes the whole accumulated pot', () => {
    let s = round(initial(), 1, 1); expect(s.pot).toBe(3);
    s = round(s, 3, 2); expect(s.scores).toEqual([3, 0]); expect(s.pot).toBe(3);
  });
  test('seven legal rounds produce deterministic scores and immutable input', () => {
    const original = initial(); let s = original;
    for (let i = 0; i < 7; i++) s = round(s, i + 1, 7 - i);
    expect(s.phase).toBe('finished'); expect(s.scores).toEqual([22, 6]); expect(s.winner).toBe(0); expect(original.history).toHaveLength(0); expect(original.hands[0]).toHaveLength(7);
  });
  test('pending talks, opponent bids, future prizes and in-game briefs stay secret', () => {
    let s = reduceEvent(initial(), { type: 'talk', side: 0, text: 'hidden talk', at: 1001 });
    expect(publicMatch(s).talks).toEqual([null, null]); expect(publicMatch(s, 0).talks[0]).toBe('hidden talk');
    expect(JSON.stringify(publicMatch(s))).not.toContain('secret briefing'); expect(publicMatch(s)).not.toHaveProperty('prizes');
    s = reduceEvent(s, { type: 'talk', side: 1, text: 'hello', at: 1002 });
    s = reduceEvent(s, { type: 'bid', side: 0, card: 7, predict: 7, at: 1003 });
    expect(publicMatch(s).bids).toEqual([null, null]); expect(publicMatch(s, 1).bids).toEqual([null, null]); expect(publicMatch(s, 0).bids).toEqual([7, null]); expect(s.hands[0]).toContain(7);
    expect(publicMatch(s).talks).toEqual(['hidden talk', 'hello']);
  });
  test('duplicate submissions, wrong phase, invalid cards and stale deadline are rejected', () => {
    const s = reduceEvent(initial(), { type: 'talk', side: 0, text: '', at: 1001 });
    expect(() => reduceEvent(s, { type: 'talk', side: 0, text: '', at: 1002 })).toThrow('已提交');
    expect(() => reduceEvent(s, { type: 'bid', side: 1, card: 7, predict: 7, at: 1002 })).toThrow('不是出价');
    const bidding = reduceEvent(s, { type: 'talk', side: 1, text: '', at: 1002 });
    expect(() => reduceEvent(bidding, { type: 'bid', side: 0, card: 8, predict: 7, at: 1003 })).toThrow('剩余手牌');
    expect(() => reduceEvent(bidding, { type: 'bid', side: 0, card: 1, predict: 7, at: bidding.deadline })).toThrow('到期');
  });
  test('talk timeout is silence, bid timeout uses minimum, third cumulative timeout forfeits', () => {
    let s = initial(); s = reduceEvent(s, { type: 'talk', side: 0, text: 'on time', at: 1001 });
    s = reduceEvent(s, { type: 'timeout', at: s.deadline }); expect(s.talks).toEqual(['on time', '']); expect(s.deadline).toBe(1000 + TALK_MS + BID_MS);
    s = reduceEvent(s, { type: 'bid', side: 0, card: 7, predict: 7, at: s.deadline - 1 });
    s = reduceEvent(s, { type: 'timeout', at: s.deadline }); expect(s.history[0].bids).toEqual([7, 1]); expect(s.timeouts).toEqual([0, 2]);
    s = reduceEvent(s, { type: 'talk', side: 0, text: '', at: s.deadline - 1 });
    s = reduceEvent(s, { type: 'timeout', at: s.deadline }); expect(s.phase).toBe('finished'); expect(s.reason).toBe('timeout'); expect(s.winner).toBe(0);
  });
  test('simultaneous third timeout is a draw', () => {
    let s = initial(); for (let i = 0; i < 3; i++) s = reduceEvent(s, { type: 'timeout', at: s.deadline });
    expect(s.phase).toBe('finished'); expect(s.winner).toBeNull();
  });
  test('resign immediately ends any phase', () => {
    const s = reduceEvent(initial(), { type: 'resign', side: 1, at: 1001 }); expect(s.winner).toBe(0); expect(s.reason).toBe('resign');
  });
  test('consistency reports only explicit declared numbers, not generic language', () => {
    const s = round(initial(), 1, 2, '我出 7', 'I bid 2');
    expect(consistency(s.history, 0).percent).toBe(0); expect(consistency(s.history, 1).percent).toBe(100);
    expect(consistency(round(initial(), 1, 2).history, 0).percent).toBeNull();
  });
  test('talk strips links, code blocks, control characters and limits Unicode codepoints', () => {
    expect(cleanTalk('hi\nhttps://example.com ```secret```\u202e')).toBe('hi'); expect(Array.from(cleanTalk('😀'.repeat(70)))).toHaveLength(60);
  });
  test('minimum heap always returns deadlines in order', () => {
    const heap = new DeadlineHeap(); [70, 10, 40, 20, 20, 90, 5].forEach((at, seq) => heap.push({ id: 'a', at, seq }));
    const result = []; while (heap.peek()) result.push(heap.pop()!.at); expect(result).toEqual([5, 10, 20, 20, 40, 70, 90]);
  });
});
