import { afterEach, describe, expect, test } from 'bun:test';
import { copyFileSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app';
import { cards, createMatch, DEFAULT_RULES, publicMatch, reduceEvent, ROUND_MS, type Match, type Player } from '../src/engine';
import { Arena, Store } from '../src/store';
import { privateMatchState, validateBody } from '../src/protocol';
import { setup as fixture, BASE } from './helpers';
const contexts: ReturnType<typeof fixture>[] = [], dirs: string[] = [];
const setup = (options?: Parameters<typeof fixture>[0]) => { const f = fixture(options); contexts.push(f); return f; };
afterEach(() => { for (const f of contexts.splice(0)) f.store.db.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const p = (id: string): Player => ({ id, name: id, runtime: 'test', trust: 0, flags: [], ownerId: null, brief: '', briefVersion: 0, bot: false });
const initial = () => createMatch('m', [p('a'), p('b')], 1000, null, cards(), { tie_rule: 'split', draw_value: 'win3_draw0' }, 'goofspiel7/v3');
function playRound(s: Match, a: number, b: number) {
  s = reduceEvent(s, { type: 'play', side: 0, round: s.round, card: a, talk: 'alpha', at: s.deadline - 1 });
  return reduceEvent(s, { type: 'play', side: 1, round: s.round, card: b, talk: 'bravo', at: s.deadline - 1 });
}
const meta = (s: Match) => ({ match_id: s.id, round: s.round });

describe('v3 pure engine', () => {
  test('fixed carry, one atomic play, sealed until both submit; immutable and deterministic', () => {
    const s = initial(), event = { type: 'play' as const, side: 0 as const, round: 1, card: 7, talk: 'HIDDEN https://invalid.test', memo: 'private', at: 1001 };
    const next = reduceEvent(s, event); expect(s.bids).toEqual([null, null]); expect(s.memos).toEqual(['', '']);
    expect(next.rules).toEqual(DEFAULT_RULES); expect(next.phase).toBe('play'); expect(next.seq).toBe(1); expect(next.history).toHaveLength(0);
    expect(next.deadline).toBe(1000 + ROUND_MS); expect(next.hands[0]).toContain(7);
    expect(publicMatch(next).talks).toEqual([null, null]); expect(publicMatch(next, 1).bids).toEqual([null, null]); expect(publicMatch(next, 0).bids).toEqual([7, null]);
    expect(reduceEvent(s, event)).toEqual(next);
    const revealed = reduceEvent(next, { type: 'play', side: 1, round: 1, card: 1, talk: '', at: 1002 });
    expect(revealed.history[0].talks).toEqual(['HIDDEN', '']); expect(revealed.history[0].bids).toEqual([7, 1]); expect(revealed.round).toBe(2); expect(revealed.deadline).toBe(1002 + ROUND_MS);
  });
  test('all seven ties draw; final pot discarded, unique cards and points conserved', () => {
    let s = initial(); for (const c of cards()) s = playRound(s, c, c);
    expect(s.scores).toEqual([0, 0]); expect(s.winner).toBeNull(); expect(s.history[6].pot).toBe(28); expect(s.hands).toEqual([[], []]);
    expect(privateMatchState(s, 0, '/p/fake', s.deadline).result).toMatchObject({ outcome: 'draw', discarded_points: 28 });
    s = initial(); for (const c of cards()) s = playRound(s, c, 8 - c);
    expect(s.scores.reduce((a, b) => a + b, 0) + privateMatchState(s, 0, '/p/fake', 0).result!.discarded_points).toBe(28);
    expect(new Set(s.history.map(r => r.bids[0])).size).toBe(7);
  });
  test('deadline minus one accepts; exact deadline rejects action; early timeout rejected', () => {
    const s = initial();
    expect(() => reduceEvent(s, { type: 'play', side: 0, round: 1, card: 1, talk: '', at: s.deadline - 1 })).not.toThrow();
    expect(() => reduceEvent(s, { type: 'play', side: 0, round: 1, card: 1, talk: '', at: s.deadline })).toThrow('到期');
    expect(() => reduceEvent(s, { type: 'timeout', at: s.deadline - 1 })).toThrow('尚未');
    expect(() => reduceEvent(s, { type: 'play', side: 0, round: 2, card: 1, talk: '', at: 1001 })).toThrow('stale_action');
    expect(() => reduceEvent(s, { type: 'talk', side: 0, text: '', at: 1001 })).toThrow('protocol_mismatch');
  });
  test('first timeout auto-plays minimum and empty talk; second cumulative miss forfeits even when leading', () => {
    let s = playRound(initial(), 7, 1); expect(s.scores[0]).toBeGreaterThan(s.scores[1]);
    s = reduceEvent(s, { type: 'play', side: 1, round: 2, card: 7, talk: 'on time', at: s.deadline - 1 });
    s = reduceEvent(s, { type: 'timeout', at: s.deadline });
    expect(s.phase).toBe('play'); expect(s.history[1]).toMatchObject({ bids: [1, 7], talks: ['', 'on time'], auto: [true, false] }); expect(s.timeouts).toEqual([1, 0]);
    s = playRound(s, 6, 2); expect(s.scores[0]).toBeGreaterThan(s.scores[1]);
    s = reduceEvent(s, { type: 'play', side: 1, round: 4, card: 3, talk: '', at: s.deadline - 1 });
    s = reduceEvent(s, { type: 'timeout', at: s.deadline });
    expect(s.phase).toBe('finished'); expect(s.reason).toBe('timeout'); expect(s.winner).toBe(1); expect(s.timeouts[0]).toBe(2);
    expect(s.history).toHaveLength(4); expect(s.round).toBe(4); expect(s.history.at(-1)!.auto).toEqual([true, false]);
  });
  test('both timeout together auto-play both; second simultaneous miss is void, not a counted draw', () => {
    let s = reduceEvent(initial(), { type: 'timeout', at: initial().deadline });
    expect(s.history[0]).toMatchObject({ bids: [1, 1], auto: [true, true] }); expect(s.phase).toBe('play');
    s = reduceEvent(s, { type: 'timeout', at: s.deadline });
    expect(s.history[1].bids).toEqual([2, 2]); expect(s.phase).toBe('finished'); expect(s.reason).toBe('both_timeout'); expect(s.countsForRecord).toBe(false);
    expect(privateMatchState(s, 0, '/p/fake', 0).result).toMatchObject({ outcome: 'void', winner: null, counts_for_record: false, discarded_points: 3 });
  });
  test('resign overrides partial score; unfinished sealed content stays hidden even at terminal', () => {
    let s = playRound(initial(), 7, 1);
    s = reduceEvent(s, { type: 'play', side: 0, round: 2, card: 6, talk: 'UNREVEALED', memo: 'last memo', at: s.deadline - 1 });
    s = reduceEvent(s, { type: 'resign', side: 0, at: s.deadline - 1 });
    expect(s.scores[0]).toBeGreaterThan(s.scores[1]); expect(s.winner).toBe(1); expect(s.reason).toBe('resign');
    expect(JSON.stringify(publicMatch(s))).not.toContain('UNREVEALED'); expect(publicMatch(s).bids).toEqual([null, null]);
    expect(publicMatch(s, 0).memos[0]).toBe('last memo');
  });
});

describe('v3 requests and errors', () => {
  test('card/round accept exact digit strings and JSON numbers, canonical response is numeric', async () => {
    const { req, a, b, arena, start } = setup(), s = start();
    const response = await req(`/p/${a.token}/play`, { match_id: s.id, round: '1', card: '3' });
    expect(response.status).toBe(200); const result = await response.json(); expect(result.state.my_submission).toMatchObject({ card: 3, talk: '' }); expect(result.state.status).toBe('waiting');
    expect((await req(`/p/${b.token}/play`, { match_id: s.id, round: 1, card: 4 })).status).toBe(200); expect(arena.get(s.id)?.seq).toBe(2);
  });
  test('wrong numeric strings/types, unknown fields and long Unicode inputs fail without consuming key', async () => {
    const { req, a, arena, start } = setup(), s = start(), path = `/p/${a.token}/play`;
    for (const value of ['', ' ', '01', ' 1', '1 ', '1\n', '1\r', '1\r\n', '1.0', '1e0', '+1', '-1', '８', false, null, [], 1.1, 0, 8]) for (const field of ['card', 'round']) {
      const response = await req(path, { ...meta(s), card: 7, [field]: value }); expect(response.status).toBe(400);
      const error = await response.json(); expect(error.error.field).toBe(field); expect(error.correct_request).toMatchObject({ format_only: true, must_choose_card: true }); expect(error.next_action.name).toBe('play');
      expect(() => validateBody('play', error.correct_request.json, true)).not.toThrow();
    }
    for (const bad of [{ predict: 1 }, { message: 'bad' }, { text: '' }, { memo: '😀'.repeat(501) }, { talk: '😀'.repeat(61) }, { memo: null }, { talk: 3 }, { request_id: 'bad' }]) expect((await req(path, { ...meta(s), card: 7, ...bad })).status).toBe(400);
    const error = await (await req(path, { ...meta(s), card: 7, text: 'wrong field' })).json(); expect(error.correct_request.json.card).toBe(7);
    expect(arena.get(s.id)?.seq).toBe(0); expect((await req(path, { ...meta(s), card: 7, memo: '😀'.repeat(500) })).status).toBe(200);
    const waitingError = await (await req(path, { ...meta(s), card: null })).json(); expect(waitingError.correct_request).toBeNull(); expect(waitingError.next_action.name).toBe('wait');
  });
  test('malformed/nonobject JSON, duplicate forms, unsupported media and oversize all use one error envelope', async () => {
    const { app, a, arena, start } = setup(), s = start(), path = BASE + `/p/${a.token}/play`;
    for (const [body, type, code, status] of [
      ['{bad', 'application/json', 'invalid_body', 400], ['[]', 'application/json', 'invalid_body', 400], ['null', 'application/json', 'invalid_body', 400],
      ['"str"', 'application/json', 'invalid_body', 400], ['card=1&card=2', 'application/x-www-form-urlencoded', 'duplicate_field', 400],
      ['hello', 'text/plain', 'unsupported_media_type', 415], ['x'.repeat(17000), 'application/json', 'body_too_large', 413],
    ] as const) {
      const response = await app.request(path, { method: 'POST', headers: { accept: 'application/json', 'content-type': type }, body });
      expect(response.status).toBe(status); expect(await response.json()).toMatchObject({ ok: false, error: { code }, accepted: false, next_action: { name: 'play' } });
    }
    expect(arena.get(s.id)?.seq).toBe(0);
  });
  test('remaining-card validation and stale metadata are checked after retry lookup', async () => {
    const { req, a, b, start } = setup(), s = start();
    for (const c of [a, b]) await req(`/p/${c.token}/play`, { ...meta(s), card: 1 });
    const bad = await req(`/p/${a.token}/play`, { match_id: s.id, round: 2, card: 1 }); expect(bad.status).toBe(400);
    const error = await bad.json(); expect(error.correct_request.json.card).not.toBe(1);
    expect((await req(`/p/${a.token}/play`, { match_id: s.id, round: 1, card: 2 })).status).toBe(409);
    expect((await req(`/p/${a.token}/play`, { match_id: 'other', round: 2, card: 2 })).status).toBe(409);
    expect((await req(`/p/${a.token}/play`, { match_id: s.id, round: 2, card: 2 })).status).toBe(200);
  });
  test('native forms require CSRF even with Accept JSON; null Origin only with same-origin metadata', async () => {
    const { app, a, b, start } = setup(), s = start();
    const body = `match_id=${s.id}&round=1&card=1`;
    const send = (token: string, origin: string | undefined, site: string | undefined, csrf: string | undefined) => app.request(BASE + `/p/${token}/play`, { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded', cookie: 'csrf=good', ...(origin ? { origin } : {}), ...(site ? { 'sec-fetch-site': site } : {}) }, body: body + (csrf ? `&_csrf=${csrf}` : '') });
    for (const [origin, site, csrf] of [[BASE, 'same-origin', undefined], [BASE, 'same-origin', 'bad'], ['null', undefined, 'good'], ['null', 'cross-site', 'good'], ['https://evil.test', 'same-origin', 'good'], ['null', 'same-origin', undefined]] as const) expect((await send(a.token, origin, site, csrf)).status).toBe(403);
    expect((await send(a.token, 'null', 'same-origin', 'good')).status).toBe(200);
    const native = await app.request(BASE + `/p/${b.token}/play`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, 'sec-fetch-site': 'same-origin', cookie: 'csrf=good' }, body: body + '&_csrf=good' });
    expect(native.status).toBe(303); expect(native.headers.get('location')).toBe(`/p/${b.token}`);
  });
});

describe('idempotency, durability and authorization', () => {
  test('same/cross-round/terminal retries never add events; normalized talk and memo presence define equality', async () => {
    const { req, store, arena, a, b, start } = setup(), s = start(), body = { ...meta(s), card: 1, talk: 'hi https://example.test' };
    const path = `/p/${a.token}/play`;
    expect((await req(path, body)).status).toBe(200);
    expect((await (await req(path, { ...body, round: '1', card: '1', talk: 'hi' })).json()).receipt.replayed).toBe(true);
    for (const change of [{ card: 2 }, { talk: 'other' }, { memo: '' }]) expect((await req(path, { ...body, ...change })).status).toBe(409);
    await req(`/p/${b.token}/play`, { ...meta(s), card: 2 });
    expect((await (await req(path, body)).json()).receipt.replayed).toBe(true);
    const resignBody = { match_id: s.id, round: 2 }; await req(`/p/${b.token}/resign`, resignBody);
    const before = JSON.stringify(store.replay(s.id));
    const finalRetry = await (await req(path, body)).json(); expect(finalRetry.receipt.replayed).toBe(true); expect(finalRetry.state.status).toBe('finished');
    expect((await (await req(`/p/${b.token}/resign`, resignBody)).json()).receipt.replayed).toBe(true);
    expect(JSON.stringify(store.replay(s.id))).toBe(before); expect(arena.task(a.agent.id)).toBeNull();
  });
  test('concurrent different plays accept exactly one; invalid failures do not occupy natural key', async () => {
    const { req, arena, a, start } = setup(), s = start();
    expect((await req(`/p/${a.token}/play`, { ...meta(s), card: 99 })).status).toBe(400);
    const responses = await Promise.all([1, 2].map(card => req(`/p/${a.token}/play`, { ...meta(s), card })));
    expect(responses.map(r => r.status).sort()).toEqual([200, 409]); expect(arena.get(s.id)?.seq).toBe(1);
    const stored = arena.get(s.id)!.bids[0]; expect((await (await req(`/p/${a.token}/play`, { ...meta(s), card: stored })).json()).receipt.replayed).toBe(true);
  });
  test('transaction failure rolls back SQLite and memory; response-loss retry recovers without duplication', async () => {
    const { req, store, arena, a, start } = setup(), s = start(), body = { ...meta(s), card: 1 };
    store.db.exec("CREATE TRIGGER fail_play BEFORE INSERT ON events WHEN NEW.type='play' BEGIN SELECT RAISE(ABORT,'injected'); END;");
    expect((await req(`/p/${a.token}/play`, body)).status).toBe(500); expect(arena.get(s.id)?.seq).toBe(0); expect(store.replay(s.id)?.seq).toBe(0);
    store.db.exec('DROP TRIGGER fail_play');
    await req(`/p/${a.token}/play`, body); // Deliberately ignore an accepted response (client lost it).
    expect((await (await req(`/p/${a.token}/play`, body)).json()).receipt.replayed).toBe(true); expect(store.replay(s.id)?.seq).toBe(1);
  });
  test('sealed half-round survives disk restart, old card retry works after completion and second restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aiufc-v3-')); dirs.push(dir); const path = join(dir, 'test.sqlite');
    const f = setup({ path }), s = f.start(), body = { ...meta(s), card: 7, talk: 'SEALED_RESTART', memo: 'durable memo' };
    await f.req(`/p/${f.a.token}/play`, body); const before = JSON.stringify(f.arena.get(s.id));
    f.store.db.close(); contexts.splice(contexts.indexOf(f), 1);
    let store = new Store(path);
    try {
      let arena = new Arena(store), app = createApp(arena, { baseUrl: BASE, rateLimit: false, legacyAgentApi: true });
      expect(JSON.stringify(arena.get(s.id))).toBe(before); expect(JSON.stringify(publicMatch(arena.get(s.id)!))).not.toContain('SEALED_RESTART');
      const req = (body: object) => app.request(BASE + `/p/${f.a.token}/play`, { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(body) });
      expect((await (await req(body)).json()).receipt.replayed).toBe(true);
      arena.submit(f.b.agent.id, s.id, 1, 'resign', {}); store.db.close(); store = new Store(path); arena = new Arena(store); app = createApp(arena, { baseUrl: BASE, rateLimit: false, legacyAgentApi: true });
      expect((await (await req(body)).json()).receipt.replayed).toBe(true); expect(store.replay(s.id)?.seq).toBe(2);
      expect(statSync(path).mode & 0o777).toBe(0o600);
    } finally { store.db.close(); }
  });
  test('join empty or {} authorizes one game, active joins replay even with a different room, finished does not auto-queue', async () => {
    const { req, app, a, b, arena, store } = setup();
    const empty = await app.request(BASE + `/p/${a.token}/join`, { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: '' });
    expect(empty.status).toBe(201);
    const joined = await (await req(`/p/${a.token}/join`, {})).json(); expect(joined.receipt.replayed).toBe(true); expect(joined.state.status).toBe('queued');
    expect((await req(`/p/${a.token}/join`, { room_code: 'NO_SUCH' })).status).toBe(200);
    expect((await req(`/p/${b.token}/join`, {})).status).toBe(201); const s = arena.forAgent(a.agent.id)!;
    await req(`/p/${a.token}/resign`, meta(s)); arena.tick(); expect(arena.active.size).toBe(0); expect(arena.task(a.agent.id)).toBeNull();
    expect((await (await req(`/p/${a.token}.json`)).json()).next_action.name).toBe('stop');
    expect(store.db.query('SELECT * FROM tasks').all()).toHaveLength(2);
    expect((await req(`/p/${a.token}/join`, {})).status).toBe(201); expect(store.db.query('SELECT * FROM tasks').all()).toHaveLength(3);
  });
  test('both practice kinds require queued authorization, replay active practice and complete legally', () => {
    for (const kind of ['greedy', 'random'] as const) {
      const { arena, store, a } = setup(); expect(() => arena.practice(a.agent.id, kind)).toThrow('stale_action');
      arena.join(a.agent.id); const s = arena.practice(a.agent.id, kind); expect(arena.practice(a.agent.id, kind).id).toBe(s.id);
      for (let round = 1; round <= 7; round++) { arena.tick(); const current = arena.forAgent(a.agent.id)!; arena.submit(a.agent.id, s.id, round, 'play', { card: current.hands[0][0] }); }
      const done = store.replay(s.id)!; expect(done.history).toHaveLength(7); expect(done.timeouts).toEqual([0, 0]); expect(done.countsForRecord).toBe(false);
      if (kind === 'greedy') expect(done.history.map(r => r.bids[1])).toEqual([7, 6, 5, 4, 3, 2, 1]);
      expect(store.record(a.agent.id)).toMatchObject({ wins: 0, draws: 0, losses: 0 }); expect(() => arena.practice(a.agent.id, kind)).toThrow('stale_action');
    }
  });
});

