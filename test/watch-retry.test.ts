import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// Execute the actual shipped progressive-enhancement script, without a server or
// browser dependency. Only DOM, transport and timers are faked; its retry logic is real.
const script = readFileSync(new URL('../public/arena.js', import.meta.url), 'utf8');
type Fragment = 'fail' | 'live' | 'finished' | Promise<'fail' | 'live' | 'finished'>;
async function flush() { for (let i = 0; i < 20; i++) await Promise.resolve(); }
function browser(fragments: Fragment[], options: { preserveRules?: boolean; sse?: boolean; websocket?: boolean; failFirstPoll?: boolean; pollResponse?: Promise<{ phase: string; seq: number }> } = {}) {
  const timers = new Map<number, () => unknown>(), windowEvents = new Map<string, (event?: any) => void>();
  const docEvents = new Map<string, () => void>();
  let nextTimer = 1, fragmentRequests = 0, pollRequests = 0, reloads = 0;
  const status = { textContent: '', dataset: { state: '' } }, reportLink = { textContent: '进行中' };
  let markup = 'old-stage', focusRestores = 0;
  const rules = { id: 'stage-rules', open: !!options.preserveRules };
  const roundDetail = { id: 'round-detail-1', open: !!options.preserveRules };
  const summary = { id: 'stage-rules-toggle', getAttribute: () => null, focus: () => { focusRestores++; } };
  const container = {
    get innerHTML() { return markup; },
    set innerHTML(value: string) { markup = value; rules.open = false; roundDetail.open = false; },
    contains: (el: unknown) => el === summary,
    querySelectorAll: (selector: string) => selector === 'details[open][id]' ? [rules, roundDetail].filter(el => el.open) : [],
    querySelector(selector: string) {
      if (selector === '#round-detail-1') return roundDetail;
      if (selector === '#stage-rules') return rules;
      if (selector === '#stage-rules-toggle') return summary;
      return selector === '.stage.is-finished' && this.innerHTML === 'finished-stage' ? {} : null;
    },
  };
  const document = {
    documentElement: { classList: { add() {} } }, body: { dataset: { watch: 'example-match', transport: options.websocket ? 'websocket' : 'sse' } },
    visibilityState: 'visible', activeElement: options.preserveRules ? summary : null, querySelectorAll: () => [], addEventListener(name: string, fn: () => void) { docEvents.set(name, fn); },
    getElementById(id: string) { return ({ 'connection-status': status, 'report-link': reportLink, 'match-content': container } as Record<string, unknown>)[id] ?? null; },
  };
  class FakeEventSource {
    static CLOSED = 2;
    static instance: FakeEventSource;
    readyState = 1; closed = false; onerror?: () => void;
    listeners = new Map<string, (event: { data: string }) => unknown>();
    constructor(_url: string) { FakeEventSource.instance = this; }
    addEventListener(name: string, fn: (event: { data: string }) => unknown) { this.listeners.set(name, fn); }
    close() { this.closed = true; this.readyState = 2; }
    async state(phase = 'finished', seq = 14) { await this.listeners.get('state')!({ data: JSON.stringify({ phase, seq }) }); await flush(); }
  }
  class FakeWebSocket {
    static instance: FakeWebSocket;
    closed = false; onerror?: () => void; onclose?: () => void; onmessage?: (event: { data: string }) => unknown;
    constructor(_url: string) { FakeWebSocket.instance = this; }
    close() { if (!this.closed) { this.closed = true; this.onclose?.(); } }
    async state(phase = 'finished', seq = 14) { await this.onmessage!({ data: JSON.stringify({ phase, seq }) }); await flush(); }
  }
  const window = { WebSocket: FakeWebSocket, location: { reload() { reloads++; } }, ...(options.sse === false ? {} : { EventSource: FakeEventSource }), addEventListener(name: string, fn: (event?: any) => void) { windowEvents.set(name, fn); } };
  const abortable = <T>(value: T | Promise<T>, signal?: AbortSignal) => new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error('request aborted'));
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener('abort', abort, { once: true });
    Promise.resolve(value).then(resolve, reject).finally(() => signal?.removeEventListener('abort', abort));
  });
  runInNewContext(script, {
    document, window, AbortController, WebSocket: FakeWebSocket, location: { protocol: 'https:', host: 'arena.test' }, EventSource: FakeEventSource, navigator: {}, CSS: { escape: (text: string) => text },
    setInterval: () => -1, setTimeout: (fn: () => unknown) => { const id = nextTimer++; timers.set(id, fn); return id; }, clearTimeout: (id: number) => timers.delete(id),
    fetch: async (url: string, init: { signal?: AbortSignal } = {}) => {
      if (url.endsWith('/fragment')) {
        fragmentRequests++; const outcome = await abortable(fragments.shift() ?? 'finished', init.signal);
        if (outcome === 'fail') throw new Error('injected fragment outage');
        return { ok: true, text: async () => outcome === 'finished' ? 'finished-stage' : 'live-stage' };
      }
      pollRequests++;
      if (options.failFirstPoll && pollRequests === 1) throw new Error('injected JSON outage');
      const result = options.pollResponse ?? { phase: 'finished', seq: 14 };
      return { ok: true, json: () => abortable(result, init.signal) };
    },
  });
  return {
    container, status, reportLink, timers, rules, roundDetail,
    get focusRestores() { return focusRestores; },
    get socket() { return FakeWebSocket.instance; },
    get source() { return FakeEventSource.instance; },
    get fragmentRequests() { return fragmentRequests; }, get pollRequests() { return pollRequests; },
    async retry() { const [id, fn] = timers.entries().next().value!; timers.delete(id); await fn(); await flush(); },
    visibility(value: string) { document.visibilityState = value; docEvents.get('visibilitychange')?.(); },
    leave() { windowEvents.get('pagehide')!(); },
    restore(persisted: boolean) { windowEvents.get('pageshow')!({ persisted }); },
    get reloads() { return reloads; },
  };
}

