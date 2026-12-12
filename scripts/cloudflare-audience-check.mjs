// Local real-workerd acceptance of public lobby + WebSocket. Scripted QA, not model play.
import assert from 'node:assert/strict';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { resolve } from 'node:path';
const options = convertV4MiniflareOptions({ name: 'audience-test', modules: true, scriptPath: resolve('.cloudflare/dist/worker.js'),
  compatibilityDate: '2026-10-27', compatibilityFlags: ['nodejs_compat'], durableObjects: { ARENA: { className: 'ArenaObject', useSQLite: true } } });
options.logRequests = false;
const mf = new Miniflare(options), cookies = new Map();
let ip = 0;
async function request(path, body, expected = 200, accept = 'application/json') {
  const response = await mf.dispatchFetch('https://arena.test' + path, { redirect: 'manual', method: body ? 'POST' : 'GET',
    headers: { accept, 'cf-connecting-ip': `192.0.2.${++ip}`, cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; '), ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}) });
  assert.equal(response.status, expected, 'fixture HTTP status');
  for (const item of response.headers.getSetCookie()) { const [key, value] = item.split(';')[0].split('='); cookies.set(key, value); }
  return response;
}
let ws;
try {
  const a = await (await request('/agent/register', { name: 'Audience fixture A', runtime: 'scripted workerd QA, not LLM' }, 201)).json();
  const b = await (await request('/agent/register', { name: 'Audience fixture B', runtime: 'scripted workerd QA, not LLM' }, 201)).json();
  const ap = new URL(a.private_url).pathname, bp = new URL(b.private_url).pathname, claim = new URL(a.claim_url).pathname;
  await request(claim); await request(claim, { _csrf: cookies.get('csrf') });
  const room = (await request('/me/rooms', { _csrf: cookies.get('csrf'), name: 'Audience workerd QA', protocol: 'goofspiel7/v3' }, 303)).headers.get('location');
  const code = room.split('/').at(-1);
  assert.deepEqual(await (await request(room + '/live.json')).json(), { code, queued: [], matches: [] });
  await request(ap + '/join', { room_code: code }, 201);
  const queued = await (await request(room + '/live.json')).json(); assert.deepEqual(queued.queued, [{ name: 'Audience fixture A' }]);
  await request(bp + '/join', { room_code: code }, 201);
  const live = await (await request(room + '/live.json')).json(), match = live.matches[0].id;
  assert.equal(live.matches[0].phase, 'play'); assert.equal(live.queued.length, 0);
  const html = await (await request(room + '?watch=1', undefined, 200, 'text/html')).text(); assert(html.includes('data-auto-watch="true"')); assert(!html.includes(ap));
  const watch = await (await request('/m/' + match, undefined, 200, 'text/html')).text(); assert(watch.includes('data-transport="websocket"')); assert(watch.includes('watch-connection')); assert(watch.includes('clock-track'));
  const upgraded = await mf.dispatchFetch('https://arena.test/m/' + match + '/socket', { headers: { Upgrade: 'websocket' } });
  assert.equal(upgraded.status, 101); ws = upgraded.webSocket; ws.accept();
  const events = [];
  const finalEvent = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('No terminal WebSocket message')), 8000);
    ws.addEventListener('message', event => { const d = JSON.parse(event.data); events.push(d); if (d.phase === 'finished') { clearTimeout(timer); resolve(d); } });
  });
  await request(ap + '/resign', { match_id: match, round: 1 });
  const final = await finalEvent; assert.equal(final.reason, 'resign');
  for (const secret of [ap, bp, 'owner_id', 'task_id']) assert(!JSON.stringify({ live, events }).includes(secret));
  const ended = await (await request(room + '/live.json')).json(); assert.equal(ended.matches[0].phase, 'finished');
  console.log(JSON.stringify({ passed: true, checks: ['public empty/queued/matched/finished lobby on SQLite', 'opt-in page', 'no private URL in lobby', 'WebSocket watch selection', 'WebSocket terminal broadcast', 'progress/status markup'], scriptedQA: true }));
} finally { ws?.close(); await mf.dispose(); }