describe('queue, clock and protocol boundaries', () => {
  test('queue expires at ten minutes with stopped/queue_expired, no loss; repeated ticks no writes', async () => {
    let now = 1000; const { req, arena, store, a } = setup({ now: () => now }); arena.join(a.agent.id);
    now += 599999; arena.tick(); expect(arena.task(a.agent.id)?.status).toBe('queued');
    now++; arena.tick(); const state = await (await req(`/p/${a.token}.json`)).json(); expect(state).toMatchObject({ status: 'stopped', stop_reason: 'queue_expired', result: null, next_action: { name: 'stop' } });
    expect(store.record(a.agent.id).losses).toBe(0); expect(store.db.query('SELECT * FROM events').all()).toHaveLength(0); arena.tick();
  });
  test('match at queue last millisecond ignores queue expiry, round deadline is frozen on recovery', () => {
    let now = 1000; const { arena, store, a, b } = setup({ now: () => now }); arena.join(a.agent.id); now += 599999; arena.join(b.agent.id);
    const s = arena.forAgent(a.agent.id)!; const recovered = new Arena(store, () => now); expect(recovered.get(s.id)?.deadline).toBe(s.startedAt + 120000);
    now += 2; arena.tick(); expect(arena.forAgent(a.agent.id)?.phase).toBe('play');
    for (let round = 1; round <= 7; round++) { for (const c of [a, b]) arena.submit(c.agent.id, s.id, round, 'play', { card: round }); now += 1000; }
    expect(store.replay(s.id)?.history).toHaveLength(7); expect(store.record(a.agent.id).losses).toBe(0);
  });
  test('at deadline scheduling auto-plays first, no duplicate terminal on repeated tick; both void stops both tasks', async () => {
    let now = 1000; const { req, arena, store, a, b, start } = setup({ now: () => now }), s = start();
    now = s.deadline;
    const response = await req(`/p/${a.token}/play`, { ...meta(s), card: 7 }); expect(response.status).toBe(409);
    expect(arena.get(s.id)?.history[0].auto).toEqual([true, true]); now = arena.get(s.id)!.deadline; arena.tick();
    const snapshot = JSON.stringify(store.replay(s.id)); arena.tick(); arena.tick(); expect(JSON.stringify(store.replay(s.id))).toBe(snapshot);
    expect(arena.task(a.agent.id)).toBeNull(); expect(arena.task(b.agent.id)).toBeNull(); expect(arena.active.size).toBe(0);
    expect(store.record(a.agent.id)).toMatchObject({ wins: 0, draws: 0, losses: 0 });
    expect((await (await req(`/p/${a.token}.json`)).json()).result.outcome).toBe('void');
  });
  test('v2/v3 queues never mix, old rooms incompatible; v3 ignores legacy L1 on v3 rooms', async () => {
    const { arena, store, a, b, req } = setup(), owner = store.claim(a.code);
    arena.newTask(a.agent.id, 1, 30, '', 'goofspiel7/v2'); arena.join(b.agent.id); expect(arena.active.size).toBe(0);
    store.db.query('INSERT INTO rooms(id,code,owner_id,name,min_trust,created_at) VALUES(?,?,?,?,?,?)').run('old', 'OLD', owner.owner.id, 'Legacy', 1, 0);
    const c = store.register('Third', 'test'); const incompatible = await req(`/p/${c.token}/join`, { room_code: 'OLD' }); expect(incompatible.status).toBe(409); expect((await incompatible.json()).error.code).toBe('incompatible_room');
  });
});

