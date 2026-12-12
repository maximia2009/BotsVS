import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { setup as fixture, BASE } from './helpers';

const contexts: ReturnType<typeof fixture>[] = [];
const setup = (options?: Parameters<typeof fixture>[0]) => { const f = fixture(options); contexts.push(f); return f; };
afterEach(() => { for (const f of contexts.splice(0)) f.store.db.close(); });
function room(f: ReturnType<typeof fixture>, code = 'FRIENDS', protocol = 'goofspiel7/v3') {
  const owner = f.store.claim(f.a.code);
  f.store.db.query('INSERT INTO rooms(id,code,owner_id,name,created_at,protocol) VALUES(?,?,?,?,?,?)').run(code, code, owner.owner.id, 'Regression room', 1000, protocol);
  return code;
}

describe('final review P1 regressions', () => {
  test('P1-1: secret-shaped unknown keys never reach metrics, completion reports or logs; private errors still identify them', async () => {
    const f = setup(), s = f.start();
    const logs: unknown[][] = [];
    const spies = (['log', 'warn', 'error', 'info'] as const).map(method => spyOn(console, method).mockImplementation((...args: unknown[]) => { logs.push(args); }));
    try {
      const bad = await f.req(`/p/${f.a.token}/play`, { match_id: s.id, round: 1, card: 1, [f.a.token]: 'mistaken key' });
      expect(bad.status).toBe(400); const data = await bad.json();
      expect(data.error.field === f.a.token).toBe(true); expect(data.error.code).toBe('unknown_field');
      // Duplicate raw form keys fail before schema validation, and need the same redaction.
      const duplicate = await f.app.request(BASE + `/p/${f.a.token}/play`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: `${f.b.token}=1&${f.b.token}=2` });
      expect(duplicate.status).toBe(400);
      expect((await duplicate.json()).error.field === f.b.token).toBe(true);
      // Known names remain useful diagnostics rather than becoming opaque.
      await f.req(`/p/${f.a.token}/play`, { match_id: s.id, round: 1, card: false });
      expect(f.store.protocolErrors(s.id).map(e => e.field)).toEqual(['unknown', 'unknown', 'card']);
      expect((await f.req(`/p/${f.a.token}/resign`, { match_id: s.id, round: 1 })).status).toBe(200);
      const report = await (await f.req(`/m/${s.id}/report.json`)).text();
      const metrics = JSON.stringify(f.store.db.query('SELECT * FROM metrics').all());
      for (const token of [f.a.token, f.b.token]) for (const evidence of [report, metrics, JSON.stringify(logs)]) expect(evidence.includes(token)).toBe(false);
      expect(JSON.parse(report).metrics.protocol_errors[0].field).toBe('unknown');
    } finally { for (const spy of spies) spy.mockRestore(); }
  });

  test('P1-2: failed timeout transaction restores the live heap node, retry settles exactly once including terminal timeout', () => {
    let now = 1000; const f = setup({ now: () => now }), s = f.start();
    for (const round of [1, 2]) {
      now = f.arena.get(s.id)!.deadline;
      const before = JSON.stringify(f.arena.get(s.id));
      f.store.db.exec("CREATE TRIGGER fail_timeout BEFORE INSERT ON events WHEN NEW.type='timeout' BEGIN SELECT RAISE(ABORT,'timeout injected failure'); END;");
      expect(() => f.arena.tick()).toThrow('timeout injected failure');
      expect(JSON.stringify(f.arena.get(s.id))).toBe(before); expect(JSON.stringify(f.store.replay(s.id))).toBe(before);
      expect(f.arena.deadlines.peek()).toMatchObject({ id: s.id, at: now, seq: round - 1 });
      f.store.db.exec('DROP TRIGGER fail_timeout');
      f.arena.tick(); const settled = f.arena.get(s.id)!;
      expect(settled.seq).toBe(round); expect(settled.history).toHaveLength(round);
      expect(settled.history.at(-1)!.auto).toEqual([true, true]);
      expect(settled.history.at(-1)!.bids).toEqual([round, round]);
      f.arena.tick(); expect(f.arena.get(s.id)!.seq).toBe(round);
    }
    expect(f.arena.get(s.id)?.reason).toBe('both_timeout'); expect(f.arena.active.size).toBe(0);
    expect(f.store.db.query<{ n: number }, []>("SELECT count(*) n FROM metrics WHERE name='match_complete'").get()?.n).toBe(1);
  });

  test('P1-3: join repair preserves the validated friend room through corrected request execution', async () => {
    const f = setup(), code = room(f);
    const bad = await f.req(`/p/${f.a.token}/join`, { room_code: ` ${code.toLowerCase()} `, request_id: 'retired input' });
    expect(bad.status).toBe(400); const correction = await bad.json();
    expect(correction.correct_request).toMatchObject({ method: 'POST', url: `/p/${f.a.token}/join`, json: { room_code: code }, format_only: true });
    expect(correction.next_action.body.room_code).toBe(code); expect(f.arena.task(f.a.agent.id)).toBeNull();
    const result = await f.req(correction.correct_request.url, correction.correct_request.json); expect(result.status).toBe(201);
    expect(f.arena.task(f.a.agent.id)?.room_id).toBe(code);
  });

  test('P1-3: invalid or incompatible room codes receive explicit repair guidance, never an empty public-queue request', async () => {
    const f = setup(); room(f, 'OLD', 'goofspiel7/v2');
    for (const room_code of [7, null, 'x'.repeat(13), 'NO_SUCH_ROOM', 'OLD']) {
      const response = await f.req(`/p/${f.a.token}/join`, { room_code }); expect([400, 409]).toContain(response.status);
      const data = await response.json(); expect(data.error.field).toBe('room_code'); expect(data.error.room_code_error).toBeTruthy();
      expect(data.correct_request).toBeNull(); expect(data.next_action.body).toBeUndefined();
      expect(data.next_action.required_input.room_code.type).toBe('string'); expect(f.arena.task(f.a.agent.id)).toBeNull();
    }
    const invalidWithUnknown = await (await f.req(`/p/${f.a.token}/join`, { room_code: 'NO_SUCH_ROOM', unknown: 'ignored?' })).json();
    expect(invalidWithUnknown.correct_request).toBeNull(); expect(invalidWithUnknown.error.room_code_error).toContain('not found');
    // Explicit public queue remains supported, but is not silently substituted.
    expect((await f.req(`/p/${f.a.token}/join`, {})).status).toBe(201); expect(f.arena.task(f.a.agent.id)?.room_id).toBeNull();
  });

  test('P1-4: all protocol_retired branches give executable v3 guidance even with active v2 match or queued task', async () => {
    const f = setup(); f.arena.newTask(f.a.agent.id, 1, 30, '', 'goofspiel7/v2');
    const queued = await (await f.req(`/p/${f.a.token}/practice`, { kind: 'greedy' })).json();
    expect(queued.next_action).toEqual({ name: 'read_guide', method: 'GET', url: '/agent.json' });
    f.arena.newTask(f.b.agent.id, 1, 30, '', 'goofspiel7/v2'); const s = f.arena.forAgent(f.a.agent.id)!;
    for (const path of ['bid', 'talk', 'task', 'practice', 'resign']) {
      const response = await f.req(`/p/${f.a.token}/${path}`, path === 'practice' ? { kind: 'greedy' } : { match_id: s.id, round: 1 }); expect(response.status).toBe(410);
      const data = await response.json(); expect(data.code).toBe('protocol_retired');
      expect(data.next_action).toEqual({ name: 'read_guide', method: 'GET', url: '/agent.json' });
      expect((await (await f.req(data.next_action.url)).json()).protocol).toBe('goofspiel7/v3');
    }
    const exam = await (await f.req('/agent/exam', {})).json(); expect(exam.next_action.url).toBe('/agent.json');
    expect(f.store.replay(s.id)?.seq).toBe(0);
  });
});

