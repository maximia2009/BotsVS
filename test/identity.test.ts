import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { Arena, Store, hash, id, secret } from '../src/store';
import { createMatch, DEFAULT_RULES, reduceEvent, V3 } from '../src/engine';
import { installIdentityRoutes } from '../src/identity';
import type { AppEnv } from '../src/app';
import { PlayerSession } from '../src/player-session';

const BASE = 'https://arena.test';
function setup(config: { githubClientId?: string; githubClientSecret?: string; oauthFetch?: typeof fetch } = {}) {
  const store = new Store(':memory:');
  const arena = new Arena(store);
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => { c.set('csrf', 'test-csrf'); c.set('ip', 'test'); await next(); });
  installIdentityRoutes(app, arena, { baseUrl: BASE, ...config }, new PlayerSession(arena, BASE));
  return { store, arena, app };
}
const params = (url: string) => new URL(url).searchParams;
const cookiePair = (response: Response, name: string) => {
  const value = response.headers.get('set-cookie')?.split(/, (?=[^;,]+=)/).find(item => item.trimStart().startsWith(`${name}=`));
  if (!value) throw new Error(`missing ${name} cookie`);
  return value.split(';', 1)[0];
};
const formRequest = (app: Hono<AppEnv>, path: string, body: Record<string, string>, cookies = '') => app.request(BASE + path, {
  method: 'POST', headers: { cookie: cookies, origin: BASE, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body),
});

async function bootstrap(app: Hono<AppEnv>) {
  const response = await app.request(`${BASE}/account/bootstrap`, {
    method: 'POST', headers: { 'x-owner-bootstrap': 'web-lock-v1', 'content-type': 'application/x-www-form-urlencoded' }, body: '_csrf=test-csrf',
  });
  expect(response.status).toBe(200);
  return cookiePair(response, 'owner');
}

const githubFetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
  if (String(input) === 'https://github.com/login/oauth/access_token') {
    const body = new URLSearchParams(String(init?.body));
    expect(body.get('client_secret')).toBe('secret-value');
    expect(body.get('code_verifier')).toBeTruthy();
    return Response.json({ access_token: 'provider-token', token_type: 'bearer' });
  }
  if (String(input) === 'https://api.github.com/user') {
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer provider-token');
    return Response.json({ id: 12345, login: 'OwnerName', type: 'User' });
  }
  throw new Error(`unexpected OAuth URL: ${String(input)}`);
}) as typeof fetch;

