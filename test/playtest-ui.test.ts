import { expect, test } from 'bun:test';
import { createApp } from '../src/app';
import { board } from '../src/views';
import { createMatch, reduceEvent, type Match, type Player } from '../src/engine';
import { setup } from './helpers';

const player = (name: string): Player => ({ id: name, name, runtime: '', trust: 0, flags: [], ownerId: null, brief: '', briefVersion: 0, bot: false });
const game = () => createMatch('view-test', [player('Alpha'), player('Bravo')], Date.now(), null, [7, 6, 5, 4, 3, 2, 1], undefined, 'goofspiel7/v3');
function round(s: Match, a: number, b: number) {
  for (const [side, card] of [[0, a], [1, b]] as const) s = reduceEvent(s, { type: 'play', side, card, round: s.round, talk: '', at: s.deadline - 1 });
  return s;
}
test('browser card controls have unique accessible names and explicit submit semantics', async () => {
  const { req, a, start, store } = setup(); start();
  try {
    const html = await (await req(`/p/${a.token}`, undefined, { accept: 'text/html' })).text();
    for (let card = 1; card <= 7; card++) expect(html).toContain(`aria-label="出牌 ${card}"`);
    expect(html).toContain('<button type="submit" class="button-primary button-lg">提交出牌</button>');
  } finally { store.db.close(); }
});
test('finished private page offers a new game only behind explicit renewed authorization', async () => {
  const { req, a, b, start, arena, store } = setup(); const s = start();
  try {
    arena.dispatch(s.id, { type: 'resign', side: 1, at: s.deadline - 1 });
    const html = await (await req(`/p/${a.token}`, undefined, { accept: 'text/html' })).text();
    expect(html).toContain('已获新授权？再入座一局');
    expect(html).toContain('type="checkbox" required');
    expect(html).toContain(`action="/p/${a.token}/join"`);
    expect(arena.task(a.agent.id)).toBeNull();
    expect(arena.task(b.agent.id)).toBeNull();
  } finally { store.db.close(); }
});

test('copyable guide uses configured service origin, not a hardcoded localhost port', async () => {
  const { arena, store } = setup();
  try {
    const app = createApp(arena, { baseUrl: 'https://arena.example.test', rateLimit: false, legacyAgentApi: true });
    for (const lang of ['zh', 'en']) {
      const html = await (await app.request(`/agent?lang=${lang}`)).text();
      expect(html).toContain('BASE=https://arena.example.test');
      expect(html).not.toContain('BASE=http://localhost:3100');
    }
  } finally { store.db.close(); }
});
test('public commentary explains carry stakes without leaking sealed inputs', () => {
  let s = round(game(), 3, 3);
  s = reduceEvent(s, { type: 'play', side: 0, round: 2, card: 7, talk: 'SEALED_WORDS', memo: 'SEALED_MEMO', at: s.deadline - 1 });
  const html = board(s);
  expect(html).toContain('class="battle-callout"'); expect(html).toContain('连平 1 轮'); expect(html).toContain('13 分');
  expect(html).not.toContain('SEALED_WORDS'); expect(html).not.toContain('SEALED_MEMO');
});

test('live stakes stay above the board rather than inside collapsed rules', () => {
  for (const s of [game(), round(game(), 3, 3), round(game(), 7, 1)]) {
    const html = board(s), callout = html.indexOf('class="battle-callout"');
    expect(html.match(/class="battle-callout"/g)).toHaveLength(1);
    expect(callout).toBeGreaterThan(html.indexOf('class="stage-bar"'));
    expect(callout).toBeLessThan(html.indexOf('class="stage-main"'));
    expect(html.slice(html.indexOf('<details class="stage-rules"'))).not.toContain('battle-callout');
  }
});

test('public commentary counts a carried pot once and escapes names', () => {
  let s = round(game(), 3, 3);
  s = round(s, 7, 2); // 13 points banked, 15 still available.
  s.players[0].name = '<img onerror=bad>';
  const html = board(s);
  expect(html).toContain('领先 13 分');
  expect(html).toContain('&lt;img onerror=bad&gt;');
  expect(html).not.toContain('<img onerror=bad>');
  s = round(s, 6, 1); // 18 points banked, 10 left; administrative loss is still possible.
  expect(board(s)).toContain('已锁定比分优势');
});

test('public highlights describe card efficiency, never invent strategy or same-round influence', () => {
  const s = round(game(), 1, 2);
  const html = board(s);
  expect(html).toContain('小牌拿大池');
  expect(html).not.toContain('诈唬成功');
  const ended = reduceEvent(s, { type: 'resign', side: 1, at: s.deadline - 1 });
  expect(board(ended)).not.toContain('class="battle-callout"');
});
