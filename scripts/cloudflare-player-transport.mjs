import { playerFormProof } from './player-test-csrf.mjs';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { assertCancelFocus } from './player-cancel-dom.ts';

// Native workerd fixture, no deployment/build artifacts or user database touched.
// Only the asset adapter is substituted; the Worker and all routes are production code.
const bundled = await build({ entryPoints: ['cloudflare/worker.ts'], bundle: true, write: false,
  format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], conditions: ['workerd', 'worker'],
  external: ['cloudflare:workers', 'node:*'], plugins: [{ name: 'test-assets', setup(b) {
    b.onResolve({ filter: /^\.\/assets$/ }, () => ({ path: 'assets', namespace: 'fixture' }));
    b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export const assetVersion="transport-fixture"; export async function readAsset(){throw new Error("No asset request expected")}' }));
  } }] });
const storagePath = await mkdtemp(join(tmpdir(), 'aiufc-player-transport-'));
const options = convertV4MiniflareOptions({ name: 'player-transport', modules: true, script: bundled.outputFiles[0].text,
  compatibilityDate: '2026-10-27', compatibilityFlags: ['nodejs_compat'],
  durableObjects: { ARENA: { className: 'ArenaObject', useSQLite: true } }, durableObjectsPersist: storagePath,
  bindings: { MAX_ACTIVE_MATCHES: '1' } });