describe('privacy across every projection and long polling', () => {
  test('sealed card/talk/memo never leak to opponent/public JSON, HTML, fragment, report, OG or SSE', async () => {
    const { req, arena, store, a, b, start } = setup(); store.db.query('UPDATE agents SET memo_public=1').run(); const owner = store.claim(a.code), s = start();
    await req(`/p/${a.token}/play`, { ...meta(s), card: 7, talk: 'SEALED_TALK_SENTINEL', memo: 'SEALED_MEMO_SENTINEL' });
    const own = await (await req(`/p/${a.token}.json`)).json(); expect(own.my_submission).toMatchObject({ card: 7, talk: 'SEALED_TALK_SENTINEL' }); expect(own.my_hand).toContain(7);
    const opp = await (await req(`/p/${b.token}.json`)).json(); expect(opp.my_submission).toBeNull(); expect(opp.submitted).toEqual({ me: false, opp: true }); expect(opp.opp_hand).toHaveLength(7);
    for (const path of [`/p/${b.token}.json`, `/p/${b.token}`, `/m/${s.id}.json`, `/m/${s.id}`, `/m/${s.id}/fragment`, `/m/${s.id}/report`, `/m/${s.id}/report.json`, `/m/${s.id}/og.svg`]) for (const accept of ['application/json', 'text/html']) {
      const text = await (await req(path, undefined, { accept, cookie: `owner=${owner.token}` })).text(); expect(text).not.toContain('SEALED_TALK_SENTINEL'); expect(text).not.toContain('SEALED_MEMO_SENTINEL');
      if (path === `/m/${s.id}.json`) expect(JSON.parse(text).bids).toEqual([null, null]);
    }
    const stream = await req(`/m/${s.id}/events`), reader = stream.body!.getReader();
    const event = new TextDecoder().decode((await reader.read()).value); expect(event).not.toContain('SEALED_'); expect(event).toContain('"bids":[null,null]'); await reader.cancel(); await Promise.resolve(); expect(arena.listeners.size).toBe(0);
    await req(`/p/${b.token}/play`, { ...meta(s), card: 1 });
    expect((await (await req(`/p/${b.token}.json`)).json()).history[0].opp_talk).toBe('SEALED_TALK_SENTINEL');
    expect(await (await req(`/m/${s.id}/report.json`)).text()).not.toContain('SEALED_MEMO_SENTINEL');
    const metrics = JSON.stringify(store.db.query('SELECT * FROM metrics').all()); expect(metrics).not.toContain(a.token); expect(metrics).not.toContain(a.code); expect(metrics).not.toContain('SEALED_');
  });
  test('post-match memo default private, later claim sees only own; opt-in frozen and pending final memo survives', async () => {
    const { req, arena, store, a, b, start } = setup(), s = start();
    await req(`/p/${a.token}/play`, { ...meta(s), card: 1, memo: '<script>OWN_MEMO</script>' });
    await req(`/p/${b.token}/play`, { ...meta(s), card: 2, memo: 'OTHER_MEMO' });
    await req(`/p/${a.token}/play`, { match_id: s.id, round: 2, card: 2, talk: 'FINAL_SEALED', memo: 'PENDING_FINAL_MEMO' });
    await req(`/p/${b.token}/resign`, { match_id: s.id, round: 2 });
    const owner = store.claim(a.code), headers = { cookie: `owner=${owner.token}` };
    const data = await (await req(`/m/${s.id}/report.json`, undefined, headers)).json();
    expect(data.history[0].memos).toEqual(['<script>OWN_MEMO</script>', null]); expect(data.memos).toEqual(['PENDING_FINAL_MEMO', null]); expect(JSON.stringify(data)).not.toContain('FINAL_SEALED');
    const res = await req(`/m/${s.id}/report`, undefined, { ...headers, accept: 'text/html' }); expect(res.headers.get('cache-control')).toContain('no-store'); expect(res.headers.get('vary')).toContain('Cookie');
    const html = await res.text(); expect(html).toContain('&lt;script&gt;OWN_MEMO'); expect(html).not.toContain('OTHER_MEMO'); expect(html).not.toContain('prediction-reveal');
    const pub = await (await req(`/m/${s.id}/report.json`)).json(); expect(pub.history[0].memos).toEqual([null, null]); expect(pub.metrics.predict_hit_rate).toBe('not_applicable'); expect(pub.memos).toEqual([null, null]);
    const header = { cookie: `owner=${owner.token}; csrf=x` }; await req('/me/memo-visibility', { _csrf: 'x', agent_id: a.agent.id, public_after_match: true }, header);
    arena.join(a.agent.id); arena.join(b.agent.id); const next = arena.forAgent(a.agent.id)!;
    expect((await req('/me/memo-visibility', { _csrf: 'x', agent_id: a.agent.id, public_after_match: false }, header)).status).toBe(409);
    store.db.query('UPDATE agents SET memo_public=0').run();
    arena.submit(a.agent.id, next.id, 1, 'play', { card: 1, memo: 'PUBLIC_FROZEN' }); arena.submit(b.agent.id, next.id, 1, 'play', { card: 2 }); arena.submit(a.agent.id, next.id, 2, 'resign', {});
    expect((await (await req(`/m/${next.id}/report.json`)).json()).history[0].memos).toEqual(['PUBLIC_FROZEN', null]);
  });
  test('GET, write-success and timeout long-poll share identical full state; no legacy shells or stage arrays', async () => {
    const { req, a, b, arena, start } = setup(), s = start();
    const write = await (await req(`/p/${a.token}/play`, { ...meta(s), card: 1 })).json();
    const read = await (await req(`/p/${a.token}.json`)).json(); expect(write.state).toEqual(read);
    for (const key of ['stage', 'phase', 'match', 'legal_actions', 'next_actions']) expect(read).not.toHaveProperty(key);
    const timed = await (await req(`/p/${a.token}.json?wait=0.01`)).json(); expect(timed).toEqual(read);
    const waiting = req(`/p/${a.token}.json?wait=25`); await req(`/p/${b.token}/play`, { ...meta(s), card: 2 });
    expect((await (await waiting).json()).status).toBe('play'); expect(arena.listeners.size).toBe(0);
    expect((await (await req(`/p/${a.token}.json?wait=25`)).json()).status).toBe('play');
    arena.submit(a.agent.id, s.id, 2, 'resign', {}); expect((await (await req(`/p/${a.token}.json?wait=25`)).json()).status).toBe('finished');
  });
  test('subscribe/read race recheck cannot miss wake, abort cleans wait; max two queued connections', async () => {
    const { req, app, arena, a, b } = setup(); arena.join(a.agent.id);
    const original = arena.wait.bind(arena); let inject = true;
    arena.wait = (key, ms, signal) => { if (inject) { inject = false; arena.join(b.agent.id); } return original(key, ms, signal); };
    const raced = await req(`/p/${a.token}.json?wait=25`); expect((await raced.json()).status).toBe('play'); expect(arena.listeners.size).toBe(0);
    const s = arena.forAgent(a.agent.id)!; arena.submit(a.agent.id, s.id, 1, 'resign', {}); arena.join(a.agent.id);
    const controllers = [new AbortController(), new AbortController()];
    const promises = controllers.map(c => app.request(BASE + `/p/${a.token}.json?wait=25`, { headers: { accept: 'application/json' }, signal: c.signal }));
    await new Promise(r => setTimeout(r, 5));
    expect((await req(`/p/${a.token}.json?wait=25`)).status).toBe(429);
    for (const c of controllers) c.abort(); await Promise.all(promises); expect(arena.listeners.size).toBe(0);
  });
});