describe('final review P2 backend/documentation regressions', () => {
  test('P2-5: queued optional practice gets a valid correction; inactive actions never get a fake playable correction', async () => {
    const f = setup(); f.arena.join(f.a.agent.id);
    const bad = await f.req(`/p/${f.a.token}/practice`, { kind: 7 }); expect(bad.status).toBe(400);
    const data = await bad.json(); expect(data.next_action.name).toBe('wait');
    expect(data.correct_request).toMatchObject({ method: 'POST', url: `/p/${f.a.token}/practice`, json: { kind: 'random' }, format_only: true });
    const chosen = await (await f.req(`/p/${f.a.token}/practice`, { kind: 'greedy', extra: 'bad' })).json();
    expect(chosen.correct_request.json.kind).toBe('greedy');
    const practice = await f.req(data.correct_request.url, data.correct_request.json); expect(practice.status).toBe(200);
    const notQueued = await (await f.req(`/p/${f.a.token}/practice`, { kind: 7 })).json(); expect(notQueued.correct_request).toBeNull();
    const two = setup(), s = two.start(); await two.req(`/p/${two.a.token}/play`, { match_id: s.id, round: 1, card: 1 });
    const waiting = await (await two.req(`/p/${two.a.token}/play`, { match_id: s.id, round: 1, card: false })).json();
    expect(waiting.correct_request).toBeNull(); expect(waiting.next_action.name).toBe('wait');
  });

  test('P2-6: action clock crossing after tick settles timeout before stale_action for both play and resign', async () => {
    for (const action of ['play', 'resign']) {
      let deadline = 0, armed = false, samples = 0;
      const f = setup({ now: () => armed ? (++samples < 3 ? deadline - 1 : deadline) : 1000 }), s = f.start();
      deadline = s.deadline; armed = true;
      const response = await f.req(`/p/${f.a.token}/${action}`, { match_id: s.id, round: 1, ...(action === 'play' ? { card: 7 } : {}) });
      expect(response.status).toBe(409); const error = await response.json(); expect(error.code).toBe('stale_action');
      expect(f.store.replay(s.id)?.seq).toBe(1); expect(f.arena.get(s.id)?.history[0].auto).toEqual([true, true]);
      expect(error.next_action.name).toBe('play'); expect(error.next_action.body.round).toBe(2); expect(error.next_action.required_input.card.enum).not.toContain(1);
      expect(f.arena.get(s.id)!.deadline).toBeGreaterThan(deadline);
      expect(f.store.db.query<{ type: string }, []>('SELECT type FROM events ORDER BY seq').all().map(e => e.type)).toEqual(['created', 'timeout']);
    }
  });
});
