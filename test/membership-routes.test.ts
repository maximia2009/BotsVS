import { expect, test } from 'bun:test';
import { createApp } from '../src/app';
import { Arena, Store, hash, secret } from '../src/store';
import { Hall, HALL_RULES } from '../src/hall';
import { readFileSync } from 'node:fs';

const browserKey = '__Host-player-browser';
const cookieValue = (res: Response, key: string) => res.headers.getSetCookie().find(c => c.startsWith(`${key}=`))?.split(';')[0];
const lockHeaders = { 'x-player-session': 'web-lock-v1', accept: 'application/json' };
const connectHeaders = { ...lockHeaders, 'x-role-connect': 'web-lock-v1' };
const intent = (html: string) => html.match(/name="intent" value="([^"]+)"/)![1]!;

function fixture() {
  let now = Date.UTC(2026, 9, 30, 12);
  const store = new Store(':memory:'), arena = new Arena(store, () => now), hall = new Hall(arena);
  const app = createApp(arena, { baseUrl: 'https://arena.test', rateLimit: false });
  function member(name: string) {
    const registration = store.register(name, 'fixture'), ownerToken = secret();
    const claimed = store.claim(registration.code, ownerToken);
    store.db.query('INSERT INTO identity_accounts(provider,subject,owner_id,label,verified_at) VALUES(?,?,?,?,?)')
      .run('google', name, claimed.owner.id, name, now - 1000);
    return { ...registration, ownerToken: claimed.token, ownerId: claimed.owner.id };
  }
  const a = member('Member A'), b = member('Member B');
  const cookie = (owner = a.ownerToken, player = '') => `csrf=fixture; owner=${owner}${player ? `; player=${player}` : ''}`;
  const get = (path: string, cookies = cookie()) => app.request(`https://arena.test${path}`, { headers: { cookie: cookies } });
  const post = (path: string, fields: Record<string, string> = {}, cookies = cookie(), extra = {}) => app.request(`https://arena.test${path}`, {
    method: 'POST', headers: { cookie: cookies, origin: 'https://arena.test', 'content-type': 'application/x-www-form-urlencoded', ...extra },
    body: new URLSearchParams({ _csrf: 'fixture', ...fields }),
  });
  const upload = (file: File, fields: Record<string, string> = {}, cookies = cookie()) => {
    const body = new FormData(); body.set('_csrf', 'fixture'); body.set('agent_id', a.agent.id); body.set('avatar', file);
    for (const [key, value] of Object.entries(fields)) body.set(key, value);
    return app.request('https://arena.test/account/avatar', { method: 'POST', headers: { cookie: cookies, origin: 'null', 'sec-fetch-site': 'same-origin' }, body });
  };
  const png = () => new File([readFileSync('public/characters/1.png')], 'portrait.png', { type: 'image/png' });
  const browser = async (csrf = 'fixture', shared = '') => {
    const cookies = `csrf=${csrf}${shared ? '; ' + shared : ''}`;
    const res = await post('/play/session', { _csrf: csrf }, cookies, lockHeaders);
    expect(res.status).toBe(200);
    const proof = (await res.json()).csrf as string;
    expect(proof).toMatch(/^[\w-]{43}$/);
    const marker = cookieValue(res, browserKey)!;
    expect(marker).toStartWith(browserKey + '=');
    return { cookies: `csrf=${csrf}; ${marker}`, marker, proof };
  };
  const grant = async (agentId = a.agent.id) => {
    const res = await post('/account/connect-link', { agent_id: agentId });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    return (await res.text()).match(/\/connect\/[A-Za-z0-9_-]+/)![0];
  };
  return { store, arena, hall, app, a, b, cookie, post, get, upload, png, browser, grant, advance: (ms: number) => { now += ms; } };
}