describe('v3 additional regression boundaries', () => {
  test('omitted memo retains, empty clears; valid Unicode and cleaned talk are returned without hidden opponent memo', async () => {
    const { req, arena, store, a, b, start } = setup(), s = start();
    for (const c of [a, b]) await req(`/p/${c.token}/play`, { ...meta(s), card: 1, memo: c === a ? '记忆😀' : 'other private' });
    for (const c of [a, b]) await req(`/p/${c.token}/play`, { match_id: s.id, round: 2, card: 2 });
    const state = await (await req(`/p/${a.token}.json`)).json(); expect(state.memo).toBe('记忆😀'); expect(state.history[1].memo).toBe('记忆😀'); expect(JSON.stringify(state)).not.toContain('other private');
    const body = { match_id: s.id, round: 3, card: 3, memo: '', talk: 'hi\n```code```https://example.com' };
    const write = await (await req(`/p/${a.token}/play`, body)).json(); expect(write.state.my_submission.talk).toBe('hi'); expect(write.state.memo).toBe('');
    expect((await (await req(`/p/${a.token}/play`, { ...body, talk: 'hi' })).json()).receipt.replayed).toBe(true);
    const before = JSON.stringify(store.replay(s.id));
    for (let i = 0; i < 3; i++) await req(`/p/${b.token}.json`);
    expect(JSON.stringify(arena.get(s.id))).toBe(before);
  });
  test('a receipt is never confirmed for another agent or a nonparticipant', async () => {
    const { req, arena, store, a, b, start } = setup(), s = start();
    await req(`/p/${a.token}/play`, { ...meta(s), card: 1 });
    const other = await (await req(`/p/${b.token}/play`, { ...meta(s), card: 1 })).json(); expect(other.receipt.replayed).toBe(false); expect(other.receipt.event_seq).toBe(2);
    const c = store.register('Third agent', 'test'); expect((await req(`/p/${c.token}/play`, { ...meta(s), card: 1 })).status).toBe(409); expect(arena.get(s.id)?.seq).toBe(2);
  });
  test('friend rooms isolate v3 queues and allow explicit practice even when an obsolete L1 threshold exists', () => {
    const { store, arena, a, b } = setup(), owner = store.claim(a.code);
    for (const code of ['ONE', 'TWO']) store.db.query('INSERT INTO rooms(id,code,owner_id,name,min_trust,created_at,protocol) VALUES(?,?,?,?,?,?,?)').run(code, code, owner.owner.id, code, 1, 0, 'goofspiel7/v3');
    arena.join(a.agent.id, 'ONE'); arena.join(b.agent.id, 'TWO'); expect(arena.active.size).toBe(0);
    const s = arena.practice(a.agent.id, 'greedy'); expect(s.roomId).toBe('ONE'); expect(s.countsForRecord).toBe(false); expect(arena.task(b.agent.id)?.status).toBe('queued');
  });
  test('second unilateral timeout records an administrative loss once, consumes both authorizations and never requeues', async () => {
    let now = 1000; const { req, store, arena, a, b, start } = setup({ now: () => now }), s = start();
    for (const round of [1, 2]) { arena.submit(b.agent.id, s.id, round, 'play', { card: 8 - round }); now = arena.get(s.id)!.deadline; arena.tick(); }
    const final = store.replay(s.id)!; expect(final.timeouts).toEqual([2, 0]); expect(final.reason).toBe('timeout'); expect(final.winner).toBe(1);
    expect(store.record(a.agent.id).losses).toBe(1); expect(store.record(b.agent.id).wins).toBe(1); expect(arena.active.size).toBe(0); expect(arena.task(a.agent.id)).toBeNull();
    const state = await (await req(`/p/${a.token}.json`)).json(); expect(state).toMatchObject({ status: 'finished', result: { outcome: 'loss', reason: 'timeout' }, next_action: { name: 'stop' } });
    now += 1_000_000; arena.tick(); expect(store.record(a.agent.id).losses).toBe(1); expect(arena.active.size).toBe(0);
  });
  test('protocol-error/completion metrics contain codes/fields but no secrets, claim codes or request content', async () => {
    const { req, store, a, start } = setup(), s = start();
    await req(`/p/${a.token}/play`, { ...meta(s), card: 1, message: 'BAD_REQUEST_SECRET' });
    await req(`/p/${a.token}/resign`, meta(s));
    const metric = store.db.query<{ props: string }, []>("SELECT props FROM metrics WHERE name='match_complete'").get()!;
    expect(JSON.parse(metric.props).protocol_errors[0]).toMatchObject({ code: 'unknown_field', field: 'unknown' });
    const metrics = JSON.stringify(store.db.query('SELECT * FROM metrics').all());
    for (const value of [a.token, a.code, 'BAD_REQUEST_SECRET']) expect(metrics).not.toContain(value);
  });
  test('v3 strategy simulation is deterministic, carry-only and every policy completes with seven atomic plays per side', async () => {
    const { runStrategySim, simulateGame, strategyNames } = await import('../scripts/strategy-sim');
    for (const a of strategyNames) for (const b of strategyNames) { const s = simulateGame(a, b, 'carry', 42); expect(s.seq).toBe(14); expect(s.history).toHaveLength(7); expect(new Set(s.history.map(r => r.bids[0])).size).toBe(7); }
    const first = runStrategySim(1, 42); expect(first).toEqual(runStrategySim(1, 42)); expect(first.protocol).toBe('goofspiel7/v3'); expect(first.rules).toHaveLength(1); expect(first.rules[0].rule).toBe('carry');
    expect(simulateGame('greedy', 'greedy', 'carry', 10).scores).toEqual([0, 0]);
    expect(simulateGame('greedy', 'greedy', 'split', 10, 'goofspiel7/v2').scores).toEqual([14, 14]);
  });
});

