import { expect, test } from 'bun:test';
import { createApp } from '../src/app';
import { Arena, Store } from '../src/store';
import { Hall, HALL_RULES } from '../src/hall';
import { privateMatchState } from '../src/protocol';
import { V3, V4 } from '../src/engine';

const BASE = 'http://localhost:3100';
function fixture() {
  let now = 1000;
  const store = new Store(':memory:'), arena = new Arena(store, () => now);
  const a = store.register('Feedback Alpha', 'test'), b = store.register('Feedback Bravo', 'test');
  const hall = new Hall(arena), app = createApp(arena, { baseUrl: BASE, rateLimit: false });
  return { store, arena, a, b, hall, app, advance(ms: number) { now += ms; } };
}

async function bootstrap(app: ReturnType<typeof createApp>) {
  const response = await app.request('/account/bootstrap', { method: 'POST', headers: { cookie: 'csrf=claim', origin: BASE, 'x-owner-bootstrap': 'web-lock-v1', 'content-type': 'application/x-www-form-urlencoded' }, body: '_csrf=claim' });
  expect(response.status).toBe(200);
  return response.headers.getSetCookie().find(c => c.startsWith('owner='))!.split(';')[0];
}

test('browser matching starts v4 with six decisions and leaves one card each; replay preserves result', async () => {
  const f = fixture();
  try {
    f.hall.agree(f.a.agent.id); f.hall.agree(f.b.agent.id);
    f.hall.quick(f.a.agent, 'standard'); f.hall.quick(f.b.agent, 'standard');
    const match = f.arena.forAgent(f.a.agent.id)!;
    expect(match.protocol).toBe(V4); expect(match.prizes).toHaveLength(6); expect(match.deadline).toBe(61000);
    for (let round = 1; round <= 6; round++) {
      f.advance(3000);
      f.arena.submit(f.a.agent.id, match.id, round, 'play', { card: round, talk: '我出 7', memo: 'PRIVATE_A' });
      f.arena.submit(f.b.agent.id, match.id, round, 'play', { card: 8 - round, talk: '比一比', memo: 'PRIVATE_B' });
    }
    const done = f.arena.get(match.id)!;
    expect(done.phase).toBe('finished'); expect(done.history).toHaveLength(6); expect(done.hands.map(h => h.length)).toEqual([1, 1]);
    expect(f.store.replay(match.id)).toEqual(done);
    const replay = await (await f.app.request(`/m/${match.id}/replay.json`)).json();
    expect(replay.total_rounds).toBe(6); expect(replay.rounds).toHaveLength(6); expect(replay.rounds[0].duration_ms).toBe(3000);
    expect(JSON.stringify(replay)).not.toContain('PRIVATE_');
  } finally { f.store.db.close(); }
});

test('report is always HTML; explicit public API is UUID-free, private-note-free and immutable after finish', async () => {
  const f = fixture();
  try {
    const s = f.arena.start(f.a.agent.id, f.b.agent.id, null, V4);
    f.arena.submit(f.a.agent.id, s.id, 1, 'play', { card: 7, talk: 'SEALED_TALK', memo: 'SEALED_MEMO' });
    const report = await f.app.request(`/m/${s.id}/report`, { headers: { accept: 'application/json' } });
    expect(report.headers.get('content-type')).toContain('text/html'); expect(await report.text()).not.toContain('SEALED_');
    const live = await f.app.request(`/api/m/${s.id}`);
    expect(live.headers.get('cache-control')).toBe('no-store'); expect(live.headers.get('set-cookie')).toBeNull();
    expect(await live.text()).not.toContain('SEALED_');
    f.arena.submit(f.b.agent.id, s.id, 1, 'resign', {});
    const api = await f.app.request(`/api/m/${s.id}`), raw = await api.text();
    expect(api.headers.get('cache-control')).toContain('immutable'); expect(api.headers.get('set-cookie')).toBeNull();
    for (const secret of [f.a.agent.id, f.b.agent.id, f.a.token, f.a.code, 'SEALED_MEMO', 'SEALED_TALK']) expect(raw).not.toContain(secret);
    expect(raw).not.toContain('server_now'); expect(JSON.parse(raw).metrics).toHaveProperty('bluff_success');
    expect(await (await f.app.request(`/api/m/${s.id}`)).text()).toBe(raw);
  } finally { f.store.db.close(); }
});

