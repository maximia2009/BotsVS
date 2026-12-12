import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../public/arena.js', import.meta.url), 'utf8');
const round = (n: number) => ({ round: n, prize: n, pot: n, talks: ['<img onerror=bad>', ''], bids: [n, 8 - n], winner: 1, scores: [0, n], carryOut: 0 });
const payload = (count = 0, phase = 'play') => ({ phase, players: [{ name: '<Red>' }, { name: 'Blue & Co' }],
  rounds: Array.from({ length: count }, (_, i) => round(i + 1)), result: phase === 'finished' ? { scores: [0, count], winner: 1, reason: 'normal' } : null });
async function flush() { for (let i = 0; i < 20; i++) await Promise.resolve(); }
function browser(initial = payload(), folded = false) {
  let data = initial, now = 0, nextTimer = 0, requests = 0, reloads = 0;
  const timers = new Map<number, { at: number; fn: () => unknown }>();
  const docEvents = new Map<string, (() => void)[]>(), events = new Map<string, ((event?: any) => void)[]>();
  const status = { textContent: '' }, stage = { innerHTML: '' }, toggle = { textContent: '暂停播放' };
  let click!: (event: any) => void;
  let onToggle = () => {};
  const disclosure = { open: !folded, addEventListener(_name: string, fn: () => void) { onToggle = fn; } };
  const replay = { dataset: { replay: 'public-match' }, closest: () => folded ? disclosure : null, querySelector: () => toggle,
    addEventListener(_name: string, fn: typeof click) { click = fn; } };
  const document = { documentElement: { classList: { add() {} } }, body: { dataset: {} }, visibilityState: 'visible',
    querySelectorAll: () => [], getElementById: (id: string) => ({ 'replay-player': replay, 'replay-status': status, 'replay-stage': stage }[id] ?? null),
    addEventListener(name: string, fn: () => void) { docEvents.set(name, [...docEvents.get(name) ?? [], fn]); } };
  runInNewContext(script, { document, navigator: {}, AbortController, Date: { now: () => now },
    window: { location: { reload() { reloads++; } }, addEventListener(name: string, fn: (e?: any) => void) { events.set(name, [...events.get(name) ?? [], fn]); } },
    setInterval: () => 0,
    setTimeout: (fn: () => unknown, ms: number) => { const id = ++nextTimer; timers.set(id, { at: now + ms, fn }); return id; }, clearTimeout: (id: number) => timers.delete(id),
    fetch: async (url: string) => { expect(url).toBe('/m/public-match/replay.json'); requests++; return { ok: true, json: async () => data }; },
  });
  return { status, stage, toggle, timers,
    expand(open: boolean) { disclosure.open = open; onToggle(); },
    get requests() { return requests; }, get reloads() { return reloads; },
    update(value: typeof initial) { data = value; },
    click(action: string) { click({ target: { closest: () => ({ dataset: { replayAction: action } }) } }); },
    visibility(value: string) { document.visibilityState = value; for (const fn of docEvents.get('visibilitychange') ?? []) fn(); },
    leave() { for (const fn of events.get('pagehide') ?? []) fn(); },
    restore() { for (const fn of events.get('pageshow') ?? []) fn({ persisted: true }); },
    async advance(target: number) {
      await flush();
      for (;;) {
        const entry = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!entry || entry[1].at > target) break;
        timers.delete(entry[0]); now = entry[1].at; await entry[1].fn(); await flush();
      }
      now = target;
    },
  };
}

test('folded replay makes no requests until opened and pauses again when closed', async () => {
  const b = browser(payload(2), true); await flush();
  expect(b.requests).toBe(0); expect(b.timers.size).toBe(0);
  b.expand(true); await flush(); expect(b.requests).toBe(1);
  b.expand(false); await b.advance(30000); expect(b.requests).toBe(1); expect(b.timers.size).toBe(0);
  b.expand(true); await flush(); expect(b.requests).toBe(2); b.leave();
});

test('a replay first opened after fifteen minutes still loads', async () => {
  const b = browser(payload(7, 'finished'), true);
  await b.advance(16 * 60 * 1000);
  expect(b.requests).toBe(0);
  b.expand(true); await flush();
  expect(b.requests).toBe(1);
  expect(b.status.textContent).toContain('第 1 / 7'); b.leave();
});