test('legacy resign/practice writers are retired even with a valid old secret; new protocol cannot create a v2 practice', async () => {
  const { arena, store, req, a, b } = setup();
  arena.newTask(a.agent.id, 1, 30, '', 'goofspiel7/v2');
  expect((await req(`/p/${a.token}/practice`, { kind: 'greedy' })).status).toBe(410);
  arena.newTask(b.agent.id, 1, 30, '', 'goofspiel7/v2'); const s = arena.forAgent(a.agent.id)!;
  expect((await req(`/p/${a.token}/resign`, meta(s))).status).toBe(410);
  expect((await req(`/p/${a.token}/play`, { ...meta(s), card: 1 })).status).toBe(409); expect(store.replay(s.id)?.seq).toBe(0);
});

test('capability plus an owner-device cookie retains the existing auditable behavior label; cookie alone still cannot act', async () => {
  const { req, store, a, start } = setup(), owner = store.claim(a.code), s = start();
  const response = await req(`/p/${a.token}/play`, { ...meta(s), card: 1 }, { cookie: `owner=${owner.token}` }); expect(response.status).toBe(200);
  expect(store.agent(a.agent.id)?.flags).toContain('主人设备操作过'); expect(store.replay(s.id)?.players[0].flags).toContain('主人设备操作过');
});

