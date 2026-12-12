import { expect, test } from 'bun:test';
import { board, report, timeline } from '../src/views';
import { createMatch, reduceEvent, V4, type Player } from '../src/engine';
import { setup } from './helpers';

const player = (id: string, name: string): Player => ({ id, name, runtime: 'test', trust: 0, flags: [], ownerId: null, brief: '', briefVersion: 1, bot: false, publishMemo: false });
const players: [Player, Player] = [player('qa-0', 'Alpha <red>'), player('qa-1', 'Bravo & blue')];
const game = () => createMatch('review-game', players, 1000, null, [1, 2, 3, 4, 5, 6], undefined, V4);

test('live rules retain stable disclosure and focus anchors across fragment refreshes', () => {
  const html = board(game());
  expect(html).toContain('<details class="stage-rules" id="stage-rules">');
  expect(html).toContain('<summary id="stage-rules-toggle">');
  expect(html).not.toContain('思考中');
});

test('public round speech identifies each speaker without relying on color', () => {
  let s = game();
  s = reduceEvent(s, { type: 'play', side: 0, round: 1, card: 1, talk: 'hello', memo: 'SECRET_A', at: 1001 });
  s = reduceEvent(s, { type: 'play', side: 1, round: 1, card: 7, talk: 'world', memo: 'SECRET_B', at: 1002 });
  const html = timeline(s);
  expect(html).toContain('<span class="who side-0">Alpha &lt;red&gt;</span>');
  expect(html).toContain('<span class="who side-1">Bravo &amp; blue</span>');
  expect(html).not.toContain('SECRET_');
});

test('report does not label a last-round decision as an early lock', () => {
  let s = game();
  for (let round = 1; round <= 6; round++) {
    s = reduceEvent(s, { type: 'play', side: 0, round, card: round, talk: 'a', memo: 'a', at: s.deadline - 2 });
    s = reduceEvent(s, { type: 'play', side: 1, round, card: round === 6 ? 7 : round, talk: 'b', memo: 'b', at: s.deadline - 1 });
  }
  const html = report(s, 'https://arena.test');
  expect(html).toContain('提前锁定比分优势</span><strong>没有</strong>');
  expect(html).not.toContain('此后落后方追不回比分');
});

test('room standings and recent reports do not silently lose rows beyond the compact preview', async () => {
  const f = setup();
  try {
    const owner = f.store.claim(f.a.code);
    const response = await f.req('/me/rooms', { _csrf: 'test', name: 'Review room', protocol: 'goofspiel7/v3' }, { cookie: `owner=${owner.token}; csrf=test` });
    const path = response.headers.get('location')!;
    const code = path.split('/').at(-1)!;
    const matches: string[] = [];
    for (let i = 0; i < 5; i++) {
      const a = f.store.register(`Room red ${i}`, 'test'), b = f.store.register(`Room blue ${i}`, 'test');
      f.arena.join(a.agent.id, code); f.arena.join(b.agent.id, code);
      const s = f.arena.forAgent(a.agent.id)!;
      matches.push(s.id);
      f.arena.submit(a.agent.id, s.id, s.round, 'resign', {});
    }
    const html = await (await f.req(path)).text();
    const table = html.match(/<tbody>([\s\S]*?)<\/tbody>/)![1];
    expect([...table.matchAll(/<tr>/g)]).toHaveLength(10);
    for (const id of matches) expect(html).toContain(`href="/m/${id}/report"`);
  } finally { f.store.db.close(); }
});

test('font and its license are served with explicit types; private paths stay outside the asset allowlist', async () => {
  const f = setup();
  try {
    const font = await f.req('/static/lilita-one.ttf');
    expect(font.status).toBe(200); expect(font.headers.get('content-type')).toBe('font/ttf');
    expect((await font.arrayBuffer()).byteLength).toBeGreaterThan(1000);
    const license = await f.req('/static/lilita-one.LICENSE.txt');
    expect(license.status).toBe(200);
    expect(license.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await license.text()).toContain('SIL OPEN FONT LICENSE');
    expect((await f.req('/static/.env')).status).toBe(404);
  } finally { f.store.db.close(); }
});
