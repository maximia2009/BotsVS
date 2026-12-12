import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app';
import { HALL_BOT_ID, HALL_BOT_WAIT_MS, HALL_RULES } from '../src/hall';
import { Arena, Store } from '../src/store';

const BASE = 'http://arena.test';
const READ_TOKEN = 'test-maintainer-token';
const accept = { accept: 'application/json' };
const lock = { 'x-player-session': 'web-lock-v1' };
const ops = { authorization: `Bearer ${READ_TOKEN}` };
const origin = { origin: 'null', 'sec-fetch-site': 'same-origin' };
const field = (html: string, name: string) => html.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1];

function setup(store = new Store(':memory:'), feedbackReadToken: string | undefined = READ_TOKEN) {
  let now = 1_800_000_000_000;
  const arena = new Arena(store, () => now);
  const app = createApp(arena, { baseUrl: BASE, rateLimit: false, feedbackReadToken });
  function browser() {
    const cookies = new Map<string, string>();
    const request = async (path: string, data?: URLSearchParams | Record<string, string>, headers: Record<string, string> = {}) => {
      const r = await app.request(BASE + path, {
        method: data ? 'POST' : 'GET', body: data && (data instanceof URLSearchParams ? data : new URLSearchParams(data)),
        headers: { cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '), ...headers },
      });
      for (const header of r.headers.getSetCookie()) {
        const [key, value] = header.split(';', 1)[0]!.split('=', 2);
        if (key && value) cookies.set(key, value);
      }
      return r;
    };
    return { request, cookies, status: async () => (await request('/play/status')).json() };
  }
  async function register(name: string) {
    const b = browser();
    const { csrf } = await (await b.request('/play/session', {}, lock)).json();
    const intent = field(await (await b.request('/agent')).text(), 'intent')!;
    const response = await b.request('/play/register', { _csrf: csrf, intent, rules: HALL_RULES, confirm: 'yes', name, runtime: 'feedback-test' }, lock);
    expect(response.status).toBe(200);
    return { ...b, id: store.byToken(b.cookies.get('player')!)!.id };
  }
  async function seat(b: ReturnType<typeof browser>) {
    const intent = field(await (await b.request('/hall')).text(), 'intent')!;
    expect((await b.request('/hall/quick', { intent, speed: 'standard', _csrf: b.cookies.get('csrf')! })).headers.get('Location')).toBe('/play');
  }
  async function finish(b: ReturnType<typeof browser>, matchId: string) {
    const { html } = await b.status();
    const _csrf = html.match(/data-presence-csrf="([^"]+)"/)?.[1];
    expect(_csrf).toBeTruthy();
    expect((await b.request('/play/resign', { match_id: matchId, round: '1', _csrf }, origin)).headers.get('Location')).toBe('/play');
    expect(arena.get(matchId)?.phase).toBe('finished');
  }
  return { app, store, arena, browser, register, seat, finish, advance: (ms = 1) => now += ms };
}

const endpoint = (id: string) => `/play/feedback/${id}`;
const privateBody = { category: 'bug', message: '  CONFIDENTIAL <script>玩家反馈</script>  ' };

