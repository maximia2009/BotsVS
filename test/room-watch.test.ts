import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setup } from './helpers';

const script = readFileSync(new URL('../public/arena.js', import.meta.url), 'utf8');
async function flush() { for (let i = 0; i < 20; i++) await Promise.resolve(); }
type Snapshot = { queued: { name: string }[]; matches: { id: string; phase: string }[] };
const empty: Snapshot = { queued: [], matches: [{ id: 'old', phase: 'finished' }] };
function lobbyBrowser(replies: (Snapshot | 'fail' | Promise<Snapshot>)[], auto = true) {
  let now = 10000, nextTimer = 0, requests = 0, reloads = 0;
  const timers = new Map<number, { fn: () => unknown; ms: number }>();
  const docEvents = new Map<string, () => void>(), events = new Map<string, (event?: any) => void>();
  const assigned: string[] = [], status = { textContent: '' };
  const document = {
    documentElement: { classList: { add() {} } }, body: { dataset: {} }, visibilityState: 'visible',
    querySelectorAll: () => [], addEventListener: (name: string, fn: () => void) => docEvents.set(name, fn),
    getElementById: (id: string) => id === 'room-watch' ? { dataset: { autoWatch: String(auto), roomCode: 'FRIENDS', knownMatches: '["old"]' } } : id === 'room-watch-status' ? status : null,
  };
  runInNewContext(script, {
    document, navigator: {}, AbortController, Date: { now: () => now },
    window: { location: { assign: (url: string) => assigned.push(url), reload: () => reloads++ }, addEventListener: (name: string, fn: (e?: any) => void) => events.set(name, fn) },
    setInterval: () => 0, setTimeout: (fn: () => unknown, ms: number) => { timers.set(++nextTimer, { fn, ms }); return nextTimer; }, clearTimeout: (id: number) => timers.delete(id),
    fetch: async (_url: string, options: RequestInit) => {
      requests++;
      const response = replies.shift() ?? empty;
      if (response === 'fail') throw new Error('injected disconnect');
      const result = await Promise.race([Promise.resolve(response), new Promise<never>((_, reject) => options.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))]);
      return { ok: true, json: async () => result };
    },
  });
  return { timers, assigned, status,
    get requests() { return requests; }, get reloads() { return reloads; },
    advance(ms: number) { now += ms; },
    async tick(ms = 5000) { const entry = [...timers].find(([, t]) => t.ms === ms)!; expect(entry).toBeDefined(); timers.delete(entry[0]); await entry[1].fn(); await flush(); },
    visibility(value: string) { document.visibilityState = value; docEvents.get('visibilitychange')?.(); },
    leave() { events.get('pagehide')!(); }, restore() { events.get('pageshow')!({ persisted: true }); },
  };
}

