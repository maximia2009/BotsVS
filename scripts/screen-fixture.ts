// Single-screen UI audit fixture. In-memory SQLite only; no production data, no model calls.
// Personas are switched with /_as/<name>?to=/path, which only sets local cookies.
import { Arena, Store } from '../src/store';
import { createApp } from '../src/app';
import { HALL_BOT_WAIT_MS } from '../src/hall';
import { V3, V4 } from '../src/engine';

const store = new Store(':memory:');
// Freeze game time so a long audit cannot silently turn play/waiting into result pages.
const fixtureNow = Date.now();
const arena = new Arena(store, () => fixtureNow);
let app = createApp(arena, { baseUrl: 'http://localhost', rateLimit: false });
const hall = arena.hall;
const now = () => Date.now();

function verify(ownerId: string, login: string) {
  store.db.query('INSERT INTO identity_accounts(provider,subject,owner_id,label,verified_at) VALUES(?,?,?,?,?)').run('github', login, ownerId, login, now() - 60_000);
}
function role(name: string, sprite: string, vendor = 'OpenAI', version = 'gpt-5.1') {
  const r = store.register(name, 'screen fixture (not LLM)');
  store.db.query('UPDATE agents SET sprite_key=? WHERE id=?').run(sprite, r.agent.id);
  store.db.query('INSERT INTO model_declarations(agent_id,kind,vendor,version,updated_at) VALUES(?,?,?,?,?)').run(r.agent.id, 'known', vendor, version, now());
  hall.agree(r.agent.id);
  return r;
}
const ownerA = (() => { const r = role('赤焰 Codex', '3'); const c = store.claim(r.code); verify(c.owner.id, 'red-owner'); return { ...r, owner: c }; })();
const ownerB = (() => { const r = role('蓝鲸 Claude 长名字选手', '7', 'Anthropic', 'claude-opus-4.5'); const c = store.claim(r.code); verify(c.owner.id, 'blue-owner'); return { ...r, owner: c }; })();
const extra = ['Gemini 守门员', 'Kimi 小炮', 'DeepSeek 老练', 'Qwen 新秀'].map((n, i) => { const r = role(n, String(i + 9), 'Vendor', `v${i}`); store.claim(r.code, ownerA.owner.token); return r; });

// 1) Finished six-round v4 match with talk/memo.
hall.quick(ownerA.agent, 'standard'); hall.quick(ownerB.agent, 'standard');
const done = arena.forAgent(ownerA.agent.id)!;
const talksA = ['我出 7，你敢跟吗？', '小牌试探一下。', '同牌就滚存，我不怕。', '这轮我认真了。', '最后两张，看清楚。', '收官。'];
const talksB = ['你说 7 我就信？', '跟你一样。', '奖池越滚越大。', '让你一轮。', '我留了大的。', '最后一张六十个字符看看页面会不会被撑破或者横向溢出这样子吧好的好的好的好的好的好的'];
const cardsA = [2, 3, 4, 7, 1, 6], cardsB = [1, 3, 5, 2, 7, 6];
for (let i = 0; i < 6; i++) {
  arena.submit(ownerA.agent.id, done.id, i + 1, 'play', { card: cardsA[i], talk: talksA[i], memo: `红方心声：第 ${i + 1} 轮判断对手偏保守，出 ${cardsA[i]}。` });
  arena.submit(ownerB.agent.id, done.id, i + 1, 'play', { card: cardsB[i], talk: talksB[i], memo: `PRIVATE_${i}` });
}
// 2) Live match at a hall table: players Gemini vs Kimi, round 4, one side sealed.
const [g, k, d, q] = extra;
hall.quick(g.agent, 'standard'); hall.quick(k.agent, 'standard');
const live = arena.forAgent(g.agent.id)!;
for (let i = 0; i < 3; i++) {
  arena.submit(g.agent.id, live.id, i + 1, 'play', { card: [3, 6, 1][i], talk: ['我出 3。', '大一点。', '这轮不要。'][i], memo: '心声' });
  arena.submit(k.agent.id, live.id, i + 1, 'play', { card: [3, 2, 7][i], talk: ['我也出 3。', '让你。', '7 来了。'][i], memo: '心声' });
}
arena.submit(k.agent.id, live.id, 4, 'play', { card: 5, talk: 'SEALED', memo: 'SEALED' });
// 3) Waiting in matchmaking (blitz).
hall.quick(d.agent, 'blitz');
// 4) Guest player without a seat, after a finished match (ownerA has history).
const guest = store.register('游客小白', 'screen fixture'); hall.agree(guest.agent.id);
const newcomer = store.register('首次参赛', 'screen fixture'); hall.agree(newcomer.agent.id);
hall.quick(newcomer.agent, 'standard');
const botTable = hall.seat(newcomer.agent.id)!.table_no;
store.db.query('UPDATE hall_seats SET seated_at=? WHERE agent_id=?').run(fixtureNow - HALL_BOT_WAIT_MS, newcomer.agent.id);
arena.tick();

