import { playerFormProof } from './player-test-csrf.mjs';
import assert from 'node:assert/strict';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';

// Isolated native workerd + SQLite. Provider identity rows are explicit fixtures,
// not evidence of real Google/GitHub authentication. No production writes.
const storagePath = await mkdtemp(join(tmpdir(), 'aiufc-membership-'));
const options = convertV4MiniflareOptions({ name: 'membership-test', modules: true,
  scriptPath: resolve('.cloudflare/dist/worker.js'), compatibilityDate: '2026-10-27', compatibilityFlags: ['nodejs_compat'],
  durableObjects: { ARENA: { className: 'ArenaObject', useSQLite: true } }, durableObjectsPersist: storagePath });
options.resourcePersistencePath = storagePath;
options.logRequests = false; options.unsafeInspectDurableObjects = true;
const mf = new Miniflare(options), origin = 'https://membership.test';
const identifier = { name: 'public-arena-v1' };
const hash = value => createHash('sha256').update(value).digest('hex');
const marker = '__Host-player-browser';
const lock = { 'x-player-session': 'web-lock-v1' };
const connectLock = { ...lock, 'x-role-connect': 'web-lock-v1' };
const bootstrap = async jar => (await (await request(jar, '/play/session', {}, 200, lock)).json()).csrf;
const cookie = jar => [...jar].map(([key, value]) => `${key}=${value}`).join('; ');
const formProof = playerFormProof(request);
async function request(jar, path, fields, expected = 200, extraHeaders = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await mf.dispatchFetch(origin + path, { method: fields ? 'POST' : 'GET', redirect: 'manual',
      headers: { cookie: cookie(jar), accept: 'application/json', ...(fields ? { origin, 'content-type': 'application/x-www-form-urlencoded' } : {}), ...extraHeaders },
      ...(fields ? { body: new URLSearchParams({ _csrf: await formProof(jar, path, fields), ...fields }).toString() } : {}) });
    if (res.status === 429 && attempt < 2) {
      const seconds = Number(res.headers.get('retry-after')); assert(seconds > 0 && seconds <= 5);
      await res.text(); await new Promise(resolve => setTimeout(resolve, seconds * 1000)); continue;
    }
    if (Array.isArray(expected)) assert(expected.includes(res.status), `unexpected status ${res.status}`);
    else assert.equal(res.status, expected, path.startsWith('/connect/') || path.startsWith('/claim/') ? '/[private grant]' : path);
    for (const item of res.headers.getSetCookie()) { const [key, value] = item.split(';', 1)[0].split('='); jar.set(key, value); }
    return res;
  }
}
try {
  const a = new Map(), b = new Map();
  const intent = html => html.match(/name="intent" value="([^"]+)"/)[1];
  const member = async (jar, name, provider) => {
    const guide = await (await request(jar, '/agent')).text();
    const rules = guide.match(/name="rules" value="([^"]+)"/)?.[1]; assert(rules);
    const proof = await bootstrap(jar);
    await request(jar, '/play/register', { name, rules, intent: intent(guide), confirm: 'yes', _csrf: proof }, 200, lock);
    const grant = await (await request(jar, '/account/claim-link', {})).text();
    const path = grant.match(/\/claim\/[A-Za-z0-9_-]+/)?.[0]; assert(path);
    await request(jar, '/account/bootstrap', {}, 200, { 'x-owner-bootstrap': 'web-lock-v1' });
    await request(jar, path, {}, 200);
    const db = await mf.unsafeGetDurableObjectStorage('membership-test', 'ArenaObject', identifier);
    const owner = (await db.exec('SELECT owner_id FROM owner_sessions WHERE token_hash=?', hash(jar.get('owner'))))[0].owner_id;
    const agent = (await db.exec('SELECT agent_id FROM agent_tokens WHERE token_hash=?', hash(jar.get('player'))))[0].agent_id;
    await db.exec('INSERT INTO identity_accounts(provider,subject,owner_id,label,verified_at) VALUES(?,?,?,?,?)', provider, name, owner, name, Date.now() - 1000);
    return { agent, owner, db };
  };
  const left = await member(a, 'Workerd Member A', 'google'), right = await member(b, 'Workerd Member B', 'github');
  await request(a, '/account/model', { agent_id: left.agent, kind: 'known', vendor: 'Fixture A', version: 'exact-1' }, 303);
  await request(b, '/account/model', { agent_id: right.agent, kind: 'known', vendor: 'Fixture B', version: 'exact-2' }, 303);
  const body = new FormData(); body.set('_csrf', a.get('csrf')); body.set('agent_id', left.agent);
  body.set('avatar', new Blob([await readFile('public/characters/1.png')], { type: 'image/png' }), 'fixture.png');
  // Serialize native Node FormData once; Miniflare's Request uses its own realm.
  const multipart = new Request(origin + '/account/avatar', { method: 'POST', body });
  const upload = await mf.dispatchFetch(multipart.url, { method: 'POST', redirect: 'manual', headers: { cookie: cookie(a), origin, accept: 'application/json', 'content-type': multipart.headers.get('content-type') }, body: await multipart.arrayBuffer() });
  assert.equal(upload.status, 303, upload.status === 303 ? '' : JSON.stringify((await upload.json()).error));
  const asset = (await left.db.exec('SELECT asset_id FROM agent_images WHERE agent_id=?', left.agent))[0].asset_id;
  const image = new Uint8Array(await (await request(new Map(), `/avatars/${asset}`)).arrayBuffer());
  assert.deepEqual([...image.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const grant = await (await request(a, '/account/connect-link', { agent_id: left.agent })).text();
  const path = grant.match(/\/connect\/[A-Za-z0-9_-]+/)?.[0]; assert(path);
  const connected = new Map(); await request(connected, path); const connectedProof = await bootstrap(connected);
  const lost = new Map(connected);
  await request(connected, path, { _csrf: connectedProof }, 200, connectLock);
  assert(connected.has('player'));
  const stranger = new Map([['csrf', connected.get('csrf')]]); const strangerProof = await bootstrap(stranger);
  await request(stranger, path, { _csrf: connectedProof }, 403, connectLock);
  await request(stranger, path, { _csrf: strangerProof }, 409, connectLock);
  await request(stranger, path, undefined, 400);
  await mf.unsafeEvictDurableObject('membership-test', 'ArenaObject', identifier);
  await request(lost, path);
  await request(lost, path, { _csrf: connectedProof }, 200, connectLock);
  assert.equal(lost.get('player'), connected.get('player'));
  await request(connected, path, { _csrf: connectedProof }, 409, connectLock);
  assert.equal((await left.db.exec('SELECT count(*) n FROM agent_tokens WHERE agent_id=?', left.agent))[0].n, 2);
  await request(connected, '/hall/quick', { intent: intent(await (await request(connected, '/hall')).text()), speed: 'blitz', kind: 'known', vendor: 'Fixture A', version: 'exact-1' }, 303);
  await request(b, '/hall/quick', { intent: intent(await (await request(b, '/hall')).text()), speed: 'blitz', kind: 'known', vendor: 'Fixture B', version: 'exact-2' }, 303);
  const state = await (await request(connected, '/play/status')).json(); assert.equal(state.status, 'play');
  const match = state.html.match(/name="match_id" value="([^"]+)"/)?.[1]; assert(match);
  await request(b, '/play/resign', { match_id: match, round: '1' }, 303);
  const results = await left.db.exec('SELECT result,model_eligible FROM membership_results WHERE match_id=? ORDER BY result', match);
  assert.equal(results.length, 2); assert(results.every(row => row.model_eligible === 1));
  const board = await (await request(new Map(), '/api/model-leaderboard?speed=blitz&period=all')).json();
  assert.equal(board.rows.length, 2); assert(board.rows.every(row => row.total === 1 && !row.qualified));
  await mf.unsafeEvictDurableObject('membership-test', 'ArenaObject', identifier);
  const persisted = await (await request(new Map(), '/api/model-leaderboard?speed=blitz&period=all')).json();
  assert.deepEqual(persisted.rows, board.rows);
  assert.deepEqual(new Uint8Array(await (await request(new Map(), `/avatars/${asset}`)).arrayBuffer()), image);
  const raceGrant = await (await request(a, '/account/connect-link', { agent_id: left.agent })).text();
  const racePath = raceGrant.match(/\/connect\/[A-Za-z0-9_-]+/)?.[0]; assert(racePath);
  // First two navigations each get a different CSRF. Bootstrap is serialized by
  // the page's Web Lock; the writes here deliberately race without a player cookie.
  const cTab = new Map(), gTab = new Map();
  const [, gPage] = await Promise.all([request(cTab, racePath), request(gTab, '/agent')]);
  assert.notEqual(cTab.get('csrf'), gTab.get('csrf'));
  assert(!cTab.has(marker) && !gTab.has(marker));
  const cProof = await bootstrap(cTab); gTab.set(marker, cTab.get(marker));
  const gProof = await bootstrap(gTab);
  assert.equal(cTab.get(marker), gTab.get(marker)); assert.equal(cProof, gProof);
  const count = async table => (await left.db.exec(`SELECT count(*) n FROM ${table}`))[0].n;
  const tables = ['agents', 'agent_tokens', 'hall_registration_receipts', 'hall_entries', 'hall_seats'];
  const before = await Promise.all(tables.map(count));
  const guest = { name: 'Concurrent guest', rules: 'hall-v4', intent: intent(await gPage.text()), confirm: 'yes', quick: '1', speed: 'standard' };
  const [connect, register] = await Promise.all([
    request(new Map(cTab), racePath, { _csrf: cProof }, [200, 409], connectLock),
    request(new Map(gTab), '/play/register', { ...guest, _csrf: gProof }, [200, 409], lock),
  ]);
  const connectWon = connect.status === 200;
  assert.deepEqual([connect.status, register.status], connectWon ? [200, 409] : [409, 200]);
  const player = res => res.headers.getSetCookie().find(value => value.startsWith('player='))?.split(';')[0];
  assert(player(connectWon ? connect : register));
  assert.equal(player(connectWon ? register : connect), undefined);
  assert.deepEqual((await Promise.all(tables.map(count))).map((n, i) => n - before[i]), connectWon ? [0, 1, 1, 0, 0] : [1, 1, 1, 1, 1]);
  const code = (await left.db.exec('SELECT used_at FROM role_connect_codes WHERE code_hash=?', hash(racePath.split('/').at(-1))))[0];
  assert.equal(code.used_at !== null, connectWon);
  assert.deepEqual((await (connectWon ? register : connect).json()).next_action, { name: 'open_browser', method: 'GET', url: '/play' });

  // Exercise guest recovery even if the role connection won the race. A second
  // browser with identical CSRF/IP gets its own identity, not the other browser's.
  const recoveryJar = connectWon ? new Map([['csrf', gTab.get('csrf')]]) : gTab;
  const recoveryProof = connectWon ? await bootstrap(recoveryJar) : gProof;
  const issued = connectWon ? await request(new Map(recoveryJar), '/play/register', { ...guest, _csrf: recoveryProof }, 200, lock) : register;
  assert.notEqual(player(issued), player(connect));
  await mf.unsafeEvictDurableObject('membership-test', 'ArenaObject', identifier);
  const issuedCounts = await Promise.all(tables.map(count));
  await request(new Map(recoveryJar), '/play/register', { ...guest, _csrf: recoveryProof, name: 'Changed payload' }, 409, lock);
  await request(new Map(stranger), '/play/register', { ...guest, _csrf: strangerProof }, 409, lock);
  const resumed = await request(new Map(recoveryJar), '/play/register', { ...guest, _csrf: recoveryProof }, 200, lock);
  assert.equal(player(resumed), player(issued));
  for (const route of ['/hall', '/play', '/agent']) {
    const reopened = await request(new Map(recoveryJar), route);
    assert.equal(player(reopened), player(issued));
    const body = await reopened.text();
    assert(body.includes(guest.name)); assert(!body.includes(player(issued).slice(7))); assert(!body.includes(recoveryJar.get(marker)));
  }
  const otherBrowser = await request(new Map(stranger), '/hall');
  assert.equal(player(otherBrowser), undefined);
  assert(!(await otherBrowser.text()).includes('data-hall-agent="yes"'));
  assert.deepEqual(await Promise.all(tables.map(count)), issuedCounts);
  const publicHall = await (await request(new Map(), '/hall/live.json?ui=1&lounge_page=2')).text();
  for (const value of [a.get('owner'), a.get('player'), connected.get('player'), left.owner]) assert(!publicHall.includes(value));
  console.log(JSON.stringify({ passed: true, runtime: 'native workerd + SQLite', checks: ['fixture-verified Google/GitHub owners', 'owned model declarations', 'PNG decode/re-encode and BLOB persistence', 'lost role and guest responses recover only their original token after eviction; guest refresh/reopen', 'first two tabs with distinct CSRF: one receipt and one player cookie', 'membership settlement', 'model leaderboard after eviction', 'public projection privacy'] }));
} finally { await mf.dispose(); }
