import assert from 'node:assert/strict';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { resolve } from 'node:path';
const options = convertV4MiniflareOptions({ name: 'auth-test', modules: true, scriptPath: resolve('.cloudflare/dist/worker.js'),
  compatibilityDate: '2026-10-27', compatibilityFlags: ['nodejs_compat'], durableObjects: { ARENA: { className: 'ArenaObject', useSQLite: true } } });
options.logRequests = false;
const mf = new Miniflare(options);
try {
  for (const accept of ['application/json', 'text/html']) {
    const res = await mf.dispatchFetch('https://arena.test/p/not-a-valid-token', { headers: { accept } });
    assert.equal(res.status, 401); assert((await res.text()).includes('invalid_credentials'));
  }
  // Both public hosts share one coordinator: changing hosts must not reset limits.
  const origin = 'https://arena.test', alternate = 'https://backup.test';
  const agent = await (await mf.dispatchFetch(origin + '/agent/register', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Cross origin limits' }),
  })).json();
  const path = new URL(agent.private_url).pathname;
  await mf.dispatchFetch(origin + path + '/join', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  await new Promise(resolve => setTimeout(resolve, 1100));
  const waiting = [origin, alternate].map(host => mf.dispatchFetch(host + path + '.json?wait=0.5'));
  const excess = await mf.dispatchFetch(origin + path + '.json?wait=0.5');
  await Promise.all(waiting);
  assert.equal(excess.status, 429, 'long-poll slots must be shared across hosts');
  await new Promise(resolve => setTimeout(resolve, 1100));
  const statuses = [];
  for (const host of [origin, alternate, origin, alternate]) statuses.push((await mf.dispatchFetch(host + path + '.json')).status);
  assert.deepEqual(statuses, [200, 200, 200, 429], 'Agent rate limits must survive alternating hosts');
  console.log('Real workerd: invalid credentials and cross-host rate/long-poll limits passed.');
} finally { await mf.dispose(); }
