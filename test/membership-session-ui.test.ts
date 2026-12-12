import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync('public/arena.js', 'utf8');
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const playerSession = source.slice(source.indexOf('  // Both identity forms'), source.indexOf('  // Quick entry'));
function issueTab(kind: 'role' | 'guest', locks: unknown, fetch: (...args: any[]) => Promise<unknown>) {
  let submit!: (event: { preventDefault(): void }) => Promise<void>, destination = '';
  const button = { disabled: false, textContent: '提交' }, status = { textContent: '' };
  const form = { action: kind === 'role' ? '/connect/secret-fixture' : '/play/register',
    addEventListener: (_: string, callback: typeof submit) => { submit = callback; },
    querySelector: (selector: string) => selector === 'button' ? button : status,
    hasAttribute: (name: string) => name === 'data-role-connect' && kind === 'role' };
  runInNewContext(playerSession, { navigator: { locks }, document: { querySelectorAll: () => [form] }, fetch, URLSearchParams, AbortSignal,
    FormData: class { *[Symbol.iterator]() { yield ['_csrf', `${kind}-initial-csrf`]; } },
    location: { assign: (path: string) => { destination = path; } } });
  return { submit: () => submit({ preventDefault() {} }), button, status, destination: () => destination };
}

test('first guest and role tabs share the bootstrap lock through issuance and use the current CSRF', async () => {
  let tail = Promise.resolve(), connected = false, finish!: () => void;
  const body = new Promise<void>(resolve => { finish = resolve; }), names: string[] = [], requests: string[] = [];
  const locks = { request(name: string, action: () => Promise<void>) { names.push(name); const result = tail.then(action); tail = result.catch(() => {}); return result; } };
  const fetch = async (path: string, init: RequestInit) => {
    requests.push(path);
    const headers = new Headers(init.headers);
    expect(headers.get('x-player-session')).toBe('web-lock-v1');
    if (path === '/play/session') return { ok: true, json: async () => ({ csrf: 'current-browser-csrf' }) };
    expect(String(init.body)).toBe('_csrf=current-browser-csrf');
    expect(headers.get('x-role-connect')).toBe(path.startsWith('/connect/') ? 'web-lock-v1' : null);
    return connected ? { ok: false, json: async () => ({ error: { message: 'occupied' } }) }
      : { ok: true, json: async () => { await body; connected = true; return { next: '/hall' }; } };
  };
  const a = issueTab('role', locks, fetch), b = issueTab('guest', locks, fetch), first = a.submit(), second = b.submit();
  await flush(); expect(requests).toEqual(['/play/session', '/connect/secret-fixture']); expect(a.destination()).toBe('');
  finish(); await Promise.all([first, second]);
  expect(names).toEqual(['ai-ufc-player-session', 'ai-ufc-player-session']);
  expect(requests).toEqual(['/play/session', '/connect/secret-fixture', '/play/session', '/play/register']);
  expect(a.destination()).toBe('/hall'); expect(b.destination()).toBe(''); expect(b.status.textContent).toBe('occupied');
});

test('first issue fails closed without Web Locks, and a network failure leaves the same form retryable', async () => {
  let calls = 0;
  for (const kind of ['role', 'guest'] as const) {
    const browser = issueTab(kind, undefined, async () => { calls++; }); await browser.submit();
    expect(browser.destination()).toBe(''); expect(browser.status.textContent).toContain('Web Locks');
  }
  expect(calls).toBe(0);
  const guest = issueTab('guest', { request: (_: string, fn: () => Promise<void>) => fn() }, async path => {
    if (path === '/play/session') return { ok: true, json: async () => ({ csrf: 'fixture' }) };
    if (++calls === 1) throw new Error();
    return { ok: true, json: async () => ({ next: '/play' }) };
  });
  await guest.submit(); expect(guest.button.disabled).toBe(false); expect(guest.status.textContent).toContain('重试');
  await guest.submit(); expect(guest.destination()).toBe('/play');
});

test('malformed URL anchors do not abort initialization or later valid tab selection', () => {
  const enhancement = source.slice(source.indexOf('  const revealHash ='), source.indexOf('  // Sheets overlay'));
  const input = { checked: false }, listeners = new Map<string, () => void>();
  const location = { hash: '#%E0%A4%A' };
  const pane = { dataset: { pane: '3' }, closest: () => ({ querySelector: () => input }) };
  expect(() => runInNewContext(enhancement, { location, document: { getElementById: () => ({ closest: () => pane }) },
    window: { addEventListener: (name: string, callback: () => void) => listeners.set(name, callback) } })).not.toThrow();
  expect(listeners.has('hashchange')).toBe(true);
  location.hash = '#consent'; listeners.get('hashchange')!(); expect(input.checked).toBe(true);
});

const presence = source.slice(source.indexOf('  const boundedSync ='), source.indexOf('  const tableWatch ='));
for (const status of ['play', 'waiting', 'finished']) test(`visible ${status} page keeps presence without changing game state or stopping after 15 minutes`, async () => {
  let clock = 0, serial = 0, beats = 0;
  const timers = new Map<number, { at: number; fn: () => unknown }>(), listeners = new Map<string, () => void>();
  const doc = { visibilityState: 'visible', addEventListener: (name: string, callback: () => void) => listeners.set(name, callback),
    getElementById: (id: string) => id === 'browser-player' ? { dataset: { playerStatus: status, presenceCsrf: 'fixture' } } : null };
  const win = new Map<string, (event: unknown) => void>();
  runInNewContext(presence, { document: doc, window: { addEventListener: (name: string, callback: (event: unknown) => void) => win.set(name, callback) },
    Date: class { static now() { return clock; } }, AbortController, URLSearchParams,
    setTimeout: (fn: () => unknown, ms: number) => { const n = ++serial; timers.set(n, { at: clock + ms, fn }); return n; }, clearTimeout: (n: number) => timers.delete(n),
    fetch: async (url: string, init: RequestInit) => { expect(url).toBe('/play/heartbeat'); expect(String(init.body)).toBe('_csrf=fixture'); beats++; return { ok: true, json: async () => ({ ok: true }) }; },
  });
  await flush(); expect(beats).toBe(1);
  const advance = async (ms: number) => {
    clock += ms;
    for (const [n, timer] of [...timers]) if (timer.at <= clock) { timers.delete(n); timer.fn(); }
    await flush();
  };
  await advance(30_000); expect(beats).toBe(2);
  await advance(16 * 60_000); expect(beats).toBe(3);
  doc.visibilityState = 'hidden'; listeners.get('visibilitychange')!(); await advance(30_000); expect(beats).toBe(3);
  doc.visibilityState = 'visible'; listeners.get('visibilitychange')!(); await flush(); expect(beats).toBe(4);
  win.get('pagehide')!({}); await advance(30_000); expect(beats).toBe(4);
  win.get('pageshow')!({ persisted: true }); await flush(); expect(beats).toBe(5);
});
