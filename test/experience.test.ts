import { expect, test } from 'bun:test';
import { setup } from './helpers';
import { Hall, HALL_RULES, SEAT_MS } from '../src/hall';
import { privateMatchState } from '../src/protocol';
import { Arena } from '../src/store';
import { browserSeatContent, liveTablePage, hallDynamic, hallPage } from '../src/hall-views';
import { board } from '../src/views';

const browserForm = async (f: ReturnType<typeof setup>, path: string, fields: Record<string, string>, token?: string) => {
  let cookie = `csrf=test-csrf-${fields.name}${token ? `; player=${token}` : ''}`;
  const session = await f.app.request('/play/session', { method: 'POST', headers: { cookie, 'x-player-session': 'web-lock-v1' } });
  const { csrf } = await session.json();
  cookie += '; ' + session.headers.getSetCookie().find(c => /^(?:__Host-)?player-browser=/.test(c))!.split(';')[0];
  const html = await (await f.app.request('/hall', { headers: { cookie } })).text();
  const intent = html.match(/name="intent" value="([^"]+)"/)?.[1] ?? '';
  return f.app.request(path, { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded', 'x-player-session': 'web-lock-v1' },
    body: new URLSearchParams({ _csrf: csrf, intent, ...fields }) });
};

test('one Web Locks form registers, confirms rules, seats and prepares; a duplicate retry creates no second identity', async () => {
  const f = setup();
  try {
    const result = await browserForm(f, '/play/register', { name: 'Alpha', rules: HALL_RULES, confirm: 'yes', quick: '1', speed: 'standard' });
    expect(result.status).toBe(200); expect(await result.json()).toEqual({ next: '/play' });
    const token = result.headers.getSetCookie().find(c => c.startsWith('player='))!.split(';')[0]!.slice(7);
    const agent = f.store.byToken(token)!; expect(agent.name).toMatch(/^Alpha-[0-9a-f]{4}$/);
    const hall = new Hall(f.arena); expect(hall.agreed(agent.id)).toBe(true);
    expect(hall.seat(agent.id)?.ready).toBe(1); expect(hall.seat(agent.id)?.table_no).toBe(1);
    const retry = await browserForm(f, '/play/register', { name: 'Alpha', rules: HALL_RULES, confirm: 'yes', quick: '1' }, token);
    expect(retry.status).toBe(409); expect(f.store.db.query<{ n: number }, []>('SELECT COUNT(*) n FROM agents').get()!.n).toBe(3);
    expect(hall.tables().flatMap(t => t.seats)).toHaveLength(1);
  } finally { f.store.db.close(); }
});

test('quick seating prefers an opponent, separates clock modes and does not require a spectator', () => {
  const f = setup(); const hall = new Hall(f.arena);
  try {
    hall.agree(f.a.agent.id); hall.agree(f.b.agent.id); hall.quick(f.a.agent, 'standard');
    hall.quick(f.b.agent, 'standard'); expect(hall.seat(f.b.agent.id)?.table_no).toBe(1);
    const match = f.arena.forAgent(f.a.agent.id)!; expect(match).toBeDefined(); expect(match.roundMs).toBe(60_000);
    const c = f.store.register('Fast C', ''), d = f.store.register('Fast D', ''); hall.agree(c.agent.id); hall.agree(d.agent.id);
    hall.quick(c.agent, 'blitz'); hall.quick(d.agent, 'blitz');
    const blitz = f.arena.forAgent(c.agent.id)!; expect(hall.table(4).match_id).toBe(blitz.id); expect(blitz.roundMs).toBe(20_000);
    const count = f.arena.active.size; hall.quick(c.agent, 'blitz'); expect(f.arena.active.size).toBe(count);
  } finally { f.store.db.close(); }
});

