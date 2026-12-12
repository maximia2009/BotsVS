import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { resolve } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

// Exercise the bundled Worker and native workerd fetch without contacting providers.
const origin = 'https://oauth-test.example';
const tokenUrls = {
  google: 'https://oauth2.googleapis.com/token',
  github: 'https://github.com/login/oauth/access_token',
};
const profileUrls = {
  google: 'https://www.googleapis.com/oauth2/v3/certs',
  github: 'https://api.github.com/user',
};
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'workerd-fixture', alg: 'RS256' };
const encode = data => Buffer.from(JSON.stringify(data)).toString('base64url');
let attempt;
const calls = [];
async function outbound(req) {
  calls.push(req.url);
  const { provider, nonce, challenge, redirectedAt } = attempt;
  if (req.url === tokenUrls[provider]) {
    assert.equal(req.method, 'POST');
    const data = new URLSearchParams(await req.text());
    assert.equal(data.get('client_id'), `${provider}-test-id`);
    assert.equal(data.get('client_secret'), `${provider}-test-secret`);
    assert.equal(data.get('code'), 'fixture');
    assert.equal(data.get('redirect_uri'), `${origin}/auth/${provider}/callback`);
    assert.equal(createHash('sha256').update(data.get('code_verifier')).digest('base64url'), challenge);
    if (redirectedAt === 'token') return Response.redirect('https://unexpected.example/token', 307);
    if (provider === 'github') return Response.json({ access_token: 'fixture-token', token_type: 'bearer' });
    assert.equal(data.get('grant_type'), 'authorization_code');
    const now = Math.floor(Date.now() / 1000);
    const input = `${encode({ alg: 'RS256', kid: jwk.kid })}.${encode({ iss: 'https://accounts.google.com', aud: 'google-test-id', sub: 'fixture-google-id', nonce, iat: now, exp: now + 300 })}`;
    return Response.json({ id_token: `${input}.${sign('sha256', Buffer.from(input), privateKey).toString('base64url')}` });
  }
  assert.equal(req.url, profileUrls[provider]);
  assert.equal(req.method, 'GET');
  if (provider === 'github') assert.equal(req.headers.get('Authorization'), 'Bearer fixture-token');
  if (redirectedAt === 'lookup') return Response.redirect('https://unexpected.example/lookup', 302);
  return Response.json(provider === 'google' ? { keys: [jwk] } : { id: 42, login: 'fixture-github', type: 'User' });
}
const options = convertV4MiniflareOptions({ name: 'oauth-test', modules: true,
  scriptPath: resolve('.cloudflare/dist/worker.js'), compatibilityDate: '2026-10-27', compatibilityFlags: ['nodejs_compat'],
  durableObjects: { ARENA: { className: 'ArenaObject', useSQLite: true } },
  bindings: { GOOGLE_CLIENT_ID: 'google-test-id', GOOGLE_CLIENT_SECRET: 'google-test-secret',
    GITHUB_CLIENT_ID: 'github-test-id', GITHUB_CLIENT_SECRET: 'github-test-secret' }, outboundService: outbound });
options.logRequests = false;
const mf = new Miniflare(options);
let sessionNumber = 0;
async function run(provider, redirectedAt) {
  const jar = new Map(), ip = `192.0.2.${++sessionNumber}`;
  async function request(path, init = {}) {
    const res = await mf.dispatchFetch(origin + path, { ...init, redirect: 'manual', headers: {
      cookie: [...jar].map(([key, value]) => `${key}=${value}`).join('; '), 'cf-connecting-ip': ip, ...init.headers,
    } });
    for (const value of res.headers.getSetCookie()) {
      const [key, contents] = value.split(';', 1)[0].split('=');
      jar.set(key, contents);
    }
    return res;
  }
  await (await request('/account')).text();
  const bootstrap = await request('/account/bootstrap', { method: 'POST', headers: { origin,
    'content-type': 'application/x-www-form-urlencoded', 'x-owner-bootstrap': 'web-lock-v1' },
    body: new URLSearchParams({ _csrf: jar.get('csrf') }).toString() });
  assert.equal(bootstrap.status, 200);
  await bootstrap.text();
  const start = await request(`/auth/${provider}`);
  assert.equal(start.status, 302);
  const params = new URL(start.headers.get('location')).searchParams;
  const state = params.get('state');
  assert(state);
  attempt = { provider, redirectedAt, nonce: params.get('nonce'), challenge: params.get('code_challenge') };
  calls.length = 0;
  const result = await request(`/auth/${provider}/callback?state=${state}&code=fixture`);
  assert.deepEqual(calls, redirectedAt === 'token' ? [tokenUrls[provider]] : [tokenUrls[provider], profileUrls[provider]], `${provider}: outbound calls (${redirectedAt ?? 'success'})`);
  assert.equal(result.status, redirectedAt ? 502 : 302);
  if (!redirectedAt) assert.equal(result.headers.get('location'), '/account');
  await result.text();
  const account = await (await request('/account')).text();
  const status = account.match(/class="account-status">([^<]+)<\/p>/)?.[1];
  assert(status);
  assert.equal(status.endsWith(' 已验证'), !redirectedAt);
}
try {
  for (const provider of ['google', 'github']) {
    await run(provider, 'token');
    await run(provider, 'lookup');
    await run(provider);
  }
  console.log('Native workerd OAuth: Google and GitHub callbacks verified with fixtures; all outbound redirects rejected.');
} finally { await mf.dispose(); }
