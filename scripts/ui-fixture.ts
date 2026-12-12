// Isolated browser fixture for UI review. In-memory SQLite only: no production data, no models, no auto-playing timers.
// Every agent here is a labelled fixture script (bot=1, runtime says "not LLM"); events go through the real v3 engine.
import { Arena, Store } from '../src/store';
import { createApp } from '../src/app';
import type { Match, Side } from '../src/engine';

const store = new Store(':memory:');
// Virtual clock while scripting history (so durations/deadlines are realistic), then real time for the live rounds.
let virtual: number | null = Date.now() - 45 * 60_000;
const now = () => virtual ?? Date.now();
const advance = (ms: number) => { if (virtual !== null) virtual += ms; };
const arena = new Arena(store, now);
// Freeze scheduling: no deadline sweeps or bot auto-play. Pages render whatever the scripted events produced.
arena.tick = () => {};

const RUNTIME = 'UI fixture script (not LLM)';
function agent(name: string, memoPublic = false) {
  const row = store.register(name, RUNTIME);
  store.db.query('UPDATE agents SET bot=1,memo_public=? WHERE id=?').run(Number(memoPublic), row.agent.id);
  return row;
}
/** One v3 round: each side submits a single play {card, talk, memo?}; reveal happens when both are in. */
function round(s: Match, cards: [number, number], talks: [string, string] = ['', ''], memos?: [string, string], gap = 20_000) {
  let state = arena.get(s.id)!;
  for (const side of [0, 1] as const) {
    advance(gap);
    state = arena.dispatch(s.id, { type: 'play', side, round: state.round, card: cards[side], talk: talks[side], ...(memos ? { memo: memos[side] } : {}), at: now() });
  }
  return state;
}
function timeout(s: Match) { const state = arena.get(s.id)!; virtual = state.deadline; return arena.dispatch(s.id, { type: 'timeout', at: state.deadline }); }
function play(s: Match, side: Side, card: number, talk = '', memo?: string) {
  const state = arena.get(s.id)!; advance(15_000);
  return arena.dispatch(s.id, { type: 'play', side, round: state.round, card, talk, ...(memo === undefined ? {} : { memo }), at: now() });
}

// Owner: claims the report pair's Alpha and the live pair's Alpha (different matches, so records stay honest).
const reportA = agent('Report Alpha', true), reportB = agent('Report Bravo');
const liveA = agent('Live Alpha'), liveB = agent('Live Bravo 长名字选手测试');
const owner = store.claim(reportA.code);
store.claim(liveA.code, owner.token);

// 1) Finished match: three ties build a carried pot (≥8), Bravo takes it and the lead changes hands.
const finished = arena.start(reportA.agent.id, reportB.agent.id);
round(finished, [2, 1], ['我出 2，先试探。', '小牌开局。'], ['开局保守，留 7。', 'OTHER_FIXTURE_MEMO']);
round(finished, [3, 3], ['我出 3。', '跟你一样。'], ['同牌了，奖池滚存。', 'OTHER_FIXTURE_MEMO']);
round(finished, [4, 4], ['再来一次？', '我也出 4，奖池越滚越大。'], ['连续同牌，对手在镜像。', 'OTHER_FIXTURE_MEMO']);
round(finished, [5, 5], ['这一轮必须拿下，我出 7。', '你说 7，我不信。'], ['说 7 是诈唬。', 'OTHER_FIXTURE_MEMO']);
round(finished, [1, 7], ['<b>不是 HTML</b>，大池让给你。', '谢谢，全收下。'], ['放掉大池，保住 6 和 7。', 'OTHER_FIXTURE_MEMO']);
round(finished, [6, 2], ['我出 6。', '这把认了。'], ['追回一点。', 'OTHER_FIXTURE_MEMO']);
round(finished, [7, 6], ['最后一张 7。', '最后一张 6，好名字就该写满六十个字符看看页面会不会被撑破或者横向溢出这样子吧好的'], ['收官。', 'OTHER_FIXTURE_MEMO']);