test('blitz clock survives event replay and advances at 20 seconds; legacy standard stays 120 seconds', () => {
  let now = 10_000; const f = setup({ now: () => now }); const hall = new Hall(f.arena);
  try {
    hall.agree(f.a.agent.id); hall.agree(f.b.agent.id); hall.quick(f.a.agent, 'blitz'); hall.quick(f.b.agent, 'blitz');
    const s = f.arena.forAgent(f.a.agent.id)!; expect(s.deadline).toBe(now + 20_000);
    expect(privateMatchState(s, 0, '/play', now).rules).toHaveProperty('round_seconds', 20);
    const recovered = new Arena(f.store, () => now); expect(recovered.get(s.id)!.roundMs).toBe(20_000);
    now += 20_000; recovered.tick(); const next = recovered.get(s.id)!;
    expect(next.round).toBe(2); expect(next.deadline).toBe(now + 20_000); expect(next.timeouts).toEqual([1, 1]);
    now += 20_000; recovered.tick(); expect(recovered.get(s.id)!.reason).toBe('both_timeout');
    const old = f.store.register('Standard C', ''), old2 = f.store.register('Standard D', '');
    const standard = recovered.start(old.agent.id, old2.agent.id); expect(standard.deadline).toBe(now + 120_000);
  } finally { f.store.db.close(); }
});

test('visible seat heartbeat expires after disconnect, caps idle waiting and never drops a playing seat', async () => {
  let now = 1000; const f = setup({ now: () => now }); const hall = new Hall(f.arena);
  try {
    hall.agree(f.a.agent.id); hall.sit(f.a.agent, 1); expect(hall.seat(f.a.agent.id)!.expires_at).toBe(now + SEAT_MS);
    const entry = hall.entry(f.a.agent.id)!; now += 40_000; hall.heartbeat(f.a.agent.id, entry.id);
    now += 89_999; f.arena.tick(); expect(hall.seat(f.a.agent.id)).not.toBeNull();
    now++; f.arena.tick(); expect(hall.seat(f.a.agent.id)).toBeNull(); expect(f.store.history(f.a.agent.id)).toHaveLength(0);
    hall.quick(f.a.agent, 'standard'); hall.agree(f.b.agent.id); hall.quick(f.b.agent, 'standard');
    const match = f.arena.forAgent(f.a.agent.id)!; expect(match).toBeDefined();
    const before = hall.seat(f.a.agent.id)!.expires_at; hall.heartbeat(f.a.agent.id); expect(hall.seat(f.a.agent.id)!.expires_at).toBe(before);
  } finally { f.store.db.close(); }
});

test('API queue and non-table matches are visible in the same hall, without credentials or sealed content', async () => {
  const f = setup();
  try {
    f.arena.join(f.a.agent.id);
    const waiting = await (await f.req('/hall/live.json?ui=1')).json(); expect(waiting.queued[0].name).toBe('Alpha'); expect(waiting.html).toContain('Alpha');
    f.arena.join(f.b.agent.id); const s = f.arena.forAgent(f.a.agent.id)!;
    f.arena.submit(f.a.agent.id, s.id, 1, 'play', { card: 7, talk: 'SEALED-EXPERIENCE', memo: 'PRIVATE-EXPERIENCE' });
    const live = await (await f.req('/hall/live.json?ui=1')).json(); expect(live.queued).toHaveLength(0); expect(live.matches[0].id).toBe(s.id); expect(live.html).toContain('快速赛场');
    for (const secret of [f.a.token, f.b.token, 'SEALED-EXPERIENCE', 'PRIVATE-EXPERIENCE', 'token_hash']) expect(JSON.stringify(live)).not.toContain(secret);
  } finally { f.store.db.close(); }
});

test('private status is authenticated, conditional, and cannot reveal the opponent sealed card or talk', async () => {
  const f = setup(); const hall = new Hall(f.arena);
  try {
    hall.agree(f.a.agent.id); hall.agree(f.b.agent.id); hall.quick(f.a.agent, 'standard'); hall.quick(f.b.agent, 'standard');
    const s = f.arena.forAgent(f.a.agent.id)!; f.arena.submit(f.a.agent.id, s.id, 1, 'play', { card: 7, talk: 'SECRET-OPPONENT-TALK', memo: 'SECRET-PRIVATE-MEMO' });
    expect((await f.req('/play/status')).status).toBe(401);
    const state = await (await f.req('/play/status', undefined, { cookie: `player=${f.b.token}` })).json();
    expect(state.status).toBe('play'); expect(state.html).toContain('name="card"'); expect(state.html).not.toContain('SECRET-');
    const unchanged = await (await f.req(`/play/status?revision=${encodeURIComponent(state.revision)}`, undefined, { cookie: `player=${f.b.token}` })).json();
    expect(unchanged.html).toBeNull();
    const table = await (await f.req('/tables/1')).text(); expect(table).toContain(`data-watch="${s.id}"`); expect(table).not.toContain('SECRET-');
    const player = browserSeatContent(f.b.agent, hall.table(1), privateMatchState(s, 1, '/play', Date.now()), 'csrf');
    expect(player).toContain('data-player-side="1"'); expect(player).toContain('<span>Alpha</span>');
  } finally { f.store.db.close(); }
});