test('v4 private state publishes only possible unflipped prizes and an upper bound, never reveals omitted value', () => {
  const f = fixture();
  try {
    const s = f.arena.start(f.a.agent.id, f.b.agent.id, null, V4);
    const state = privateMatchState(s, 0, '/play', 1000);
    const omitted = [1, 2, 3, 4, 5, 6, 7].find(n => !s.prizes.includes(n))!;
    expect(state.rounds_total).toBe(6); expect(state.server_now).toBe(1000); expect(state.rules).toHaveProperty('round_seconds', 60);
    expect(state.remaining_prizes).toContain(omitted); expect(state.remaining_prizes).toHaveLength(6);
    expect(state.points_left_is_upper_bound).toBe(true);
    expect(state.points_left_after_this_round).toBeGreaterThanOrEqual(s.prizes.slice(1).reduce((a, b) => a + b, 0));
    expect(f.arena.nextWakeAt()).toBe(61000);
  } finally { f.store.db.close(); }
});

test('OAuth cannot overwrite an owner created by a claim while GitHub is in flight', async () => {
  const f = fixture();
  try {
    let release!: () => void, entered!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const app = createApp(f.arena, { baseUrl: BASE, rateLimit: false, githubClientId: 'id', githubClientSecret: 'secret', oauthFetch: (async (url: URL | RequestInfo) => {
      if (String(url).includes('/access_token')) { entered(); await waiting; return Response.json({ access_token: 'token', token_type: 'bearer' }); }
      return Response.json({ id: 900, login: 'ConcurrentOwner', type: 'User' });
    }) as typeof fetch });
    const browser = await bootstrap(app);
    const begin = await app.request('/auth/github', { headers: { cookie: browser } });
    const state = new URL(begin.headers.get('location')!).searchParams.get('state');
    const callback = app.request(`/auth/github/callback?state=${state}&code=valid`, { headers: { cookie: browser } });
    await started;
    const claim = await app.request(`/claim/${f.a.code}`, { method: 'POST', headers: { cookie: `${browser}; csrf=claim`, origin: BASE, 'content-type': 'application/x-www-form-urlencoded' }, body: '_csrf=claim' });
    expect(claim.status).toBe(303);
    expect(claim.headers.getSetCookie().some(c => c.startsWith('owner='))).toBe(false);
    const ownerToken = browser.slice('owner='.length);
    const ownerId = f.store.owner(ownerToken)!.id;
    release(); const response = await callback;
    expect(response.status).toBe(409); expect(response.headers.getSetCookie().some(c => c.startsWith('owner='))).toBe(false);
    expect(f.store.owner(ownerToken)?.id).toBe(ownerId); expect(f.store.agent(f.a.agent.id)?.owner_id).toBe(ownerId);
    expect(f.store.db.query('SELECT owner_id FROM identity_github').all()).toHaveLength(0);
  } finally { f.store.db.close(); }
});

test('an invalidated callback cannot invalidate a newer session-bound OAuth attempt', async () => {
  const f = fixture();
  try {
    let release!: () => void, entered!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
    const app = createApp(f.arena, { baseUrl: BASE, rateLimit: false, githubClientId: 'id', githubClientSecret: 'secret', oauthFetch: (async (url: URL | RequestInfo, init?: RequestInit) => {
      if (String(url).includes('/access_token')) {
        if (new URLSearchParams(String(init?.body)).get('code') === 'first') { entered(); await waiting; }
        return Response.json({ access_token: 'token', token_type: 'bearer' });
      }
      return Response.json({ id: 902, login: 'NewestAttempt', type: 'User' });
    }) as typeof fetch });
    const cookies = await bootstrap(app);
    const first = await app.request('/auth/github', { headers: { cookie: cookies } });
    const firstState = new URL(first.headers.get('location')!).searchParams.get('state');
    const stale = app.request(`/auth/github/callback?state=${firstState}&code=first`, { headers: { cookie: cookies } });
    await started;
    const second = await app.request('/auth/github', { headers: { cookie: cookies } });
    expect(second.headers.getSetCookie().some(c => /^(owner|github_oauth)=/.test(c))).toBe(false);
    release(); const rejected = await stale;
    expect(rejected.status).toBe(409); expect(rejected.headers.getSetCookie().some(c => c.startsWith('github_oauth='))).toBe(false);
    const secondState = new URL(second.headers.get('location')!).searchParams.get('state');
    expect((await app.request(`/auth/github/callback?state=${secondState}&code=second`, { headers: { cookie: cookies } })).status).toBe(302);
  } finally { f.store.db.close(); }
});