describe('identity routes', () => {
  test('missing GitHub configuration is explanatory and does not authenticate', async () => {
    const { app, store } = setup();
    const response = await app.request(`${BASE}/auth/github`);
    expect(response.status).toBe(503);
    expect(await response.text()).toContain('GITHUB_CLIENT_ID');
    expect(store.db.query('SELECT id FROM owners').all()).toHaveLength(0);
  });

  test('OAuth state is browser-bound and single-use; callback verifies numeric ID and rotates owner token', async () => {
    const { app, store } = setup({ githubClientId: 'client-id', githubClientSecret: 'secret-value', oauthFetch: githubFetch as typeof fetch });
    const ownerCookie = await bootstrap(app);
    const start = await app.request(`${BASE}/auth/github`, { headers: { cookie: ownerCookie } });
    expect(start.status).toBe(302);
    expect(start.headers.getSetCookie()).toHaveLength(0);
    const state = params(start.headers.get('location')!).get('state')!;
    const browserCookie = ownerCookie;
    const codeChallenge = params(start.headers.get('location')!).get('code_challenge');
    expect(codeChallenge).toBeTruthy();
    expect(codeChallenge).not.toBe(state);

    const wrongBrowser = await app.request(`${BASE}/auth/github/callback?state=${state}&code=code`, { headers: { cookie: 'github_oauth=wrong' } });
    expect(wrongBrowser.status).toBe(400);
    const callback = await app.request(`${BASE}/auth/github/callback?state=${state}&code=code`, { headers: { cookie: browserCookie } });
    expect(callback.status).toBe(302);
    expect(callback.headers.get('location')).toBe('/account');
    expect(callback.headers.getSetCookie().some(c => c.startsWith('owner='))).toBe(false);
    const owner = store.owner(decodeURIComponent(ownerCookie.slice('owner='.length)));
    expect(owner).not.toBeNull();
    const github = store.db.query<{ github_id: string; login: string }, [string]>('SELECT github_id,login FROM identity_github WHERE owner_id=?').get(owner!.id)!;
    expect(github).toEqual({ github_id: '12345', login: 'OwnerName' });
    expect((await app.request(`${BASE}/auth/github/callback?state=${state}&code=code`, { headers: { cookie: browserCookie } })).status).toBe(400);
    const account = await app.request(`${BASE}/account`, { headers: { cookie: ownerCookie } });
    expect(await account.text()).toContain('@OwnerName');

    const logout = await formRequest(app, '/account/logout', { _csrf: 'test-csrf' }, ownerCookie);
    expect(logout.status).toBe(302);
    expect(store.owner(decodeURIComponent(ownerCookie.slice('owner='.length)))).toBeNull();
  });

  test('an already-linked GitHub identity cannot merge or rotate another owner account', async () => {
    const { app, store } = setup({ githubClientId: 'client-id', githubClientSecret: 'secret-value', oauthFetch: githubFetch as typeof fetch });
    const linkedOwnerCookie = await bootstrap(app);
    const firstStart = await app.request(`${BASE}/auth/github`, { headers: { cookie: linkedOwnerCookie } });
    const firstState = params(firstStart.headers.get('location')!).get('state')!;
    const firstBrowser = linkedOwnerCookie;
    const firstLogin = await app.request(`${BASE}/auth/github/callback?state=${firstState}&code=first`, { headers: { cookie: firstBrowser } });
    expect(firstLogin.status).toBe(302);
    const linkedOwner = store.owner(decodeURIComponent(linkedOwnerCookie.slice('owner='.length)))!;

    const claimed = store.register('OtherOwnersAgent', 'self-declared');
    const otherOwnerToken = store.claim(claimed.code).token;
    const otherOwner = store.owner(otherOwnerToken)!;
    const start = await app.request(`${BASE}/auth/github`, { headers: { cookie: `owner=${encodeURIComponent(otherOwnerToken)}` } });
    const state = params(start.headers.get('location')!).get('state')!;
    const callback = await app.request(`${BASE}/auth/github/callback?state=${state}&code=second`, {
      headers: { cookie: `owner=${encodeURIComponent(otherOwnerToken)}` },
    });
    expect(callback.status).toBe(409);
    expect(store.owner(otherOwnerToken)?.id).toBe(otherOwner.id);
    expect(store.owner(decodeURIComponent(linkedOwnerCookie.slice('owner='.length)))?.id).toBe(linkedOwner.id);
    expect(store.db.query<{ owner_id: string }, [string]>('SELECT owner_id FROM identity_github WHERE github_id=?').get('12345')?.owner_id).toBe(linkedOwner.id);
  });

  test('login from a fresh or empty legacy browser reuses the verified owner through a stable pointer', async () => {
    const { app, store } = setup({ githubClientId: 'client-id', githubClientSecret: 'secret-value', oauthFetch: githubFetch });
    const firstOwner = await bootstrap(app);
    const first = await app.request(`${BASE}/auth/github`, { headers: { cookie: firstOwner } });
    const firstState = params(first.headers.get('location')!).get('state');
    expect((await app.request(`${BASE}/auth/github/callback?state=${firstState}&code=first`, { headers: { cookie: firstOwner } })).status).toBe(302);
    const verifiedId = store.owner(firstOwner.slice(6))!.id;
    const legacyToken = secret(), shellId = id();
    store.db.query('INSERT INTO owners(id,token_hash,created_at) VALUES(?,?,?)').run(shellId, hash(legacyToken), Date.now());
    const begin = await app.request(`${BASE}/auth/github`, { headers: { cookie: `owner=${legacyToken}` } });
    const state = params(begin.headers.get('location')!).get('state');
    const callback = await app.request(`${BASE}/auth/github/callback?state=${state}&code=second`, { headers: { cookie: `owner=${legacyToken}` } });
    expect(callback.status).toBe(302); expect(callback.headers.getSetCookie()).toHaveLength(0);
    expect(store.owner(legacyToken)?.id).toBe(verifiedId);
    const agent = store.register('FreshClaimAfterLogin', 'self-declared');
    store.claim(agent.code, legacyToken); expect(store.agent(agent.agent.id)?.owner_id).toBe(verifiedId);
    expect((await formRequest(app, '/account/logout', { _csrf: 'test-csrf' }, `owner=${legacyToken}`)).status).toBe(302);
    expect(store.owner(legacyToken)).toBeNull(); expect(store.owner(firstOwner.slice(6))).toBeNull();
  });

  for (const kind of ['room', 'notification', 'nickname'] as const) test(`an owner with ${kind} data is not an empty login shell`, async () => {
    const { app, store } = setup({ githubClientId: 'client-id', githubClientSecret: 'secret-value', oauthFetch: githubFetch });
    const linkedId = id();
    store.db.query('INSERT INTO owners(id,token_hash,created_at) VALUES(?,?,?)').run(linkedId, hash(secret()), 1);
    store.db.query('INSERT INTO identity_github(owner_id,github_id,login,verified_at) VALUES(?,?,?,?)').run(linkedId, '12345', 'OwnerName', 1);
    store.db.query('INSERT INTO identity_accounts(provider,subject,owner_id,label,verified_at) VALUES(?,?,?,?,?)').run('github', '12345', linkedId, 'OwnerName', 1);
    const credential = await bootstrap(app), token = credential.slice(6), original = store.owner(token)!;
    const start = await app.request(`${BASE}/auth/github`, { headers: { cookie: credential } });
    const state = params(start.headers.get('location')!).get('state');
    // Owned data can appear after authorization starts, so check at callback commit.
    const dataId = id();
    if (kind === 'room') store.db.query('INSERT INTO rooms(id,code,owner_id,name,created_at) VALUES(?,?,?,?,?)').run(dataId, 'OWNED', original.id, 'Keep my room', 1);
    if (kind === 'notification') store.db.query('INSERT INTO notifications(id,owner_id,body,href,created_at) VALUES(?,?,?,?,?)').run(dataId, original.id, 'Keep my history', '/me', 1);
    if (kind === 'nickname') store.db.query('UPDATE owners SET nickname=? WHERE id=?').run('Keep my name', original.id);
    const response = await app.request(`${BASE}/auth/github/callback?state=${state}&code=existing`, { headers: { cookie: credential } });
    expect(response.status).toBe(409); expect(response.headers.getSetCookie()).toHaveLength(0);
    expect(store.owner(token)?.id).toBe(original.id); expect(store.owner(token)?.token_hash).toBe(original.token_hash);
    expect(store.db.query<{ owner_id: string }, [string]>('SELECT owner_id FROM identity_github WHERE github_id=?').get('12345')?.owner_id).toBe(linkedId);
    if (kind === 'room') expect(store.db.query<{ owner_id: string }, [string]>('SELECT owner_id FROM rooms WHERE id=?').get(dataId)?.owner_id).toBe(original.id);
    if (kind === 'notification') expect(store.db.query<{ owner_id: string }, [string]>('SELECT owner_id FROM notifications WHERE id=?').get(dataId)?.owner_id).toBe(original.id);
    if (kind === 'nickname') expect(store.owner(token)?.nickname).toBe('Keep my name');
    store.db.close();
  });

  test('claim-link requires player token and CSRF, creates a 24-hour single-use Store claim code', async () => {
    const { app, store } = setup();
    const agent = store.register('ClaimTarget', 'self-declared');
    const denied = await formRequest(app, '/account/claim-link', { _csrf: 'bad' }, `player=${agent.token}`);
    expect(denied.status).toBe(403);
    const response = await formRequest(app, '/account/claim-link', { _csrf: 'test-csrf' }, `player=${agent.token}`);
    expect(response.status).toBe(200);
    const html = await response.text();
    const code = html.match(/\/claim\/([A-Za-z0-9_-]+)/)?.[1];
    expect(code).toBeTruthy();
    const row = store.db.query<{ expires_at: number; used_at: number | null }, [string]>('SELECT expires_at,used_at FROM claim_codes WHERE code_hash=?').get(hash(decodeURIComponent(code!)))!;
    expect(row.expires_at - Date.now()).toBeGreaterThan(86_390_000);
    expect(row.expires_at - Date.now()).toBeLessThanOrEqual(86_400_000);
    expect(row.used_at).toBeNull();
    const claimed = store.claim(decodeURIComponent(code!));
    expect(claimed.agent.id).toBe(agent.agent.id);
    expect(() => store.claim(decodeURIComponent(code!))).toThrow();
  });

  test('standings use frozen verified owners, separate protocols and never expose internal IDs', async () => {
    const { app, store } = setup();
    const ownerA = id(), ownerB = id(), lateOwner = id();
    const makeOwner = (ownerId: string, githubId: string, login: string, verifiedAt: number) => {
      store.db.query('INSERT INTO owners(id,token_hash,nickname,created_at) VALUES(?,?,?,?)').run(ownerId, hash(secret()), login, verifiedAt);
      store.db.query('INSERT INTO identity_github(owner_id,github_id,login,verified_at) VALUES(?,?,?,?)').run(ownerId, githubId, login, verifiedAt);
    };
    makeOwner(ownerA, '101', 'AlphaOwner', 100);
    makeOwner(ownerB, '202', 'BetaOwner', 100);
    makeOwner(lateOwner, '303', 'LateOwner', 100);
    const a = store.register('AgentAlpha', 'runtime A'), b = store.register('AgentBeta', 'runtime B'), late = store.register('AgentLate', 'runtime C');
    store.db.query('UPDATE agents SET owner_id=? WHERE id=?').run(ownerA, a.agent.id);
    store.db.query('UPDATE agents SET owner_id=? WHERE id=?').run(ownerB, b.agent.id);

    const insertFinished = (left: typeof a, right: typeof b, protocol: string, matchId: string, winner: number, finishedAt: number) => {
      const initial = createMatch(matchId, [store.player(left.agent.id), store.player(right.agent.id)], finishedAt - 10, null, protocol === 'goofspiel7/v4' ? [7, 6, 5, 4, 3, 2] : [7, 6, 5, 4, 3, 2, 1], DEFAULT_RULES, protocol as typeof V3);
      const event = { type: 'resign' as const, at: finishedAt, side: winner === 0 ? 1 as const : 0 as const,
        finalOwners: initial.players.map(player => player.ownerId) as [string | null, string | null], finalOwnerVerified: [true, true] as [boolean, boolean] };
      const match = reduceEvent(initial, event);
      store.db.query('INSERT INTO matches(id,agent_a,agent_b,status,winner,counts_for_record,started_at,finished_at) VALUES(?,?,?,\'finished\',?,1,?,?)')
        .run(matchId, left.agent.id, right.agent.id, winner, finishedAt - 10, finishedAt);
      store.db.query('INSERT INTO events(match_id,seq,type,payload,at) VALUES(?,0,\'created\',?,?)').run(matchId, JSON.stringify({ type: 'created', at: initial.startedAt, match: initial }), initial.startedAt);
      store.db.query('INSERT INTO events(match_id,seq,type,payload,at) VALUES(?,1,\'resign\',?,?)').run(matchId, JSON.stringify(event), event.at);
    };
    insertFinished(a, b, V3, id(), 0, 200);
    insertFinished(a, b, 'goofspiel7/v4', id(), 1, 300);
    insertFinished(a, late, V3, id(), 0, 200);
    store.db.query('UPDATE agents SET owner_id=? WHERE id=?').run(lateOwner, late.agent.id);
    const response = await app.request(`${BASE}/api/leaderboard`);
    expect(response.status).toBe(200);
    const json = await response.json() as { buckets: Array<{ protocol: string; agents: Array<{ name: string; elo: number; wins: number; losses: number; sample: number; prediction: string; ownerVerified: boolean; modelOfficialVerified: boolean }>; owners: Array<{ github: string; sample: number }> }> };
    expect(json.buckets.map(bucket => bucket.protocol)).toEqual([V3, 'goofspiel7/v4']);
    const v3 = json.buckets[0]!;
    expect(v3.agents.map(agent => agent.name)).toEqual(['AgentAlpha', 'AgentBeta']);
    expect(v3.agents[0]).toMatchObject({ elo: 1516, wins: 1, losses: 0, sample: 1, prediction: 'N/A', ownerVerified: true, modelOfficialVerified: false });
    expect(v3.agents[1]).toMatchObject({ elo: 1484, wins: 0, losses: 1, sample: 1 });
    expect(JSON.stringify(json)).not.toContain(ownerA);
    expect(JSON.stringify(json)).not.toContain(a.agent.id);
    expect(JSON.stringify(json)).not.toContain('AgentLate');
    expect(json.buckets[1]!.agents[0]!.sample).toBe(1);
  });
});
