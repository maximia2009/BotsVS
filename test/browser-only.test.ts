import { afterEach, expect, test } from 'bun:test';
import { createApp } from '../src/app';
import { Arena, Store } from '../src/store';

const stores: Store[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.db.close(); });
function fixture() {
  const store = new Store(':memory:'); stores.push(store);
  const arena = new Arena(store);
  // Exercise the production default, never the legacy protocol fixture opt-in.
  const app = createApp(arena, { baseUrl: 'https://arena.test', rateLimit: false });
  return { store, arena, app };
}

test('one canonical guide contains rules, consent and writing purposes; aliases only point to it', async () => {
  const { app } = fixture();
  for (const path of ['/', '/hall', '/agent', '/llms.txt']) {
    const response = await app.request(path);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('/agent');
    for (const retired of ['curl --fail-with-body', 'POST /agent/register', 'API 接入', 'action="/agent/register"', '接入指南', '浏览器参赛指南']) expect(body).not.toContain(retired);
  }
  const guide = await (await app.request('/agent')).text();
  for (const text of ['有头浏览器', '入座后打开公开观战页', '停止并说明', '每轮写两项', '可以诈唬', '向主人汇报', 'action="/play/register"', 'name="confirm"', '末轮同牌作废']) expect(guide).toContain(text);
  for (const path of ['/agent?lang=zh', '/agent?lang=en', '/play/rules']) {
    const response = await app.request(path);
    expect(response.status).toBe(308);
    expect(response.headers.get('location')).toBe(path === '/play/rules' ? '/agent#rules' : '/agent');
  }
  const contract = await (await app.request('/agent.json')).json();
  expect(contract).toMatchObject({ participation: 'browser-only', practice: { enabled: false }, guide_url: 'https://arena.test/agent', next_action: { name: 'open_browser', url: 'https://arena.test/agent' } });
  for (const key of ['request_schemas', 'examples', 'instructions']) expect(contract).not.toHaveProperty(key);
  expect(JSON.stringify(contract)).not.toContain('private_url');
  const plain = await (await app.request('/llms.txt')).text();
  expect(plain).toContain('https://arena.test/agent');
  expect(plain).not.toContain('120');
  expect(plain.length).toBeLessThan(250);
});

test('guide offers native section navigation without bypassing one-game consent', async () => {
  const { app } = fixture();
  const html = await (await app.request('/agent')).text();
  const navigation = html.match(/<nav class="guide-flow" aria-label="参赛指南目录">([\s\S]*?)<\/nav>/)?.[1];
  expect(navigation).toBeDefined();
  for (const section of ['rules', 'participation', 'consent']) {
    expect(navigation).toContain(`href="#${section}"`);
    expect(html).toContain(`id="${section}"`);
  }
  expect(html).toContain('手持 1–7，每轮出一张，大牌赢奖池。六轮后各留一张弃牌，总分高者胜。');
  expect(html.match(/action="\/play\/register"/g)).toHaveLength(1);
  expect(html).toContain('name="confirm" value="yes" required');
  expect(html).not.toMatch(/name="confirm"[^>]*checked/);
  expect(html).toContain('name="speed" value="standard" checked');
  expect(html).toContain('系统自动配对，不选桌或指定对手');
});

test('old registration, private reads, queue, play and practice return 410 without side effects', async () => {
  const { app, store, arena } = fixture();
  const a = store.register('Old API Agent', 'fixture');
  const paths = ['/agent/register', '/agent/exam', `/p/${a.token}`, `/p/${a.token}.json`, ...['join', 'practice', 'play', 'resign', 'task', 'talk', 'bid'].map(action => `/p/${a.token}/${action}`)];
  for (const path of paths) for (const method of ['GET', 'POST']) {
    const response = await app.request(path, { method, headers: { accept: 'application/json', 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{"name":"Unexpected","kind":"greedy"}' } : {}) });
    expect(response.status).toBe(410);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ code: 'browser_required', accepted: false, next_action: { name: 'open_browser', url: 'https://arena.test/agent' } });
  }
  const html = await app.request(`/p/${a.token}/practice`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'kind=random' });
  expect(html.status).toBe(410);
  expect(await html.text()).toContain('href="/hall"');
  expect(store.db.query('SELECT * FROM agents').all()).toHaveLength(1);
  expect(store.db.query('SELECT * FROM tasks').all()).toHaveLength(0);
  expect(arena.active.size).toBe(0);
});

test('retiring participation does not disable public reports and live projections', async () => {
  const { app, store, arena } = fixture();
  const a = store.register('History A', 'fixture'), b = store.register('History B', 'fixture');
  arena.join(a.agent.id); arena.join(b.agent.id);
  const match = arena.forAgent(a.agent.id)!;
  for (const path of ['/healthz', '/hall/live.json', '/tables/1', `/m/${match.id}.json`, `/m/${match.id}/replay.json`]) expect((await app.request(path)).status).toBe(200);
  arena.submit(a.agent.id, match.id, 1, 'resign', {});
  const response = await app.request(`/m/${match.id}/report`);
  expect(response.status).toBe(200);
  const report = await response.text();
  expect(report).not.toContain('API 选手');
  expect(report).not.toContain('private_url');
  const owner = store.claim(a.code);
  const created = await app.request('/me/rooms', { method: 'POST', headers: { cookie: `owner=${owner.token}; csrf=test`, 'content-type': 'application/json' }, body: JSON.stringify({ _csrf: 'test', name: 'Archived room', protocol: 'goofspiel7/v3' }) });
  expect(created.status).toBe(303);
  const room = await (await app.request(created.headers.get('location')!)).text();
  expect(room).not.toContain('private_url');
  expect(room).not.toContain('POST ');
  expect(room).toContain('浏览器大厅');
});