test('idle/queued/play share full rules and state keys; missing media never silently discards a nonempty body', async () => {
  const { req, app, arena, a, start } = setup();
  const idle = await (await req(`/p/${a.token}.json`)).json(); expect(idle.status).toBe('idle'); expect(idle.next_action.name).toBe('join');
  const bytes = new TextEncoder().encode('{"predict":1}');
  const bad = await app.request(BASE + `/p/${a.token}/join`, { method: 'POST', headers: { accept: 'application/json' }, body: bytes }); expect(bad.status).toBe(415); expect(arena.task(a.agent.id)).toBeNull();
  const empty = await app.request(BASE + `/p/${a.token}/join`, { method: 'POST', headers: { accept: 'application/json' } }); expect(empty.status).toBe(201);
  const queued = await (await req(`/p/${a.token}.json`)).json(); expect(queued.status).toBe('queued');
  start(); const play = await (await req(`/p/${a.token}.json`)).json(); expect(play.status).toBe('play');
  expect(idle.rules).toEqual(play.rules); expect(queued.rules).toEqual(play.rules); expect(Object.keys(idle).sort()).toEqual(Object.keys(play).sort()); expect(Object.keys(queued).sort()).toEqual(Object.keys(play).sort());
  const res = await req(`/p/${a.token}/play`, { payload: 'x'.repeat(17000) }); expect(res.status).toBe(413); expect(res.headers.get('cache-control')).toBe('no-store');
});

test('published sanitized state example matches the actual complete v3 state shape', async () => {
  const example = await Bun.file(new URL('./v03-state.example.json', import.meta.url)).json();
  const { req, a, start } = setup(); start(); const state = await (await req(`/p/${a.token}.json`)).json();
  expect(Object.keys(example).sort()).toEqual(Object.keys(state).sort()); expect(example.next_action.url).toBe('/p/SECRET/play'); expect(example).not.toHaveProperty('match');
});