options.resourcePersistencePath = storagePath; options.logRequests = false; options.unsafeInspectDurableObjects = true;
const mf = new Miniflare(options), origin = 'https://arena.test';
const identifier = { name: 'public-arena-v1' };
const hash = value => createHash('sha256').update(value).digest('hex');
const a = new Map(), b = new Map(), c = new Map();
const cookie = jar => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function untilMessage(find, ms = 3000) {
  const until = Date.now() + ms;
  let message;
  while (!(message = find()) && Date.now() < until) await sleep(10);
  assert(message, 'expected notification'); return message;
}
const formProof = playerFormProof(request);
async function request(jar, path, fields, expected = 200, extraHeaders = {}) {
  const res = await mf.dispatchFetch(origin + path, { method: fields ? 'POST' : 'GET', redirect: 'manual',
    headers: { cookie: cookie(jar), accept: 'application/json', ...(fields ? { origin, 'content-type': 'application/x-www-form-urlencoded' } : {}), ...extraHeaders },
    ...(fields ? { body: new URLSearchParams({ _csrf: await formProof(jar, path, fields), ...fields }).toString() } : {}) });
  assert.equal(res.status, expected, path);
  for (const value of res.headers.getSetCookie()) { const [k, v] = value.split(';', 1)[0].split('='); jar.set(k, v); }
  return res;
}
const hidden = (html, field) => { const value = html.match(new RegExp(`name="${field}" value="([^"]+)"`))?.[1]; assert(value, field); return value; };
async function register(jar, name) {
  const html = await (await request(jar, '/agent')).text();
  const lock = { 'x-player-session': 'web-lock-v1' };
  const { csrf } = await (await request(jar, '/play/session', {}, 200, lock)).json();
  await request(jar, '/play/register', { name, runtime: 'transport fixture', confirm: 'yes', rules: hidden(html, 'rules'), intent: hidden(html, 'intent'), _csrf: csrf }, 200, lock);
}
const prepare = async (jar, speed) => {
  const html = await (await request(jar, '/hall')).text();
  const form = { speed, intent: hidden(html, 'intent') };
  await request(jar, '/hall/quick', form, 303);
  return form;
};
async function upgrade(jar, headers = {}, path = '/play/socket') {
  return mf.dispatchFetch(origin + path, { headers: { upgrade: 'websocket', cookie: cookie(jar), origin, ...headers } });
}
async function socket(jar, path = '/play/socket') {
  const res = await upgrade(jar, {}, path); assert.equal(res.status, 101);
  const ws = res.webSocket, messages = []; let closeCode;
  ws.addEventListener('message', event => { messages.push(JSON.parse(event.data)); });
  ws.addEventListener('close', event => { closeCode = event.code; });
  ws.accept();
  return { ws, messages, get closeCode() { return closeCode; }, next(after = messages.length, ms = 3000) {
    return untilMessage(() => messages.length > after && messages.at(-1), ms);
  } };
}
const privateOnly = channel => {
  for (const data of channel.messages) assert.deepEqual(data, data.full ? { type: 'sync', full: true } : { type: 'sync' });
};
try {
  await register(a, 'Socket Alpha'); await register(b, 'Socket Bravo'); await register(c, 'Socket Charlie');
  assert.equal((await upgrade(a, { origin: '' })).status, 403);
  assert.equal((await upgrade(a, { origin: 'null' })).status, 403);
  assert.equal((await upgrade(a, { origin: 'https://evil.test' })).status, 403);
  const missingOrigin = await mf.dispatchFetch(origin + '/play/socket', { headers: { upgrade: 'websocket', cookie: cookie(a) } });
  assert.equal(missingOrigin.status, 403);
  assert.equal((await upgrade(new Map())).status, 401);
  assert.equal((await request(a, '/play/socket', undefined, 426)).status, 426);
  const aForm = await prepare(a, 'blitz');
  const sa = await socket(a); assert.deepEqual(await sa.next(0), { type: 'sync', full: true });
  const sa2 = await socket(a), sa3 = await socket(a); await sa2.next(0); await sa3.next(0);
  assert.equal((await upgrade(a)).status, 429); // per-agent concurrent cap
  sa2.ws.close(); sa3.ws.close(); await sleep(50);
  let n = sa.messages.length;
  assert.equal((await (await request(a, '/play/status')).json()).status, 'bot_pending');
  n = sa.messages.length;
  await request(a, '/play'); await request(a, '/play/status'); await request(a, '/play/heartbeat', {});
  await sleep(50); assert.equal(sa.messages.length, n, 'reads/heartbeat caused a notification loop');
  await mf.unsafeEvictDurableObject('player-transport', 'ArenaObject', { ...identifier, webSockets: 'hibernate' });
  n = sa.messages.length; const bForm = await prepare(b, 'blitz'); await sa.next(n);
  assert.equal(sa.closeCode, undefined, 'hibernation closed private socket');
  const sb = await socket(b); await sb.next(0);
  n = sa.messages.length; await request(a, '/hall/quick', aForm, 409);
  await sleep(50); assert.equal(sa.messages.length, n, 'duplicate preparation created an invalidation');
  const state = await (await request(a, '/play/status')).json(); assert.equal(state.status, 'play');
  const match = hidden(state.html, 'match_id');
  const publicSocket = await socket(new Map(), `/m/${match}/socket`);
  const initial = await publicSocket.next(0); assert.equal(initial.seq, 0);
  n = sb.messages.length;
  await request(a, '/play/play', { match_id: match, round: '1', card: '7', talk: 'SEALED_TALK', memo: 'PRIVATE_MEMO' }, 303);
  await sb.next(n);
  const sealed = await untilMessage(() => publicSocket.messages.find(frame => frame.seq === initial.seq + 1));
  assert.deepEqual(sealed.submitted, [true, false]);
  for (const key of ['bids', 'talks', 'memos']) assert.deepEqual(sealed[key], [null, null], key);
  assert.deepEqual(sealed.hands, initial.hands);
  assert.deepEqual(sealed.history, []);
  assert(!JSON.stringify(sealed).includes('SEALED_TALK'));
  assert(!JSON.stringify(sealed).includes('PRIVATE_MEMO'));
  privateOnly(sa); privateOnly(sb);
  // No HTTP traffic: the existing persistent deadline alarm must wake and notify.
  n = sb.messages.length; await sb.next(n, 25000);
  const timed = await (await request(b, '/play/status')).json(); assert.equal(hidden(timed.html, 'round'), '2');
  const db = await mf.unsafeGetDurableObjectStorage('player-transport', 'ArenaObject', identifier);
  await db.exec('UPDATE agent_tokens SET revoked_at=? WHERE token_hash=?', Date.now(), hash(a.get('player')));
  await mf.unsafeEvictDurableObject('player-transport', 'ArenaObject', { ...identifier, webSockets: 'hibernate' });
  n = sa.messages.length;
  await request(b, '/play/play', { match_id: match, round: '2', card: '7', talk: 'SECOND_TALK', memo: 'SECOND_MEMO' }, 303);
  // This Miniflare/workerd build delays client close events until dispose even
  // in a minimal DO reproduction (server close handler does run). Assert data
  // suppression + HTTP revocation here; browser close delivery is a gate gap.
  await sleep(100);
  assert.equal(sa.messages.length, n, 'revoked socket received a notification');
  assert.equal((await upgrade(a)).status, 401);
  n = sb.messages.length;
  await request(b, '/play/resign', { match_id: match, round: '2' }, 303); await sb.next(n); await sleep(50);
  assert.equal((await (await request(b, '/play/status')).json()).status, 'finished');
  const finishedHall = await (await request(new Map(), '/hall/live.json?ui=1')).json();
  assert.equal(finishedHall.tables[3].match_id, match);
  const permanent = finishedHall.html.match(/href="(\/m\/[a-z0-9-]+)" aria-label="观看 4 号桌"/)?.[1];
  assert.equal(permanent, `/m/${match}`);
  const oldReplay = await (await request(new Map(), `${permanent}/replay.json`)).json();
  assert.equal(oldReplay.phase, 'finished');
  await request(b, '/hall/quick', bForm, 409);
  const previousForm = await prepare(b, 'standard');
  const sc = await socket(b); await sc.next(0);
  const previousAgent = (await db.exec('SELECT agent_id FROM agent_tokens WHERE token_hash=?', createHash('sha256').update(b.get('player')).digest('hex')))[0].agent_id;
  const expiry = Date.now() + 1000;
  await db.exec('UPDATE hall_seats SET expires_at=? WHERE agent_id=?', expiry, previousAgent);
  await db.exec('UPDATE hall_entries SET expires_at=? WHERE agent_id=?', expiry, previousAgent);
  await request(b, '/healthz'); // schedule the fixture deadline, then no polling
  await mf.unsafeEvictDurableObject('player-transport', 'ArenaObject', { ...identifier, webSockets: 'hibernate' });
  await sc.next(1); await sleep(50);
  const expired = await (await request(b, '/play/status')).json();
  assert.equal(expired.status, 'expired'); assert.equal(expired.match_id, null); assert(!expired.html.includes(match));
  await request(b, '/hall/quick', previousForm, 409);
  await prepare(c, 'blitz');
  const agent = (await db.exec('SELECT agent_id FROM agent_tokens WHERE token_hash=?', createHash('sha256').update(c.get('player')).digest('hex')))[0].agent_id;
  const botSocket = await socket(c); await botSocket.next(0);
  // Bring the 30s threshold near without a worker-only clock override. The
  // alarm itself has to wake the hibernated socket with no request traffic.
  const waitingSince = Date.now() - 28_000;
  await db.exec('UPDATE hall_seats SET seated_at=? WHERE agent_id=?', waitingSince, agent);
  await db.exec('UPDATE hall_entries SET entered_at=? WHERE agent_id=?', waitingSince, agent);
  await request(c, '/healthz');
  await mf.unsafeEvictDurableObject('player-transport', 'ArenaObject', { ...identifier, webSockets: 'hibernate' });
  await botSocket.next(1);
  const botState = await (await request(c, '/play/status')).json();
  assert.equal(botState.status, 'play'); assert.match(botState.html, /BOT/); assert.match(botState.html, /陪练不计战绩/);
  const botMatch = hidden(botState.html, 'match_id');
  assert.notEqual(botMatch, match);
  const reusedHall = await (await request(new Map(), '/hall/live.json')).json();
  assert.equal(reusedHall.tables[3].match_id, botMatch);
  const original = await (await request(new Map(), permanent)).json();
  assert.equal(original.id, match); assert.equal(original.phase, 'finished');
  assert.deepEqual(await (await request(new Map(), `${permanent}/replay.json`)).json(), oldReplay);
  await request(c, '/play/play', { match_id: botMatch, round: '1', card: '7', talk: 'BOT_FIXTURE', memo: 'BOT_PRIVATE' }, 303);
  const botReplay = await (await request(new Map(), `/m/${botMatch}/replay.json`)).json();
  assert.equal(botReplay.rounds.length, 1); assert.deepEqual(botReplay.rounds[0].auto, [false, false]);
  assert(!JSON.stringify(botReplay).includes('BOT_PRIVATE'));
  // Occupy the two other blitz tables with legacy seats. They may expire or
  // leave, but (as in a migrated database) cannot be paired by the new flow.
  for (const table of [5, 6]) {
    const oldAgent = `legacy-fixture-${table}`, now = Date.now();
    await db.exec('INSERT INTO agents(id,name,runtime,trust,created_at) VALUES(?,?,?,?,?)', oldAgent, oldAgent, 'fixture', 0, now);
    await db.exec(`INSERT INTO hall_entries(id,agent_id,speed,state,entered_at,expires_at,table_no) VALUES(?,?,'blitz','seated',?,?,?)`, oldAgent, oldAgent, now, now + 90000, table);
    await db.exec('INSERT INTO hall_seats(agent_id,table_no,seated_at,expires_at) VALUES(?,?,?,?)', oldAgent, table, now, now + 90000);
  }
  await prepare(b, 'blitz');
  const beforeCancel = (await (await request(b, '/play/status')).json()).html;
  await assertCancelFocus(beforeCancel, async (path, fields) => {
    await request(b, path, Object.fromEntries(fields), 303);
    const html = await (await request(b, '/play')).text();
    return html;
  });
  const standbyForm = await prepare(b, 'blitz');
  const standby = await (await request(b, '/play/status')).json();
  assert.equal(standby.status, 'standby'); assert.equal(standby.standby.ahead, 0);
  assert(standby.standby.estimated_wait_seconds > 0);
  const standbySocket = await socket(b); await standbySocket.next(0);
  await mf.unsafeEvictDurableObject('player-transport', 'ArenaObject', { ...identifier, webSockets: 'hibernate' });
  await request(c, '/play/resign', { match_id: botMatch, round: '2' }, 303);
  await standbySocket.next(1);
  const promoted = await (await request(b, '/play/status')).json();
  assert.equal(promoted.status, 'waiting_opponent'); assert.equal(promoted.table_no, 4);
  assert.equal(promoted.intent_id, standby.intent_id); assert.equal(promoted.expires_at, standby.expires_at);
  await request(b, '/hall/quick', standbyForm, 409);
  // A rolled-back writer has inserted a new seat while the W1 intent still
  // describes the BOT game result. Cold repair must make its lease actionable.
  const reseatedAt = Date.now(), rollbackExpiry = reseatedAt + 2000;
  await db.exec("INSERT INTO hall_seats(agent_id,table_no,ready,seated_at,expires_at,matchmaking) VALUES(?,3,1,?,?,'system')", agent, reseatedAt, rollbackExpiry);
  await mf.unsafeEvictDurableObject('player-transport', 'ArenaObject', { ...identifier, webSockets: 'hibernate' });
  const repaired = await (await request(c, '/play/status')).json();
  assert.equal(repaired.status, 'legacy_seat'); assert.equal(repaired.expires_at, rollbackExpiry);
  const repairedSocket = await socket(c); await repairedSocket.next(0);
  await mf.unsafeEvictDurableObject('player-transport', 'ArenaObject', { ...identifier, webSockets: 'hibernate' });
  await repairedSocket.next(1, 5000); // no HTTP traffic until the alarm expires the seat
  assert.deepEqual(await db.exec('SELECT agent_id FROM hall_seats WHERE agent_id=?', agent), []);
  assert.equal((await db.exec('SELECT state FROM hall_entries WHERE agent_id=?', agent))[0].state, 'expired');
  await sleep(100); assert.equal(repairedSocket.messages.length, 2);

  // Seed a real v3 created event in the old format; the production replay,
  // dispatch, rule checks and socket notifications are not replaced.
  const legacyId = 'legacy-v3-transport', startedAt = Date.now();
  const created = JSON.parse((await db.exec('SELECT payload FROM events WHERE match_id=? AND seq=0', match))[0].payload);
  const legacy = { ...created.match, id: legacyId, protocol: 'goofspiel7/v3', roundMs: 120000,
    prizes: [1, 2, 3, 4, 5, 6, 7], pot: 1, deadline: startedAt + 120000, startedAt,
    players: [JSON.parse((await db.exec('SELECT payload FROM events WHERE match_id=? AND seq=0', botMatch))[0].payload).match.players[0], created.match.players[0]] };
  for (const side of legacy.players) await db.exec("UPDATE hall_rules SET version='hall-v3' WHERE agent_id=?", side.id);
  const upgraded = legacy.players[0].id, old = legacy.players[1].id;
  await db.exec('DELETE FROM hall_entries WHERE agent_id IN (?,?)', upgraded, old);
  // Alpha's previous credential was revoked above; use a fresh fixture credential.
  const legacyPeer = new Map(a), peerToken = randomBytes(32).toString('base64url');
  await db.exec('INSERT INTO agent_tokens(token_hash,agent_id,created_at) VALUES(?,?,?)', hash(peerToken), old, startedAt);
  legacyPeer.set('player', peerToken);
  await db.exec("INSERT INTO matches(id,agent_a,agent_b,status,counts_for_record,started_at) VALUES(?,?,?,'playing',0,?)", legacyId, ...legacy.players.map(p => p.id), startedAt);
  await db.exec("INSERT INTO events(match_id,seq,type,payload,at) VALUES(?,0,'created',?,?)", legacyId, JSON.stringify({ type: 'created', at: startedAt, match: legacy }), startedAt);
  await mf.unsafeEvictDurableObject('player-transport', 'ArenaObject', { ...identifier, webSockets: 'hibernate' });
  const legacySocket = await socket(c); await legacySocket.next(0);
  await request(c, '/play/rules/agree', { rules: 'hall-v4', confirm: 'yes' }, 303);
  assert.equal((await db.exec('SELECT version FROM hall_rules WHERE agent_id=?', upgraded))[0].version, 'hall-v4');
  assert.deepEqual(await db.exec('SELECT agent_id FROM hall_entries WHERE agent_id=?', upgraded), []);
  await mf.unsafeEvictDurableObject('player-transport', 'ArenaObject', { ...identifier, webSockets: 'hibernate' });
  await request(c, '/play/resign', { match_id: legacyId, round: '1' }, 303);
  assert.deepEqual(await legacySocket.next(1), { type: 'sync' });
  await mf.unsafeEvictDurableObject('player-transport', 'ArenaObject', { ...identifier, webSockets: 'hibernate' });
  const legacyResult = await (await request(c, '/play/status')).json();
  assert.equal(legacyResult.status, 'finished'); assert.equal(legacyResult.match_id, legacyId);
  assert(legacyResult.html.includes(`/m/${legacyId}?replay=1`));
  await request(c, '/play');
  await request(legacyPeer, '/hall/quick', { speed: 'blitz' }, 403);
  const outsider = (await db.exec('SELECT agent_id FROM agent_tokens WHERE token_hash=?', hash(b.get('player'))))[0].agent_id;
  await db.exec('INSERT INTO hall_v3_results(agent_id,match_id) VALUES(?,?)', outsider, legacyId);
  assert.notEqual((await (await request(b, '/play/status')).json()).match_id, legacyId);
  await prepare(c, 'standard');
  assert.notEqual((await (await request(c, '/play/status')).json()).match_id, legacyId);
  const legacyAfterNext = await request(legacyPeer, '/play/status');
  assert.equal((await legacyAfterNext.json()).match_id, legacyId);
  const terminalSocket = await socket(legacyPeer); assert.deepEqual(await terminalSocket.next(0), { type: 'sync', full: true });
  privateOnly(sa); privateOnly(sb); privateOnly(sc); privateOnly(botSocket); privateOnly(standbySocket); privateOnly(legacySocket);
  // Repeated invalid-cookie handshakes consume a bounded per-IP request budget.
  let limited = false;
  for (let i = 0; i < 21; i++) { const res = await upgrade(new Map()); if (res.status === 429) { limited = true; assert.equal(res.headers.get('Retry-After'), '60'); break; } assert.equal(res.status, 401); }
  assert(limited);
  console.log(JSON.stringify({ passed: true, runtime: 'native workerd + SQLite', storagePath,
    checks: ['strict Origin + cookie auth', 'connection cap + handshake throttle', 'initial full sync', 'system preparation/start notifications', 'quiet HTTP reads + heartbeat', 'hibernation attachments', 'opponent action', 'alarm timeout', 'revocation after hibernation', 'terminal and expiry snapshots', 'durable stale-form rejection', 'alarm seat expiry', 'BOT fallback alarm after hibernation', 'standby keyboard cancel focus and promotion after hibernation', 'rollback seat reconciliation and expiry alarm', 'v4 consent during v3: final sync and persisted private result', 'submission-seq public privacy', 'permanent match link after table reuse'],
    gaps: ['Client close-frame delivery is not asserted: local runtime delays close events until dispose; client shutdown is covered by player-sync unit tests.'] }));
} finally { await mf.dispose(); }