test('background spectators close transport and resume with fresh state', async () => {
  const b = browser(['live', 'live', 'live'], { websocket: true, pollResponse: Promise.resolve({ phase: 'play', seq: 1 }) });
  await b.socket.state('play', 1);
  const old = b.socket;
  b.visibility('hidden'); expect(old.closed).toBe(true); expect(b.timers.size).toBe(0);
  await old.state('play', 2); expect(b.fragmentRequests).toBe(1); expect(b.pollRequests).toBe(0);
  b.visibility('visible'); await flush(); expect(b.socket).not.toBe(old);
  const current = b.socket;
  old.onclose!(); await old.state('finished', 99);
  expect(current.closed).toBe(false); expect(b.pollRequests).toBe(0);
  expect(b.fragmentRequests).toBe(2); b.leave();
});

test('hidden polling spectators stop retries and ignore late replies', async () => {
  let release!: (value: { phase: string; seq: number }) => void;
  const pending = new Promise<{ phase: string; seq: number }>(resolve => { release = resolve; });
  const b = browser(['live'], { sse: false, pollResponse: pending });
  b.visibility('hidden'); release({ phase: 'play', seq: 1 }); await flush();
  expect(b.fragmentRequests).toBe(0); expect(b.timers.size).toBe(0);
  b.visibility('visible'); await flush(); expect(b.fragmentRequests).toBe(1); b.leave();
});

test('returning spectators do not wait for an abandoned background fragment', async () => {
  const b = browser([new Promise(() => {}), 'live'], { websocket: true });
  const reading = b.socket.state('play', 1); await flush();
  expect(b.fragmentRequests).toBe(1);
  b.visibility('hidden'); await flush();
  b.visibility('visible'); await flush();
  expect(b.fragmentRequests).toBe(2);
  expect(b.container.innerHTML).toBe('live-stage');
  expect(b.socket.closed).toBe(false);
  await reading; b.leave();
});

test('returning polling spectators do not wait for an abandoned JSON body', async () => {
  const options = { sse: false, pollResponse: new Promise<{ phase: string; seq: number }>(() => {}) };
  const b = browser(['live'], options); await flush();
  b.visibility('hidden'); await flush();
  options.pollResponse = Promise.resolve({ phase: 'play', seq: 2 });
  b.visibility('visible'); await flush();
  expect(b.pollRequests).toBe(2);
  expect(b.container.innerHTML).toBe('live-stage'); b.leave();
});

test('live fragment updates preserve the rules disclosure and keyboard focus', async () => {
  const b = browser(['live'], { preserveRules: true });
  await b.source.state('play', 1);
  expect(b.container.innerHTML).toBe('live-stage');
  expect(b.rules.open).toBe(true);
  expect(b.roundDetail.open).toBe(true);
  expect(b.focusRestores).toBe(1);
  b.leave();
});

test('a live WebSocket fragment failure retries without waiting for another game action', async () => {
  const b = browser(['fail', 'fail', 'live'], { websocket: true, pollResponse: Promise.resolve({ phase: 'play', seq: 1 }) });
  await b.socket.state('play', 1);
  expect(b.socket.closed).toBe(false);
  expect(b.timers.size).toBe(1);
  await b.retry();
  expect(b.container.innerHTML).toBe('old-stage');
  expect(b.timers.size).toBe(1);
  await b.retry();
  expect(b.container.innerHTML).toBe('live-stage');
  expect(b.status.dataset.state).toBe('live');
  b.leave();
});

