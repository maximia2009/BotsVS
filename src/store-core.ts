import type { SqlDatabase } from './database';
import { FeedbackStore } from './feedback-store';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { cleanTalk, createMatch, DeadlineHeap, matchRules, reduceEvent, V3, CURRENT_PROTOCOL, roundDuration, isSealedProtocol, DEFAULT_RULES, type Event, type Match, type Player, type Protocol, type Rules, type Side } from './engine';
import { matchMetrics } from './analysis';
import { Hall, HALL_BOT_ID, HALL_BOT_NAME, HALL_RULES } from './hall';

export const id = () => randomUUID();
export const secret = () => randomBytes(32).toString('base64url');
export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export interface AgentRow { id: string; name: string; runtime: string; owner_id: string | null; trust: number; flags: string; bot: number; memo_public: number; sprite_key?: string; created_at: number }
export interface TaskRow { id: string; agent_id: string; max_games: number; games_played: number; expires_at: number; room_id: string | null; status: string; created_at: number; protocol: Protocol; match_id: string | null; stop_reason: string | null }
export interface RoomRow { id: string; code: string; owner_id: string; name: string; min_trust: number; rules_tag: string; tie_rule: Rules['tie_rule']; draw_value: Rules['draw_value']; created_at: number; protocol: Protocol }
export interface BriefRow { version: number; body: string; created_at: number }
export interface ChallengeRow { id: string; name: string; runtime: string; answer_hash: string; question: string; expires_at: number; used: number; ip_hash: string }
export interface OwnerRow { id: string; nickname: string; token_hash: string; created_at: number }

