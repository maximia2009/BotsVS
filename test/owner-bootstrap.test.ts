import { expect, test } from 'bun:test';
import { createApp } from '../src/app';
import { Arena, Store, hash } from '../src/store';

const BASE = 'https://arena.test';
function fixture() {
  const store = new Store(':memory:');
  const app = createApp(new Arena(store), { baseUrl: BASE, rateLimit: false, githubClientId: 'id', githubClientSecret: 'secret' });
  const agent = store.register('FirstBrowserAgent', 'test');
  const post = (path: string, cookie = 'csrf=initial', coordinated = false) => app.request(BASE + path, {
    method: 'POST', headers: { cookie, origin: BASE, 'content-type': 'application/x-www-form-urlencoded', ...(coordinated ? { 'x-owner-bootstrap': 'web-lock-v1' } : {}) }, body: '_csrf=initial',
  });
  return { store, app, agent, post };
}
const ownerCookies = (r: Response) => r.headers.getSetCookie().filter(value => value.startsWith('owner='));

test('first-visit claim and OAuth responses in either order never mint competing owner credentials', async () => {
  for (const reverse of [false, true]) {
    const { store, app, agent, post } = fixture();
    try {
      const account = await app.request(BASE + '/account');
      const preview = await app.request(BASE + `/claim/${agent.code}`);
      expect(ownerCookies(account)).toEqual([]); expect(ownerCookies(preview)).toEqual([]);
      expect(await account.text()).toContain('data-owner-bootstrap');
      expect(await preview.text()).not.toContain('确认认领这个 Agent');
      // Both requests were dispatched before receiving any initialization response.
      const start = app.request(BASE + '/auth/github', { headers: { cookie: 'csrf=initial' } });
      const claim = post(`/claim/${agent.code}`);
      const responses = reverse ? [await claim, await start] : [await start, await claim];
      let browserCredential: string | undefined;
      for (const response of responses) {
        expect(response.status).toBe(409);
        for (const cookie of ownerCookies(response)) browserCredential = cookie;
      }
      expect(browserCredential).toBeUndefined();
      expect(store.db.query('SELECT id FROM owners').all()).toHaveLength(0);
      expect(store.db.query('SELECT state_hash FROM identity_oauth_states').all()).toHaveLength(0);
      expect(store.agent(agent.agent.id)?.owner_id).toBeNull();
      expect(store.db.query<{ used_at: number | null }, [string]>('SELECT used_at FROM claim_codes WHERE code_hash=?').get(hash(agent.code))?.used_at).toBeNull();
    } finally { store.db.close(); }
  }
});

test('bootstrap requires CSRF and browser coordination; established claim/start/recheck never write owner cookies', async () => {
  const { store, app, agent, post } = fixture();
  try {
    expect((await post('/account/bootstrap')).status).toBe(409);
    expect((await post('/account/bootstrap', 'csrf=wrong', true)).status).toBe(403);
    expect(store.db.query('SELECT id FROM owners').all()).toHaveLength(0);
    const init = await post('/account/bootstrap', 'csrf=initial', true);
    expect(init.status).toBe(200); expect(ownerCookies(init)).toHaveLength(1);
    const credential = ownerCookies(init)[0]!.split(';')[0]!;
    const cookie = `${credential}; csrf=initial`;
    const id = store.owner(credential.slice(6))!.id;
    const session = await app.request(BASE + '/account/session', { headers: { cookie } });
    expect(await session.json()).toEqual({ initialized: true });
    const again = await post('/account/bootstrap', cookie, true);
    expect(ownerCookies(again)).toEqual([]); expect(store.db.query('SELECT id FROM owners').all()).toHaveLength(1);
    const start = await app.request(BASE + '/auth/github', { headers: { cookie } });
    expect(start.status).toBe(302); expect(ownerCookies(start)).toEqual([]);
    const claim = await post(`/claim/${agent.code}`, cookie);
    expect(claim.status).toBe(303); expect(ownerCookies(claim)).toEqual([]);
    expect(store.agent(agent.agent.id)?.owner_id).toBe(id);
    expect(store.db.query('SELECT state_hash FROM identity_oauth_states').all()).toHaveLength(0);
  } finally { store.db.close(); }
});

test('late logout/start/claim responses cannot erase a newly initialized owner credential', async () => {
  const { store, app, agent, post } = fixture();
  try {
    const init = await post('/account/bootstrap', 'csrf=initial', true);
    const oldCookie = ownerCookies(init)[0]!.split(';')[0]!;
    const start = await app.request(BASE + '/auth/github', { headers: { cookie: oldCookie } });
    const claim = await post(`/claim/${agent.code}`, `${oldCookie}; csrf=initial`);
    const logout = await post('/account/logout', `${oldCookie}; csrf=initial`);
    expect(store.owner(oldCookie.slice(6))).toBeNull();
    const fresh = await post('/account/bootstrap', `${oldCookie}; csrf=initial`, true);
    let browserCookie = ownerCookies(fresh)[0]!.split(';')[0]!;
    const freshId = store.owner(browserCookie.slice(6))!.id;
    for (const response of [claim, start, logout]) {
      expect(ownerCookies(response)).toEqual([]);
      for (const cookie of ownerCookies(response)) browserCookie = cookie.split(';')[0]!;
    }
    expect(store.owner(browserCookie.slice(6))?.id).toBe(freshId);
    const staleLogout = await post('/account/logout', `${oldCookie}; csrf=initial`);
    expect(ownerCookies(staleLogout)).toEqual([]);
    expect(store.owner(browserCookie.slice(6))?.id).toBe(freshId);
  } finally { store.db.close(); }
});