test('hibernatable WebSocket terminal messages retain fragment retry and close only after render', async () => {
  const b = browser(['fail', 'fail', 'finished'], { websocket: true });
  await b.socket.state();
  expect(b.socket.closed).toBe(true); expect(b.timers.size).toBe(1);
  expect(b.status.dataset.state).toBe('error');
  await b.retry();
  expect(b.container.innerHTML).toBe('finished-stage'); expect(b.timers.size).toBe(0);
  expect(b.status.dataset.state).toBe('finished');
});

test('WebSocket error plus close starts one polling loop, pagehide never restarts it', async () => {
  const b = browser(['live'], { websocket: true, pollResponse: Promise.resolve({ phase: 'play', seq: 1 }) });
  b.socket.onerror!(); await flush();
  expect(b.pollRequests).toBe(1); expect(b.timers.size).toBe(1);
  b.socket.onclose!(); await flush(); expect(b.pollRequests).toBe(1);
  b.leave(); expect(b.timers.size).toBe(0);
});

test('bfcache return refreshes a stopped live board, ordinary pageshow does not reload', () => {
  const b = browser([]);
  b.restore(false); expect(b.reloads).toBe(0);
  b.leave(); b.restore(true); expect(b.reloads).toBe(1);
});

test('a reconnecting SSE transport immediately falls back to one polling loop', async () => {
  const b = browser(['live'], { pollResponse: Promise.resolve({ phase: 'play', seq: 1 }) });
  b.source.readyState = 0; // Native EventSource normally stays CONNECTING on a network error.
  b.source.onerror!(); await flush();
  expect(b.source.closed).toBe(true); expect(b.pollRequests).toBe(1); expect(b.timers.size).toBe(1);
  expect(b.status.dataset.state).toBe('fallback');
  b.source.onerror!(); await flush();
  expect(b.pollRequests).toBe(1); expect(b.timers.size).toBe(1);
  b.leave();
});

test('P2-7: terminal SSE fragment failures keep retrying same seq until final board is applied', async () => {
  const b = browser(['fail', 'fail', 'finished']);
  await b.source.state();
  expect(b.container.innerHTML).toBe('old-stage'); expect(b.fragmentRequests).toBe(2);
  expect(b.timers.size).toBe(1); expect(b.status.textContent).not.toContain('本局已结束');
  await b.retry(); expect(b.fragmentRequests).toBe(3); expect(b.container.innerHTML).toBe('finished-stage');
  expect(b.status.textContent).toContain('本局已结束'); expect(b.reportLink.textContent).toBe('查看战报'); expect(b.source.closed).toBe(true); expect(b.timers.size).toBe(0);
});

test('P2-7: polling-only terminal render retries both stale and failed fragments; stops only on applied finished stage', async () => {
  const b = browser(['live', 'fail', 'finished'], { sse: false }); await flush();
  expect(b.container.innerHTML).toBe('live-stage'); expect(b.timers.size).toBe(1);
  await b.retry(); expect(b.container.innerHTML).toBe('live-stage'); expect(b.timers.size).toBe(1);
  await b.retry(); expect(b.container.innerHTML).toBe('finished-stage'); expect(b.timers.size).toBe(0); expect(b.pollRequests).toBe(3);
});

test('P2-7: final SSE during in-flight render cannot be lost; failed fallback JSON retains retry', async () => {
  let release!: (value: 'fail') => void;
  const pending = new Promise<'fail'>(resolve => { release = resolve; });
  const b = browser([pending, 'finished'], { failFirstPoll: true });
  const earlier = b.source.state('play', 13); await flush();
  await b.source.state('finished', 14); expect(b.timers.size).toBe(1); expect(b.container.innerHTML).toBe('old-stage');
  release('fail'); await earlier; await flush();
  expect(b.container.innerHTML).toBe('finished-stage'); expect(b.timers.size).toBe(0); expect(b.source.closed).toBe(true);
});

test('P2-7: pagehide cancels terminal recovery retries', async () => {
  const b = browser(['fail', 'fail']); await b.source.state(); expect(b.timers.size).toBe(1);
  b.leave(); expect(b.timers.size).toBe(0); expect(b.source.closed).toBe(true);
});


test('P2-7: late poll response cannot overwrite an applied final status or restart rendering', async () => {
  let release!: (value: { phase: string; seq: number }) => void;
  const pollResponse = new Promise<{ phase: string; seq: number }>(resolve => { release = resolve; });
  const b = browser(['fail', 'finished', 'fail'], { pollResponse });
  await b.source.state(); expect(b.container.innerHTML).toBe('old-stage'); expect(b.pollRequests).toBe(1);
  await b.source.state(); expect(b.container.innerHTML).toBe('finished-stage'); expect(b.status.textContent).toContain('本局已结束');
  release({ phase: 'finished', seq: 14 }); await flush();
  expect(b.fragmentRequests).toBe(2); expect(b.status.textContent).toContain('本局已结束'); expect(b.timers.size).toBe(0);
});
