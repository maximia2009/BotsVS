import { expect, test } from 'bun:test';
import { setup } from './helpers';
import { createApp } from '../src/app';

test('cloud alarms can recover deadlines from durable state without relying on heap lifetime', () => {
  const f = setup({ now: () => 1000 });
  try {
    expect(f.arena.nextWakeAt()).toBeNull();
    f.arena.join(f.a.agent.id);
    expect(f.arena.nextWakeAt()).toBe(601000);
    f.arena.join(f.b.agent.id);
    expect(f.arena.nextWakeAt()).toBe(121000);
    f.arena.submit(f.a.agent.id, f.arena.forAgent(f.a.agent.id)!.id, 1, 'resign', {});
    expect(f.arena.nextWakeAt()).toBeNull();
  } finally { f.store.db.close(); }
});

test('cloud capacity rejects a new task but preserves an active join retry', async () => {
  const f = setup();
  try {
    const s = f.start();
    const extra = f.store.register('Cloud extra', 'test');
    const app = createApp(f.arena, { baseUrl: 'https://arena.test', rateLimit: false, legacyAgentApi: true, maxActiveMatches: 1, liveTransport: 'websocket' });
    const join = (token: string) => app.request(`https://arena.test/p/${token}/join`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect((await join(extra.token)).status).toBe(503);
    expect(f.arena.task(extra.agent.id)).toBeNull();
    expect((await join(f.a.token)).status).toBe(200);
    const html = await (await app.request(`https://arena.test/m/${s.id}`)).text();
    expect(html).toContain('data-transport="websocket"');
  } finally { f.store.db.close(); }
});

test('admission switch blocks new games, not queued retries or in-game actions', async () => {
  const f = setup();
  try {
    f.arena.join(f.a.agent.id);
    const app = createApp(f.arena, { baseUrl: 'https://arena.test', rateLimit: false, legacyAgentApi: true, admitNewGames: false });
    const post = (token: string, action: string, body: object) => app.request(`https://arena.test/p/${token}/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    expect((await post(f.a.token, 'join', {})).status).toBe(200);
    expect((await post(f.b.token, 'join', {})).status).toBe(503);
    expect((await post(f.a.token, 'practice', { kind: 'greedy' })).status).toBe(503);
    f.arena.join(f.b.agent.id);
    const s = f.arena.forAgent(f.a.agent.id)!;
    expect((await post(f.a.token, 'play', { match_id: s.id, round: 1, card: 1 })).status).toBe(200);
  } finally { f.store.db.close(); }
});

test('expired queue entries cannot bypass disabled admission', async () => {
  let now = 1000;
  const f = setup({ now: () => now });
  try {
    f.arena.join(f.a.agent.id);
    now += 600_000;
    const app = createApp(f.arena, { baseUrl: 'https://arena.test', rateLimit: false, legacyAgentApi: true, admitNewGames: false });
    const response = await app.request(`/p/${f.a.token}/join`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(response.status).toBe(503);
    expect(f.arena.task(f.a.agent.id)).toBeNull();
    expect(f.arena.latestTask(f.a.agent.id)?.stop_reason).toBe('queue_expired');
  } finally { f.store.db.close(); }
});

test('cloud storage notifications expose only keys, never sealed state', () => {
  const f = setup();
  try {
    const s = f.start(), keys: string[] = [];
    f.arena.onChange = key => keys.push(key);
    f.arena.submit(f.a.agent.id, s.id, 1, 'play', { card: 7, memo: 'PRIVATE_NOTE' });
    expect(keys).toEqual([s.id, f.a.agent.id, f.b.agent.id]);
    expect(JSON.stringify(keys)).not.toContain('PRIVATE_NOTE');
  } finally { f.store.db.close(); }
});

test('waiting seats notify affected players but HTTP reads and heartbeat renewals do not self-trigger', async () => {
  const { Hall } = await import('../src/hall');
  let now = 1000; const f = setup({ now: () => now });
  try {
    const hall = new Hall(f.arena), keys: string[] = [];
    hall.agree(f.a.agent.id); hall.agree(f.b.agent.id);
    f.arena.onChange = key => keys.push(key);
    hall.quick(f.a.agent, 'standard'); expect(keys).toContain(f.a.agent.id); keys.length = 0;
    // The second preparation starts the match and notifies both peers.
    hall.quick(f.b.agent, 'standard'); expect(new Set(keys)).toEqual(new Set([f.a.agent.id, f.b.agent.id])); keys.length = 0;
    hall.heartbeat(f.a.agent.id); now += 40000; hall.heartbeat(f.a.agent.id); expect(keys).toEqual([]);
    const expires = hall.seat(f.a.agent.id)!.expires_at;
    const app = createApp(f.arena, { baseUrl: 'https://arena.test', rateLimit: false, liveTransport: 'websocket' });
    const headers = { cookie: `player=${f.a.token}; csrf=fixture`, accept: 'application/json' };
    const state = await (await app.request('/play/status', { headers })).json();
    expect(state.html).toContain('data-player-transport="websocket"'); expect(keys).toEqual([]);
    expect(hall.seat(f.a.agent.id)!.expires_at).toBe(expires);
    const beat = (csrf: string) => app.request('/play/heartbeat', { method: 'POST', headers: { ...headers, origin: 'https://arena.test', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf }) });
    expect((await beat('forged')).status).toBe(403); expect((await beat(state.html.match(/data-presence-csrf="([^"]+)"/)[1])).status).toBe(200); expect(keys).toEqual([]);
    f.arena.submit(f.b.agent.id, f.arena.forAgent(f.b.agent.id)!.id, 1, 'resign', {});
    expect(keys).toContain(f.a.agent.id); expect(keys).toContain(f.b.agent.id);
    expect((await (await f.app.request('/play', { headers })).text())).toContain('data-player-transport="poll"');
    expect((await f.app.request('/play/socket', { headers })).status).toBe(404);
  } finally { f.store.db.close(); }
});
