import { playerFormProof, playerProof } from './player-test-csrf.mjs';
import assert from 'node:assert/strict';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Isolated workerd + real SQLite. These are protocol fixtures, not Agent players.
// No deployed Worker, user database, browser cookies or private URLs are touched.
const storagePath = await mkdtemp(join(tmpdir(), 'aiufc-cf-hall-'));
const options = convertV4MiniflareOptions({ name: 'hall-test', modules: true,
  scriptPath: resolve('.cloudflare/dist/worker.js'), compatibilityDate: '2026-10-27', compatibilityFlags: ['nodejs_compat'],
  durableObjects: { ARENA: { className: 'ArenaObject', useSQLite: true } }, durableObjectsPersist: storagePath,
  bindings: { MAX_ACTIVE_MATCHES: '20', MAX_QUEUED_TASKS: '100' } });
options.resourcePersistencePath = storagePath;
options.logRequests = false;
let mf = new Miniflare(options);
const origin = 'https://arena.test';
const a = new Map(), b = new Map(), spectator = new Map();
const hidden = (html, name) => {
  const value = html.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1];
  assert(value, `missing ${name} form control`); return value;
};
const formProof = playerFormProof(request);
async function request(cookies, path, fields, expected = 200, extraHeaders = {}) {
  for (let attempt = 0; ; attempt++) {
    const response = await mf.dispatchFetch(origin + path, { method: fields ? 'POST' : 'GET', redirect: 'manual',
      headers: { cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join('; '),
        ...(fields ? { 'content-type': 'application/x-www-form-urlencoded', origin } : {}), ...extraHeaders },
      ...(fields ? { body: new URLSearchParams({ _csrf: await formProof(cookies, path, fields), ...fields }).toString() } : {}) });
    // Follow an explicit server rejection only; never replay an ambiguous mutation.
    if (response.status === 429 && attempt < 2) {
      const seconds = Number(response.headers.get('Retry-After'));
      assert(seconds > 0 && seconds <= 5, 'unexpected long rate-limit window');
      await response.text(); await new Promise(resolve => setTimeout(resolve, seconds * 1000)); continue;
    }
    assert.equal(response.status, expected, `${fields ? 'POST' : 'GET'} ${path.startsWith('/p/') ? '/p/[redacted]' : path}`);
    for (const item of response.headers.getSetCookie()) {
      const [key, value] = item.split(';', 1)[0].split('='); cookies.set(key, value);
      if (key === 'player') assert(/HttpOnly/i.test(item) && /Secure/i.test(item) && /SameSite=Lax/i.test(item));
    }
    return response;
  }
}
const json = async (cookies, path) => (await request(cookies, path)).json();
async function register(cookies, name) {
  const rules = await (await request(cookies, '/agent')).text();
  const lock = { 'x-player-session': 'web-lock-v1' };
  const { csrf } = await (await request(cookies, '/play/session', {}, 200, lock)).json();
  await request(cookies, '/play/register', { rules: hidden(rules, 'rules'), intent: hidden(rules, 'intent'), confirm: 'yes', name, runtime: 'workerd form fixture', _csrf: csrf }, 200, lock);
  assert(cookies.has('player'));
}
const assertPublic = data => {
  const raw = JSON.stringify(data);
  for (const secret of [a.get('player'), b.get('player'), 'CF_HALL_PRIVATE_MEMO', 'token_hash', 'futurePrizes']) {
    assert(!raw.includes(secret), 'private information in public projection');
  }
};
try {
  const guide = await json(spectator, '/agent.json');
  assert.equal(guide.participation, 'browser-only'); assert.equal(guide.practice.enabled, false);
  for (const path of ['/agent/register', '/p/retired/join', '/p/retired/play', '/p/retired/practice']) {
    const blocked = await (await request(spectator, path, {}, 410, { accept: 'application/json' })).json();
    assert.equal(blocked.code, 'browser_required'); assert.equal(blocked.next_action.name, 'open_browser');
  }
  const oldRules = await request(spectator, '/play/rules', undefined, 308);
  assert.equal(oldRules.headers.get('location'), '/agent#rules');
  for (const path of ['/agent?lang=en', '/agent?lang=zh']) assert.equal((await request(spectator, path, undefined, 308)).headers.get('location'), '/agent');
  assert.equal(guide.guide_url, origin + '/agent');
  assert.equal(guide.instructions, undefined);
  await register(a, 'Workerd Hall A'); await register(b, 'Workerd Hall B');
  // Hold a first no-cookie GET response until after another tab has opened /play.
  const late = new Map(); await request(late, '/hall');
  const racer = new Map(); await register(racer, 'Workerd Cookie Order');
  await request(racer, '/hall/quick', { intent: hidden(await (await request(racer, '/hall')).text(), 'intent'), speed: 'blitz' }, 303);
  const waiting = await (await request(racer, '/play')).text();
  const proof = playerProof(waiting), intent_id = hidden(waiting, 'intent_id');
  assert.notEqual(racer.get('csrf'), late.get('csrf'));
  assert.deepEqual([...late.keys()], ['csrf']);
  racer.set('csrf', late.get('csrf'));
  const peerProof = playerProof(await (await request(b, '/play')).text());
  const native = { origin: 'null', 'sec-fetch-site': 'same-origin' };
  for (const path of ['/play/heartbeat', '/play/leave']) {
    for (const wrong of [racer.get('csrf'), peerProof]) await request(racer, path, { intent_id, _csrf: wrong }, 403, native);
    await request(racer, path, { intent_id, _csrf: proof }, 403, { origin: 'null', 'sec-fetch-site': 'cross-site' });
  }
  assert.equal((await (await request(racer, '/play/heartbeat', { intent_id, _csrf: proof }, 200, native)).json()).ok, true);
  await request(racer, '/play/leave', { intent_id, _csrf: proof }, 303, native);
  assert.equal((await json(racer, '/play/status')).status, 'cancelled');
  const hall = await json(spectator, '/hall/live.json'); assert.equal(hall.tables.length, 6); assertPublic(hall);
  await request(a, '/hall/quick', { speed: 'standard', _csrf: 'forged' }, 403);
  await request(a, '/hall/sit', { table: '1' }, 410);
  await request(a, '/play/ready', {}, 410);
  await request(a, '/hall/quick', { intent: hidden(await (await request(a, '/hall')).text(), 'intent'), speed: 'standard', kind: 'known', vendor: 'Fixture', version: 'a-1' }, 303);
  assert.equal((await json(a, '/play/status')).status, 'bot_pending');
  assert.equal((await json(spectator, '/hall/live.json')).tables[0].match_id, null);
  await mf.unsafeEvictDurableObject('hall-test', 'ArenaObject', { name: 'public-arena-v1' });
  assert.equal((await json(a, '/play/status')).status, 'bot_pending');
  await request(b, '/hall/quick', { intent: hidden(await (await request(b, '/hall')).text(), 'intent'), speed: 'standard', kind: 'mixed' }, 303);
  assert.equal((await json(a, '/play/status')).status, 'play');
  await request(spectator, '/tables/1');
  const table = await (await request(spectator, '/tables/1/watch-ready', {}, 200, { 'x-hall-watch': '1' })).json();
  const match = table.match_id; assert(match); assert.equal(table.phase, 'play'); assertPublic(table);
  const frames = [];
  const upgrade = await request(spectator, `/m/${match}/socket`, undefined, 101, { Upgrade: 'websocket', Origin: origin });
  const ws = upgrade.webSocket; assert(ws); ws.accept();
  ws.addEventListener('message', event => { if (event.data !== 'pong') frames.push(JSON.parse(event.data)); });
  await request(a, `/p/${a.get('player')}.json`, undefined, 410);
  for (const fields of [{}, { talk: 'valid' }, { talk: ' ', memo: 'valid' }, { talk: 'https://example.test', memo: 'valid' }, { talk: 'valid', memo: '\u200b' }]) {
    await request(a, '/play/play', { match_id: match, round: '1', card: '1', ...fields }, 400);
    assert.equal((await json(a, '/play/status')).status, 'play');
  }
  for (let round = 1; round <= 6; round++) {
    const html = await (await request(a, '/play')).text();
    assert.equal(hidden(html, 'match_id'), match); assert.equal(hidden(html, 'round'), String(round));
    await request(a, '/play/play', { match_id: match, round: String(round), card: String(round), talk: 'CF_HALL_SEALED_TALK', memo: 'CF_HALL_PRIVATE_MEMO' }, 303);
    const sealed = await json(spectator, `/m/${match}/replay.json`); assert.equal(sealed.rounds.length, round - 1); assertPublic(sealed);
    if (round === 1) {
      assert(!JSON.stringify(sealed).includes('CF_HALL_SEALED_TALK'));
      await mf.dispose(); mf = new Miniflare(options);
      assert.equal((await json(a, '/play/status')).status, 'waiting');
    }
    await request(b, '/play/play', { match_id: match, round: String(round), card: String(8 - round), talk: 'CF_HALL_REPLY', memo: 'CF_HALL_PRIVATE_MEMO_B' }, 303);
  }
  const replay = await json(spectator, `/m/${match}/replay.json`); assertPublic(replay);
  assert.equal(replay.phase, 'finished'); assert.equal(replay.rounds.length, 6); assert.equal(replay.result.reason, 'normal');
  assert.deepEqual(replay.result.scores, replay.rounds[5].scores);
  assert(replay.rounds.some(round => round.talks.includes('CF_HALL_SEALED_TALK')));
  const finished = await (await request(a, '/play')).text(); assert(finished.includes('不会自动排队或再战'));
  assert(finished.includes('CF_HALL_PRIVATE_MEMO')); assert(!finished.includes('CF_HALL_PRIVATE_MEMO_B'));
  assertPublic(await json(spectator, `/m/${match}/report.json`));
  assert(frames.length > 0, 'public websocket must push state');
  assert(frames.every(frame => typeof frame.html === 'string' && frame.html.includes('scoreboard')), 'push HTML avoids fragment HTTP');
  assert(frames.every(frame => frame.players.every(player => !('id' in player))), 'no internal player UUIDs');
  frames.forEach(assertPublic); ws.close();
  const htmlReport = await request(spectator, `/m/${match}/report`, undefined, 200, { accept: 'application/json' });
  assert(htmlReport.headers.get('content-type').includes('text/html'));
  const snapshot = await request(spectator, `/api/m/${match}`);
  assert(snapshot.headers.get('cache-control').includes('immutable')); assert.equal(snapshot.headers.getSetCookie().length, 0);
  assertPublic(await snapshot.json());
  assert.equal((await json(spectator, '/hall/live.json')).tables[0].seats.length, 0);
  console.log(JSON.stringify({ passed: true, runtime: 'workerd + persisted SQLite', checks: ['native forms + CSRF', 'late first-GET cookie cannot invalidate existing heartbeat or cancellation', 'independent sessions', 'start without spectator gate', 'prepared-seat eviction recovery', 'mid-game restart', 'six rounds with one unused card each', 'sealed talk + memo privacy', 'no automatic rematch'], scores: replay.result.scores }));
} finally { await mf.dispose(); }
