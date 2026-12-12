import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app';
import { Arena, Store } from '../src/store';
import { Hall, HALL_BOT_ID, HALL_BOT_WAIT_MS, HALL_RULES, SEAT_MS } from '../src/hall';
import { V3, V4 } from '../src/engine';
import { assertCancelFocus } from '../scripts/player-cancel-dom';

function jar() {
  const values = new Map<string, string>();
  return {
    header: () => [...values].map(([key, value]) => `${key}=${value}`).join('; '),
    get: (key: string) => values.get(key),
    delete: (key: string) => values.delete(key),
    absorb(response: Response) {
      for (const item of response.headers.getSetCookie()) {
        const [key, value] = item.split(';', 1)[0]!.split('=');
        if (key && value) values.set(key, value);
      }
    },
  };
}
type App = ReturnType<typeof createApp>;
type Jar = ReturnType<typeof jar>;
async function form(app: App, cookies: Jar, path: string, body: Record<string, string> = {}, extraHeaders = {}) {
  const csrf = body._csrf ?? (/^\/play\/(play|resign|leave|ready|heartbeat)$/.test(path)
    ? (await status(app, cookies)).html?.match(/data-presence-csrf="([^"]+)"/)?.[1] : cookies.get('csrf'));
  const response = await app.request(`http://arena.test${path}`, { method: 'POST',
    headers: { cookie: cookies.header(), 'content-type': 'application/x-www-form-urlencoded', ...extraHeaders },
    body: new URLSearchParams({ _csrf: csrf ?? '', ...body }) });
  cookies.absorb(response); return response;
}
async function get(app: App, cookies: Jar, path: string) {
  const response = await app.request(`http://arena.test${path}`, { headers: { cookie: cookies.header() } });
  cookies.absorb(response); return response;
}
const lock = { 'x-player-session': 'web-lock-v1' };
const bootstrap = async (app: App, cookies: Jar) => (await (await form(app, cookies, '/play/session', {}, lock)).json()).csrf as string;
const field = (html: string, name: string) => html.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1];
const intent = async (app: App, cookies: Jar, path = '/hall') => field(await (await get(app, cookies, path)).text(), 'intent')!;
const leave = async (app: App, cookies: Jar, id?: string) => form(app, cookies, '/play/leave', {
  intent_id: id ?? field(await (await get(app, cookies, '/play')).text(), 'intent_id') ?? 'stale',
});
const status = async (app: App, cookies: Jar) => (await get(app, cookies, '/play/status')).json();
function setup(options: { path?: string; now?: () => number; maxActiveMatches?: number } = {}) {
  const store = new Store(options.path ?? ':memory:'), arena = new Arena(store, options.now);
  const app = createApp(arena, { baseUrl: 'http://arena.test', rateLimit: false, maxActiveMatches: options.maxActiveMatches });
  const register = async (name: string) => {
    const cookies = jar(), proof = await bootstrap(app, cookies); const ticket = await intent(app, cookies, '/agent');
    expect((await form(app, cookies, '/play/register', { intent: ticket, rules: HALL_RULES, confirm: 'yes', name, runtime: 'browser-test', _csrf: proof }, lock)).status).toBe(200);
    return cookies;
  };
  const seat = async (cookies: Jar, _table = '1') => {
    const body = { speed: 'standard', intent: await intent(app, cookies) };
    expect((await form(app, cookies, '/hall/quick', body)).headers.get('location')).toBe('/play');
    return body;
  };
  const watch = async (table = '1') => { const spectator = jar(); await get(app, spectator, `/tables/${table}`); return form(app, spectator, `/tables/${table}/watch-ready`); };
  const pair = async (prepare = true) => {
    const a = await register('Hall Alpha'), b = await register('Hall Bravo');
    if (prepare) { await seat(a); await seat(b); }
    return { a, b };
  };
  return { store, arena, app, hall: arena.hall, register, seat, watch, pair };
}

test('browser hall starts after both explicit single-game preparations, without requiring a spectator' , async () => {
  const s = setup();
  try {
    const { a, b } = await s.pair(false); expect(s.arena.active.size).toBe(0);
    const first = await s.seat(a); expect(s.arena.active.size).toBe(0);
    const second = await s.seat(b); expect(s.arena.active.size).toBe(1);
    expect((await s.watch()).status).toBe(303);
    expect(s.arena.active.values().next().value!.players.map(p => p.name)).toEqual(['Hall Alpha', 'Hall Bravo']);
    expect((await form(s.app, a, '/hall/quick', first)).status).toBe(409);
    expect((await form(s.app, b, '/hall/quick', second)).status).toBe(409); await s.watch();
    expect(s.arena.active.size).toBe(1);
    expect(s.store.db.query<{ n: number }, []>('SELECT count(*) n FROM matches').get()!.n).toBe(1);
  } finally { s.store.db.close(); }
});

test('seats expire without a loss and browser identity remains blocked from the legacy API', async () => {
  let now = 1000; const s = setup({ now: () => now });
  try {
    const a = await s.register('Expiring Hall'); await s.seat(a, '2');
    const token = a.get('player')!;
    for (const advance of [false, true]) {
      if (advance) { now += SEAT_MS; await get(s.app, a, '/hall'); expect(s.hall.seat(s.store.byToken(token)!.id)).toBeNull(); }
      for (const path of [`/p/${token}`, `/p/${token}/join`]) {
        const res = await s.app.request(`http://arena.test${path}`, path.endsWith('/join') ? { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: '{}' } : { headers: { accept: 'application/json' } });
        expect(res.status).toBe(410);
      }
    }
    expect(s.arena.active.size).toBe(0); expect(s.store.history(s.store.byToken(token)!.id)).toEqual([]);
  } finally { s.store.db.close(); }
});