export class Store {
  readonly feedback: FeedbackStore;
  constructor(public db: SqlDatabase) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS owners(id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, nickname TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS owner_sessions(token_hash TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES owners(id), created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS agents(id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL COLLATE NOCASE, runtime TEXT NOT NULL, owner_id TEXT REFERENCES owners(id), trust INTEGER NOT NULL, flags TEXT NOT NULL DEFAULT '[]', bot INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_tokens(token_hash TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id), created_at INTEGER NOT NULL, revoked_at INTEGER);
      CREATE TABLE IF NOT EXISTS claim_codes(code_hash TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id), expires_at INTEGER NOT NULL, used_at INTEGER);
      CREATE TABLE IF NOT EXISTS briefs(agent_id TEXT NOT NULL REFERENCES agents(id), version INTEGER NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(agent_id,version));
      CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, owner_id TEXT NOT NULL REFERENCES owners(id), name TEXT NOT NULL, min_trust INTEGER NOT NULL DEFAULT 0, rules_tag TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id), max_games INTEGER NOT NULL, games_played INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL, room_id TEXT REFERENCES rooms(id), status TEXT NOT NULL DEFAULT 'queued', created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS tasks_queue ON tasks(status,expires_at,created_at);
      CREATE TABLE IF NOT EXISTS matches(id TEXT PRIMARY KEY, room_id TEXT, agent_a TEXT NOT NULL, agent_b TEXT NOT NULL, status TEXT NOT NULL, score_a INTEGER NOT NULL DEFAULT 0, score_b INTEGER NOT NULL DEFAULT 0, winner INTEGER, reason TEXT, counts_for_record INTEGER NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER);
      CREATE INDEX IF NOT EXISTS matches_agents_a ON matches(agent_a,started_at);
      CREATE INDEX IF NOT EXISTS matches_agents_b ON matches(agent_b,started_at);
      CREATE TABLE IF NOT EXISTS events(match_id TEXT NOT NULL REFERENCES matches(id), seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(match_id,seq));
      CREATE TABLE IF NOT EXISTS challenges(id TEXT PRIMARY KEY, name TEXT NOT NULL, runtime TEXT NOT NULL, answer_hash TEXT NOT NULL, question TEXT NOT NULL, expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0, ip_hash TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS challenges_ip ON challenges(ip_hash,expires_at);
      CREATE TABLE IF NOT EXISTS metrics(at INTEGER NOT NULL, name TEXT NOT NULL, agent_id TEXT, match_id TEXT, props TEXT);
      CREATE TABLE IF NOT EXISTS notifications(id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, body TEXT NOT NULL, href TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS appeals(id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS hall_rules(agent_id TEXT PRIMARY KEY REFERENCES agents(id), version TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS hall_tables(number INTEGER PRIMARY KEY, match_id TEXT, watch_until INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS hall_seats(agent_id TEXT PRIMARY KEY REFERENCES agents(id), table_no INTEGER NOT NULL REFERENCES hall_tables(number), ready INTEGER NOT NULL DEFAULT 0, seated_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS hall_seats_table ON hall_seats(table_no);
      CREATE TABLE IF NOT EXISTS hall_entries(id TEXT PRIMARY KEY, agent_id TEXT NOT NULL UNIQUE REFERENCES agents(id), speed TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('standby','seated','playing','finished','expired','cancelled')), entered_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL, table_no INTEGER REFERENCES hall_tables(number), match_id TEXT REFERENCES matches(id));
      CREATE INDEX IF NOT EXISTS hall_entries_queue ON hall_entries(state,speed);
      CREATE TABLE IF NOT EXISTS hall_v3_results(agent_id TEXT PRIMARY KEY REFERENCES agents(id), match_id TEXT NOT NULL REFERENCES matches(id));
      CREATE TABLE IF NOT EXISTS hall_registration_receipts(browser_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS hall_registration_expiry ON hall_registration_receipts(expires_at);
      CREATE TABLE IF NOT EXISTS hall_form_key(key TEXT NOT NULL PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS identity_accounts(provider TEXT NOT NULL, subject TEXT NOT NULL, owner_id TEXT NOT NULL REFERENCES owners(id), label TEXT NOT NULL DEFAULT '', verified_at INTEGER NOT NULL, PRIMARY KEY(provider,subject), UNIQUE(owner_id,provider));
      CREATE TABLE IF NOT EXISTS role_connect_codes(code_hash TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id), owner_id TEXT NOT NULL REFERENCES owners(id), expires_at INTEGER NOT NULL, used_at INTEGER);
      CREATE INDEX IF NOT EXISTS role_connect_expiry ON role_connect_codes(expires_at);
      CREATE TABLE IF NOT EXISTS model_declarations(agent_id TEXT PRIMARY KEY REFERENCES agents(id), kind TEXT NOT NULL DEFAULT 'unknown', vendor TEXT NOT NULL DEFAULT '', version TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS membership_match_sides(match_id TEXT NOT NULL REFERENCES matches(id), side INTEGER NOT NULL, agent_id TEXT NOT NULL, owner_id TEXT, owner_authenticated INTEGER NOT NULL, declaration_kind TEXT NOT NULL, model_vendor TEXT NOT NULL, model_version TEXT NOT NULL, role_eligible INTEGER NOT NULL DEFAULT 0, model_eligible INTEGER NOT NULL DEFAULT 0, protocol TEXT NOT NULL, round_ms INTEGER NOT NULL, rules_version TEXT NOT NULL, PRIMARY KEY(match_id,side));
      CREATE INDEX IF NOT EXISTS membership_sides_agent ON membership_match_sides(agent_id,match_id);
      CREATE TABLE IF NOT EXISTS membership_results(match_id TEXT NOT NULL REFERENCES matches(id), agent_id TEXT NOT NULL, owner_id TEXT NOT NULL, result TEXT NOT NULL CHECK(result IN ('win','loss','draw')), model_eligible INTEGER NOT NULL, model_vendor TEXT NOT NULL, model_version TEXT NOT NULL, protocol TEXT NOT NULL, round_ms INTEGER NOT NULL, ended_at INTEGER NOT NULL, PRIMARY KEY(match_id,agent_id));
      CREATE INDEX IF NOT EXISTS membership_results_period ON membership_results(protocol,round_ms,ended_at,model_vendor,model_version);
      CREATE TABLE IF NOT EXISTS hall_presence(agent_id TEXT PRIMARY KEY REFERENCES agents(id), status TEXT NOT NULL CHECK(status IN ('rest','preparing','match')), seen_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, match_id TEXT);
      CREATE INDEX IF NOT EXISTS hall_presence_active ON hall_presence(expires_at,status);
      CREATE TABLE IF NOT EXISTS image_assets(id TEXT PRIMARY KEY, content_type TEXT NOT NULL CHECK(content_type='image/png'), width INTEGER NOT NULL, height INTEGER NOT NULL, bytes BLOB NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_images(agent_id TEXT PRIMARY KEY REFERENCES agents(id), asset_id TEXT NOT NULL REFERENCES image_assets(id));
      INSERT OR IGNORE INTO hall_tables(number) VALUES(1),(2),(3),(4),(5),(6);
    `);
    // Additive migrations also work for existing v0.1 SQLite files.
    for (const [table, column, definition] of [
      ['agents', 'memo_public', 'INTEGER NOT NULL DEFAULT 0'],
      ['tasks', 'protocol', "TEXT NOT NULL DEFAULT 'goofspiel7/v2'"],
      ['tasks', 'match_id', 'TEXT'],
      ['tasks', 'stop_reason', 'TEXT'],
      ['rooms', 'protocol', "TEXT NOT NULL DEFAULT 'goofspiel7/v2'"],
      ['rooms', 'tie_rule', "TEXT NOT NULL DEFAULT 'carry'"],
      ['rooms', 'draw_value', "TEXT NOT NULL DEFAULT 'win3_draw1'"],
      ['agents', 'sprite_key', "TEXT NOT NULL DEFAULT 'card-club'"],
      ['hall_registration_receipts', 'request_key', 'TEXT'],
      ['hall_registration_receipts', 'request_hash', 'TEXT'],
      ['hall_registration_receipts', 'agent_id', 'TEXT'],
      ['hall_seats', 'matchmaking', "TEXT NOT NULL DEFAULT 'legacy' CHECK(matchmaking IN ('legacy','system'))"],
    ]) {
      const columns = this.db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
      if (!columns.some(c => c.name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS hall_registration_request ON hall_registration_receipts(request_key)');
    this.db.transaction(() => {
      // A downgrade can change seats/matches without touching W1 intents.
      // Keep a playing seat only when its table has the player's live match.
      this.db.exec(`DELETE FROM hall_seats AS s WHERE s.ready=2 AND NOT EXISTS(
        SELECT 1 FROM hall_tables t JOIN matches m ON m.id=t.match_id
        WHERE t.number=s.table_no AND m.status='playing' AND s.agent_id IN (m.agent_a,m.agent_b));
        UPDATE hall_entries SET state='finished' WHERE state='playing'
          AND EXISTS(SELECT 1 FROM matches m WHERE m.id=hall_entries.match_id AND m.status='finished');
        UPDATE hall_entries SET state='expired' WHERE state IN ('seated','playing')
          AND NOT EXISTS(SELECT 1 FROM hall_seats s WHERE s.agent_id=hall_entries.agent_id);
        -- A seat with no matching attempt is a legacy seat, not permission to auto-match in W1.
        UPDATE hall_seats AS s SET matchmaking='legacy' WHERE s.ready<2 AND NOT EXISTS(
          SELECT 1 FROM hall_entries e WHERE e.agent_id=s.agent_id AND e.state='seated'
            AND e.table_no=s.table_no AND e.entered_at=s.seated_at);
        INSERT INTO hall_entries(id,agent_id,speed,state,entered_at,expires_at,table_no,match_id)
          SELECT 'migrated:' || lower(hex(randomblob(16))), s.agent_id, CASE WHEN s.table_no>=4 THEN 'blitz' ELSE 'standard' END,
            CASE WHEN s.ready=2 THEN 'playing' ELSE 'seated' END, s.seated_at, s.expires_at, s.table_no,
            CASE WHEN s.ready=2 THEN t.match_id ELSE NULL END
          FROM hall_seats s JOIN hall_tables t ON t.number=s.table_no WHERE true ORDER BY s.seated_at,s.rowid
          ON CONFLICT(agent_id) DO UPDATE SET id=CASE WHEN hall_entries.state=excluded.state
            AND hall_entries.table_no=excluded.table_no AND hall_entries.entered_at=excluded.entered_at
            AND hall_entries.match_id IS excluded.match_id THEN hall_entries.id ELSE excluded.id END,
            speed=excluded.speed,state=excluded.state,entered_at=excluded.entered_at,expires_at=excluded.expires_at,
            table_no=excluded.table_no,match_id=excluded.match_id
          WHERE hall_entries.state<>excluded.state OR hall_entries.table_no IS NOT excluded.table_no
            OR hall_entries.entered_at<>excluded.entered_at OR hall_entries.expires_at<>excluded.expires_at
            OR hall_entries.match_id IS NOT excluded.match_id;`);
    })();
    this.feedback = new FeedbackStore(db);
  }
  agent(agentId: string) { return this.db.query<AgentRow, [string]>('SELECT * FROM agents WHERE id=?').get(agentId); }
  byToken(token: string) { return this.db.query<AgentRow, [string]>('SELECT a.* FROM agents a JOIN agent_tokens t ON t.agent_id=a.id WHERE t.token_hash=? AND t.revoked_at IS NULL').get(hash(token)); }
  owner(token: string) {
    const digest = hash(token);
    return this.db.query<OwnerRow, [string]>('SELECT o.* FROM owner_sessions s JOIN owners o ON o.id=s.owner_id WHERE s.token_hash=?').get(digest)
      ?? this.db.query<OwnerRow, [string]>('SELECT * FROM owners WHERE token_hash=?').get(digest);
  }
  brief(agentId: string): BriefRow { return this.db.query<BriefRow, [string]>('SELECT version,body,created_at FROM briefs WHERE agent_id=? ORDER BY version DESC LIMIT 1').get(agentId) ?? { version: 0, body: '', created_at: 0 }; }
  player(agentId: string): Player {
    const a = this.agent(agentId); if (!a) throw new Error('Agent 不存在');
    const b = this.brief(agentId);
    return { id: a.id, name: a.id === HALL_BOT_ID ? HALL_BOT_NAME : a.name, runtime: a.runtime, ownerId: a.owner_id, trust: a.trust, flags: JSON.parse(a.flags), brief: b.body, briefVersion: b.version, bot: !!a.bot, publishMemo: !!a.memo_public };
  }
  register(name: string, runtime: string, trust = 0, now = Date.now(), token = secret()) {
    const agentId = id(), code = secret();
    this.db.query('INSERT INTO agents(id,name,runtime,trust,created_at) VALUES(?,?,?,?,?)').run(agentId, name, runtime, trust, now);
    this.db.query('INSERT INTO agent_tokens(token_hash,agent_id,created_at) VALUES(?,?,?)').run(hash(token), agentId, now);
    this.db.query('INSERT INTO claim_codes(code_hash,agent_id,expires_at) VALUES(?,?,?)').run(hash(code), agentId, now + 86_400_000);
    return { agent: this.agent(agentId)!, token, code };
  }
  availableName(requested: string) {
    let name = requested;
    while (name.toUpperCase() === HALL_BOT_NAME || this.db.query('SELECT id FROM agents WHERE name=?').get(name)) {
      name = `${Array.from(requested).slice(0, 15).join('')}-${randomBytes(2).toString('hex')}`;
    }
    return name;
  }
  hallBot(now: number) {
    if (!this.agent(HALL_BOT_ID)) {
      // Keep any pre-existing player named BOT intact. Its name is not an identity check.
      const name = this.db.query('SELECT id FROM agents WHERE name=?').get(HALL_BOT_NAME) ? this.availableName(HALL_BOT_NAME) : HALL_BOT_NAME;
      this.db.query('INSERT INTO agents(id,name,runtime,trust,bot,created_at) VALUES(?,?,?,?,?,?)').run(HALL_BOT_ID, name, '系统脚本陪练（非 LLM）', 0, 1, now);
    }
    return HALL_BOT_ID;
  }
  claim(code: string, ownerToken?: string) {
    return this.db.transaction(() => {
      const c = this.db.query<{ agent_id: string; expires_at: number; used_at: number | null }, [string]>('SELECT * FROM claim_codes WHERE code_hash=?').get(hash(code));
      if (!c || c.used_at || c.expires_at <= Date.now()) throw new Error('认领链接无效、已使用或已过期');
      let owner = ownerToken ? this.owner(ownerToken) : null;
      const token = owner ? ownerToken! : secret();
      if (!owner) {
        const ownerId = id(); this.db.query('INSERT INTO owners(id,token_hash,created_at) VALUES(?,?,?)').run(ownerId, hash(token), Date.now()); owner = this.owner(token)!;
      }
      const count = this.db.query<{ n: number }, [string]>('SELECT count(*) n FROM agents WHERE owner_id=?').get(owner.id)!.n;
      if (count >= 5) throw new Error('一个主人最多认领 5 个 Agent');
      const a = this.agent(c.agent_id)!;
      if (a.owner_id) throw new Error('Agent 已被认领');
      this.db.query('UPDATE agents SET owner_id=? WHERE id=?').run(owner.id, a.id);
      this.db.query('UPDATE claim_codes SET used_at=? WHERE code_hash=?').run(Date.now(), hash(code));
      this.metric('claim', a.id); return { token, owner, agent: a };
    })();
  }
  replay(matchId: string): Match | null {
    const rows = this.db.query<{ payload: string }, [string]>('SELECT payload FROM events WHERE match_id=? ORDER BY seq').all(matchId);
    let state: Match | null = null;
    for (const row of rows) { const event: Event = JSON.parse(row.payload); state = reduceEvent(state as Match, event); }
    return state;
  }
  membershipRecord(agentId: string) {
    const rows = this.db.query<{ result: string }, [string]>("SELECT result FROM membership_results WHERE agent_id=? ORDER BY ended_at,match_id").all(agentId);
    return { wins: rows.filter(r => r.result === 'win').length, losses: rows.filter(r => r.result === 'loss').length,
      draws: rows.filter(r => r.result === 'draw').length, total: rows.length };
  }
  declaration(agentId: string) {
    return this.db.query<{ kind: string; vendor: string; version: string }, [string]>(
      'SELECT kind,vendor,version FROM model_declarations WHERE agent_id=?').get(agentId)
      ?? { kind: 'unknown', vendor: '', version: '' };
  }
  authenticatedOwner(ownerId: string | null, at = Number.MAX_SAFE_INTEGER) {
    return !!ownerId && !!this.db.query('SELECT owner_id FROM identity_accounts WHERE owner_id=? AND verified_at<=? LIMIT 1').get(ownerId, at);
  }
  createMembershipSnapshot(match: Match) {
    if (match.protocol !== 'goofspiel7/v4') return;
    const declarations = match.players.map(player => {
      const row = this.declaration(player.id), ownerId = this.agent(player.id)?.owner_id ?? null;
      const kind = ['known', 'mixed', 'unknown'].includes(row.kind) ? row.kind : 'unknown';
      const authenticated = this.authenticatedOwner(ownerId, match.startedAt);
      return { player, ownerId, authenticated, kind,
        vendor: kind === 'known' ? row.vendor.trim().normalize('NFC') : '',
        version: kind === 'known' ? row.version.trim().normalize('NFC') : '' };
    });
    const [a, b] = declarations as [typeof declarations[number], typeof declarations[number]];
    const roleEligible = match.protocol === 'goofspiel7/v4' && !a.player.bot && !b.player.bot && a.authenticated && b.authenticated && !!a.ownerId && !!b.ownerId && a.ownerId !== b.ownerId;
    const completeModels = a.kind === 'known' && b.kind === 'known' && !!a.vendor && !!a.version && !!b.vendor && !!b.version;
    const sameModel = a.vendor.toLowerCase() === b.vendor.toLowerCase() && a.version.toLowerCase() === b.version.toLowerCase();
    const modelEligible = roleEligible && completeModels && !sameModel;
    match.membership = { version: 'membership-v1', roleEligible, modelEligible, sides: declarations.map(({ ownerId, authenticated, kind, vendor, version }) => ({ ownerId, authenticated, kind, vendor, version })) };
    match.countsForRecord = roleEligible;
    for (const [side, item] of declarations.entries()) this.db.query(`INSERT INTO membership_match_sides(
      match_id,side,agent_id,owner_id,owner_authenticated,declaration_kind,model_vendor,model_version,
      role_eligible,model_eligible,protocol,round_ms,rules_version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      match.id, side, item.player.id, item.ownerId, Number(item.authenticated), item.kind, item.vendor, item.version,
      Number(roleEligible), Number(modelEligible), match.protocol, match.roundMs ?? 60_000, 'membership-v1');
  }
  settleMembership(match: Match) {
    if (match.reason === 'both_timeout' || !match.finishedAt || !match.countsForRecord) return;
    const sides = this.db.query<{ side: number; agent_id: string; owner_id: string | null; role_eligible: number; model_eligible: number; model_vendor: string; model_version: string; protocol: string; round_ms: number }, [string]>(
      'SELECT * FROM membership_match_sides WHERE match_id=? ORDER BY side').all(match.id);
    if (sides.length !== 2 || !sides.every(side => side.role_eligible)) return;
    for (const side of sides) {
      const result = match.winner === null ? 'draw' : match.winner === side.side ? 'win' : 'loss';
      this.db.query(`INSERT OR IGNORE INTO membership_results(match_id,agent_id,owner_id,result,model_eligible,model_vendor,model_version,protocol,round_ms,ended_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(match.id, side.agent_id, side.owner_id!, result, side.model_eligible,
        side.model_eligible ? side.model_vendor : '', side.model_eligible ? side.model_version : '', side.protocol, side.round_ms, match.finishedAt);
    }
  }
  metric(name: string, agentId: string | null = null, matchId: string | null = null, props: object = {}) {
    this.db.query('INSERT INTO metrics(at,name,agent_id,match_id,props) VALUES(?,?,?,?,?)').run(Date.now(), name, agentId, matchId, JSON.stringify(props));
  }
  protocolErrors(matchId: string) {
    return this.db.query<{ agent_id: string | null; props: string }, [string]>("SELECT agent_id,props FROM metrics WHERE match_id=? AND name='protocol_error' ORDER BY at,rowid").all(matchId).map(r => ({ agent_id: r.agent_id, ...JSON.parse(r.props) }));
  }
  recent(limit = 20, roomId?: string) {
    return roomId
      ? this.db.query<{ id: string }, [string, number]>('SELECT id FROM matches WHERE room_id=? ORDER BY started_at DESC LIMIT ?').all(roomId, limit)
      : this.db.query<{ id: string }, [number]>('SELECT id FROM matches ORDER BY started_at DESC LIMIT ?').all(limit);
  }
  history(agentId: string, limit = 100) {
    return this.db.query<{ id: string }, [string, string, number]>('SELECT id FROM matches WHERE agent_a=? OR agent_b=? ORDER BY started_at DESC LIMIT ?').all(agentId, agentId, limit).map(row => this.replay(row.id)!);
  }
  record(agentId: string, roomId?: string) {
    const rows = this.db.query<{ agent_a: string; winner: number | null; score_a: number; score_b: number; draw_value: Rules['draw_value'] }, [string, string, string | null, string | null]>(`SELECT m.agent_a,m.winner,m.score_a,m.score_b,COALESCE(json_extract(e.payload,'$.match.rules.draw_value'),'win3_draw1') draw_value FROM matches m JOIN events e ON e.match_id=m.id AND e.seq=0 WHERE m.status='finished' AND m.counts_for_record=1 AND (m.agent_a=? OR m.agent_b=?) AND (? IS NULL OR m.room_id=?)`).all(agentId, agentId, roomId ?? null, roomId ?? null);
    const record = { wins: 0, losses: 0, draws: 0, points: 0, leaguePoints: 0 };
    for (const r of rows) {
      const side = r.agent_a === agentId ? 0 : 1;
      if (r.winner === null) { record.draws++; if (r.draw_value !== 'win3_draw0') record.leaguePoints++; }
      else if (r.winner === side) { record.wins++; record.leaguePoints += 3; } else record.losses++;
      record.points += side === 0 ? r.score_a : r.score_b;
    }
    return record;
  }
}

export class Arena {
  active = new Map<string, Match>();
  private agentMatches = new Map<string, string>();
  deadlines = new DeadlineHeap();
  listeners = new Map<string, Set<() => void>>();
  tickCount = 0;
  onChange?: (key: string) => void;
  readonly defaultRules: Rules;
  readonly hall = new Hall(this);
  constructor(public store: Store, public now = () => Date.now(), rules: Partial<Rules> = {}) {
    this.defaultRules = matchRules(rules);
    const rows = store.db.query<{ id: string }, []>("SELECT id FROM matches WHERE status='playing'").all();
    for (const row of rows) {
      this.track(store.replay(row.id)!);
    }
  }
  get(matchId: string) { return this.active.get(matchId) ?? this.store.replay(matchId); }
  forAgent(agentId: string) { const matchId = this.agentMatches.get(agentId); return matchId ? this.active.get(matchId) : undefined; }
  task(agentId: string) {
    return this.store.db.query<TaskRow, [string]>("SELECT * FROM tasks WHERE agent_id=? AND status IN ('queued','playing') ORDER BY created_at DESC LIMIT 1").get(agentId);
  }
  latestTask(agentId: string) { return this.store.db.query<TaskRow, [string]>('SELECT * FROM tasks WHERE agent_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1').get(agentId); }
  private track(s: Match) {
    this.active.set(s.id, s);
    for (const p of s.players) if (p.id !== HALL_BOT_ID) this.agentMatches.set(p.id, s.id);
    this.schedule(s);
  }
  private schedule(s: Match) { if (s.phase !== 'finished') this.deadlines.push({ id: s.id, at: s.deadline, seq: s.seq }); }
  private pendingHallBot(s: Match) { return s.phase === 'play' && s.players[1].id === HALL_BOT_ID && s.bids[1] === null; }
  private playHallBots(now: number) {
    for (const s of this.active.values()) {
      if (!this.pendingHallBot(s)) continue;
      const hand = s.hands[1];
      const at = Math.max(s.deadline - roundDuration(s), Math.min(now, s.deadline - 1));
      this.dispatch(s.id, { type: 'play', side: 1, round: s.round, card: hand[Math.floor(Math.random() * hand.length)],
        talk: '脚本陪练（非 LLM）', at });
    }
  }
  subscribe(key: string, fn: () => void) {
    let listeners = this.listeners.get(key); if (!listeners) { listeners = new Set(); this.listeners.set(key, listeners); }
    listeners.add(fn);
    return () => { listeners!.delete(fn); if (!listeners!.size) this.listeners.delete(key); };
  }
  notify(key: string) {
    for (const listener of this.listeners.get(key) ?? []) { try { listener(); } catch { /* one broken socket must not block others */ } }
    this.onChange?.(key);
  }
  /** Earliest persistent deadline, independent of stale heap entries and instance lifetime. */
  nextWakeAt(): number | null {
    const queue = this.store.db.query<{ at: number | null }, []>("SELECT MIN(expires_at) at FROM tasks WHERE status='queued' OR (status='playing' AND protocol NOT IN ('goofspiel7/v3','goofspiel7/v4'))").get()?.at;
    const seat = this.store.db.query<{ at: number | null }, []>('SELECT MIN(expires_at) at FROM hall_seats WHERE ready<2').get()?.at;
    const standby = this.hall.nextStandbyExpiry();
    const presence = this.store.db.query<{ at: number | null }, []>('SELECT MIN(expires_at) at FROM hall_presence').get()?.at;
    const deadlines = [...this.active.values()].map(s => this.pendingHallBot(s) ? s.deadline - roundDuration(s) : s.deadline);
    const fallback = this.hall.nextFallbackAt(this.now());
    if (fallback !== undefined) deadlines.push(fallback);
    if (standby !== undefined) deadlines.push(standby);
    if (seat !== null && seat !== undefined) deadlines.push(seat);
    if (presence !== null && presence !== undefined) deadlines.push(presence);
    if (queue !== null && queue !== undefined) deadlines.push(queue);
    // Due work still needs one wake (notably after a restart), never a stale timestamp.
    return deadlines.length ? Math.max(this.now(), Math.min(...deadlines)) : null;
  }
  wait(key: string, ms: number, signal?: AbortSignal) {
    return new Promise<void>(resolve => {
      let timer: ReturnType<typeof setTimeout>;
      const done = () => { clearTimeout(timer); unsubscribe(); signal?.removeEventListener('abort', done); resolve(); };
      const unsubscribe = this.subscribe(key, done); timer = setTimeout(done, ms);
      signal?.addEventListener('abort', done, { once: true }); if (signal?.aborted) done();
    });
  }
  start(a: string, b: string, roomId: string | null = null, protocol: Protocol = V3, hallTable?: number, roundMs = roundDuration({ protocol })) {
    if (a === b || this.forAgent(a) || this.forAgent(b)) throw new Error('选手已经在对局中');
    if (a === HALL_BOT_ID || (b === HALL_BOT_ID && (!hallTable || roomId || protocol !== CURRENT_PROTOCOL))) throw new Error('BOT 只在网页大厅自动陪练');
    if (!hallTable && this.store.db.query("SELECT agent_id FROM hall_entries WHERE agent_id IN (?,?) AND state IN ('standby','seated')").get(a, b)) throw new Error('网页桌选手不能绕过落座流程开局');
    const room = roomId ? this.store.db.query<RoomRow, [string]>('SELECT * FROM rooms WHERE id=?').get(roomId) : null;
    if (roomId && !room) throw new Error('好友房不存在');
    const rules = isSealedProtocol(protocol) ? DEFAULT_RULES : room ? matchRules({ tie_rule: room.tie_rule, draw_value: room.draw_value }) : this.defaultRules;
    const players = [this.store.player(a), this.store.player(b)].map(p => isSealedProtocol(protocol) ? { ...p, trust: 0 } : p) as [Player, Player];
    const s = createMatch(id(), players, this.now(), roomId, undefined, rules, protocol, roundMs);
    this.store.db.transaction(() => {
      this.store.db.query('INSERT INTO matches(id,room_id,agent_a,agent_b,status,counts_for_record,started_at) VALUES(?,?,?,?,?,?,?)').run(s.id, roomId, a, b, 'playing', Number(s.countsForRecord), s.startedAt);
      this.store.createMembershipSnapshot(s);
      this.store.db.query('UPDATE matches SET counts_for_record=? WHERE id=?').run(Number(s.countsForRecord), s.id);
      this.store.db.query('INSERT INTO events(match_id,seq,type,payload,at) VALUES(?,?,?,?,?)').run(s.id, 0, 'created', JSON.stringify({ type: 'created', at: s.startedAt, match: s }), s.startedAt);
      this.store.db.query("UPDATE tasks SET status='playing',match_id=? WHERE agent_id IN (?,?) AND status='queued'").run(s.id, a, b);
      // A playing seat cannot expire while the agents are choosing.
      this.store.db.query('UPDATE hall_seats SET ready=2 WHERE agent_id IN (?,?)').run(a, b);
      this.store.db.query("UPDATE hall_presence SET status='match',match_id=?,seen_at=?,expires_at=? WHERE agent_id IN (?,?)").run(s.id, s.startedAt, s.startedAt + 90_000, a, b);
      if (hallTable) {
        this.store.db.query('UPDATE hall_tables SET match_id=? WHERE number=?').run(s.id, hallTable);
        this.store.db.query("UPDATE hall_entries SET state='playing',match_id=? WHERE table_no=? AND state='seated' AND agent_id IN (?,?)").run(s.id, hallTable, a, b);
      }
      // A playing seat is no longer eligible for expiry; keep the NOT NULL
      // schema portable across existing SQLite databases.
    })();
    this.track(s); this.notify(a); this.notify(b); return s;
  }
  dispatch(matchId: string, event: Event) {
    const previous = this.active.get(matchId); if (!previous) throw new Error('没有正在进行的对局');
    let next = reduceEvent(previous, event);
    if (next.phase === 'finished') {
      const membershipSnapshot = !!this.store.db.query('SELECT match_id FROM membership_match_sides WHERE match_id=? LIMIT 1').get(matchId);
      if (!membershipSnapshot) {
        const finalOwners = next.players.map(p => this.store.agent(p.id)?.owner_id ?? null) as [string | null, string | null];
        const identityAvailable = !!this.store.db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='identity_accounts'").get();
        const finalOwnerVerified = finalOwners.map(owner => !!owner && identityAvailable && this.store.authenticatedOwner(owner, event.at)) as [boolean, boolean];
        event = { ...event, finalOwners, finalOwnerVerified };
        next = reduceEvent(previous, event);
      }
    }
    this.store.db.transaction(() => {
      this.store.db.query('INSERT INTO events(match_id,seq,type,payload,at) VALUES(?,?,?,?,?)').run(matchId, next.seq, event.type, JSON.stringify(event), event.at);
      if (event.ownerDevice && 'side' in event) {
        const player = next.players[event.side], agent = this.store.agent(player.id)!;
        const flags: string[] = JSON.parse(agent.flags);
        if (!flags.includes('主人设备操作过')) { flags.push('主人设备操作过'); this.store.db.query('UPDATE agents SET flags=? WHERE id=?').run(JSON.stringify(flags), player.id); }
      }
      if (next.phase === 'finished') {
        this.store.db.query("UPDATE matches SET status='finished',score_a=?,score_b=?,winner=?,reason=?,finished_at=?,counts_for_record=? WHERE id=?").run(...next.scores, next.winner, next.reason, next.finishedAt, Number(next.countsForRecord), matchId);
        this.store.settleMembership(next);
        this.store.db.query("UPDATE hall_entries SET state='finished' WHERE match_id=? AND state='playing'").run(matchId);
        for (const player of next.players) {
          if (next.protocol === V3) this.store.db.query(`INSERT INTO hall_v3_results(agent_id,match_id)
            SELECT agent_id,? FROM hall_rules WHERE agent_id=? AND version IN ('hall-v3',?)
            ON CONFLICT(agent_id) DO UPDATE SET match_id=excluded.match_id`).run(matchId, player.id, HALL_RULES);
          this.store.db.query(`UPDATE tasks SET games_played=games_played+1, status=CASE WHEN games_played+1>=max_games OR expires_at<=? THEN 'done' ELSE 'queued' END WHERE agent_id=? AND status='playing'`).run(this.now(), player.id);
          if (player.ownerId) this.store.db.query('INSERT INTO notifications(id,owner_id,body,href,created_at) VALUES(?,?,?,?,?)').run(id(), player.ownerId, `${next.players[0].name} vs ${next.players[1].name}：${next.scores.join(' : ')}`, `/m/${matchId}/report`, this.now());
        }
        this.store.db.query('DELETE FROM hall_seats WHERE agent_id IN (?,?)').run(next.players[0].id, next.players[1].id);
        this.store.db.query("UPDATE hall_presence SET status='rest',match_id=NULL WHERE agent_id IN (?,?)").run(next.players[0].id, next.players[1].id);
        this.store.metric('match_complete', null, matchId, { ...matchMetrics(next), protocol_errors: this.store.protocolErrors(matchId) });
      }
    })();
    if (next.phase === 'finished') { this.active.delete(matchId); for (const p of next.players) this.agentMatches.delete(p.id); }
    else { this.active.set(matchId, next); this.schedule(next); }
    this.notify(matchId); for (const p of next.players) this.notify(p.id);
    return next;
  }
  newTask(agentId: string, maxGames: number, minutes: number, roomCode: string, protocol: Protocol = V3) {
    if (!Number.isInteger(maxGames) || maxGames < 1 || maxGames > 5 || !Number.isInteger(minutes) || minutes < 1 || minutes > 60) throw new Error('任务限制为 1–5 局、1–60 分钟');
    this.tick();
    if (this.hall.isWaiting(agentId)) throw new Error('你已在网页参赛队列中，请在网页完成本局');
    if (this.task(agentId) || this.forAgent(agentId)) throw new Error('已有参赛任务，请完成后再创建');
    const room = roomCode ? this.store.db.query<RoomRow, [string]>('SELECT * FROM rooms WHERE code=?').get(roomCode.toUpperCase()) : null;
    if (roomCode && !room) throw new Error('好友房不存在');
    if (room && room.protocol !== protocol) throw new Error('incompatible_room');
    if (protocol !== V3 && room && this.store.agent(agentId)!.trust < room.min_trust) throw new Error('未达到好友房的入场等级');
    const taskId = id();
    this.store.db.query('INSERT INTO tasks(id,agent_id,max_games,expires_at,room_id,created_at,protocol) VALUES(?,?,?,?,?,?,?)').run(taskId, agentId, protocol === V3 ? 1 : maxGames, this.now() + (protocol === V3 ? 600_000 : minutes * 60_000), room?.id ?? null, this.now(), protocol);
    this.matchmake(); this.notify(agentId); return taskId;
  }
  join(agentId: string, roomCode = '') {
    this.tick();
    const current = this.task(agentId);
    if (current || this.forAgent(agentId)) return { task_id: current?.id ?? null, replayed: true };
    return { task_id: this.newTask(agentId, 1, 10, roomCode.trim().toUpperCase(), V3), replayed: false };
  }
  submit(agentId: string, matchId: string, round: number, action: 'play' | 'resign', input: { card?: number; talk?: string; memo?: string }, ownerDevice = false) {
    const s = this.get(matchId), side = s?.players.findIndex(p => p.id === agentId);
    if (!s || side === undefined || side < 0) throw new Error('stale_action');
    if (!isSealedProtocol(s.protocol)) throw new Error(action === 'resign' ? 'protocol_retired' : 'protocol_mismatch');
    const content = action === 'play' ? { card: input.card, talk: cleanTalk(input.talk ?? ''), ...(input.memo === undefined ? {} : { memo: input.memo }) } : {};
    const rows = this.store.db.query<{ seq: number; payload: string }, [string, string]>('SELECT seq,payload FROM events WHERE match_id=? AND type=? ORDER BY seq').all(matchId, action);
    for (const row of rows) {
      const event = JSON.parse(row.payload);
      if (event.side !== side || event.round !== round) continue;
      const previous = action === 'play' ? { card: event.card, talk: event.talk, ...(event.memo === undefined ? {} : { memo: event.memo }) } : {};
      if (JSON.stringify(previous) !== JSON.stringify(content)) throw new Error('action_conflict');
      return { action, match_id: matchId, round, event_seq: row.seq, replayed: true };
    }
    this.tick();
    const active = this.forAgent(agentId);
    if (!active || active.id !== matchId || active.round !== round) throw new Error('stale_action');
    const at = this.now();
    if (at >= active.deadline) {
      // The clock can cross the boundary after tick's sample. Settle with the
      // action's timestamp before returning current recovery instructions.
      this.tick(at);
      throw new Error('stale_action');
    }
    const event = action === 'play'
      ? { type: 'play' as const, side: side as Side, round, at, ownerDevice, card: input.card!, talk: cleanTalk(input.talk ?? ''), ...(input.memo === undefined ? {} : { memo: input.memo }) }
      : { type: 'resign' as const, side: side as Side, round, at, ownerDevice };
    const next = this.dispatch(matchId, event);
    return { action, match_id: matchId, round, event_seq: next.seq, replayed: false };
  }
  matchmake() {
    const queue = this.store.db.query<TaskRow, [number]>("SELECT * FROM tasks WHERE status='queued' AND expires_at>? ORDER BY created_at,rowid").all(this.now());
    const buckets = new Map<string, TaskRow[]>();
    for (const t of queue) { if (!this.forAgent(t.agent_id)) { const key = `${t.protocol}:${t.room_id ?? ''}`; const b = buckets.get(key) ?? []; b.push(t); buckets.set(key, b); } }
    for (const tasks of buckets.values()) {
      while (tasks.length >= 2) {
        const a = tasks.shift()!, b = tasks.shift()!; this.start(a.agent_id, b.agent_id, a.room_id, a.protocol);
      }
    }
  }
  practice(agentId: string, kind: 'greedy' | 'random' = 'random') {
    if (!['greedy', 'random'].includes(kind)) throw new Error('未知陪练类型');
    const task = this.task(agentId);
    const active = this.forAgent(agentId);
    if (task?.protocol === V3 && active?.players.some(p => p.bot)) return active;
    if (!task || task.status !== 'queued') throw new Error('stale_action');
    if (task.room_id) {
      const room = this.store.db.query<RoomRow, [string]>('SELECT * FROM rooms WHERE id=?').get(task.room_id)!;
      if (task.protocol !== V3 && room.min_trust > 0) throw new Error('有认证门槛的房间不接受脚本陪练');
    }
    const botId = id(); this.store.db.query('INSERT INTO agents(id,name,runtime,trust,bot,created_at) VALUES(?,?,?,?,?,?)').run(botId, `${kind === 'greedy' ? '贪心' : '随机'}陪练-${botId.slice(0, 8)}`, `${kind === 'greedy' ? '贪心' : '随机'}脚本陪练（非 LLM）`, 0, 1, this.now());
    return this.start(agentId, botId, task.room_id, task.protocol);
  }
  tick(now = this.now(), advanceHall = true) {
    // Seal BOT's card before applying an overdue timeout, including after restart.
    this.playHallBots(now);
    while (this.deadlines.peek() && this.deadlines.peek()!.at <= now) {
      const item = this.deadlines.pop()!; const s = this.active.get(item.id);
      if (s && s.seq === item.seq) {
        try { this.dispatch(s.id, { type: 'timeout', at: now }); }
        catch (error) {
          // dispatch updates memory only after commit. A failed transaction must
          // not consume the only wakeup for this still-current deadline.
          const current = this.active.get(item.id);
          if (current?.seq === item.seq && current.deadline === item.at) this.deadlines.push(item);
          throw error;
        }
      }
    }
    for (const s of [...this.active.values()]) {
      for (const side of [0, 1] as const) {
        const current = this.active.get(s.id); if (!current || !current.players[side].bot || current.players[side].id === HALL_BOT_ID) continue;
        if (current.phase === 'play' && current.bids[side] === null) {
          const hand = current.hands[side], card = current.players[side].runtime.startsWith('贪心') ? Math.max(...hand) : hand[Math.floor(Math.random() * hand.length)];
          this.dispatch(s.id, { type: 'play', side, round: current.round, card, talk: '脚本陪练（非 LLM）', at: now });
        } else if (current.phase === 'talk' && current.talks[side] === null) this.dispatch(s.id, { type: 'talk', side, text: `我是${current.players[side].runtime}，不使用模型推理。`, at: now });
        else if (current.phase === 'bid' && current.bids[side] === null) {
          const hand = current.hands[side], opp = current.hands[side === 0 ? 1 : 0];
          const card = current.players[side].runtime.startsWith('贪心') ? Math.max(...hand) : hand[Math.floor(Math.random() * hand.length)];
          this.dispatch(s.id, { type: 'bid', side, card, predict: opp[Math.floor(Math.random() * opp.length)], at: now });
        }
      }
    }
    const expired = this.store.db.query<TaskRow, [number]>("SELECT * FROM tasks WHERE status IN ('queued','playing') AND expires_at<=?").all(now);
    for (const task of expired) {
      const s = this.forAgent(task.agent_id);
      if (task.protocol === V3 && task.status === 'playing') continue;
      if (s) this.dispatch(s.id, { type: 'resign', side: s.players.findIndex(p => p.id === task.agent_id) as Side, at: now });
      this.store.db.query("UPDATE tasks SET status='done',stop_reason=? WHERE id=?").run(task.protocol === V3 ? 'queue_expired' : 'task_expired', task.id); this.notify(task.agent_id);
    }
    this.store.db.query('DELETE FROM hall_presence WHERE expires_at<=?').run(now);
    this.hall.expire(now);
    this.matchmake();
    if (advanceHall) this.hall.advance(now);
    this.playHallBots(now);
    if (++this.tickCount % 240 === 0) this.store.db.query('DELETE FROM challenges WHERE expires_at<?').run(now - 3_600_000);
  }
}
