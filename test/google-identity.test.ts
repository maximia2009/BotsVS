import { expect, test } from 'bun:test';
import { createApp } from '../src/app';
import { Arena, Store, hash, id, secret } from '../src/store';

const origin = 'https://arena.test';
const keys = crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
async function fixture() {
  const key = await keys, jwk = { ...await crypto.subtle.exportKey('jwk', key.publicKey), kid: 'fixture-key', alg: 'RS256' };
  let nonce = '', changes: Record<string, unknown> = {}, corruptSignature = false;
  const calls: string[] = [];
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input); calls.push(url);
    if (url === 'https://oauth2.googleapis.com/token') {
      const body = new URLSearchParams(String(init?.body));
      expect(body.get('redirect_uri')).toBe(`${origin}/auth/google/callback`);
      expect(body.get('code_verifier')).toBeTruthy(); expect(body.get('grant_type')).toBe('authorization_code');
      const now = Math.floor(Date.now() / 1000);
      const content = `${encode({ alg: 'RS256', kid: 'fixture-key' })}.${encode({ iss: 'https://accounts.google.com', aud: 'google-client', sub: 'google-subject', nonce, iat: now, exp: now + 300, name: 'Google Fixture', ...changes })}`;
      const signature = new Uint8Array(await crypto.subtle.sign({ name: 'RSASSA-PKCS1-v1_5' }, key.privateKey, new TextEncoder().encode(content)));
      if (corruptSignature) signature[0] = signature[0]! ^ 1;
      return Response.json({ id_token: `${content}.${Buffer.from(signature).toString('base64url')}` });
    }
    if (url === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [jwk] });
    if (url === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'fixture-token', token_type: 'bearer' });
    if (url === 'https://api.github.com/user') return Response.json({ id: 1234, login: 'fixture-owner', type: 'User' });
    throw new Error('unexpected URL');
  }) as typeof fetch;
  const store = new Store(':memory:'), arena = new Arena(store);
  const app = createApp(arena, { baseUrl: origin, rateLimit: false, googleClientId: 'google-client', googleClientSecret: 'google-secret', githubClientId: 'github-client', githubClientSecret: 'github-secret', oauthFetch: fetcher });
  const headers = (owner: string) => ({ cookie: `csrf=fixture; ${owner}` });
  const bootstrap = async () => {
    const r = await app.request(`${origin}/account/bootstrap`, { method: 'POST', headers: { ...headers(''), 'content-type': 'application/x-www-form-urlencoded', 'x-owner-bootstrap': 'web-lock-v1' }, body: '_csrf=fixture' });
    expect(r.status).toBe(200); return r.headers.getSetCookie().find(c => c.startsWith('owner='))!.split(';')[0]!;
  };
  const start = async (owner: string, provider = 'google') => {
    const response = await app.request(`${origin}/auth/${provider}`, { headers: headers(owner) }); expect(response.status).toBe(302);
    const params = new URL(response.headers.get('location')!).searchParams;
    if (provider === 'google') { nonce = params.get('nonce')!; expect(nonce).toBeTruthy(); expect(params.get('scope')).toBe('openid'); }
    expect(params.get('code_challenge_method')).toBe('S256'); return params.get('state')!;
  };
  const callback = (owner: string, state: string, provider = 'google') => app.request(`${origin}/auth/${provider}/callback?state=${state}&code=fixture`, { headers: headers(owner) });
  return { store, arena, app, calls, bootstrap, start, callback, headers, alter: (values: Record<string, unknown>) => { changes = values; }, corrupt: () => { corruptSignature = true; } };
}

