import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { playerTurnStatus } from '../src/views';

const script = readFileSync(new URL('../public/arena.js', import.meta.url), 'utf8');
const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function countdown(status = 'play', timeouts = 0, opponentSubmitted = false) {
  const start = Date.now(), deadline = start + 120_000;
  const html = playerTurnStatus({ status, deadline_at: new Date(deadline).toISOString(), seconds_left: 120,
    submitted: { me: status === 'waiting', opp: opponentSubmitted }, timeouts: { me: timeouts, opp: 0 } });
  const title = { textContent: html.match(/data-turn-title>([^<]*)/)![1] };
  let announcements = 0;
  let text = html.match(/aria-atomic="true">([^<]*)/)![1];
  const message = { get textContent() { return text; }, set textContent(value: string) { announcements++; text = value; } };
  const dataset = Object.fromEntries([...html.matchAll(/data-([\w-]+)="([^"]*)"/g)].map(([, key, value]) => [key.replace(/-([a-z])/g, (_, c) => c.toUpperCase()), unescape(value)]));
  const turn = { dataset, querySelector: (selector: string) => selector === '[data-turn-title]' ? title : selector === '[data-turn-message]' ? message : null };
  const value = { textContent: '' };
  const clock = { dataset: { deadline: String(deadline), now: String(start), turnClock: '' },
    closest: () => turn, classList: { toggle() {} }, querySelector: (selector: string) => selector === '.clock-value' ? value : null };
  let now = start, tick = () => {};
  runInNewContext(script, {
    document: { documentElement: { classList: { add() {} } }, body: { dataset: {} }, addEventListener() {}, getElementById: () => null,
      querySelectorAll: (selector: string) => selector === '[data-deadline]' ? [clock] : [] },
    navigator: {}, window: { addEventListener() {} }, Date: { now: () => now },
    setInterval: (fn: () => void) => { tick = fn; }, setTimeout: () => 0, clearTimeout() {},
  });
  return { title, message, dataset, value, get announcements() { return announcements; },
    advance(seconds: number) { now = start + seconds * 1000; tick(); } };
}

test('turn instructions follow countdown thresholds without announcing every second', () => {
  const c = countdown();
  c.advance(90);
  expect(c.dataset.urgency).toBe('warning');
  expect(c.title.textContent).toContain('抓紧出牌');
  expect(c.message.textContent).toContain('最小剩余牌');
  const announcements = c.announcements;
  c.advance(91);
  expect(c.announcements).toBe(announcements);
  c.advance(110);
  expect(c.dataset.urgency).toBe('danger');
  c.advance(115);
  expect(c.dataset.urgency).toBe('critical');
  c.advance(120);
  expect(c.dataset.urgency).toBe('sync');
  expect(c.title.textContent).toContain('等待确认');
  expect(c.message.textContent).not.toContain('立即提交');
});

test('last timeout warning explains a second timeout loses the match', () => {
  const c = countdown('play', 1);
  c.advance(115);
  expect(c.message.textContent).toContain('再超时将判负');
});

test('sealed and revealing players are never prompted to submit again', () => {
  for (const submitted of [false, true]) {
    const c = countdown('waiting', 0, submitted);
    c.advance(115);
    expect(c.dataset.urgency).toBe(submitted ? 'revealing' : 'waiting');
    expect(c.message.textContent).toContain('无需重复提交');
  }
});

test('normal instructions explain simultaneous play and opponent submission', () => {
  expect(countdown().message.textContent).toContain('无需等对手');
  expect(countdown('play', 0, true).message.textContent).toContain('对手已封存');
});
