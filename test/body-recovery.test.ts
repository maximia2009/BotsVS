import { afterEach, describe, expect, test } from 'bun:test';
import { BASE, setup as fixture } from './helpers';

// app.request executes in-process. BASE is only the URL/Origin fixture, never a network connection.
const contexts: ReturnType<typeof fixture>[] = [];
const setup = () => { const f = fixture(); contexts.push(f); return f; };
afterEach(() => { for (const f of contexts.splice(0)) f.store.db.close(); });
const formHeaders = (origin: string) => ({
  accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded',
  origin, 'sec-fetch-site': 'same-origin', cookie: 'csrf=good',
});
function friendRoom(f: ReturnType<typeof fixture>) {
  const owner = f.store.claim(f.a.code);
  f.store.db.query('INSERT INTO rooms(id,code,owner_id,name,created_at,protocol) VALUES(?,?,?,?,?,?)')
    .run('friend-room', 'FRIENDS', owner.owner.id, 'Body recovery room', 1000, 'goofspiel7/v3');
}

describe('P1-3 follow-up: unparsed bodies never manufacture authorized actions', () => {
  for (const origin of [BASE, 'null']) for (const [label, body] of [
    ['duplicate unrelated field', '_csrf=good&room_code=FRIENDS&extra=1&extra=2'],
    ['duplicate room_code', '_csrf=good&room_code=FRIENDS&room_code=FRIENDS'],
  ]) {
    test(`join ${label}, Origin ${origin}: returned repairs keep friend room or require explicit input`, async () => {
      const f = setup(); friendRoom(f);
      const response = await f.app.request(BASE + `/p/${f.a.token}/join`, { method: 'POST', headers: formHeaders(origin), body });
      expect(response.status).toBe(400); const data = await response.json();
      expect(data.code).toBe('duplicate_field'); expect(data.accepted).toBe(false);
      expect(f.arena.latestTask(f.a.agent.id)).toBeNull();
      // Execute any offered correction, rather than only checking its shape.
      if (data.correct_request) {
        expect(data.correct_request.format_only).toBe(true);
        expect((await f.req(data.correct_request.url, data.correct_request.json)).status).toBe(201);
        expect(f.arena.task(f.a.agent.id)?.room_id).toBe('friend-room');
      } else {
        expect(data.error.room_code_error).toContain('room_code');
        expect(data.next_action.required_input.room_code.type).toBe('string');
      }
      expect(data.next_action.name).toBe('join');
      if (data.next_action.body !== undefined) {
        const corrected = await f.req(data.next_action.url, data.next_action.body);
        expect([200, 201]).toContain(corrected.status);
        expect(f.arena.task(f.a.agent.id)?.room_id).toBe('friend-room');
      } else {
        expect(data.next_action.required_input.room_code).toBeDefined();
      }
      // With renewed, explicit room input the native form is still usable.
      const expectedStatus = f.arena.task(f.a.agent.id) ? 200 : 201;
      expect((await f.app.request(BASE + `/p/${f.a.token}/join`, {
        method: 'POST', headers: formHeaders(origin), body: '_csrf=good&room_code=FRIENDS',
      })).status).toBe(expectedStatus);
      expect(f.arena.task(f.a.agent.id)?.room_id).toBe('friend-room');
    });
  }

  for (const origin of [BASE, 'null']) for (const action of ['play', 'resign', 'practice']) {
    test(`${action} duplicate fields, Origin ${origin}: no invented card, resignation metadata or practice kind`, async () => {
      const f = setup();
      const s = action === 'practice' ? (f.arena.join(f.a.agent.id), null) : f.start();
      const original = action === 'practice' ? 'kind=greedy' : `match_id=${s!.id}&round=1${action === 'play' ? '&card=7&talk=chosen-talk&memo=keep-this' : ''}`;
      const repeated = action === 'practice' ? 'kind=greedy' : action === 'play' ? 'card=7' : 'round=1';
      const before = JSON.stringify(f.store.db.query('SELECT * FROM events').all());
      const taskBefore = JSON.stringify(f.arena.task(f.a.agent.id));
      for (const duplicate of ['extra=1&extra=2', repeated]) {
        const response = await f.app.request(BASE + `/p/${f.a.token}/${action}`, {
          method: 'POST', headers: formHeaders(origin), body: `_csrf=good&${original}&${duplicate}`,
        });
        expect(response.status).toBe(400); const data = await response.json();
        expect(data.code).toBe('duplicate_field'); expect(data.correct_request).toBeNull();
        expect(data.next_action.name).toBe(action); expect(data.next_action.body).toBeUndefined();
        for (const field of action === 'practice' ? ['kind'] : action === 'play' ? ['match_id', 'round', 'card'] : ['match_id', 'round']) {
          expect(data.next_action.required_input[field]).toBeDefined();
        }
        expect(data.next_action.message).toContain('original');
        expect(JSON.stringify(f.store.db.query('SELECT * FROM events').all())).toBe(before);
        expect(JSON.stringify(f.arena.task(f.a.agent.id))).toBe(taskBefore);
      }
    });
  }

  test('malformed JSON, unsupported media and oversized bodies require original input for every Agent action', async () => {
    for (const action of ['join', 'play', 'resign', 'practice']) {
      const f = setup();
      if (action === 'join') friendRoom(f);
      else if (action === 'practice') f.arena.join(f.a.agent.id);
      else f.start();
      for (const [body, type, status] of [
        ['{"room_code":"FRIENDS"', 'application/json', 400], ['[]', 'application/json', 400],
        ['null', 'application/json', 400], ['room_code=FRIENDS', 'text/plain', 415],
        ['x'.repeat(17000), 'application/json', 413],
      ] as const) {
        const response = await f.app.request(BASE + `/p/${f.a.token}/${action}`, {
          method: 'POST', headers: { accept: 'application/json', 'content-type': type }, body,
        });
        expect(response.status).toBe(status); const data = await response.json();
        expect(data.correct_request).toBeNull(); expect(data.next_action.name).toBe(action);
        expect(data.next_action.body).toBeUndefined(); expect(data.next_action.required_input).toBeDefined();
        if (action === 'join') expect(data.next_action.required_input.room_code.type).toBe('string');
      }
    }
  });

  test('registration parsing failure also never invents a new Agent identity', async () => {
    const f = setup(); const before = f.store.db.query('SELECT count(*) n FROM agents').get();
    for (const origin of [BASE, 'null']) {
      const response = await f.app.request(BASE + '/agent/register', {
        method: 'POST', headers: formHeaders(origin), body: '_csrf=good&name=Chosen&runtime=Codex&extra=1&extra=2',
      });
      expect(response.status).toBe(400); const data = await response.json();
      expect(data.correct_request).toBeNull(); expect(data.next_action.name).toBe('register');
      expect(data.next_action.required_input.name.type).toBe('string'); expect(data.next_action.body).toBeUndefined();
    }
    expect(f.store.db.query('SELECT count(*) n FROM agents').get()).toEqual(before);
  });
});