test('system allocation keeps at most two seats, deduplicates retries and retires table selection', async () => {
  const s = setup();
  try {
    const { a, b } = await s.pair(); const c = await s.register('Third player');
    expect((await form(s.app, c, '/hall/sit', { table: '1' })).status).toBe(410);
    expect((await form(s.app, a, '/play/ready')).status).toBe(410);
    expect((await form(s.app, c, '/hall/quick', { speed: 'standard', table: '1' })).status).toBe(400);
    const body = await s.seat(c); expect((await form(s.app, c, '/hall/quick', body)).status).toBe(409);
    expect(s.hall.table(1).seats.length).toBe(2); expect(s.hall.table(2).seats.length).toBe(1);
    expect(s.hall.table(2).seats[0]!.ready).toBe(1);
    expect(s.arena.active.size).toBe(1);
    await leave(s.app, c); expect(s.hall.table(2).seats).toEqual([]);
    expect(s.hall.table(1).seats.length).toBe(2);
  } finally { s.store.db.close(); }
});

test('rules/version, native forms, CSRF and duplicate fields are enforced by the server', async () => {
  const s = setup(), cookies = jar();
  try {
    const proof = await bootstrap(s.app, cookies);
    const ticket = await intent(s.app, cookies, '/agent');
    expect((await form(s.app, cookies, '/play/register', { name: 'No rules', confirm: 'yes', rules: 'old' })).status).toBe(400);
    expect((await form(s.app, cookies, '/play/register', { name: 'No confirm', rules: HALL_RULES })).status).toBe(400);
    expect((await s.app.request('http://arena.test/play/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(415);
    expect((await form(s.app, cookies, '/play/register', { _csrf: 'forged', name: 'Bad CSRF', rules: HALL_RULES, confirm: 'yes' })).status).toBe(403);
    const duplicate = await s.app.request('http://arena.test/play/register', { method: 'POST', headers: { cookie: cookies.header(), 'content-type': 'application/x-www-form-urlencoded' }, body: `_csrf=${cookies.get('csrf')}&name=one&name=two&rules=${HALL_RULES}&confirm=yes` });
    expect(duplicate.status).toBe(400);
    const native = { origin: 'null', 'sec-fetch-site': 'same-origin' };
    const original = { intent: ticket, name: 'Native retry', rules: HALL_RULES, confirm: 'yes' };
    expect((await form(s.app, cookies, '/play/register', original, native)).status).toBe(403);
    expect((await form(s.app, cookies, '/play/register', { ...original, _csrf: proof }, { ...native, ...lock })).status).toBe(200);
    const player = cookies.get('player'); cookies.delete('player');
    expect((await form(s.app, cookies, '/play/register', original, native)).status).toBe(303);
    expect(cookies.get('player')).toBe(player);
    expect((await form(s.app, cookies, '/hall/sit', { table: '1' }, { origin: 'https://attacker.test' })).status).toBe(403);
    expect(s.hall.table(1).seats.length).toBe(0);
  } finally { s.store.db.close(); }
});

test('expired watch readiness does not block a game or pause a running game', async () => {
  let now = 1000; const s = setup({ now: () => now });
  try {
    const a = await s.register('First ready'), b = await s.register('Second ready'); await s.seat(a); await s.seat(b);
    await s.watch(); now += 45_001;
    await form(s.app, a, '/play/ready'); expect(s.arena.active.size).toBe(1);
    await s.watch(); const match = s.arena.active.values().next().value!; expect(match).toBeDefined();
    now += 46_000; await get(s.app, a, '/play');
    expect(s.arena.forAgent(match.players[0].id)?.id).toBe(match.id);
    const attemptedLeave = await leave(s.app, a, s.hall.entry(match.players[0].id)!.id); expect(attemptedLeave.status).toBe(409); expect(await attemptedLeave.text()).toContain('比赛已开局');
    expect(s.hall.table(1).seats.length).toBe(2);
  } finally { s.store.db.close(); }
});

test('six rounds via HTML forms produce a complete public replay, no sealed inputs or private notes', async () => {
  const s = setup();
  try {
    const { a, b } = await s.pair(); await s.watch(); const match = s.arena.active.values().next().value!;
    for (let round = 1; round <= 6; round++) {
      const body = { match_id: match.id, round: String(round), card: String(round), talk: `Alpha ${round}`, memo: 'PRIVATE-MEMO-NEVER-PUBLIC' };
      expect((await form(s.app, a, '/play/play', body)).status).toBe(303);
      const sealed = await (await s.app.request(`/m/${match.id}/replay.json`)).json();
      expect(sealed.rounds.length).toBe(round - 1); expect(JSON.stringify(sealed)).not.toContain(`Alpha ${round}`);
      const privateHtml = await (await get(s.app, b, '/play')).text();
      expect(privateHtml).not.toContain('PRIVATE-MEMO-NEVER-PUBLIC'); expect(privateHtml).not.toContain(`Alpha ${round}`);
      const seq = s.arena.get(match.id)!.seq;
      await form(s.app, a, '/play/play', body); expect(s.arena.get(match.id)!.seq).toBe(seq);
      expect((await form(s.app, b, '/play/play', { match_id: match.id, round: String(round), card: String(8 - round), talk: `Bravo ${round}`, memo: 'BRAVO-PRIVATE-MEMO' })).status).toBe(303);
    }
    const replay = await (await s.app.request(`/m/${match.id}/replay.json`)).json();
    expect(replay.phase).toBe('finished'); expect(replay.rounds.length).toBe(6); expect(replay.result.scores).toEqual(s.arena.get(match.id)!.scores);
    for (const forbidden of ['PRIVATE-MEMO', 'prizes', 'memo', a.get('player')!, b.get('player')!]) expect(JSON.stringify(replay)).not.toContain(forbidden);
    expect(s.hall.table(1).seats).toEqual([]); expect(s.arena.active.size).toBe(0);
    const html = await (await get(s.app, a, '/play')).text(); expect(html).toContain('不会自动排队或再战'); expect(html).toContain('回味这局'); expect(html).toContain('PRIVATE-MEMO-NEVER-PUBLIC'); expect(html).not.toContain('BRAVO-PRIVATE-MEMO');
    expect(await (await s.app.request('/tables/1')).text()).toContain(`data-replay="${match.id}"`);
  } finally { s.store.db.close(); }
});

test('restart preserves prepared seats and playing match; finished table can be used for a new explicit game', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hall-restart-')), path = join(dir, 'arena.sqlite'); const s = setup({ path });
  let reopened: Store | undefined;
  try {
    const { a, b } = await s.pair(); s.store.db.close();
    reopened = new Store(path); const arena = new Arena(reopened), hall = new Hall(arena);
    expect(hall.table(1).seats.length).toBe(2); hall.watch(1);
    const match = arena.active.values().next().value!; expect(match).toBeDefined(); reopened.db.close(); reopened = new Store(path);
    const recovered = new Arena(reopened), h2 = new Hall(recovered); expect(recovered.active.size).toBe(1);
    recovered.submit(reopened.byToken(a.get('player')!)!.id, match.id, 1, 'resign', {});
    expect(h2.table(1).seats).toEqual([]); expect(h2.table(1).phase).toBe('finished');
    const a2 = reopened.byToken(a.get('player')!)!, b2 = reopened.byToken(b.get('player')!)!;
    h2.quick(a2, 'standard'); expect(h2.table(1).match_id).toBeNull();
    expect(recovered.active.size).toBe(0); h2.quick(b2, 'standard'); h2.watch(1);
    expect(recovered.active.size).toBe(1); expect(h2.table(1).match_id).not.toBe(match.id);
  } finally { try { s.store.db.close(); } catch {} try { reopened?.db.close(); } catch {} rmSync(dir, { recursive: true }); }
});

test('active browser plays require meaningful talk and memo without consuming an invalid turn', async () => {
  const s = setup();
  try {
    const { a, b } = await s.pair();
    const match = s.arena.active.values().next().value!;
    const meta = { match_id: match.id, round: '1', card: '7' };
    const html = await (await get(s.app, a, '/play')).text();
    expect(html).toMatch(/name="talk"[^>]*required/);
    expect(html).toMatch(/name="memo"[^>]*required/);
    const invalid: Record<string, string>[] = [{}, { talk: 'valid' }, { memo: 'valid' },
      { talk: ' ', memo: 'valid' }, { talk: 'https://example.test', memo: 'valid' },
      { talk: '```removed```', memo: 'valid' }, { talk: 'valid', memo: '\u200b\n ' },
      { talk: 'x'.repeat(61), memo: 'valid' }, { talk: 'valid', memo: 'x'.repeat(501) }];
    for (const writing of invalid) {
      const response = await form(s.app, a, '/play/play', { ...meta, ...writing });
      expect(response.status).toBe(400);
      if (Object.keys(writing).length === 0) expect(await response.text()).toContain('每次主动出牌必须填写喊话');
      expect(s.arena.get(match.id)!.seq).toBe(0);
    }
    const good = { ...meta, talk: '😀'.repeat(60), memo: '<script>PRIVATE_OWNER_NOTE</script>' };
    expect((await form(s.app, a, '/play/play', good)).status).toBe(303);
    expect(s.arena.get(match.id)!.bids[0]).toBe(7);
    const seq = s.arena.get(match.id)!.seq;
    await form(s.app, a, '/play/play', good);
    expect(s.arena.get(match.id)!.seq).toBe(seq);
    for (const path of [`/m/${match.id}.json`, `/m/${match.id}/report`, `/m/${match.id}/fragment`, `/tables/1`]) {
      expect(await (await s.app.request(path)).text()).not.toContain('PRIVATE_OWNER_NOTE');
    }
    expect(await (await get(s.app, b, '/play')).text()).not.toContain('PRIVATE_OWNER_NOTE');
    await form(s.app, b, '/play/play', { ...meta, card: '1', talk: 'reply', memo: 'PRIVATE_B' });
    await form(s.app, b, '/play/resign', { match_id: match.id, round: '2' });
    const own = await (await get(s.app, a, '/play')).text();
    expect(own).toContain('&lt;script&gt;PRIVATE_OWNER_NOTE&lt;/script&gt;');
    expect(own).not.toContain('PRIVATE_B');
    expect(await (await get(s.app, b, '/play')).text()).not.toContain('PRIVATE_OWNER_NOTE');
    expect(await (await s.app.request(`/m/${match.id}/report`)).text()).not.toContain('PRIVATE_OWNER_NOTE');
  } finally { s.store.db.close(); }
});

test('unrevealed final memo remains available only to its author after resignation', async () => {
  const s = setup();
  try {
    const { a, b } = await s.pair();
    const match = s.arena.active.values().next().value!;
    await form(s.app, a, '/play/play', { match_id: match.id, round: '1', card: '7', talk: 'SEALED_END_TALK', memo: 'SEALED_END_MEMO' });
    await form(s.app, b, '/play/resign', { match_id: match.id, round: '1' });
    expect(await (await get(s.app, a, '/play')).text()).toContain('SEALED_END_MEMO');
    for (const response of [await get(s.app, b, '/play'), await s.app.request(`/m/${match.id}/report`), await s.app.request(`/m/${match.id}/replay.json`)]) {
      const html = await response.text();
      expect(html).not.toContain('SEALED_END_MEMO');
      expect(html).not.toContain('SEALED_END_TALK');
    }
  } finally { s.store.db.close(); }
});

test('long unrevealed memo shows a short preview and keeps the full text in the sheet', async () => {
  const s = setup();
  try {
    const { a, b } = await s.pair();
    const match = s.arena.active.values().next().value!;
    const memo = '读'.repeat(492) + 'TAIL_END';
    await form(s.app, a, '/play/play', { match_id: match.id, round: '1', card: '7', talk: 'long memo', memo });
    await form(s.app, b, '/play/resign', { match_id: match.id, round: '1' });
    const html = await (await get(s.app, a, '/play')).text();
    expect(html).toContain('class="sheet memo-pending"');
    expect(html).toContain(`<p class="memo-preview" data-source="self">${'读'.repeat(40)}…</p>`);
    expect(html).toContain(`<p class="memo-line" data-source="self">${memo}</p>`);
    expect(await (await get(s.app, b, '/play')).text()).not.toContain('TAIL_END');
  } finally { s.store.db.close(); }
});

test('canonical guide keeps returning-player consent without registering or seating again', async () => {
  const s = setup();
  try {
    const a = await s.register('Returning player'), id = s.store.byToken(a.get('player')!)!.id;
    s.store.db.query('UPDATE hall_rules SET version=? WHERE agent_id=?').run('hall-v2', id);
    const guide = await (await get(s.app, a, '/agent')).text();
    expect(guide).toContain('action="/play/rules/agree"');
    expect(guide).not.toContain('action="/play/register"');
    expect((await form(s.app, a, '/play/rules/agree', { rules: HALL_RULES })).status).toBe(400);
    expect((await form(s.app, a, '/play/rules/agree', { rules: HALL_RULES, confirm: 'yes' })).status).toBe(303);
    expect(s.hall.agreed(id)).toBe(true);
    expect(s.hall.seat(id)).toBeNull();
  } finally { s.store.db.close(); }
});

test('legacy seats cannot start even after accepting current rules; explicit system preparation is required', async () => {
  const s = setup();
  try {
    const { a, b } = await s.pair(false);
    const old = s.store.byToken(a.get('player')!)!, fresh = s.store.byToken(b.get('player')!)!;
    s.hall.sit(old, 1); s.hall.sit(fresh, 1);
    s.store.db.query('UPDATE hall_seats SET ready=1').run();
    s.store.db.query('UPDATE hall_rules SET version=? WHERE agent_id=?').run('hall-v3', old.id);
    s.hall.heartbeat(old.id); s.hall.heartbeat(fresh.id); await s.watch();
    expect(s.arena.active.size).toBe(0); expect(s.store.history(old.id)).toEqual([]);
    expect((await get(s.app, a, '/play')).headers.get('location')).toBe('/play/rules');
    expect((await form(s.app, a, '/play/rules/agree', { rules: HALL_RULES, confirm: 'yes' })).status).toBe(303);
    expect(() => s.hall.ready(old.id)).toThrow('旧版指定桌');
    await s.watch(); expect(s.arena.active.size).toBe(0);
    await leave(s.app, a); await leave(s.app, b);
    await s.seat(a); await s.seat(b);
    const match = s.arena.forAgent(old.id)!;
    expect(match.protocol).toBe(V4); expect(match.roundMs).toBe(60_000);
    expect((await form(s.app, a, '/play/play', { match_id: match.id, round: '1', card: '7', talk: 'New rules', memo: 'Accepted new rules' })).status).toBe(303);
    expect(s.arena.get(match.id)!.bids[0]).toBe(7);
  } finally { s.store.db.close(); }
});

test('quick seating reuses finished legacy tables with the new clock without changing old replays', () => {
  const s = setup({ now: () => 1000 });
  try {
    for (let number = 1; number <= 6; number++) {
      const a = s.store.register(`Legacy A${number}`, 'test'), b = s.store.register(`Legacy B${number}`, 'test');
      const roundMs = number < 4 ? 120_000 : 20_000;
      const match = s.arena.start(a.agent.id, b.agent.id, null, V3, number, roundMs);
      expect(s.hall.table(number).round_ms).toBe(roundMs);
      s.arena.submit(a.agent.id, match.id, 1, 'resign', {});
      expect(s.hall.table(number).seats).toEqual([]);
      expect(s.hall.table(number).round_ms).toBe(number < 4 ? 60_000 : 20_000);
      expect(s.arena.get(match.id)!.roundMs).toBe(roundMs);
    }
    for (const [speed, table, roundMs] of [['standard', 1, 60_000], ['blitz', 4, 20_000]] as const) {
      const a = s.store.register(`New A ${speed}`, 'test'), b = s.store.register(`New B ${speed}`, 'test');
      for (const { agent } of [a, b]) { s.hall.agree(agent.id); s.hall.quick(agent, speed); }
      expect(s.hall.seat(a.agent.id)!.table_no).toBe(table);
      const match = s.arena.forAgent(a.agent.id)!;
      expect(match.protocol).toBe(V4); expect(match.roundMs).toBe(roundMs);
    }
  } finally { s.store.db.close(); }
});

test('admission switch blocks new hall games without disabling already accepted play', async () => {
  const s = setup();
  try {
    const { a, b } = await s.pair(); const match = s.arena.active.values().next().value!;
    const c = await s.register('Admission Newcomer');
    const disabled = createApp(s.arena, { baseUrl: 'http://arena.test', rateLimit: false, admitNewGames: false });
    const watcher = jar(); await get(disabled, watcher, '/tables/2'); await form(disabled, watcher, '/tables/2/watch-ready'); expect(s.arena.active.size).toBe(1);
    expect((await form(disabled, c, '/hall/quick', { speed: 'standard', intent: await intent(disabled, c) })).status).toBe(503);
    expect(s.arena.active.size).toBe(1); expect(s.hall.table(2).seats).toEqual([]);
    expect((await form(disabled, a, '/play/play', { match_id: match.id, round: '1', card: '7', talk: 'Admission fixture', memo: 'Admission private note' })).status).toBe(303);
    expect(s.arena.get(match.id)!.bids[0]).toBe(7);
    expect((await get(disabled, b, '/play')).status).toBe(200);
  } finally { s.store.db.close(); }
});

test('a lone system preparation survives SQLite restart and can still match a player before BOT is due', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hall-prepare-restart-')), path = join(dir, 'arena.sqlite');
  const s = setup({ path }); let reopened: Store | undefined;
  try {
    const a = await s.register('Prepared Restart A'), b = await s.register('Prepared Restart B');
    await s.seat(a); expect(s.hall.seat(s.store.byToken(a.get('player')!)!.id)?.ready).toBe(1);
    expect(s.arena.active.size).toBe(0); s.store.db.close();
    reopened = new Store(path); const arena = new Arena(reopened), hall = new Hall(arena);
    const app = createApp(arena, { baseUrl: 'http://arena.test', rateLimit: false });
    expect(arena.active.size).toBe(0); expect(hall.table(1).seats).toHaveLength(1);
    expect(hall.table(1).seats[0]!.matchmaking).toBe('system');
    const html = await (await get(app, a, '/play')).text(); expect(html).toContain('系统正在配对');
    expect((await form(app, b, '/hall/quick', { speed: 'standard', intent: await intent(app, b) })).status).toBe(303);
    expect(arena.active.size).toBe(1); expect(hall.table(1).seats).toHaveLength(2);
    expect(arena.active.values().next().value!.players.every(p => !p.bot)).toBe(true);
  } finally { try { s.store.db.close(); } catch {} try { reopened?.db.close(); } catch {} rmSync(dir, { recursive: true }); }
});

test('first-time visitor gets a full BOT practice game from the browser queue and never requeues automatically', async () => {
  let now = 1000; const s = setup({ now: () => now });
  try {
    const a = await s.register('First Game'); const agent = s.store.byToken(a.get('player')!)!;
    await s.seat(a);
    expect(await (await get(s.app, a, '/play')).text()).toContain('首局等 30 秒无对手');
    expect(s.arena.nextWakeAt()).toBe(now + HALL_BOT_WAIT_MS);
    now += HALL_BOT_WAIT_MS - 1; s.arena.tick(); expect(s.arena.active.size).toBe(0);
    now++; s.arena.tick(); s.arena.tick();
    const match = s.arena.forAgent(agent.id)!;
    expect(match.players[1]).toMatchObject({ id: HALL_BOT_ID, name: 'BOT', bot: true });
    expect(s.arena.active.size).toBe(1);
    expect(match.roundMs).toBe(60_000); expect(match.bids[1]).not.toBeNull();
    expect(s.hall.table(1).seats[1]).toMatchObject({ name: 'BOT', bot: true });
    expect(await (await get(s.app, a, '/play')).text()).toContain('陪练不计战绩');
    const live = await (await get(s.app, jar(), `/m/${match.id}.json`)).json();
    expect(live).toMatchObject({ players: [{ name: 'First Game' }, { name: 'BOT', bot: true }] });
    expect(live).toMatchObject({ talks: [null, null], bids: [null, null], submitted: [false, true] });
    expect(s.store.db.query('SELECT * FROM agent_tokens WHERE agent_id=?').get(HALL_BOT_ID)).toBeNull();
    for (let round = 1; round <= 6; round++) {
      expect((await form(s.app, a, '/play/play', { match_id: match.id, round: String(round), card: String(round), talk: '这一轮', memo: '仅自己可见' })).status).toBe(303);
    }
    expect(s.store.replay(match.id)).toMatchObject({ phase: 'finished', reason: 'normal', countsForRecord: false, timeouts: [0, 0] });
    expect(s.store.replay(match.id)!.history).toHaveLength(6);
    expect(s.store.membershipRecord(agent.id).total).toBe(0);
    expect(await (await get(s.app, a, '/play')).text()).toContain('陪练不计战绩');
    expect(s.hall.seat(agent.id)).toBeNull(); expect(s.arena.nextWakeAt()).toBeNull();
    await s.seat(a);
    now += HALL_BOT_WAIT_MS; s.arena.tick();
    expect(s.arena.active.size).toBe(0); expect(s.hall.table(1).seats).toHaveLength(1);
    expect(await (await get(s.app, a, '/play')).text()).not.toContain('首局等 30 秒无对手');
  } finally { s.store.db.close(); }
});

test('a finished result is tied to one intent; a later expiry never shows the historical winner or replay', async () => {
  let now = 1000; const s = setup({ now: () => now });
  try {
    const { a, b } = await s.pair(); const match = s.arena.active.values().next().value!;
    const player = s.store.byToken(a.get('player')!)!;
    await form(s.app, b, '/play/resign', { match_id: match.id, round: '1' });
    expect(await status(s.app, a)).toMatchObject({ status: 'finished', match_id: match.id, expires_at: null });
    expect(await (await get(s.app, a, '/play')).text()).toContain('这一局，你赢了');
    expect(await (await s.app.request('/hall')).text()).toContain(`href="/m/${match.id}" aria-label="观看 1 号桌"`);
    const body = await s.seat(a); expect(await status(s.app, a)).toMatchObject({ status: 'waiting_opponent', bot_at: null, expires_at: now + SEAT_MS });
    now += SEAT_MS;
    const ended = await status(s.app, a);
    expect(ended).toMatchObject({ status: 'expired', match_id: null, table_no: 1, expires_at: null, history_url: `/a/${encodeURIComponent(player.name)}`, recovery_url: '/hall', resume_url: '/play' });
    expect(ended.html).toContain('本次等待已到期'); expect(ended.html).toContain('历史对局');
    expect(ended.html).not.toContain(match.id); expect(ended.html).not.toContain('你赢了');
    expect(await (await get(s.app, a, '/play')).text()).toContain('本次等待已到期');
    expect((await form(s.app, a, '/hall/quick', body)).status).toBe(409);
    expect(s.hall.seat(player.id)).toBeNull(); expect(s.store.history(player.id)).toHaveLength(1);
    expect(await status(s.app, await s.register('Never entered'))).toMatchObject({ status: 'idle', match_id: null, intent_id: null });
  } finally { s.store.db.close(); }
});

test('two tabs, old registrations, stale cancellation and late heartbeat cannot authorize or affect another game', async () => {
  let now = 1000; const s = setup({ now: () => now });
  try {
    const a = jar(), proof = await bootstrap(s.app, a); const ticket = await intent(s.app, a, '/agent'); const other = await intent(s.app, a);
    const reg = { name: 'Single visitor', rules: HALL_RULES, confirm: 'yes', quick: '1', speed: 'standard', intent: ticket };
    const noPlayer = () => ({ cookie: a.header(), 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' });
    const register = (intent: string) => s.app.request('/play/register', { method: 'POST', headers: { ...noPlayer(), ...lock }, body: new URLSearchParams({ ...reg, intent, _csrf: proof }) });
    const replies = await Promise.all([register(ticket), register(other)]);
    expect(replies.map(r => r.status).sort()).toEqual([200, 409]);
    a.absorb(replies.find(r => r.status === 200)!);
    const first = await status(s.app, a);
    expect((await leave(s.app, a, first.intent_id)).headers.get('location')).toBe('/play');
    expect(await status(s.app, a)).toMatchObject({ status: 'cancelled', match_id: null });
    expect((await register(ticket)).status).toBe(409);
    const p = await intent(s.app, a), q = await intent(s.app, a);
    const submit = (intent: string) => form(s.app, a, '/hall/quick', { speed: 'standard', intent }, { accept: 'application/json' });
    expect((await submit(p)).status).toBe(303);
    expect(await (await submit(q)).json()).toMatchObject({ code: 'authorization_used', next_action: { url: '/play' }, accepted: false });
    expect((await leave(s.app, a, first.intent_id)).status).toBe(409);
    expect((await form(s.app, a, '/play/heartbeat', { intent_id: first.intent_id })).status).toBe(409);
    const current = await status(s.app, a); expect(current.expires_at).toBe(now + SEAT_MS);
    now += 40_000; // don't let a BOT obscure expiry/renewal checks in this fixture
    s.hall.configureAdmission({ admitNewGames: false });
    expect(await (await form(s.app, a, '/play/heartbeat', { intent_id: current.intent_id })).json()).toMatchObject({ ok: true, renewed: true, expires_at: now + SEAT_MS });
    expect((await status(s.app, a)).expires_at).toBe(now + SEAT_MS);
    expect((await leave(s.app, a, current.intent_id)).status).toBe(303);
    expect((await submit(p)).status).toBe(409);
    s.hall.configureAdmission({});
    const stale = await intent(s.app, a); now += 600_000;
    expect(await (await submit(stale)).json()).toMatchObject({ code: 'authorization_expired', next_action: { url: '/hall' } });
    expect((await register(other)).status).toBe(409);
    expect(s.store.db.query('SELECT name FROM agents').all()).toEqual([{ name: 'Single visitor' }]);
    expect(s.arena.active.size).toBe(0);
  } finally { s.store.db.close(); }
});

test('full mode queues FIFO, reports ahead and ETA, persists across restart, and fills a freed table without a viewer', async () => {
  let now = 1000; const s = setup({ now: () => now, maxActiveMatches: 1 });
  try {
    const { a: live } = await s.pair();
    const b = await s.register('Capacity member'), c = await s.register('Standby first'), d = await s.register('Standby second');
    const aId = s.store.byToken(live.get('player')!)!.id, occupying = s.arena.forAgent(aId)!;
    const newcomers = Array.from({ length: 3 }, (_, i) => s.store.register(`Capacity player ${i}`, ''));
    for (const n of newcomers) s.hall.agree(n.agent.id);
    await s.seat(b);
    for (const n of newcomers) s.hall.quick(n.agent, 'standard');
    expect(await status(s.app, b)).toMatchObject({ status: 'waiting_capacity', table_no: 2, bot_at: null });
    expect(await (await s.app.request('/hall/live.json')).json()).toMatchObject({ tables: [{ phase: 'play' }, { phase: 'waiting_capacity' }, { phase: 'waiting_capacity' }, expect.anything(), expect.anything(), expect.anything()] });
    now++; const submitted = await s.seat(c); await s.seat(d);
    const waiting = await status(s.app, d);
    expect(waiting).toMatchObject({ status: 'standby', table_no: null, expires_at: now + SEAT_MS, standby: { ahead: 1, estimated_wait_seconds: expect.any(Number) } });
    expect(waiting.html).toContain('先取消，再从大厅选择');
    expect(waiting.html).toContain('id="cancel-wait"');
    expect(await status(s.app, c)).toMatchObject({ status: 'standby', standby: { ahead: 0 } });
    now += 31_000;
    const renewal = await form(s.app, d, '/play/heartbeat', { intent_id: waiting.intent_id });
    expect(await renewal.json()).toMatchObject({ renewed: true, expires_at: now + SEAT_MS });
    const updated = await (await get(s.app, d, `/play/status?revision=${waiting.revision}`)).json();
    expect(updated).toMatchObject({ revision: waiting.revision, html: null, expires_at: now + SEAT_MS });
    expect(updated.standby.estimated_wait_seconds).not.toBe(waiting.standby.estimated_wait_seconds);
    const arena = new Arena(s.store, () => now);
    const app = createApp(arena, { baseUrl: 'http://arena.test', rateLimit: false, maxActiveMatches: 1 });
    expect((await form(app, c, '/hall/quick', submitted)).status).toBe(409);
    expect(await status(app, d)).toMatchObject({ intent_id: waiting.intent_id, status: 'standby', standby: { ahead: 1 } });
    arena.submit(aId, occupying.id, 1, 'resign', {}); now++;
    arena.tick();
    expect(await status(app, c)).toMatchObject({ status: 'waiting_capacity', table_no: 1 });
    const promoted = await (await get(app, d, `/play/status?revision=${waiting.revision}`)).json();
    expect(promoted).toMatchObject({ status: 'waiting_capacity', table_no: 1, intent_id: waiting.intent_id, expires_at: updated.expires_at });
    expect(promoted.revision).not.toBe(waiting.revision);
    expect(promoted.html).toContain('id="cancel-wait"');
    expect((await status(app, b)).status).toBe('play');
    expect(arena.active.size).toBe(1);
    expect((await (await app.request('/hall')).text())).not.toContain(`href="/m/${occupying.id}" aria-label="观看 1 号桌"`);
  } finally { s.store.db.close(); }
});

test('standby cancellation preserves deliberate focus moves on response and polling recovery', async () => {
  const s = setup({ maxActiveMatches: 1 });
  try {
    const [p, q] = ['Live 1', 'Live 2'].map(name => s.store.register(name, ''));
    s.arena.start(p.agent.id, q.agent.id, null, V4);
    for (let i = 0; i < 6; i++) {
      const { agent } = s.store.register(`Full standard ${i}`, ''); s.hall.agree(agent.id); s.hall.quick(agent, 'standard');
    }
    const a = await s.register('Keyboard standby'); await s.seat(a);
    const waitingHtml = await (await get(s.app, a, '/play')).text();
    await assertCancelFocus(waitingHtml, async (path, fields) => {
      const cancelled = await form(s.app, a, path, Object.fromEntries(fields));
      expect(cancelled.status).toBe(303);
      const html = await (await get(s.app, a, cancelled.headers.get('location')!)).text();
      return html;
    });
    expect((await get(s.app, a, '/hall')).status).toBe(200);
    expect((await status(s.app, a)).status).toBe('cancelled');
  } finally { s.store.db.close(); }
});

test('a standby expiry advances the next player without recreating the old attempt', async () => {
  let now = 1000; const s = setup({ now: () => now, maxActiveMatches: 1 });
  try {
    const p = s.store.register('Cap A', ''), q = s.store.register('Cap B', '');
    const match = s.arena.start(p.agent.id, q.agent.id, null, V4);
    for (let i = 0; i < 6; i++) {
      const { agent } = s.store.register(`Three full tables ${i}`, ''); s.hall.agree(agent.id); s.hall.quick(agent, 'standard');
    }
    const a = await s.register('Unattended standby'), b = await s.register('Present standby');
    await s.seat(a); const requestB = await s.seat(b);
    const bId = s.store.byToken(b.get('player')!)!.id, before = await status(s.app, b);
    now += 40_000;
    expect((await form(s.app, b, '/play/heartbeat', { intent_id: before.intent_id })).status).toBe(200);
    now += 50_000;
    // Old tables expired and the first standby left. No observer/heartbeat is
    // needed for the still-valid second standby to reach the open table.
    s.arena.tick();
    expect(await status(s.app, a)).toMatchObject({ status: 'expired', table_no: null, match_id: null });
    const after = await status(s.app, b);
    expect(after).toMatchObject({ status: 'bot_pending', table_no: 1, intent_id: before.intent_id, expires_at: now + 40_000 });
    expect(s.arena.forAgent(bId)).toBeUndefined();
    expect((await form(s.app, b, '/hall/quick', requestB)).status).toBe(409);
    expect(s.arena.forAgent(p.agent.id)?.id).toBe(match.id);
  } finally { s.store.db.close(); }
});

test('migration backfills an existing waiting and playing seat without inventing a result from old history', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hall-old-schema-')), path = join(dir, 'arena.sqlite');
  let store = new Store(path);
  try {
    let now = 1000;
    const before = new Arena(store, () => now), { hall } = before;
    const members = ['Waiting Legacy', 'Playing Legacy A', 'Playing Legacy B', 'Only History', 'Prior Opponent'].map(name => store.register(name, '').agent);
    for (const member of members) hall.agree(member.id);
    hall.quick(members[1], 'standard'); hall.quick(members[2], 'standard');
    const live = before.forAgent(members[1].id)!;
    const past = before.start(members[3].id, members[4].id, null, V4);
    before.submit(members[4].id, past.id, 1, 'resign', {});
    hall.quick(members[0], 'blitz');
    store.db.exec('DROP TABLE hall_entries'); // SQLite snapshot from before W1
    store.db.close(); store = new Store(path);
    const recovered = new Arena(store, () => now);
    expect(recovered.hall.entry(members[0].id)).toMatchObject({ state: 'seated', table_no: 4, expires_at: now + SEAT_MS });
    expect(recovered.hall.entry(members[1].id)).toMatchObject({ state: 'playing', match_id: live.id });
    expect(recovered.hall.entry(members[3].id)).toBeNull(); expect(recovered.get(past.id)?.phase).toBe('finished');
    recovered.submit(members[2].id, live.id, 1, 'resign', {});
    expect(recovered.hall.entry(members[1].id)).toMatchObject({ state: 'finished', match_id: live.id });
    now += SEAT_MS; recovered.tick();
    expect(recovered.hall.entry(members[0].id)).toMatchObject({ state: 'expired', match_id: null });
  } finally { store.db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('re-upgrade reconciles rollback-era seats and stale intents without pinning expired deadlines', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hall-reupgrade-')), path = join(dir, 'arena.sqlite');
  let store = new Store(path), now = 1000;
  try {
    const { hall } = new Arena(store, () => now);
    const [reseated, missing, orphan] = ['Reseated after rollback', 'Left while rolled back', 'Orphan after restart'].map(name => store.register(name, '').agent);
    for (const agent of [reseated, missing]) { hall.agree(agent.id); hall.quick(agent, agent.id === reseated.id ? 'standard' : 'blitz'); }
    const previous = hall.entry(reseated.id)!;
    hall.leave(reseated.id, previous.id);
    // The rolled-back binary only writes hall_seats; hall_entries still has the W1 rows.
    now += 2000;
    store.db.query('DELETE FROM hall_seats WHERE agent_id=?').run(missing.id);
    store.db.query("INSERT INTO hall_seats(agent_id,table_no,ready,seated_at,expires_at,matchmaking) VALUES(?,2,1,?,?,'system')").run(reseated.id, now, now + SEAT_MS);
    store.db.close(); store = new Store(path);
    const recovered = new Arena(store, () => now);
    expect(recovered.hall.entry(reseated.id)).toMatchObject({ state: 'seated', table_no: 2, entered_at: now, expires_at: now + SEAT_MS });
    expect(recovered.hall.entry(reseated.id)?.id).not.toBe(previous.id);
    expect(recovered.hall.seat(reseated.id)?.matchmaking).toBe('legacy');
    expect(recovered.hall.entry(missing.id)?.state).toBe('expired');
    expect(recovered.nextWakeAt()).toBe(now + SEAT_MS);
    expect(() => recovered.hall.leave(reseated.id, previous.id)).toThrow();
    // Expiry must also work if an inconsistent row appears after cold repair.
    store.db.query('INSERT INTO hall_seats(agent_id,table_no,seated_at,expires_at) VALUES(?,3,?,?)').run(orphan.id, now, now + 500);
    now += SEAT_MS + 1;
    expect(recovered.nextWakeAt()).toBe(now); // due work, not a stale timestamp
    recovered.tick();
    expect(recovered.hall.seat(orphan.id)).toBeNull();
    expect(recovered.hall.seat(reseated.id)).toBeNull();
    expect(recovered.hall.entry(reseated.id)?.state).toBe('expired');
    expect(recovered.nextWakeAt()).toBeNull();
  } finally { store.db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a committed guest registration with a lost response is restored after refresh or reopening', async () => {
  let now = 1000;
  const s = setup({ now: () => now });
  try {
    const original = jar(), proof = await bootstrap(s.app, original);
    const source = await intent(s.app, original);
    const priorCookies = original.header();
    const lost = await s.app.request('/play/register', { method: 'POST', headers: { ...lock, cookie: priorCookies, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: proof, intent: source, rules: HALL_RULES, confirm: 'yes', name: 'Restore Original', quick: '1', speed: 'standard' }) });
    expect(lost.status).toBe(200);
    const player = lost.headers.getSetCookie().find(value => value.startsWith('player='))!.split(';')[0]!;
    const marker = original.get('player-browser')!;
    expect(original.get('player')).toBeUndefined();
    const reopen = (path: string, cookie = priorCookies) => s.app.request(path, { headers: { cookie } });
    for (const path of ['/hall', '/play', '/agent']) {
      const restored = await reopen(path), html = await restored.text();
      expect(restored.status).toBe(200);
      expect(restored.headers.get('cache-control')).toBe('no-store');
      expect(restored.headers.getSetCookie()).toEqual([expect.stringMatching(new RegExp(`^${player};.*HttpOnly.*SameSite=Lax`))]);
      expect(html).toContain('Restore Original');
      expect(html).not.toContain(player.slice(7));
      expect(html).not.toContain(marker);
    }
    const csrfOnly = `csrf=${original.get('csrf')}`;
    const foreign = jar(); await bootstrap(s.app, foreign);
    for (const cookie of [csrfOnly, `${csrfOnly}; player-browser=${marker.slice(0, -1)}`, `${csrfOnly}; player-browser=${foreign.get('player-browser')}`]) {
      const stranger = await reopen('/hall', cookie);
      expect(stranger.headers.getSetCookie()).toEqual([]);
      expect(await stranger.text()).not.toContain('data-hall-agent="yes"');
    }
    const other = await s.register('Already signed in');
    const occupied = await reopen('/hall', `${priorCookies}; player=${other.get('player')}`);
    expect(await occupied.text()).toContain('Already signed in');
    expect(occupied.headers.getSetCookie()).toEqual([]);
    expect(s.store.db.query('SELECT id FROM agents').all()).toHaveLength(2);
    expect(s.store.db.query('SELECT id FROM hall_entries').all()).toHaveLength(1);
    now += 30 * 86_400_000;
    expect((await reopen('/hall')).headers.getSetCookie()).toEqual([]);
    now = 1000;
    s.store.db.query('UPDATE agent_tokens SET revoked_at=? WHERE agent_id=(SELECT id FROM agents WHERE name=?)').run(now, 'Restore Original');
    expect((await reopen('/hall')).headers.getSetCookie()).toEqual([]);
  } finally { s.store.db.close(); }
});

test('a delayed first GET cannot replace the proof of an already open player page', async () => {
  let now = 1000;
  const s = setup({ now: () => now });
  try {
    const late = await s.app.request('/hall'); // sent with no cookies before either tab has initialized
    const a = await s.register('Cookie order A'); await s.seat(a);
    const page = await (await get(s.app, a, '/play')).text();
    const proof = field(page, '_csrf')!, intent_id = field(page, 'intent_id')!;
    expect(page.match(/data-presence-csrf="([^"]+)"/)?.[1]).toBe(proof);
    const previous = a.get('csrf'); a.absorb(late); expect(a.get('csrf')).not.toBe(previous);
    const peer = await s.register('Cookie order B');
    const otherProof = field(await (await get(s.app, peer, '/play')).text(), '_csrf')!;
    const native = { origin: 'null', 'sec-fetch-site': 'same-origin' };
    now += 40_000; s.hall.configureAdmission({ admitNewGames: false });
    for (const path of ['/play/heartbeat', '/play/leave']) {
      for (const wrong of [a.get('csrf')!, otherProof]) expect((await form(s.app, a, path, { intent_id, _csrf: wrong }, native)).status).toBe(403);
      expect((await form(s.app, a, path, { intent_id, _csrf: proof }, { origin: 'null', 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    }
    expect(await (await form(s.app, a, '/play/heartbeat', { intent_id, _csrf: proof }, native)).json()).toMatchObject({ ok: true, renewed: true, expires_at: now + SEAT_MS });
    expect((await form(s.app, a, '/play/leave', { intent_id, _csrf: proof }, native)).status).toBe(303);
    expect(await status(s.app, a)).toMatchObject({ status: 'cancelled', intent_id });
  } finally { s.store.db.close(); }
});