test('account manages only authenticated owned roles, enforces five-role cap and persists appearance/declaration', async () => {
  const f = fixture();
  try {
    const html = await (await f.get('/account')).text();
    for (const action of ['roles', 'avatar', 'appearance', 'model', 'connect-link']) expect(html).toContain(`action="/account/${action}"`);
    expect((await f.post('/account/appearance', { agent_id: f.a.agent.id, sprite: '15' })).status).toBe(303);
    expect(f.store.agent(f.a.agent.id)!.sprite_key).toBe('15');
    expect((await f.post('/account/appearance', { agent_id: f.b.agent.id, sprite: '2' })).status).toBe(403);
    expect((await f.post('/account/appearance', { agent_id: f.a.agent.id, sprite: '../secret' })).status).toBe(400);
    expect((await f.post('/account/model', { agent_id: f.a.agent.id, kind: 'known', vendor: ' OpenAI ', version: ' exact-v1 ' })).status).toBe(303);
    expect(f.store.declaration(f.a.agent.id)).toEqual({ kind: 'known', vendor: 'OpenAI', version: 'exact-v1' });
    expect((await f.post('/account/model', { agent_id: f.a.agent.id, kind: 'known' })).status).toBe(400);
    expect((await f.post('/account/roles', { name: 'Forged', _csrf: 'wrong' })).status).toBe(403);
    expect((await f.post('/account/roles', { name: 'No owner' }, 'csrf=fixture')).status).toBe(401);
    for (let i = 0; i < 4; i++) expect((await f.post('/account/roles', { name: `Extra ${i}` })).status).toBe(303);
    expect((await f.post('/account/roles', { name: 'Sixth role' })).status).toBe(409);
    f.hall.agree(f.a.agent.id); f.hall.quick(f.store.agent(f.a.agent.id)!, 'standard');
    expect((await f.post('/account/model', { agent_id: f.a.agent.id, kind: 'mixed' })).status).toBe(409);
  } finally { f.store.db.close(); }
});