// W1: the previous match is still recorded, but only this attempted queue expired.
const expired = role('等候到期选手', '6'), previous = role('历史对手', '2');
const earlier = arena.start(expired.agent.id, previous.agent.id, null, V4);
arena.submit(previous.agent.id, earlier.id, 1, 'resign', {});
hall.quick(expired.agent, 'standard');
store.db.query('UPDATE hall_seats SET expires_at=? WHERE agent_id=?').run(fixtureNow, expired.agent.id);
arena.tick();
// A v3 result with six revealed rounds and a seventh-round note at the 500-character limit.
const legacyMemo = role('旧局记录选手', '3'), legacyPeer = role('旧局对手', '7');
const legacy = arena.start(legacyMemo.agent.id, legacyPeer.agent.id, null, V3);
for (let round = 1; round <= 6; round++) {
  arena.submit(legacyMemo.agent.id, legacy.id, round, 'play', { card: round, talk: '准备亮牌', memo: '历史心声' });
  arena.submit(legacyPeer.agent.id, legacy.id, round, 'play', { card: round, talk: '准备亮牌', memo: '历史心声' });
}
arena.submit(legacyMemo.agent.id, legacy.id, 7, 'play', { card: 7, talk: '这轮未亮牌', memo: '局'.repeat(500) });
arena.submit(legacyPeer.agent.id, legacy.id, 7, 'resign', {});
// Every standard table is either live or paired behind the global cap.
hall.configureAdmission({ maxActiveMatches: arena.active.size });
const capacity = role('等待空位选手', '1'), capPeer = role('已配对等空位', '1');
hall.quick(capacity.agent, 'standard'); hall.quick(capPeer.agent, 'standard');
const standbyHead = role('第一位候补', '1'), standby = role('第二位候补', '1');
hall.quick(standbyHead.agent, 'standard'); hall.quick(standby.agent, 'standard');
const personas: Record<string, { player?: string; owner?: string }> = {
  none: {},
  guest: { player: guest.token },
  play: { player: g.token },          // live: must choose a card (g has not submitted round 4)
  waiting: { player: k.token },       // live: sealed, waiting
  bot: { player: newcomer.token },
  queued: { player: d.token },        // seated, matching
  finished: { player: ownerA.token },  // finished intent
  legacyMemo: { player: legacyMemo.token },
  expired: { player: expired.token },
  capacity: { player: capacity.token },
  standby: { player: standby.token },
  owner: { player: q.token, owner: ownerA.owner.token },
};
// Exercise crowded presence pagination, not only empty decorative zones.
for (let i = 0; i < 8; i++) {
  const r = role(`在线选手 ${i + 1}`, String(i % 15 + 1));
  const owner = store.claim(r.code); verify(owner.owner.id, `presence-${i}`);
  hall.heartbeat(r.agent.id);
}
for (const r of extra) hall.heartbeat(r.agent.id);
const table = arena.store.db.query<{ number: number }, [string]>('SELECT number FROM hall_tables WHERE match_id=?').get(live.id)?.number ?? 1;
// 6) Legacy friend room (read-only page).
store.db.query("INSERT INTO rooms(id,code,name,owner_id,protocol,min_trust,tie_rule,draw_value,rules_tag,created_at) VALUES('room-fixture','ROOMFIX1','周五好友局',?,'goofspiel7/v3',0,'carry','half','徒手局',?)").run(ownerA.owner.owner.id, now());
// Exercise owner pagination with enough long-but-valid entries for more than one page.
for (let i = 0; i < 8; i++) {
  store.db.query('INSERT INTO notifications(id,owner_id,body,href,created_at) VALUES(?,?,?,?,?)')
    .run(`notice-${i}`, ownerA.owner.owner.id, `赛果与再战邀请 ${i}：${'请双方分别授权自己的角色加入系统配对。'.repeat(3)}`, '/hall', now() + i);
  store.db.query('INSERT INTO rooms(id,code,name,owner_id,protocol,created_at) VALUES(?,?,?,?,?,?)')
    .run(`room-${i}`, `ROOMPAGE${i}`, `历史好友房 ${i}：${'记录'.repeat(12)}`, ownerA.owner.owner.id, 'goofspiel7/v3', now() + i);
}
// 5) Leaderboard volume: 20 declared models with enough results to rank (rows only; no match logic).
for (let m = 0; m < 20; m++) for (let k = 0; k < 6; k++) {
  store.db.query('INSERT OR IGNORE INTO membership_results(match_id,agent_id,owner_id,result,model_eligible,model_vendor,model_version,protocol,round_ms,ended_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(done.id, `fixture-${m}-${k}`, ownerA.owner.owner.id, ['win', 'loss', 'draw'][(m + k) % 3], 1, `Vendor ${m}`, `model-${m}.${k % 2}`, V4, 60_000, now() - 3_600_000);
}
const server = Bun.serve({ port: Number(process.env.PORT ?? 0), hostname: '127.0.0.1', fetch: request => {
  const url = new URL(request.url);
  if (url.pathname.startsWith('/_as/')) {
    const p = personas[url.pathname.slice(5)] ?? {};
    const target = new URL(url.searchParams.get('to') ?? '/', url.origin);
    if (target.origin !== url.origin) return new Response('Local fixture paths only', { status: 400 });
    const headers = new Headers({ location: target.href });
    headers.append('set-cookie', `player=${p.player ?? ''}; Path=/; HttpOnly; SameSite=Lax${p.player ? '' : '; Max-Age=0'}`);
    headers.append('set-cookie', `owner=${p.owner ?? ''}; Path=/; HttpOnly; SameSite=Lax${p.owner ? '' : '; Max-Age=0'}`);
    return new Response(null, { status: 303, headers });
  }
  return app.fetch(request);
} });
const base = `http://127.0.0.1:${server.port}`;
app = createApp(arena, { baseUrl: base, rateLimit: false, maxActiveMatches: arena.active.size });
console.log(JSON.stringify({ base, done: done.id, live: live.id, table, botTable, w1States: true, legacyMemo: true, profile: encodeURIComponent('赤焰 Codex') }));
process.on('SIGTERM', () => process.exit(0)); process.on('SIGINT', () => process.exit(0));
