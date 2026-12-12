import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../public/arena.js', import.meta.url), 'utf8');
async function sync(nextKey: string, options: { status?: number; focusHistory?: boolean } = {}) {
  let replacements = 0, reloads = 0, focusRestores = 0;
  const dataset = { playerStatus: 'play', playerRevision: 'match-id:0', editKey: 'id:1:play' };
  const message = { textContent: '' };
  let content = 'chosen card 6 and unfinished talk';
  const detail = { id: 'round-detail-1', open: !!options.focusHistory };
  const summary = { id: 'round-toggle-1', focus() { focusRestores++; } };
  const turn = { dataset: { turnState: 'play', opponentSubmitted: 'false' } };
  const incomingTurn = { dataset: { turnState: 'play', opponentSubmitted: 'true' }, querySelector: () => null };
  Object.assign(turn, { querySelector: () => null });
  const player = { dataset,
    querySelectorAll: (selector: string) => selector === 'details[open][id]' && detail.open ? [detail] : [],
    querySelector: (selector: string) => selector === '.turn-status' ? turn : selector === '#round-detail-1' ? detail : selector === '#round-toggle-1' ? summary : null,
    contains: (el: unknown) => el === summary, addEventListener() {},
    get innerHTML() { return content; }, set innerHTML(value: string) { replacements++; content = value; detail.open = false; } };
  const document = { documentElement: { classList: { add() {} } }, body: { dataset: {} }, visibilityState: 'visible', activeElement: options.focusHistory ? summary : null,
    querySelectorAll: () => [], addEventListener() {}, getElementById: (id: string) => ({ 'browser-player': player, 'player-sync': message }[id] ?? null) };
  runInNewContext(script, { document, navigator: {}, AbortController, Date, CSS: { escape: (text: string) => text },
    DOMParser: class { parseFromString() { return { getElementById: () => ({ dataset: { ...dataset, editKey: nextKey }, innerHTML: 'new round form', querySelector: (selector: string) => selector === '.turn-status' ? incomingTurn : null }) }; } },
    window: { location: { reload() { reloads++; } }, addEventListener() {} },
    setInterval: () => 0, setTimeout: () => 0, clearTimeout() {},
    fetch: async () => ({ ok: !options.status, status: options.status, headers: { get: () => '9' }, json: async () => ({ status: 'play', revision: 'match-id:1', html: '<article/>' }) }),
  });
  for (let i = 0; i < 20; i++) await Promise.resolve();
  return { replacements, reloads, content, message: message.textContent, historyOpen: detail.open, focusRestores, opponentSubmitted: turn.dataset.opponentSubmitted };
}

test('same-round opponent activity preserves the chosen card, draft talk and DOM', async () => {
  const state = await sync('id:1:play');
  expect(state.replacements).toBe(0); expect(state.reloads).toBe(0); expect(state.content).toContain('chosen card 6');
  expect(state.opponentSubmitted).toBe('true');
});
test('next-round updates replace only the player region, never the page', async () => {
  const state = await sync('id:2:play'); expect(state.replacements).toBe(1); expect(state.reloads).toBe(0); expect(state.content).toBe('new round form');
});
test('next-round updates preserve expanded history and its keyboard focus', async () => {
  const state = await sync('id:2:play', { focusHistory: true });
  expect(state.replacements).toBe(1);
  expect(state.historyOpen).toBe(true);
  expect(state.focusRestores).toBe(1);
});

