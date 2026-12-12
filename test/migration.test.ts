import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Arena, Store } from '../src/store';
import { createMatch, type Player } from '../src/engine';

test('an actual v0.1 SQLite schema migrates additively and resumes a legacy created event', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ai-ufc-v01-migrate-')), path = join(dir, 'old.sqlite');
  let store: Store | undefined;
  try {
    const db = new Database(path);
    db.exec(`CREATE TABLE owners(id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, nickname TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL);
      CREATE TABLE agents(id TEXT PRIMARY KEY,name TEXT UNIQUE NOT NULL COLLATE NOCASE,runtime TEXT NOT NULL,owner_id TEXT REFERENCES owners(id),trust INTEGER NOT NULL,flags TEXT NOT NULL DEFAULT '[]',bot INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL);
      CREATE TABLE rooms(id TEXT PRIMARY KEY,code TEXT UNIQUE NOT NULL,owner_id TEXT NOT NULL REFERENCES owners(id),name TEXT NOT NULL,min_trust INTEGER NOT NULL DEFAULT 0,rules_tag TEXT NOT NULL DEFAULT '',created_at INTEGER NOT NULL);
      INSERT INTO agents(id,name,runtime,trust,created_at) VALUES('old-a','Old Alpha','legacy CLI',0,0),('old-b','Old Bravo','legacy CLI',0,0);
      PRAGMA user_version=1;`);
    db.close(); store = new Store(path);
    expect(store.agent('old-a')?.memo_public).toBe(0);
    expect(store.db.query('PRAGMA user_version').get()).toEqual({ user_version: 3 });
    const players = ['old-a', 'old-b'].map((id): Player => ({ id, name: id, runtime: 'legacy CLI', ownerId: null, trust: 0, flags: [], brief: '', briefVersion: 0, bot: false })) as [Player, Player];
    const old = JSON.parse(JSON.stringify(createMatch('legacy-match', players, 0, null, undefined, undefined, 'goofspiel7/v2')));
    for (const key of ['protocol', 'rules', 'predicts', 'memos']) delete old[key];
    store.db.query('INSERT INTO matches(id,agent_a,agent_b,status,counts_for_record,started_at) VALUES(?,?,?,?,?,?)').run(old.id, 'old-a', 'old-b', 'playing', 1, 0);
    store.db.query('INSERT INTO events(match_id,seq,type,payload,at) VALUES(?,?,?,?,?)').run(old.id, 0, 'created', JSON.stringify({ type: 'created', at: 0, match: old }), 0);
    store.db.close(); store = new Store(path);
    const arena = new Arena(store, () => 0, { tie_rule: 'split' });
    expect(arena.get(old.id)?.protocol).toBe('goofspiel7/v1'); expect(arena.get(old.id)?.rules.tie_rule).toBe('carry');
    for (const side of [0, 1] as const) arena.dispatch(old.id, { type: 'talk', side, text: '', at: 1 });
    for (const side of [0, 1] as const) arena.dispatch(old.id, { type: 'bid', side, card: 1, at: 2 });
    expect(store.replay(old.id)?.history[0].predicts).toEqual([null, null]);
    const one = store.register('New Alpha', 'v2 CLI'), two = store.register('New Bravo', 'v2 CLI');
    const next = arena.start(one.agent.id, two.agent.id); expect(next.protocol).toBe('goofspiel7/v3'); expect(next.rules.tie_rule).toBe('carry');
  } finally { store?.db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test.skipIf(!process.env.AIUFC_MIGRATION_BACKUP)('production backup copy migrates additively, preserves all event bytes, replay and old room/task protocol', async () => {
  const { copyFileSync, existsSync } = await import('node:fs');
  // Opt in with an already isolated backup copy. The default suite never reads data/.
  const backup = process.env.AIUFC_MIGRATION_BACKUP!;
  if (!backup.startsWith('/tmp/') && !backup.startsWith('/private/tmp/')) throw new Error('AIUFC_MIGRATION_BACKUP must be an isolated /tmp copy');
  if (!existsSync(backup)) throw new Error('Explicit migration backup copy is missing');
  const { reduceEvent } = await import('../src/engine');
  const dir = mkdtempSync(join(tmpdir(), 'aiufc-v03-real-migration-')), path = join(dir, 'backup-copy.sqlite');
  let store: Store | undefined;
  try {
    copyFileSync(backup, path);
    const raw = new Database(path, { readonly: true });
    const events = raw.query<{ match_id: string; payload: string }, []>('SELECT match_id,payload FROM events ORDER BY match_id,seq').all();
    const oldTasks = raw.query<{ id: string }, []>('SELECT id FROM tasks').all(), oldRooms = raw.query<{ id: string }, []>('SELECT id FROM rooms').all();
    const snapshots = new Map<string, import('../src/engine').Match>();
    for (const row of events) snapshots.set(row.match_id, reduceEvent(snapshots.get(row.match_id)!, JSON.parse(row.payload)));
    raw.close(); expect(snapshots.size).toBeGreaterThan(0);
    store = new Store(path);
    expect(store.db.query('SELECT match_id,payload FROM events ORDER BY match_id,seq').all()).toEqual(events);
    for (const [id, state] of snapshots) expect(JSON.stringify(store.replay(id))).toBe(JSON.stringify(state));
    for (const t of oldTasks) expect(store.db.query<{ protocol: string }, [string]>('SELECT protocol FROM tasks WHERE id=?').get(t.id)?.protocol).toBe('goofspiel7/v2');
    for (const r of oldRooms) expect(store.db.query<{ protocol: string }, [string]>('SELECT protocol FROM rooms WHERE id=?').get(r.id)?.protocol).toBe('goofspiel7/v2');
    expect(store.db.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    store.db.close(); store = new Store(path); expect(store.db.query('PRAGMA user_version').get()).toEqual({ user_version: 3 });
    console.log(JSON.stringify({ check: 'real-backup-additive-migration', matches: snapshots.size, events: events.length, tasks: oldTasks.length, rooms: oldRooms.length, integrity: 'ok', source: 'backup only; temp copy removed' }));
  } finally { store?.db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('synthetic v2 SQLite with frozen legacy events migrates protocols additively without accessing data/', async () => {
  const { createHash } = await import('node:crypto');
  const fixtures = (await import('./legacy-replay.json')).default;
  const fixture = fixtures.find(f => f.version === 2 && f.tie_rule === 'split' && f.draw_value === 'win3_draw1' && f.ending === 'normal')!;
  const dir = mkdtempSync(join(tmpdir(), 'aiufc-v2-fixture-migration-')), path = join(dir, 'fixture.sqlite');
  let store = new Store(path);
  try {
    store.db.exec(`INSERT INTO owners(id,token_hash,created_at) VALUES('o','owner-hash',0);
      INSERT INTO agents(id,name,runtime,trust,created_at) VALUES('a','Fixture A','fixture',1,0),('b','Fixture B','fixture',1,0);
      INSERT INTO rooms(id,code,owner_id,name,tie_rule,draw_value,created_at) VALUES('room','OLD','o','Frozen legacy room','split','win3_draw1',0);
      INSERT INTO tasks(id,agent_id,max_games,expires_at,room_id,created_at) VALUES('task','a',1,600000,'room',0);
      INSERT INTO matches(id,agent_a,agent_b,status,counts_for_record,started_at) VALUES('legacy','a','b','finished',1,1000);`);
    const payloads = fixture.events.map(event => JSON.stringify(event));
    payloads.forEach((payload, seq) => store.db.query('INSERT INTO events(match_id,seq,type,payload,at) VALUES(?,?,?,?,?)').run('legacy', seq, fixture.events[seq].type, payload, fixture.events[seq].at));
    // Remove exactly v3's additive columns to construct a portable old-schema fixture.
    store.db.exec('ALTER TABLE rooms DROP COLUMN protocol; ALTER TABLE tasks DROP COLUMN protocol; ALTER TABLE tasks DROP COLUMN match_id; ALTER TABLE tasks DROP COLUMN stop_reason; PRAGMA user_version=2;');
    store.db.close(); store = new Store(path);
    expect(store.db.query('SELECT protocol,tie_rule,draw_value FROM rooms').get()).toEqual({ protocol: 'goofspiel7/v2', tie_rule: 'split', draw_value: 'win3_draw1' });
    expect(store.db.query('SELECT protocol,match_id,stop_reason,room_id FROM tasks').get()).toEqual({ protocol: 'goofspiel7/v2', match_id: null, stop_reason: null, room_id: 'room' });
    expect(store.db.query<{ payload: string }, []>('SELECT payload FROM events ORDER BY seq').all().map(r => r.payload)).toEqual(payloads);
    const snapshot = JSON.stringify(store.replay('legacy'));
    expect(createHash('sha256').update(snapshot).digest('hex')).toBe(fixture.snapshots.at(-1)!);
    store.db.close(); store = new Store(path);
    expect(JSON.stringify(store.replay('legacy'))).toBe(snapshot); expect(store.db.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
  } finally { store.db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('77ffb93 SQLite upgrade recovers only the latest verified v3 terminal result and honors newer attempts', async () => {
  const { createApp } = await import('../src/app');
  const fixture = await Bun.file(new URL('./legacy-hall-fixture.json', import.meta.url)).json();
  const { a, b, c, d, e, result, now } = fixture;
  const dir = mkdtempSync(join(tmpdir(), 'ai-ufc-77ffb93-')), path = join(dir, 'baseline.sqlite');
  let store: Store | undefined;
  try {
    // This dump was generated by the released schema with synthetic players and events.
    const seed = new Database(path);
    try {
      seed.exec(fixture.sql.join('\n'));
      seed.exec(`PRAGMA user_version=${fixture.userVersion}`);
    } finally { seed.close(); }
    const baseline = new Database(path, { readonly: true });
    expect(baseline.query("SELECT name FROM sqlite_master WHERE name IN ('hall_entries','hall_v3_results')").all()).toEqual([]);
    const events = baseline.query<{ payload: string }, []>('SELECT payload FROM events ORDER BY match_id,seq').all();
    baseline.close();
    store = new Store(path);
    const arena = new Arena(store, () => now + 1000);
    const app = createApp(arena, { baseUrl: 'http://arena.test', rateLimit: false });
    const get = (token: string, route: string) => app.request(route, { headers: { cookie: `player=${token}; csrf=fixture` } });
    const post = (token: string, route: string, fields: Record<string, string>) => app.request(route, { method: 'POST',
      headers: { cookie: `player=${token}; csrf=fixture`, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: 'fixture', ...fields }) });
    for (const [player, ownMemo] of [[a, true], [b, false]] as const) {
      const page = await get(player.token, '/play'); expect(page.status).toBe(200);
      expect(await page.text()).toContain(`/m/${result}?replay=1`);
      const status = await (await get(player.token, '/play/status')).json();
      expect(status).toMatchObject({ status: 'finished', match_id: result, intent_id: null });
      expect(status.html.includes('private baseline memo')).toBe(ownMemo);
      expect(status.html).not.toContain('unrevealed baseline talk');
    }
    expect((await get(d.token, '/play/status')).status).toBe(403);
    expect(await (await get(c.token, '/play/status')).json()).toMatchObject({ status: 'idle', match_id: null });
    expect(await (await get(e.token, '/play/status')).json()).toMatchObject({ status: 'legacy_seat', match_id: null });
    const hall = await (await get(b.token, '/hall')).text();
    const ticket = hall.match(/name="intent" value="([^"]+)"/)![1];
    expect((await post(b.token, '/hall/quick', { intent: ticket, speed: 'blitz' })).status).toBe(303);
    const waiting = await (await get(b.token, '/play/status')).json();
    expect(waiting).toMatchObject({ status: 'waiting_opponent', match_id: null });
    expect((await post(b.token, '/play/leave', { intent_id: waiting.intent_id, _csrf: waiting.html.match(/data-presence-csrf="([^"]+)"/)[1] })).status).toBe(303);
    const cancelled = await (await get(b.token, '/play/status')).json();
    expect(cancelled).toMatchObject({ status: 'cancelled', match_id: null });
    expect(cancelled.html).not.toContain(result);
    expect(store.db.query<{ payload: string }, []>('SELECT payload FROM events ORDER BY match_id,seq').all()).toEqual(events);
  } finally { store?.db.close(); rmSync(dir, { recursive: true, force: true }); }
});