test('signed Google fixture creates a default role, links proven GitHub to the same owner and restores identity without owner-cookie overwrite', async () => {
  const f = await fixture();
  try {
    const browser = await f.bootstrap(); const state = await f.start(browser);
    const wrongProvider = await f.callback(browser, state, 'github'); expect(wrongProvider.status).toBe(400);
    const verified = await f.callback(browser, state); expect(verified.status).toBe(302); expect(verified.headers.getSetCookie()).toEqual([]);
    const owner = f.store.owner(browser.slice(6))!;
    expect(f.store.authenticatedOwner(owner.id)).toBe(true);
    expect(f.store.db.query('SELECT id FROM agents WHERE owner_id=?').all(owner.id)).toHaveLength(1);
    const account = await (await f.app.request(`${origin}/account`, { headers: f.headers(browser) })).text();
    expect(account).toContain('Google Google Fixture'); expect(account).toContain('action="/account/connect-link"');
    expect((await f.callback(browser, state)).status).toBe(400);
    const githubState = await f.start(browser, 'github'); expect((await f.callback(browser, githubState, 'github')).status).toBe(302);
    expect(f.store.db.query('SELECT provider FROM identity_accounts WHERE owner_id=?').all(owner.id)).toHaveLength(2);
    const anotherBrowser = await f.bootstrap(), returning = await f.start(anotherBrowser);
    expect((await f.callback(anotherBrowser, returning)).status).toBe(302);
    expect(f.store.owner(anotherBrowser.slice(6))!.id).toBe(owner.id);
    expect(f.store.db.query('SELECT id FROM agents WHERE owner_id=?').all(owner.id)).toHaveLength(1);
  } finally { f.store.db.close(); }
});

for (const [name, claims] of [
  ['issuer', { iss: 'https://evil.test' }], ['audience', { aud: 'another-client' }], ['authorized party', { azp: 'another-client' }],
  ['expired', { exp: 1 }], ['future issuance', { iat: Math.floor(Date.now() / 1000) + 300 }], ['nonce', { nonce: 'wrong' }], ['subject', { sub: '' }],
] as const) test(`Google rejects invalid ${name} without authenticating or making a role`, async () => {
  const f = await fixture();
  try {
    const browser = await f.bootstrap(), state = await f.start(browser); f.alter(claims);
    expect((await f.callback(browser, state)).status).toBe(502);
    expect(f.store.db.query('SELECT * FROM identity_accounts').all()).toEqual([]);
    expect(f.store.db.query('SELECT id FROM agents').all()).toEqual([]);
    expect((await f.callback(browser, state)).status).toBe(400);
  } finally { f.store.db.close(); }
});

test('Google signature and browser binding fail closed, and missing config never authenticates', async () => {
  const f = await fixture();
  try {
    const browser = await f.bootstrap(), other = await f.bootstrap(), state = await f.start(browser);
    expect((await f.callback(other, state)).status).toBe(400); expect(f.calls).toEqual([]);
    f.corrupt(); expect((await f.callback(browser, state)).status).toBe(502);
    const app = createApp(f.arena, { baseUrl: origin, rateLimit: false });
    const missing = await app.request(`${origin}/auth/google`); expect(missing.status).toBe(503); expect(await missing.text()).toContain('GOOGLE_CLIENT_ID');
    expect(f.store.db.query('SELECT * FROM identity_accounts').all()).toEqual([]);
  } finally { f.store.db.close(); }
});

test('provider subjects cannot merge owners by display name or email', async () => {
  const f = await fixture();
  try {
    const first = await f.bootstrap(), state = await f.start(first); await f.callback(first, state);
    const other = await f.bootstrap();
    const githubState = await f.start(other, 'github'); await f.callback(other, githubState, 'github');
    const original = f.store.owner(other.slice(6))!;
    const attempt = await f.start(other); expect((await f.callback(other, attempt)).status).toBe(409);
    expect(f.store.owner(other.slice(6))!.id).toBe(original.id);
    expect(f.store.db.query('SELECT provider FROM identity_accounts WHERE owner_id=?').all(original.id)).toHaveLength(1);
  } finally { f.store.db.close(); }
});

test('legacy GitHub rows migrate into provider identities without changing stable owner', () => {
  const store = new Store(':memory:');
  try {
    const ownerId = id(), token = secret();
    store.db.query('INSERT INTO owners(id,token_hash,created_at) VALUES(?,?,?)').run(ownerId, hash(token), 1);
    store.db.exec('CREATE TABLE identity_github(owner_id TEXT PRIMARY KEY,github_id TEXT UNIQUE NOT NULL,login TEXT NOT NULL,verified_at INTEGER NOT NULL)');
    store.db.query('INSERT INTO identity_github VALUES(?,?,?,?)').run(ownerId, '42', 'legacy', 1);
    createApp(new Arena(store), { baseUrl: origin, rateLimit: false });
    expect(store.authenticatedOwner(ownerId)).toBe(true);
    expect(store.db.query('SELECT provider,subject,owner_id FROM identity_accounts').get()).toEqual({ provider: 'github', subject: '42', owner_id: ownerId });
    expect(store.owner(token)!.id).toBe(ownerId);
  } finally { store.db.close(); }
});