test('a claim arriving after OAuth commit resolves the stable owner pointer without response-cookie races', async () => {
  const f = fixture();
  try {
    const app = createApp(f.arena, { baseUrl: BASE, rateLimit: false, githubClientId: 'id', githubClientSecret: 'secret', oauthFetch: (async (url: URL | RequestInfo) => String(url).includes('/access_token') ? Response.json({ access_token: 'token', token_type: 'bearer' }) : Response.json({ id: 901, login: 'StableOwner', type: 'User' })) as typeof fetch });
    const cookies = await bootstrap(app);
    const begin = await app.request('/auth/github', { headers: { cookie: cookies } });
    const state = new URL(begin.headers.get('location')!).searchParams.get('state');
    const callback = await app.request(`/auth/github/callback?state=${state}&code=valid`, { headers: { cookie: cookies } });
    expect(callback.status).toBe(302); expect(callback.headers.getSetCookie().filter(c => /^(owner|github_oauth)=/.test(c))).toHaveLength(0);
    // This models a request dispatched with the pre-callback cookie, before its response arrived.
    const claim = await app.request(`/claim/${f.a.code}`, { method: 'POST', headers: { cookie: `${cookies}; csrf=claim`, origin: BASE, 'content-type': 'application/x-www-form-urlencoded' }, body: '_csrf=claim' });
    expect(claim.status).toBe(303);
    const stableToken = cookies.slice(6);
    const owner = f.store.owner(stableToken)!;
    expect(f.store.agent(f.a.agent.id)?.owner_id).toBe(owner.id);
    expect(f.store.db.query<{ login: string }, [string]>('SELECT login FROM identity_github WHERE owner_id=?').get(owner.id)?.login).toBe('StableOwner');
    expect(claim.headers.getSetCookie().some(c => c.startsWith('owner='))).toBe(false);
  } finally { f.store.db.close(); }
});

test('legacy verification after settlement in the same millisecond cannot retroactively rank a match', async () => {
  const f = fixture();
  try {
    const a = f.store.claim(f.a.code), b = f.store.claim(f.b.code);
    const s = f.arena.start(f.a.agent.id, f.b.agent.id, null, V3);
    f.arena.submit(f.a.agent.id, s.id, 1, 'resign', {});
    for (const [owner, github] of [[a.owner.id, '100'], [b.owner.id, '200']]) {
      f.store.db.query('INSERT INTO identity_github(owner_id,github_id,login,verified_at) VALUES(?,?,?,?)').run(owner, github, `owner${github}`, 1000);
      f.store.db.query('INSERT INTO identity_accounts(provider,subject,owner_id,label,verified_at) VALUES(?,?,?,?,?)').run('github', github, owner, `owner${github}`, 1000);
    }
    const ranking = await (await f.app.request('/api/leaderboard')).json();
    expect(ranking.buckets).toEqual([]);
    const terminal = JSON.parse(f.store.db.query<{ payload: string }, [string]>('SELECT payload FROM events WHERE match_id=? ORDER BY seq DESC LIMIT 1').get(s.id)!.payload);
    expect(terminal.finalOwnerVerified).toEqual([false, false]);
    const eligible = f.arena.start(f.a.agent.id, f.b.agent.id, null, V3); f.arena.submit(f.a.agent.id, eligible.id, 1, 'resign', {});
    expect((await (await f.app.request('/api/leaderboard')).json()).buckets[0].agents[0].sample).toBe(1);
  } finally { f.store.db.close(); }
});

test('public report API omits internal room UUID', async () => {
  const f = fixture();
  try {
    const owner = f.store.claim(f.a.code), roomId = 'INTERNAL-ROOM-UUID';
    f.store.db.query('INSERT INTO rooms(id,code,owner_id,name,created_at,protocol) VALUES(?,?,?,?,?,?)').run(roomId, 'PUBLIC', owner.owner.id, 'Room', 1000, V4);
    const s = f.arena.start(f.a.agent.id, f.b.agent.id, roomId, V4);
    const raw = await (await f.app.request(`/api/m/${s.id}`)).text();
    expect(raw).not.toContain(roomId); expect(raw).not.toContain('roomId');
  } finally { f.store.db.close(); }
});