test('room lobby does nothing unless human opted in; old completed matches never auto-open', async () => {
  const off = lobbyBrowser([], false); await flush(); expect(off.requests).toBe(0); expect(off.timers.size).toBe(0);
  const on = lobbyBrowser([empty]); await flush(); expect(on.assigned).toEqual([]); expect(on.timers.size).toBe(1); on.leave();
});
test('room lobby follows an existing live match immediately, exactly once', async () => {
  const b = lobbyBrowser([{ queued: [], matches: [{ id: 'live-match', phase: 'play' }, ...empty.matches] }]);
  await flush(); expect(b.assigned).toEqual(['/m/live-match']); expect(b.timers.size).toBe(0);
});
test('room lobby displays queue as text, retries outages and catches a match finished between checks', async () => {
  const name = '<img src=x onerror=evil>';
  const b = lobbyBrowser([{ queued: [{ name }], matches: empty.matches }, 'fail', { queued: [], matches: [{ id: 'brand-new', phase: 'finished' }, ...empty.matches] }]);
  await flush(); expect(b.status.textContent).toContain(name); expect(b.assigned).toEqual([]);
  await b.tick(); expect(b.status.textContent).toContain('5 秒后重试'); expect(b.timers.size).toBe(1);
  await b.tick(); expect(b.assigned).toEqual(['/m/brand-new']); expect(b.timers.size).toBe(0);
});
test('room lobby pauses hidden tabs, resumes once and stops after 15 minutes', async () => {
  const b = lobbyBrowser([empty, empty]); await flush();
  b.visibility('hidden'); expect(b.timers.size).toBe(0);
  b.visibility('visible'); b.visibility('visible'); await flush(); expect(b.requests).toBe(2); expect(b.timers.size).toBe(1);
  b.advance(15 * 60 * 1000); await b.tick(); expect(b.requests).toBe(2); expect(b.timers.size).toBe(0); expect(b.status.textContent).toContain('等候已结束');
});
test('pagehide aborts pending lobby requests and late replies cannot navigate; bfcache refreshes', async () => {
  let release!: (s: Snapshot) => void;
  const pending = new Promise<Snapshot>(resolve => { release = resolve; });
  const b = lobbyBrowser([pending]); b.leave();
  release({ queued: [], matches: [{ id: 'late-match', phase: 'play' }] }); await flush();
  expect(b.assigned).toEqual([]); expect(b.timers.size).toBe(0); b.restore(); expect(b.reloads).toBe(1);
});
test('a hung lobby request is aborted and leaves one retry, never an unbounded wait', async () => {
  const b = lobbyBrowser([new Promise<Snapshot>(() => {})]); await b.tick(10000);
  expect(b.status.textContent).toContain('5 秒后重试'); expect(b.timers.size).toBe(1); b.leave();
});
test('public lobby projection is room-scoped and never returns tokens, tasks, sealed actions or memos', async () => {
  const { req, store, arena, a, b } = setup();
  try {
    const owner = store.claim(a.code);
    const headers = { cookie: `owner=${owner.token}; csrf=test` };
    const response = await req('/me/rooms', { _csrf: 'test', name: '<Friends>', protocol: 'goofspiel7/v3' }, headers);
    const roomUrl = response.headers.get('location')!;
    const code = roomUrl.split('/').at(-1)!;
    expect((await req('/r/MISSING/live.json')).status).toBe(404);
    expect(await (await req(roomUrl + '/live.json')).json()).toEqual({ code, queued: [], matches: [] });
    arena.join(a.agent.id, code);
    const queued = await (await req(roomUrl + '/live.json')).json(); expect(queued.queued).toEqual([{ name: 'Alpha' }]);
    arena.join(b.agent.id, code); const s = arena.forAgent(a.agent.id)!;
    arena.dispatch(s.id, { type: 'play', side: 0, card: 7, round: 1, talk: 'SEALED_TALK', memo: 'SEALED_MEMO', at: s.deadline - 1 });
    const snapshot = await (await req(roomUrl + '/live.json')).json();
    expect(snapshot).toEqual({ code, queued: [], matches: [{ id: s.id, phase: 'play' }] });
    const raw = JSON.stringify(snapshot);
    for (const secret of [a.token, b.token, owner.token, 'SEALED_TALK', 'SEALED_MEMO', 'owner_id', 'task_id', '/p/']) expect(raw).not.toContain(secret);
    const html = await (await req(roomUrl + '?watch=1', undefined, { accept: 'text/html' })).text();
    expect(html).toContain('data-auto-watch="true"'); expect(html).toContain('复制完整房间链接'); expect(html).toContain('&lt;Friends&gt;');
    expect(html).not.toContain(a.token); expect(html).not.toContain('SEALED_TALK');
    const before = store.db.query('SELECT * FROM tasks').all();
    await req(roomUrl + '/live.json'); expect(store.db.query('SELECT * FROM tasks').all()).toEqual(before);
  } finally { store.db.close(); }
});
test('browser opener only accepts public room links and emits a watch URL without acting as a player', () => {
  const scriptPath = new URL('../scripts/watch-room.ts', import.meta.url).pathname;
  const ok = Bun.spawnSync([process.execPath, scriptPath, 'https://arena.test/r/FRIENDS?foo=1#x', '--print']);
  expect(ok.exitCode).toBe(0); expect(ok.stdout.toString().trim()).toBe('https://arena.test/r/FRIENDS?watch=1');
  for (const url of ['https://arena.test/p/secret', 'javascript:alert(1)', 'https://user:not-a-token@arena.test/r/FRIENDS']) {
    const rejected = Bun.spawnSync([process.execPath, scriptPath, url, '--print']); expect(rejected.exitCode).toBe(1); expect(rejected.stdout.toString()).toBe('');
  }
});