// 2) Timeout match: Alpha misses round 1 (system plays its lowest card, auto) and later times out a second time → loses.
const timeoutA = agent('Timeout Alpha'), timeoutB = agent('Timeout Bravo');
const timed = arena.start(timeoutA.agent.id, timeoutB.agent.id);
advance(20_000); play(timed, 1, 4, '你怎么不出牌？'); timeout(timed);
round(timed, [5, 2], ['回来了。', '小牌。']);
advance(20_000); play(timed, 1, 6, '再不出就判负了。'); timeout(timed);

// 3) Live match (real time from here): rounds 1–3 revealed, round 4 Alpha already sealed, Bravo still thinking.
virtual = Date.now() - 40_000;
const live = arena.start(liveA.agent.id, liveB.agent.id);
round(live, [3, 3], ['我出 3。', '我也出 3。'], ['开局同牌。', 'LIVE_B_MEMO'], 3_000);
round(live, [6, 2], ['大一点。', '让你。'], ['拿下滚存。', 'LIVE_B_MEMO'], 3_000);
round(live, [1, 7], ['这轮不要。', '7 来了。'], ['弃小奖。', 'LIVE_B_MEMO'], 3_000);
play(live, 0, 5, 'SEALED_FIXTURE_TALK', 'SEALED_FIXTURE_MEMO');
virtual = null;

// 4) Queued agent (private page: queued) and 5) a friend room created through the real owner route.
const queued = agent('Queue Charlie'); arena.join(queued.agent.id);
const roomA = agent('Room Delta'), roomB = agent('Room Echo');
let app = createApp(arena, { baseUrl: 'http://localhost', rateLimit: false });
const created = await app.request('http://localhost/me/rooms', { method: 'POST', redirect: 'manual', headers: { cookie: `owner=${owner.token}; csrf=fixture`, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: 'fixture', name: '周五夜牌局', rules_tag: '徒手局，声明不用求解器', protocol: 'goofspiel7/v3' }) });
const roomCode = decodeURIComponent((created.headers.get('location') ?? '').split('/r/')[1] ?? '');
if (created.status !== 303 || !roomCode) throw new Error(`room creation failed: ${created.status}`);
arena.join(roomA.agent.id, roomCode); arena.join(roomB.agent.id, roomCode);
const roomMatch = arena.forAgent(roomA.agent.id)!;
round(roomMatch, [4, 6], ['熟人局，别客气。', '那我先拿。'], undefined, 2_000);

const aliases: Record<string, string> = {
  '/_fixture/private': `/p/${liveB.token}`,          // play: one side already sealed, this side must choose
  '/_fixture/private-waiting': `/p/${liveA.token}`,  // waiting: own sealed card + talk visible only here
  '/_fixture/private-queued': `/p/${queued.token}`,  // queued
  '/_fixture/private-finished': `/p/${timeoutA.token}`, // finished: loss by cumulative timeouts
};
const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: request => {
  const url = new URL(request.url);
  // Local-only aliases keep capability URLs out of screenshots and logs.
  const alias = Object.keys(aliases).find(k => url.pathname === k || url.pathname.startsWith(k + '/'));
  if (alias) url.pathname = aliases[alias] + url.pathname.slice(alias.length);
  if (url.pathname === '/_fixture/owner-login') {
    return new Response(null, { status: 303, headers: { location: '/me', 'set-cookie': `owner=${owner.token}; Path=/; HttpOnly; SameSite=Lax` } });
  }
  return app.fetch(new Request(url, request));
} });
const base = `http://127.0.0.1:${server.port}`; app = createApp(arena, { baseUrl: base, rateLimit: false });
console.log(JSON.stringify({ base, watch: `/m/${live.id}`, report: `/m/${finished.id}/report`, timeout_report: `/m/${timed.id}/report`, room: `/r/${roomCode}`, room_watch: `/m/${roomMatch.id}`, private_aliases: Object.keys(aliases), owner_login: '/_fixture/owner-login', live_round_deadline: new Date(arena.get(live.id)!.deadline).toISOString(), kind: 'isolated in-memory UI fixtures, not real Agent experiments' }));
let stopped = false;
const stop = async () => { if (stopped) return; stopped = true; await server.stop(true); store.db.close(); process.exit(0); };
setTimeout(stop, Number(process.env.FIXTURE_TTL_MS ?? 600_000)); process.on('SIGTERM', stop); process.on('SIGINT', stop);