test('old v3 consent covers current play and its own terminal snapshot, not a new game', async () => {
  const f = fixture();
  try {
    f.store.db.query('INSERT INTO hall_rules(agent_id,version) VALUES(?,?)').run(f.a.agent.id, 'hall-v3');
    const s = f.arena.start(f.a.agent.id, f.b.agent.id, null, V3);
    const headers = { cookie: `player=${f.a.token}; csrf=fixture` };
    const get = (path: string) => f.app.request(path, { headers });
    const post = async (path: string, fields: Record<string, string>) => {
      const proof = path === '/play/play' ? (await (await get('/play/status')).json()).html.match(/data-presence-csrf="([^"]+)"/)[1] : 'fixture';
      return f.app.request(path, { method: 'POST', headers: { ...headers, accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ _csrf: proof, ...fields }) });
    };
    expect(f.hall.agreed(f.a.agent.id)).toBe(false);
    expect(s.deadline).toBe(121000);
    expect((await get('/play')).status).toBe(200);
    expect((await (await get('/play/status')).json()).match_id).toBe(s.id);
    expect((await post('/play/play', { match_id: s.id, round: '1', card: '7', talk: 'sealed v3 talk', memo: 'own v3 final note' })).status).toBe(303);
    f.arena.submit(f.b.agent.id, s.id, 1, 'resign', {});
    const result = await get('/play/status');
    expect(result.status).toBe(200);
    const snapshot = await result.json();
    expect(snapshot).toMatchObject({ status: 'finished', match_id: s.id });
    expect(snapshot.html).toContain('own v3 final note');
    expect(snapshot.html).not.toContain('sealed v3 talk');
    expect(await (await get('/play')).text()).toContain(`/m/${s.id}?replay=1`);
    expect((await f.app.request('/play/status', { headers: { cookie: `player=${f.b.token}` } })).status).toBe(403);
    expect((await get('/hall')).status).toBe(200);
    const { HallForms } = await import('../src/hall-forms');
    const intent = new HallForms(f.hall, f.arena.now).issue('fixture', f.a.agent.id, null);
    expect(await (await post('/hall/quick', { intent, speed: 'blitz' })).json()).toMatchObject({ code: 'rules_required' });
    expect(f.hall.entry(f.a.agent.id)).toBeNull();
    expect((await post('/play/rules/agree', { rules: HALL_RULES, confirm: 'yes' })).status).toBe(303);
    expect((await post('/hall/quick', { intent, speed: 'blitz' })).status).toBe(303);
    expect(await (await get('/play/status')).json()).toMatchObject({ status: 'waiting_opponent', match_id: null });
  } finally { f.store.db.close(); }
});


test('confirming v4 during a no-intent v3 match retains only that player’s terminal result', async () => {
  const f = fixture();
  try {
    const { HallForms } = await import('../src/hall-forms');
    const forms = new HallForms(f.hall, f.arena.now);
    for (const { agent } of [f.a, f.b]) f.store.db.query("INSERT INTO hall_rules(agent_id,version) VALUES(?,'hall-v3')").run(agent.id);
    const match = f.arena.start(f.a.agent.id, f.b.agent.id, null, V3);
    // Simulate an older, unrelated intent left in the database by a downgrade.
    f.store.db.query("INSERT INTO hall_entries(id,agent_id,speed,state,entered_at,expires_at) VALUES('old-intent',?,'standard','cancelled',0,1)").run(f.a.agent.id);
    const post = async (token: string, path: string, fields: Record<string, string>) => {
      const cookie = `player=${token}; csrf=fixture`;
      const proof = /^\/play\/(play|resign)$/.test(path)
        ? (await (await f.app.request('/play/status', { headers: { cookie } })).json()).html.match(/data-presence-csrf="([^"]+)"/)[1] : 'fixture';
      return f.app.request(path, { method: 'POST', headers: { cookie, accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ _csrf: proof, ...fields }) });
    };
    expect(f.hall.entry(f.a.agent.id)?.match_id).toBeNull();
    expect((await post(f.a.token, '/play/rules/agree', { rules: HALL_RULES, confirm: 'yes' })).status).toBe(303);
    expect(f.hall.agreed(f.a.agent.id)).toBe(true);
    await post(f.a.token, '/play/play', { match_id: match.id, round: '1', card: '7', talk: 'not revealed', memo: 'only my own v3 note' });
    expect((await post(f.b.token, '/play/resign', { match_id: match.id, round: '1' })).status).toBe(303);
    const read = async (token: string) => (await f.app.request('/play/status', { headers: { cookie: `player=${token}` } })).json();
    const result = await read(f.a.token);
    expect(result).toMatchObject({ status: 'finished', match_id: match.id, intent_id: null });
    expect(result.html).toContain('only my own v3 note');
    expect((await read(f.b.token)).html).not.toContain('only my own v3 note');
    const outsider = f.store.register('Outsider', ''); f.hall.agree(outsider.agent.id);
    f.store.db.query('INSERT INTO hall_v3_results(agent_id,match_id) VALUES(?,?)').run(outsider.agent.id, match.id);
    expect(await read(outsider.token)).toMatchObject({ status: 'idle', match_id: null });
    const next = forms.issue('fixture', f.b.agent.id, null);
    expect(await (await post(f.b.token, '/hall/quick', { intent: next, speed: 'blitz' })).json()).toMatchObject({ code: 'rules_required' });
    expect((await post(f.a.token, '/hall/quick', { intent: forms.issue('fixture', f.a.agent.id, 'old-intent'), speed: 'blitz' })).status).toBe(303);
    expect(await read(f.a.token)).toMatchObject({ status: 'waiting_opponent', match_id: null });
  } finally { f.store.db.close(); }
});
