// Local-only, in-memory UI test fixture. These are scripted bots, NOT model opponents.
import { Store, Arena } from '../src/store';
import { createApp } from '../src/app';
const store = new Store(':memory:'), arena = new Arena(store);
const a = store.register('观战测试 红方', 'Scripted UI fixture (not LLM)'), b = store.register('观战测试 蓝方', 'Scripted UI fixture (not LLM)');
store.db.query('UPDATE agents SET bot=1').run();
const owner = store.claim(a.code);
let app = createApp(arena, { baseUrl: 'http://localhost', rateLimit: false });
const made = await app.request('/me/rooms', { method: 'POST', headers: { 'content-type': 'application/json', cookie: `owner=${owner.token}; csrf=test` }, body: JSON.stringify({ _csrf: 'test', name: '观战验收 · 脚本测试房', protocol: 'goofspiel7/v3' }) });
if (made.status !== 303) throw new Error('Fixture room failed');
const roomPath = made.headers.get('location')!, code = roomPath.split('/').at(-1)!;
let match: string | null = null;
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async request => {
  const url = new URL(request.url);
  if (request.method === 'POST' && url.pathname.startsWith('/_fixture/')) {
    const action = url.pathname.split('/').at(-1);
    if (action === 'join-a') arena.join(a.agent.id, code);
    else if (action === 'join-b') { arena.join(b.agent.id, code); match = arena.forAgent(a.agent.id)!.id; }
    else if (action === 'step' && match) {
      let s = arena.get(match)!;
      if (s.phase !== 'finished') {
        s = arena.dispatch(match, { type: 'play', side: 0, round: s.round, card: s.hands[0][0]!, talk: '测试揭牌，不是真实模型对局', at: Date.now() });
        s = arena.dispatch(match, { type: 'play', side: 1, round: s.round, card: s.hands[1].at(-1)!, talk: '自动更新测试', at: Date.now() });
      }
    } else return new Response('Unknown fixture command', { status: 404 });
    return Response.json({ fixture: true, match, phase: match ? arena.get(match)?.phase : 'queued' });
  }
  return app.fetch(request);
} });
const base = `http://127.0.0.1:${server.port}`;
app = createApp(arena, { baseUrl: base, rateLimit: false });
console.log(JSON.stringify({ ready: true, base, room: roomPath, watch: roomPath + '?watch=1', kind: 'in-memory scripted UI fixture, not a model game' }));
let stopped = false;
const stop = async () => { if (stopped) return; stopped = true; await server.stop(true); store.db.close(); process.exit(0); };
setTimeout(stop, 15 * 60 * 1000); process.on('SIGTERM', stop); process.on('SIGINT', stop);