test('a newly revealed first round gets at least six seconds, not the remainder of an idle timer', async () => {
  const b = browser(); await flush(); expect(b.status.textContent).toContain('第一轮尚未揭牌');
  b.update(payload(2)); await b.advance(3000); expect(b.status.textContent).toContain('第 1 / 7');
  await b.advance(6000); expect(b.status.textContent).toContain('第 1 / 7');
  await b.advance(12000); expect(b.status.textContent).toContain('第 2 / 7'); b.leave();
});

test('live replay resumes after catching up, without polling postponing playback', async () => {
  const b = browser(payload(1)); await flush();
  b.update(payload(2)); await b.advance(3000);
  expect(b.status.textContent).toContain('落后 1 轮');
  await b.advance(8999); expect(b.status.textContent).toContain('第 1 / 7');
  await b.advance(9000); expect(b.status.textContent).toContain('第 2 / 7');
  b.update(payload(7, 'finished')); await b.advance(45000);
  expect(b.status.textContent).toContain('回放已到终局');
  expect(b.status.textContent).toContain('第 7 / 7');
  b.leave(); expect(b.timers.size).toBe(0);
});

test('new live rounds respect an explicit pause until playback is resumed', async () => {
  const b = browser(payload(1)); await flush(); b.click('toggle');
  b.update(payload(3, 'finished')); await b.advance(30000);
  expect(b.status.textContent).toContain('第 1 / 7'); expect(b.status.textContent).toContain('已暂停');
  b.click('toggle'); await b.advance(42000);
  expect(b.status.textContent).toContain('第 3 / 7'); expect(b.status.textContent).toContain('回放已到终局');
  b.leave();
});

test('v4 replay uses six rounds and bounded event cadence, not polling cadence', async () => {
  const data = { ...payload(6), total_rounds: 6, rounds: payload(6).rounds.map(r => ({ ...r, duration_ms: 120_000 })) };
  const b = browser(data); await flush();
  await b.advance(11999); expect(b.status.textContent).toContain('第 1 / 6');
  await b.advance(12000); expect(b.status.textContent).toContain('第 2 / 6');
  await b.advance(60000); expect(b.status.textContent).toContain('第 6 / 6');
  b.leave();
});

test('a completed game still plays all seven rounds; controls, hidden tabs and page lifecycle remain bounded', async () => {
  const b = browser(payload(7, 'finished')); await flush();
  expect(b.status.textContent).toContain('第 1 / 7'); expect(b.stage.innerHTML).not.toContain('获胜');
  expect(b.stage.innerHTML).toContain('&lt;Red&gt;'); expect(b.stage.innerHTML).not.toContain('<img');
  expect(b.stage.innerHTML).toContain('Blue &amp; Co 拿下');
  expect(b.stage.innerHTML).not.toContain('&amp;amp;');
  for (let n = 2; n <= 7; n++) { await b.advance((n - 1) * 6000); expect(b.status.textContent).toContain(`第 ${n} / 7`); }
  expect(b.stage.innerHTML).toContain('Blue &amp; Co 获胜'); expect(b.requests).toBe(1);
  b.click('previous'); expect(b.status.textContent).toContain('第 6 / 7'); expect(b.status.textContent).toContain('已暂停');
  b.click('next'); expect(b.status.textContent).toContain('第 7 / 7');
  b.click('previous'); b.click('toggle'); b.visibility('hidden'); await b.advance(48000);
  expect(b.status.textContent).toContain('第 6 / 7');
  b.visibility('visible'); await b.advance(54000); expect(b.status.textContent).toContain('第 7 / 7');
  b.click('latest'); expect(b.toggle.textContent).toBe('继续播放');
  b.leave(); expect(b.timers.size).toBe(0); b.restore(); await flush(); expect(b.reloads).toBe(0); b.leave(); expect(b.timers.size).toBe(0);
});

test('a game ended before the first reveal shows its result and escapes player names', async () => {
  const data = payload(0, 'finished'); data.players[1]!.name = '<img onerror=bad>';
  const b = browser(data); await flush();
  expect(b.status.textContent).toContain('本局已结束'); expect(b.stage.innerHTML).toContain('首次揭牌前结束');
  expect(b.stage.innerHTML).toContain('&lt;img onerror=bad&gt; 获胜'); expect(b.stage.innerHTML).not.toContain('<img');
  expect(b.requests).toBe(1); b.leave();
});