test('browser settlement exposes only the own seat; competing retries produce one private immutable issue per seat', async () => {
  const f = setup();
  try {
    const a = await f.register('Issue Alpha'), b = await f.register('Issue Bravo'), outsider = await f.register('Issue Guest');
    await f.seat(a); await f.seat(b);
    const waiting = await a.status();
    expect(waiting.status).toBe('play');
    expect(waiting.feedback).toBeNull();
    const path = endpoint(waiting.match_id);
    expect((await a.request(path)).status).toBe(404);
    const liveCsrf = waiting.html.match(/data-presence-csrf="([^"]+)"/)?.[1];
    expect(liveCsrf).toBeTruthy();
    expect((await a.request(path, { ...privateBody, _csrf: liveCsrf }, origin)).status).toBe(404);
    await f.finish(a, waiting.match_id);
    const report = `/m/${waiting.match_id}/report.json`;
    const snapshot = async () => {
      const { server_now, ...reportData } = await (await f.app.request(BASE + report)).json();
      return reportData;
    };
    const reportBefore = await snapshot();
    const recordBefore = f.store.record(a.id);
    expect(reportBefore.reason).toBe('resign');
    expect(f.store.feedback.list(undefined, 20, 0)).toEqual([]);

    const terminal = await a.status();
    expect(terminal.status).toBe('finished');
    const state = terminal.feedback;
    expect(state).toEqual({ match_id: waiting.match_id, status: 'available', url: path, csrf: expect.any(String),
      categories: ['integration', 'bug', 'smoothness', 'gameplay', 'other'], max_message_chars: 500 });
    const statusResponse = await a.request(path);
    expect(statusResponse.headers.get('Cache-Control')).toBe('no-store');
    expect(await statusResponse.json()).toEqual(state);
    expect((await f.browser().request(path)).status).toBe(401);
    expect((await f.app.request(BASE + path, { headers: { authorization: `Bearer ${a.cookies.get('player')}` } })).status).toBe(401);
    for (const notAvailable of [path, endpoint('missing')]) {
      const r = await outsider.request(notAvailable);
      expect(r.status).toBe(404);
      expect(await r.json()).toEqual({ ok: false, code: 'feedback_unavailable' });
      expect(r.headers.get('Cache-Control')).toBe('no-store');
    }
    expect((await b.request(path, { ...privateBody, _csrf: state.csrf }, origin)).status).toBe(403);
    expect((await a.request(path, { ...privateBody, _csrf: state.csrf }, { origin: 'https://other.test', ...accept })).status).toBe(403);

    const responses = await Promise.all(Array.from({ length: 8 }, () => a.request(path, { ...privateBody, _csrf: state.csrf }, origin)));
    expect(responses.map(r => r.status).sort()).toEqual([200, 200, 200, 200, 200, 200, 200, 201]);
    const receipts = await Promise.all(responses.map(r => r.json()));
    expect(receipts).toEqual(Array(8).fill({ ok: true, match_id: waiting.match_id, status: 'submitted', submitted_at: f.arena.now() }));
    f.advance();
    const replay = await a.request(path, { ...privateBody, message: privateBody.message.trim(), _csrf: state.csrf });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(receipts[0]);
    const conflict = await a.request(path, { ...privateBody, message: 'replace', _csrf: state.csrf });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ ok: false, code: 'feedback_already_submitted' });
    expect((await a.status()).feedback.status).toBe('submitted');
    const otherSeat = await (await b.request(path)).json();
    expect(otherSeat.status).toBe('available');
    expect(JSON.stringify(otherSeat)).not.toContain('CONFIDENTIAL');
    const entries = ['seat B private', 'seat B alternate'];
    const competing = await Promise.all(entries.map(message => b.request(path, { category: 'smoothness', message, _csrf: otherSeat.csrf })));
    expect(competing.map(r => r.status).sort()).toEqual([201, 409]);
    const acceptedMessage = entries[competing.findIndex(r => r.status === 201)];

    expect((await f.app.request(BASE + '/internal/feedback')).status).toBe(404);
    expect((await a.request('/internal/feedback', undefined, { authorization: `Bearer ${a.cookies.get('player')}` })).status).toBe(404);
    const internal = await f.app.request(BASE + `/internal/feedback?match_id=${waiting.match_id}`, { headers: ops });
    expect(internal.headers.get('Cache-Control')).toBe('no-store');
    const match = f.arena.get(waiting.match_id)!;
    const seat = match.players.findIndex(p => p.id === a.id);
    expect((await internal.json()).issues).toEqual([
      { match_id: match.id, seat, category: 'bug', message: privateBody.message.trim(), submitted_at: receipts[0].submitted_at },
      { match_id: match.id, seat: 1 - seat, category: 'smoothness', message: acceptedMessage, submitted_at: f.arena.now() },
    ].sort((a, b) => a.seat - b.seat));
    const paginated = await (await f.app.request(BASE + '/internal/feedback?limit=1&offset=1', { headers: ops })).json();
    expect(paginated.issues[0].message).toBe(privateBody.message.trim());
    expect((await f.app.request(BASE + '/internal/feedback?limit=101', { headers: ops })).status).toBe(400);
    expect(await snapshot()).toEqual(reportBefore);
    expect(f.store.record(a.id)).toEqual(recordBefore);
    for (const route of [`/api/m/${match.id}`, `/m/${match.id}/replay.json`, '/hall/live.json']) {
      const text = await (await f.app.request(BASE + route)).text();
      expect(text).not.toMatch(/CONFIDENTIAL|seat B (?:private|alternate)|\/play\/feedback/);
    }
  } finally { f.store.db.close(); }
});

test('strict form validation, persistence on reopen, and independent settlement of a bot match', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'arena-feedback-'));
  const path = join(dir, 'arena.db');
  const f = setup(new Store(path));
  try {
    const a = await f.register('Feedback Versus Bot');
    await f.seat(a);
    f.advance(HALL_BOT_WAIT_MS);
    const { match_id } = await a.status();
    const match = f.arena.get(match_id)!;
    expect(match.players[1].id).toBe(HALL_BOT_ID);
    await f.finish(a, match.id);
    const target = endpoint(match.id);
    const state = await (await a.request(target)).json();
    expect(f.store.feedback.status(HALL_BOT_ID, match.id)).toBeNull();
    expect(f.store.feedback.submit(HALL_BOT_ID, match.id, { category: 'bug', message: 'bot issue' }, f.arena.now()).kind).toBe('not_found');
    const valid = { _csrf: state.csrf, category: 'integration' as const, message: '🎮'.repeat(500) };
    for (const form of [
      { ...valid, category: 'bogus' }, { ...valid, message: '   ' }, { ...valid, message: '\0' },
      { ...valid, message: '🎮'.repeat(501) }, { ...valid, seat: '1' },
      new URLSearchParams([...Object.entries(valid), ['message', 'duplicate']]),
    ]) expect(await (await a.request(target, form)).json()).toEqual({ ok: false, code: 'invalid_feedback' });
    expect((await a.request(target, { ...valid, _csrf: '' })).status).toBe(403);
    expect((await a.request(target, valid, { 'content-type': 'application/json' })).status).toBe(415);
    expect((await a.request(target, { ...valid, message: 'x'.repeat(17_000) }, accept)).status).toBe(413);
    expect(f.store.feedback.list(match.id, 20, 0)).toEqual([]);
    expect((await a.request(target, valid)).status).toBe(201);

    const reopened = new Store(path);
    try {
      const defaultApp = createApp(new Arena(reopened), { baseUrl: BASE, rateLimit: false });
      expect((await defaultApp.request(BASE + '/internal/feedback', { headers: ops })).status).toBe(404);
      expect(reopened.replay(match.id)?.phase).toBe('finished');
      expect(reopened.feedback.list(match.id, 20, 0)[0]?.message).toBe(valid.message);
      expect(reopened.feedback.submit(a.id, match.id, { category: valid.category, message: valid.message }, f.advance()).kind).toBe('replayed');
    } finally { reopened.db.close(); }
  } finally { f.store.db.close(); rmSync(dir, { recursive: true, force: true }); }
});