test('rate limits preserve the form and communicate server backoff', async () => {
  const state = await sync('id:1:play', { status: 429 }); expect(state.replacements).toBe(0); expect(state.message).toContain('30 秒后');
});

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
function transportBrowser(options: { seated?: boolean; local?: boolean; waitingStatus?: string } = {}) {
  let now = 0, serial = 0, reads = 0, beats = 0, replacements = 0, preventedSubmits = 0;
  const timers = new Map<number, { at: number; fn: () => unknown }>();
  const events = new Map<string, (event?: any) => unknown>();
  const windowEvents = new Map<string, (event?: any) => unknown>();
  let onSubmit: (event: any) => Promise<void>;
  const pending: ((value: any) => void)[] = [];
  let hold = false, holdBeat = false, beatResolve: ((value: any) => void) | undefined, postResolve: ((value: any) => void) | undefined;
  const dataset = { presenceCsrf: 'csrf', playerStatus: options.waitingStatus ?? (options.seated ? 'bot_pending' : 'play'), playerTransport: options.local ? 'poll' : 'websocket', playerRevision: 'old', editKey: 'm:1:play' };
  const fields = [{ name: 'card', value: '6', checked: true }, { name: 'talk', value: 'draft talk' }, { name: 'memo', value: 'private draft' }];
  const message = { textContent: '' }, ahead = { textContent: '1' }, estimate = { textContent: '预计 90 秒' };
  const lease = { dataset: { deadline: '90000' }, dateTime: '' };
  let focusRestores = 0;
  const cancel = { id: 'cancel-wait', focus() { focusRestores++; } };
  const controls: Record<string, unknown> = { '#wait-expiry time': lease, '#wait-ahead': ahead, '#wait-estimate': estimate, '#cancel-wait': cancel };
  const player = { dataset, contains: (el: unknown) => el === cancel,
    querySelectorAll: (selector: string) => ['[data-scroll-region]', 'details[open][id]', '.hall-seat'].includes(selector) ? [] : fields,
    querySelector: (selector: string) => controls[selector] ?? (selector === 'input[name="_csrf"]' ? { value: 'csrf' } : null),
    addEventListener(_name: string, fn: any) { onSubmit = fn; },
    get innerHTML() { return 'form'; }, set innerHTML(_value: string) { replacements++; },
  };
  // Exercise the waiting transport alone; membership-session-ui tests the separate presence loop.
  let foundPlayer = false;
  const document = { documentElement: { classList: { add() {} } }, body: { dataset: {} }, visibilityState: 'visible',
    activeElement: options.waitingStatus === 'standby' ? cancel : null,
    querySelectorAll: () => [], addEventListener(name: string, fn: any) { events.set(name, fn); },
    getElementById: (id: string) => {
      if (id === 'browser-player') { if (foundPlayer) return player; foundPlayer = true; return null; }
      return id === 'player-sync' ? message : null;
    } };
  const sockets: FakeSocket[] = [];
  class FakeSocket {
    closed = false; onmessage?: (event: any) => void; onclose?: () => void; onerror?: () => void;
    constructor(public url: string) { sockets.push(this); }
    close() { if (!this.closed) { this.closed = true; this.onclose?.(); } }
    message(full = false) { this.onmessage?.({ data: JSON.stringify({ type: 'sync', full }) }); }
  }
  class Form { constructor(public action = 'https://arena.test/play/play') {} querySelectorAll() { return []; } }
  const snapshot = (status = dataset.playerStatus, key = dataset.editKey, revision = 'new') => ({ status, revision, html: JSON.stringify({ ...dataset, playerRevision: revision, playerStatus: status, editKey: key }) });
  const response = (data: any) => ({ ok: true, status: 200, json: async () => data });
  const urls: string[] = [];
  runInNewContext(script, { document, navigator: {}, AbortController, Date, URL, URLSearchParams, HTMLFormElement: Form, CSS: { escape: (id: string) => id },
    FormData: class { *[Symbol.iterator]() { yield ['card', '6']; yield ['talk', 'draft talk']; yield ['memo', 'private draft']; } },
    DOMParser: class { parseFromString(html: string) { return { getElementById: () => ({ dataset: JSON.parse(html), innerHTML: 'new form', querySelector: () => null }) }; } },
    window: { WebSocket: FakeSocket, location: { assign() {} }, addEventListener(name: string, fn: any) { windowEvents.set(name, fn); } },
    WebSocket: FakeSocket, location: { protocol: 'https:', host: 'arena.test' },
    setInterval: () => 0, setTimeout: (fn: () => unknown, ms: number) => { const id = ++serial; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimeout: (id: number) => timers.delete(id),
    fetch: async (url: string) => {
      urls.push(url);
      if (url === '/play/heartbeat') { beats++; return holdBeat ? new Promise(resolve => { beatResolve = resolve; }) : response({ ok: true }); }
      if (url.endsWith('/play/play')) return new Promise(resolve => { postResolve = resolve; });
      reads++;
      if (hold) return new Promise(resolve => pending.push(resolve));
      return response(snapshot());
    },
  });
  return { player, sockets, fields, urls, timers, message, ahead, estimate, lease,
    get focusRestores() { return focusRestores; },
    get reads() { return reads; }, get beats() { return beats; }, get replacements() { return replacements; },
    get preventedSubmits() { return preventedSubmits; },
    async advance(ms: number) {
      const until = now + ms;
      for (;;) {
        const next = [...timers].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        now = next[1].at; timers.delete(next[0]); void next[1].fn(); await flush();
      }
      now = until; await flush();
    },
    hold(value = true) { hold = value; },
    holdHeartbeat() { holdBeat = true; },
    async failHeartbeat(status: number) { holdBeat = false; beatResolve!({ ok: false, status }); await flush(); },
    async resolve(status = dataset.playerStatus, key = dataset.editKey, revision = 'new', patch = {}) { pending.shift()!(response({ ...snapshot(status, key, revision), ...patch })); await flush(); },
    async fail(status = 503, retry = '60') { pending.shift()!({ ok: false, status, headers: { get: () => retry } }); await flush(); },
    submit(action?: string) { return onSubmit!({ target: new Form(action), preventDefault() { preventedSubmits++; } }); },
    finishPost() { postResolve!({ ok: true, url: 'https://arena.test/play', text: async () => JSON.stringify(dataset) }); },
    async visibility(visible: boolean) { document.visibilityState = visible ? 'visible' : 'hidden'; events.get('visibilitychange')!(); await flush(); },
    leave() { windowEvents.get('pagehide')!(); },
    restore() { windowEvents.get('pageshow')!({ persisted: true }); },
  };
}

test('owner claim forms keep native navigation without touching player transport or drafts', async () => {
  for (const seated of [false, true]) {
    const b = transportBrowser({ seated }); await flush();
    b.sockets[0].message(); await b.advance(50);
    const requests = b.urls.length, replacements = b.replacements;
    await b.submit('https://arena.test/account/claim-link');
    expect(b.preventedSubmits).toBe(0);
    expect(b.urls.length).toBe(requests);
    expect(b.replacements).toBe(replacements);
    expect(b.fields.map(f => f.value)).toEqual(['6', 'draft talk', 'private draft']);
    expect(b.message.textContent).not.toContain('提交未确认');
    b.leave();
  }
});

test('private socket coalesces bursts, preserves drafts, and healthy matches have no polling or heartbeats', async () => {
  const b = transportBrowser(); await flush();
  expect(b.sockets[0].url).toBe('wss://arena.test/play/socket');
  b.sockets[0].message(true); b.sockets[0].message(); b.sockets[0].message();
  await b.advance(50); expect(b.reads).toBe(2); expect(b.replacements).toBe(0);
  expect(b.fields.map(f => f.value)).toEqual(['6', 'draft talk', 'private draft']);
  await b.advance(180000); expect(b.reads).toBe(2); expect(b.beats).toBe(0); expect(b.timers.size).toBe(0);
  b.leave();
});

test('events during an HTTP read or submit are drained afterwards, including full reconnect sync', async () => {
  const b = transportBrowser(); await flush(); b.sockets[0].message(true); await b.advance(50);
  b.hold(); b.sockets[0].message(); await b.advance(50); expect(b.reads).toBe(3);
  b.sockets[0].message(); await b.resolve(); await b.advance(50); expect(b.reads).toBe(4);
  await b.resolve(); b.hold(false);
  const posting = b.submit(); await flush(); b.sockets[0].message(); await b.advance(50); expect(b.reads).toBe(4);
  b.finishPost(); await posting; await b.advance(50); expect(b.reads).toBe(5);
  expect(b.urls.at(-1)).toBe('/play/status?revision=');
  expect(b.fields.map(f => f.value)).toEqual(['6', 'draft talk', 'private draft']);
  b.leave();
});

test('hidden/pagehide stop transport; foreground/BFCache always fetch a full snapshot', async () => {
  const b = transportBrowser({ seated: true }); await flush(); b.sockets[0].message(true); await b.advance(50);
  await b.visibility(false); expect(b.sockets.at(-1)!.closed).toBe(true); const reads = b.reads;
  await b.advance(120000); expect(b.reads).toBe(reads); expect(b.beats).toBe(0);
  await b.visibility(true); expect(b.beats).toBe(1); await b.advance(50); expect(b.urls.at(-1)).toBe('/play/status?revision=');
  b.sockets.at(-1)!.message(true); await b.advance(50);
  await b.advance(40000); expect(b.beats).toBe(2);
  b.leave(); await b.advance(120000); expect(b.beats).toBe(2);
  b.restore(); await flush(); expect(b.beats).toBe(3); await b.advance(50); expect(b.urls.at(-1)).toBe('/play/status?revision='); b.leave();
});

test('socket failure polls every 3s while reconnect backs off; local Bun never attempts a socket', async () => {
  const b = transportBrowser(); await flush(); b.sockets[0].message(true); await b.advance(50);
  b.sockets[0].onerror!(); b.sockets[0].onclose!(); const before = b.reads;
  await b.advance(2999); expect(b.reads).toBe(before);
  await b.advance(1); expect(b.reads).toBe(before + 1);
  await b.advance(27000); expect(b.reads).toBe(before + 10); expect(b.sockets).toHaveLength(2);
  b.sockets[1].message(true); await b.advance(50); const healthy = b.reads;
  await b.advance(90000); expect(b.reads).toBe(healthy); b.leave();
  const local = transportBrowser({ local: true }); await flush(); await local.advance(30050);
  expect(local.sockets).toHaveLength(0); expect(local.reads).toBe(11);
  expect(local.urls[0]).toBe('/play/status?revision=');
  expect(local.urls.slice(1).every(url => url === '/play/status?revision=new')).toBe(true);
  local.leave();
});

test('terminal snapshot closes the socket and cancels all player timers', async () => {
  const b = transportBrowser(); await flush(); b.sockets[0].message(true); await b.advance(50);
  b.hold(); b.sockets[0].message(); await b.advance(50); await b.resolve('finished', 'end');
  expect(b.sockets[0].closed).toBe(true); expect(b.timers.size).toBe(0);
  const reads = b.reads; await b.advance(120000); expect(b.reads).toBe(reads);
});


test('stale reads cannot overwrite a submit and a late hidden response cannot finish the foreground session', async () => {
  const b = transportBrowser(); await flush(); b.sockets[0].message(true); await b.advance(50);
  b.hold(); b.sockets[0].message(); await b.advance(50);
  const posting = b.submit(); await flush();
  await b.resolve('waiting', 'm:1:waiting'); expect(b.replacements).toBe(0);
  b.finishPost(); await posting; await b.advance(50);
  await b.visibility(false); await b.resolve('finished', 'end');
  expect(b.player.dataset.playerStatus).toBe('play');
  b.hold(false); await b.visibility(true); await b.advance(50);
  expect(b.urls.at(-1)).toBe('/play/status?revision='); expect(b.sockets).toHaveLength(2); b.leave();
});

test('HTTP failure with a live socket switches to one retry loop and honors long Retry-After', async () => {
  const b = transportBrowser(); await flush(); b.sockets[0].message(true); await b.advance(50);
  b.hold(); b.sockets[0].message(); await b.advance(50); await b.fail(429, '90');
  expect(b.sockets[0].closed).toBe(true); const before = b.reads;
  await b.advance(89999); expect(b.reads).toBe(before);
  b.hold(false); await b.advance(51); expect(b.reads).toBe(before + 1); b.leave();
});

test('late authentication failure from a hidden generation cannot terminate the restored session', async () => {
  const b = transportBrowser(); await flush(); b.sockets[0].message(true); await b.advance(50);
  b.hold(); b.sockets[0].message(); await b.advance(50);
  await b.visibility(false); await b.visibility(true);
  await b.fail(401); b.hold(false); await b.advance(50);
  expect(b.sockets.at(-1)!.closed).toBe(false);
  expect(b.message.textContent).toBe('');
  expect(b.urls.at(-1)).toBe('/play/status?revision='); b.leave();
});

test('seated socket reconnect renews once, then returns to the 40s cadence', async () => {
  const b = transportBrowser({ seated: true }); await flush(); b.sockets[0].message(true); await b.advance(50);
  b.sockets[0].onclose!(); await b.advance(30000);
  b.sockets[1].message(true); await flush(); expect(b.beats).toBe(1);
  b.sockets[1].message(); await b.advance(39999); expect(b.beats).toBe(1);
  await b.advance(1); expect(b.beats).toBe(2); b.leave();
});

test('late heartbeat authentication failure cannot stop a restored foreground session', async () => {
  const b = transportBrowser({ seated: true }); await flush();
  b.sockets[0].message(true); await b.advance(50);
  b.holdHeartbeat(); await b.advance(40000);
  await b.visibility(false); await b.visibility(true);
  await b.failHeartbeat(401); await b.advance(50);
  expect(b.sockets.at(-1)!.closed).toBe(false);
  expect(b.message.textContent).toBe('');
  await b.advance(40000); expect(b.beats).toBe(2); b.leave();
});

test('invalid HTTP session stops reconnecting without replacing drafts', async () => {
  const b = transportBrowser(); await flush(); b.sockets[0].message(true); await b.advance(50);
  b.hold(); b.sockets[0].message(); await b.advance(50); await b.fail(401);
  expect(b.sockets[0].closed).toBe(true); expect(b.timers.size).toBe(0); expect(b.replacements).toBe(0);
  expect(b.message.textContent).toContain('会话已失效'); b.leave();
});

test('standby updates estimate and lease in place, then restores cancel focus on promotion', async () => {
  const b = transportBrowser({ waitingStatus: 'standby' }); await flush();
  const ws = b.sockets[0], before = b.replacements, focuses = b.focusRestores;
  b.hold(); ws.message(true); await b.advance(50);
  // Even a full reconnect carrying the same fragment revision must not replace the focused form.
  await b.resolve('standby', 'm:1:play', 'new', { expires_at: 120000, standby: { ahead: 0, estimated_wait_seconds: 27 } });
  expect(b.replacements).toBe(before);
  expect(b.focusRestores).toBe(focuses);
  expect([b.ahead.textContent, b.estimate.textContent, b.lease.dataset.deadline]).toEqual(['0', '预计 27 秒', '120000']);
  ws.message(); await b.advance(50); await b.resolve('waiting_opponent', '1:waiting_opponent', 'promoted');
  expect(b.replacements).toBe(before + 1);
  expect(b.focusRestores).toBe(focuses + 1);
  b.leave();
});

test('standby renews like a seat; expiry and cancellation stop the waiting transport', async () => {
  for (const terminal of ['expired', 'cancelled']) {
    const b = transportBrowser({ waitingStatus: 'standby' }); await flush();
    b.sockets[0].message(true); await b.advance(50);
    await b.advance(40000); expect(b.beats).toBe(1);
    b.hold(); b.sockets[0].message(); await b.advance(50); await b.resolve(terminal, 'end');
    expect(b.sockets[0].closed).toBe(true); expect(b.timers.size).toBe(0);
    await b.advance(120000); expect(b.beats).toBe(1);
  }
});