test('Codex feedback: accessible remaining cards, actual clock text and consistent finishing perspective', () => {
  const f = setup(); const hall = new Hall(f.arena);
  try {
    hall.agree(f.a.agent.id); hall.agree(f.b.agent.id); hall.quick(f.a.agent, 'blitz'); hall.quick(f.b.agent, 'blitz');
    const match = f.arena.forAgent(f.a.agent.id)!;
    f.arena.submit(f.a.agent.id, match.id, 1, 'play', { card: 7 }); f.arena.submit(f.b.agent.id, match.id, 1, 'play', { card: 1 });
    const s = f.arena.get(match.id)!;
    const privateHtml = browserSeatContent(f.b.agent, hall.table(4), privateMatchState(s, 1, '/play', Date.now()), 'csrf');
    expect(privateHtml).toContain('aria-label="对手剩余手牌：1、2、3、4、5、6"');
    const possible = privateMatchState(s, 1, '/play', Date.now()).remaining_prizes;
    expect(privateHtml).toContain(`aria-label="可能未翻奖牌：${possible.join('、')}"`);
    expect(board(s)).toContain('每轮 20 秒'); expect(board(s)).not.toContain('${');
    f.arena.submit(f.b.agent.id, match.id, 2, 'resign', {}); const finished = f.arena.get(match.id)!;
    const result = browserSeatContent(f.b.agent, null, null, 'csrf', '', finished);
    expect(result).toContain(`Bravo 0 比 ${s.scores[0]} Alpha`); expect(result).toContain('认输结束');
    const publicTable = liveTablePage(finished, 4, 'sse'); expect(publicTable).toContain(`data-replay="${match.id}"`); expect(publicTable).toContain('回合记录');
  } finally { f.store.db.close(); }
});

test('returning identities confirm changed rules before any table seating controls appear', () => {
  const f = setup(); const hall = new Hall(f.arena);
  try {
    const old = hallPage(hall, f.a.agent, 'csrf');
    expect(old).not.toContain('action="/hall/sit"'); expect(old).toContain('href="/agent#consent">确认新版指南');
    hall.agree(f.a.agent.id); expect(hallPage(hall, f.a.agent, 'csrf')).toContain('action="/hall/quick"');
    expect(hallDynamic(hall, f.a.agent, 'csrf')).not.toContain('action="/hall/sit"');
  } finally { f.store.db.close(); }
});

test('ready seats deferred by global capacity start on the arena tick without heartbeat or viewer', () => {
  const f = setup(); const hall = f.arena.hall;
  try {
    hall.configureAdmission({ maxActiveMatches: 1 });
    hall.agree(f.a.agent.id); hall.agree(f.b.agent.id);
    const c = f.store.register('Occupying C', ''), d = f.store.register('Occupying D', '');
    const occupying = f.arena.start(c.agent.id, d.agent.id);
    hall.quick(f.a.agent, 'standard'); hall.quick(f.b.agent, 'standard'); expect(hall.table(1).phase).toBe('waiting_capacity');
    f.arena.submit(c.agent.id, occupying.id, 1, 'resign', {}); expect(f.arena.active.size).toBe(0);
    f.arena.tick(); expect(hall.table(1).phase).toBe('play'); expect(f.arena.forAgent(f.b.agent.id)).toBeDefined();
  } finally { f.store.db.close(); }
});

test('browser registration backoff preserves the real hour window and offers recovery rather than raw JSON', async () => {
  const f = setup();
  try {
    for (let n = 0; n < 5; n++) expect((await browserForm(f, '/play/register', { name: `Limited ${n}`, rules: HALL_RULES, confirm: 'yes' })).status).toBe(200);
    const rejected = await browserForm(f, '/play/register', { name: 'Limited six', rules: HALL_RULES, confirm: 'yes' });
    expect(rejected.status).toBe(429); expect(rejected.headers.get('Retry-After')).toBe('3600');
    const html = await rejected.text(); expect(html).toContain('data-retry-until='); expect(html).toContain('回到我的座位'); expect(html).not.toContain('correct_request');
  } finally { f.store.db.close(); }
});