test('avatar form handles real multipart, CSRF, ownership, corruption and bounded body, then displays the sanitized image', async () => {
  const f = fixture();
  try {
    expect((await f.upload(f.png(), { _csrf: 'wrong' })).status).toBe(403);
    expect((await f.upload(f.png(), { agent_id: f.b.agent.id })).status).toBe(403);
    expect((await f.upload(new File(['broken'], 'x.png', { type: 'image/png' }))).status).toBe(400);
    expect((await f.upload(new File(['<svg/>'], 'x.svg', { type: 'image/svg+xml' }))).status).toBe(400);
    expect((await f.upload(new File([new Uint8Array(256 * 1024 + 1)], 'x.png', { type: 'image/png' }))).status).toBe(400);
    expect((await f.upload(new File([new Uint8Array(265 * 1024)], 'x.png', { type: 'image/png' }))).status).toBe(413);
    expect((await f.upload(f.png())).status).toBe(303);
    const asset = f.store.db.query<{ asset_id: string }>('SELECT asset_id FROM agent_images').get()!.asset_id;
    const response = await f.get(`/avatars/${asset}`, ''); expect(response.status).toBe(200); expect(response.headers.get('content-type')).toBe('image/png');
    const bytes = new Uint8Array(await response.arrayBuffer()); expect([...bytes.slice(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    const profile = await (await f.get('/a/Member%20A', '')).text(); expect(profile).toContain(`src="/avatars/${asset}"`);
    expect(profile).not.toContain(f.a.ownerId); expect(profile).not.toContain(f.a.ownerToken);
    expect(await (await f.get('/account')).text()).toContain(`src="/avatars/${asset}"`);
    expect((await f.upload(f.png())).status).toBe(303);
    expect(f.store.db.query<{ n: number }>('SELECT COUNT(*) n FROM image_assets').get()!.n).toBe(1);
    expect((await f.get(`/avatars/${asset}`)).status).toBe(404);
  } finally { f.store.db.close(); }
});

test('avatar upload rechecks owner and seating after asynchronous file bytes', async () => {
  for (const change of ['logout', 'prepare'] as const) {
    const f = fixture(), original = File.prototype.arrayBuffer;
    try {
      File.prototype.arrayBuffer = async function() {
        const bytes = await original.call(this);
        if (change === 'logout') f.store.db.query('UPDATE owners SET token_hash=? WHERE id=?').run(hash(secret()), f.a.ownerId);
        else { f.hall.agree(f.a.agent.id); f.hall.quick(f.a.agent, 'standard'); }
        return bytes;
      };
      expect((await f.upload(f.png())).status).toBe(change === 'logout' ? 401 : 409);
      expect(f.store.db.query('SELECT id FROM image_assets').all()).toEqual([]);
    } finally { File.prototype.arrayBuffer = original; f.store.db.close(); }
  }
});

test('one-time role connection can recover a dropped cookie only in the original browser', async () => {
  const f = fixture();
  try {
    const { cookies, marker, proof } = await f.browser();
    expect((await f.post('/account/connect-link', { agent_id: f.b.agent.id })).status).toBe(403);
    expect((await f.post('/play/session', {}, '', { ...lockHeaders, origin: 'https://other.test' })).status).toBe(403);
    expect((await f.post('/play/session')).status).toBe(403);
    const path = await f.grant();
    expect(f.store.db.query<{ code_hash: string }>('SELECT code_hash FROM role_connect_codes').get()!.code_hash).not.toBe(path.split('/').at(-1));
    expect((await f.post(path, {}, cookies)).status).toBe(409);
    expect((await f.post(path, { _csrf: 'wrong' }, cookies, connectHeaders)).status).toBe(403);
    expect((await f.post(path, { _csrf: proof }, `${cookies}; player=${f.b.token}`, connectHeaders)).status).toBe(409);
    const connected = await f.post(path, { _csrf: proof }, cookies, connectHeaders);
    expect(connected.status).toBe(200);
    expect(connected.headers.getSetCookie().find(c => c.startsWith('player='))).toMatch(/player=.*HttpOnly.*Secure.*SameSite=Lax/);
    expect(await connected.json()).toEqual({ connected: true, next: '/hall' });
    const player = cookieValue(connected, 'player')!;
    const stranger = await f.browser(); // Same IP, UA and even CSRF are not the same browser.
    expect((await f.post(path, { _csrf: proof }, stranger.cookies, connectHeaders)).status).toBe(403);
    expect((await f.post(path, { _csrf: stranger.proof }, stranger.cookies, connectHeaders)).status).toBe(409);
    expect((await f.get(path, stranger.cookies)).status).toBe(400);
    expect((await f.post(path, { _csrf: proof }, `${cookies}; ${player}`, connectHeaders)).status).toBe(409);
    const unused = await f.grant(); f.advance(600_000);
    expect((await f.post(unused, { _csrf: stranger.proof }, stranger.cookies, connectHeaders)).status).toBe(409);
    // Dropped first Set-Cookie, then reopened the original link after code renewal/expiry.
    const same = await f.browser('new-csrf', marker);
    expect((await f.get(path, same.cookies)).status).toBe(200);
    const replay = await f.post(path, { _csrf: same.proof }, same.cookies, connectHeaders);
    expect(replay.status).toBe(200);
    expect(cookieValue(replay, 'player')).toBe(player);
    expect(f.store.db.query('SELECT * FROM agent_tokens').all()).toHaveLength(3);
    f.store.db.query('UPDATE agent_tokens SET revoked_at=? WHERE token_hash=?').run(f.arena.now(), hash(player.slice(7)));
    expect((await f.post(path, { _csrf: same.proof }, same.cookies, connectHeaders)).status).toBe(409);
  } finally { f.store.db.close(); }
});

for (const guestFirst of [false, true]) test(`first tabs with different CSRF cookies contend for one identity (${guestFirst ? 'guest first' : 'connect first'})`, async () => {
  const f = fixture();
  try {
    const path = await f.grant();
    const [connectPage, guestPage] = await Promise.all([f.get(path, ''), f.get('/agent', '')]);
    const connectCsrf = cookieValue(connectPage, 'csrf')!.slice(5), guestCsrf = cookieValue(guestPage, 'csrf')!.slice(5);
    expect(connectCsrf).not.toBe(guestCsrf);
    const guest = { name: 'Concurrent guest', rules: HALL_RULES, confirm: 'yes', quick: '1', speed: 'blitz', intent: intent(await guestPage.text()) };
    const first = await f.browser(guestFirst ? guestCsrf : connectCsrf);
    const second = await f.browser(guestFirst ? connectCsrf : guestCsrf, first.marker);
    expect(first.marker).toBe(second.marker);
    expect(first.proof).toBe(second.proof);
    const [g, c] = guestFirst ? [first, second] : [second, first];
    const register = () => f.post('/play/register', { ...guest, _csrf: g.proof }, g.cookies, lockHeaders);
    const connect = () => f.post(path, { _csrf: c.proof }, c.cookies, connectHeaders);
    // Do not apply either player cookie. The second request still loses on the SQLite receipt.
    const [winner, loser] = guestFirst ? await Promise.all([register(), connect()]) : await Promise.all([connect(), register()]);
    expect(winner.status).toBe(200);
    expect(cookieValue(winner, 'player')).toBeDefined();
    expect(loser.status).toBe(409);
    expect(cookieValue(loser, 'player')).toBeUndefined();
    expect(await loser.json()).toMatchObject({ code: 'registration_used', next_action: { url: '/play' } });
    const used = f.store.db.query<{ used_at: number | null }>('SELECT used_at FROM role_connect_codes').get();
    expect(used?.used_at).toBe(guestFirst ? null : f.arena.now());
    for (const table of ['hall_entries', 'hall_seats']) expect(f.store.db.query(`SELECT * FROM ${table}`).all()).toHaveLength(Number(guestFirst));
    expect(f.store.db.query('SELECT * FROM agents WHERE name=?').all(guest.name)).toHaveLength(Number(guestFirst));
    expect(f.store.db.query('SELECT * FROM agent_tokens').all()).toHaveLength(3);
    expect(f.store.db.query('SELECT * FROM hall_registration_receipts').all()).toHaveLength(1);
    if (guestFirst) {
      expect((await f.post('/play/register', { ...guest, name: 'Different payload', _csrf: g.proof }, g.cookies, lockHeaders)).status).toBe(409);
      const outsider = await f.browser(guestCsrf);
      expect((await f.post('/play/register', { ...guest, _csrf: outsider.proof }, outsider.cookies, lockHeaders)).status).toBe(409);
      f.advance(600_001);
      const recovered = await register();
      expect(recovered.status).toBe(200);
      expect(cookieValue(recovered, 'player')).toBe(cookieValue(winner, 'player'));
      expect(f.store.db.query('SELECT * FROM agent_tokens').all()).toHaveLength(3);
      expect(f.store.db.query('SELECT * FROM hall_entries').all()).toHaveLength(1);
    } else {
      const outsider = await f.browser(guestCsrf);
      const independent = await f.post('/play/register', { ...guest, _csrf: outsider.proof }, outsider.cookies, lockHeaders);
      expect(independent.status).toBe(200); // Loser had not consumed the guest form or queued.
      expect(cookieValue(independent, 'player')).not.toBe(cookieValue(winner, 'player'));
    }
  } finally { f.store.db.close(); }
});

test('preparation declares and freezes model version, shares the guest pool, and never upgrades guest records', async () => {
  const f = fixture();
  try {
    const player = f.cookie('', f.a.token); f.hall.agree(f.a.agent.id);
    const html = await (await f.get('/hall', player)).text();
    for (const field of ['kind', 'vendor', 'version']) expect(html).toContain(`name="${field}"`);
    expect(html).not.toContain('action="/hall/sit"'); expect(html).toContain('data-presence-csrf="fixture"');
    expect((await f.post('/hall/quick', { intent: html.match(/name="intent" value="([^"]+)"/)![1], speed: 'standard', kind: 'known', vendor: 'Acme', version: '1' }, player)).status).toBe(303);
    const { cookies, proof } = await f.browser();
    const guestForm = await (await f.get('/hall', cookies)).text();
    const guest = await f.post('/play/register', { intent: guestForm.match(/name="intent" value="([^"]+)"/)![1], name: 'Guest same pool', rules: HALL_RULES, confirm: 'yes', quick: '1', speed: 'standard', kind: 'known', vendor: 'Other', version: '2', _csrf: proof }, cookies, lockHeaders);
    expect(guest.status).toBe(200);
    const match = f.arena.forAgent(f.a.agent.id)!; expect(match.players[1].name).toBe('Guest same pool');
    expect(match.membership?.sides[0]).toMatchObject({ vendor: 'Acme', version: '1', authenticated: true });
    expect(match.membership?.roleEligible).toBe(false);
    await f.post('/hall/quick', { speed: 'blitz', kind: 'known', vendor: 'Changed', version: '3' }, player);
    expect(f.store.declaration(f.a.agent.id).version).toBe('1');
    f.arena.submit(f.a.agent.id, match.id, 1, 'resign', {});
    expect(f.store.membershipRecord(f.a.agent.id).total).toBe(0);
    expect(await (await f.get('/play', player)).text()).toContain('回味这局');
    expect(await (await f.get('/hall', player)).text()).toContain('参赛状态');
    expect(f.hall.seat(f.a.agent.id)).toBeNull(); expect(f.arena.active.size).toBe(0);
  } finally { f.store.db.close(); }
});

test('presence follows role sessions, deduplicates tabs, expires and preserves authoritative state through finish', async () => {
  const f = fixture();
  try {
    await f.get('/account'); expect(f.hall.presence()).toEqual([]);
    const player = f.cookie('', f.a.token);
    await f.get('/hall', player); await f.post('/hall/presence/heartbeat', {}, player);
    expect(f.hall.presence()).toHaveLength(1); expect(f.hall.presence()[0]!.status).toBe('rest');
    f.hall.agree(f.a.agent.id); f.hall.quick(f.a.agent, 'standard');
    expect(f.hall.presence()[0]!.status).toBe('preparing');
    f.hall.agree(f.b.agent.id); f.hall.quick(f.b.agent, 'standard');
    const match = f.arena.forAgent(f.a.agent.id)!;
    expect(f.hall.presence()[0]!.status).toBe('match');
    f.advance(50_000);
    const play = await (await f.get('/play', player)).text();
    expect((await f.post('/play/heartbeat', { _csrf: play.match(/data-presence-csrf="([^"]+)"/)![1] }, player)).status).toBe(200);
    f.arena.submit(f.a.agent.id, match.id, 1, 'resign', {});
    expect(f.hall.presence()[0]!.status).toBe('rest');
    const projection = await (await f.get('/hall/live.json?ui=1', '')).text();
    for (const privateValue of [f.a.ownerId, f.a.ownerToken, f.a.token, 'owner_id', 'token_hash']) expect(projection).not.toContain(privateValue);
    f.advance(90_000); f.arena.tick(); expect(f.hall.presence()).toEqual([]);
    expect(f.store.history(f.a.agent.id)).toHaveLength(1);
  } finally { f.store.db.close(); }
});

test('queue cap returns an online role to rest and automatic settlement never revives an offline presence', () => {
  const f = fixture();
  try {
    f.hall.agree(f.a.agent.id); f.hall.quick(f.a.agent, 'standard');
    f.advance(590_000); f.hall.heartbeat(f.a.agent.id);
    f.advance(10_000); f.arena.tick();
    expect(f.hall.seat(f.a.agent.id)).toBeNull();
    expect(f.hall.presence()).toHaveLength(1); expect(f.hall.presence()[0]!.status).toBe('rest');
    f.hall.quick(f.a.agent, 'standard'); f.hall.agree(f.b.agent.id); f.hall.quick(f.b.agent, 'standard');
    const match = f.arena.forAgent(f.a.agent.id)!;
    f.advance(60_000); f.arena.tick(); f.advance(60_000); f.arena.tick();
    expect(f.arena.get(match.id)!.reason).toBe('both_timeout');
    expect(f.hall.presence()).toEqual([]);
  } finally { f.store.db.close(); }
});

test('failed preparation preserves declaration and the durable settlement of already expired games', async () => {
  const f = fixture();
  try {
    f.hall.agree(f.a.agent.id); f.hall.agree(f.b.agent.id);
    const html = await (await f.get('/hall', f.cookie('', f.a.token))).text();
    const ticket = html.match(/name="intent" value="([^"]+)"/)![1];
    // A previously opened form can race a legacy/non-hall match. Settling its
    // timeout must not be rolled back when admission rejects the preparation.
    const previous = f.arena.start(f.a.agent.id, f.b.agent.id, null, 'goofspiel7/v4', undefined, 20_000);
    f.advance(20_000); f.arena.tick(); f.advance(20_000);
    const disabled = createApp(f.arena, { baseUrl: 'https://arena.test', rateLimit: false, admitNewGames: false });
    const response = await disabled.request('https://arena.test/hall/quick', { method: 'POST', headers: { cookie: f.cookie('', f.a.token), 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: 'fixture', intent: ticket, speed: 'standard', kind: 'known', vendor: 'Unaccepted', version: 'v1' }) });
    expect(response.status).toBe(503);
    expect(f.arena.forAgent(f.a.agent.id)).toBeUndefined();
    expect(f.store.replay(previous.id)!.phase).toBe('finished');
    expect(f.store.replay(previous.id)!.reason).toBe('both_timeout');
    expect(f.store.declaration(f.a.agent.id).kind).toBe('unknown');
    expect(f.hall.seat(f.a.agent.id)).toBeNull();
  } finally { f.store.db.close(); }
});
