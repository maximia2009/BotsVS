import { randomUUID } from 'node:crypto';
import type { Arena, AgentRow } from './store-core';
import { CURRENT_PROTOCOL, V3, roundDuration, totalRounds, type Match } from './engine';
import type { modelDeclaration } from './membership';

export const HALL_RULES = 'hall-v4';
export const BROWSER_SESSION_SECONDS = 86_400 * 30;
export const TABLE_COUNT = 6;
export const SEAT_MS = 90_000;
const MAX_WAIT_MS = 600_000;
export const HALL_BOT_ID = 'system:hall-bot';
export const HALL_BOT_NAME = 'BOT';
export const HALL_BOT_WAIT_MS = 30_000;
export const tableRoundMs = (number: number) => number >= 4 ? 20_000 : 60_000;
export type HallSpeed = 'standard' | 'blitz';
export const isHallSpeed = (speed: string): speed is HallSpeed => speed === 'standard' || speed === 'blitz';
export const hallRoundMs = (speed: HallSpeed) => speed === 'blitz' ? 20_000 : 60_000;
export interface HallEntry { id: string; agent_id: string; speed: HallSpeed; state: 'standby' | 'seated' | 'playing' | 'finished' | 'expired' | 'cancelled'; entered_at: number; expires_at: number; table_no: number | null; match_id: string | null }
export type HallEntryStatus = 'idle' | 'standby' | 'waiting_opponent' | 'waiting_capacity' | 'bot_pending' | 'legacy_seat' | 'expired' | 'cancelled' | 'finished';
export interface HallWaitView {
  intent_id: string | null; status: HallEntryStatus; speed: HallSpeed | null; table_no: number | null;
  expires_at: number | null; bot_at: number | null; standby: { ahead: number; estimated_wait_seconds: number | null } | null;
  serverNow: number; history_url: string | null;
}
export class HallError extends Error {
  constructor(public code: string, message: string, public status: 403 | 409 | 503 = 409) { super(message); }
}
export interface HallSeat { agent_id: string; table_no: number; ready: number; seated_at: number; expires_at: number; matchmaking: 'legacy' | 'system'; name: string; runtime: string; bot?: true }
export interface HallPresence { name: string; status: 'rest' | 'preparing' | 'match'; sprite_key: string; model_kind: string; model_vendor: string; model_version: string }
export interface HallTable { number: number; seats: HallSeat[]; match_id: string | null; phase: string; watch_ready: boolean; round_ms: number }

/** One persistent authority for seats and admission. Browser routes never expose player tokens. */
export class Hall {
  private admission: { admitNewGames?: boolean; maxActiveMatches?: number } = {};
  constructor(private arena: Arena) {}
  configureAdmission(admission: typeof this.admission) { this.admission = admission; }
  private canAdmit() {
    return this.admission.admitNewGames !== false && this.arena.active.size < Math.min(20, this.admission.maxActiveMatches ?? 20);
  }
  private get db() { return this.arena.store.db; }
  seat(agentId: string) {
    return this.db.query<HallSeat, [string]>('SELECT s.*,a.name,a.runtime FROM hall_seats s JOIN agents a ON a.id=s.agent_id WHERE s.agent_id=?').get(agentId);
  }
  entry(agentId: string) {
    return this.db.query<HallEntry, [string]>('SELECT * FROM hall_entries WHERE agent_id=?').get(agentId);
  }
  private rulesVersion(agentId: string) {
    return this.db.query<{ version: string }, [string]>('SELECT version FROM hall_rules WHERE agent_id=?').get(agentId)?.version;
  }
  agreed(agentId: string) { return this.rulesVersion(agentId) === HALL_RULES; }
  canPlayCurrent(agentId: string) {
    const version = this.rulesVersion(agentId);
    return version === HALL_RULES || version === 'hall-v3' && this.arena.forAgent(agentId)?.protocol === V3;
  }
  // Old consent covers this v3 match, not an idle seat, arbitrary history, or a new game.
  playView(agentId: string): { match: Match | null; lastMatch: Match | null } | null {
    const version = this.rulesVersion(agentId), match = this.arena.forAgent(agentId) ?? null;
    if (version !== HALL_RULES && version !== 'hall-v3') return null;
    if (match) return version === HALL_RULES || match.protocol === V3 ? { match, lastMatch: null } : null;
    const entry = this.entry(agentId), finishedId = entry?.state === 'finished' ? entry.match_id : null;
    const finished = (matchId: string | null | undefined) => {
      const result = matchId ? this.arena.get(matchId) : null;
      return result?.phase === 'finished' && result.players.some(p => p.id === agentId) ? result : null;
    };
    const entryResult = finished(finishedId);
    const row = this.db.query<{ match_id: string }, [string]>('SELECT match_id FROM hall_v3_results WHERE agent_id=?').get(agentId);
    const stored = finished(row?.match_id);
    // A later v4 attempt supersedes an earlier v3 result. A stale pre-v4 intent does not.
    let lastMatch = stored?.protocol === V3 ? stored : entryResult?.protocol === V3 ? entryResult : null;
    // The baseline had no result receipts. Consider only the latest match (not an
    // arbitrary older v3 win), and verify both its row and the replay before displaying it.
    if (!row && !entry && !this.seat(agentId) && !this.arena.task(agentId)) {
      const latest = this.db.query<{ id: string; status: string; finished_at: number | null }, [string, string]>(`SELECT id,status,finished_at FROM matches
        WHERE agent_a=? OR agent_b=? ORDER BY started_at DESC,rowid DESC LIMIT 1`).get(agentId, agentId);
      if (latest?.status === 'finished' && latest.finished_at !== null) {
        const result = finished(latest.id);
        if (result?.protocol === V3 && result.id === latest.id && result.finishedAt === latest.finished_at) lastMatch = result;
      }
    }
    if (entry && (!lastMatch || (finishedId !== lastMatch.id && entry.entered_at >= (lastMatch.finishedAt ?? lastMatch.startedAt))))
      return version === HALL_RULES ? { match: null, lastMatch: entryResult } : null;
    return lastMatch || version === HALL_RULES ? { match: null, lastMatch } : null;
  }
  agree(agentId: string) {
    this.db.query('INSERT INTO hall_rules(agent_id,version) VALUES(?,?) ON CONFLICT(agent_id) DO UPDATE SET version=excluded.version').run(agentId, HALL_RULES);
  }
  table(number: number): HallTable {
    this.validateNumber(number);
    const row = this.db.query<{ match_id: string | null; watch_until: number }, [number]>('SELECT match_id,watch_until FROM hall_tables WHERE number=?').get(number)!;
    const seats = this.db.query<HallSeat, [number]>('SELECT s.*,a.name,a.runtime FROM hall_seats s JOIN agents a ON a.id=s.agent_id WHERE table_no=? ORDER BY seated_at,s.rowid').all(number);
    const match = row.match_id ? this.arena.get(row.match_id) : null;
    const bot = match?.phase === 'play' ? match.players.find(p => p.id === HALL_BOT_ID) : undefined;
    // BOT can cover several tables. Only the human's seat occupies hall_seats.
    if (bot) seats.push({ agent_id: bot.id, name: bot.name, runtime: bot.runtime, bot: true, table_no: number,
      ready: 2, matchmaking: 'system', seated_at: match!.startedAt, expires_at: 0 });
    return { number, seats, round_ms: match && match.phase !== 'finished' ? roundDuration(match) : tableRoundMs(number), match_id: row.match_id, phase: match?.phase ?? (seats.length === 2 && seats.every(s => s.ready === 1 && s.matchmaking === 'system') ? 'waiting_capacity' : seats.length ? 'waiting' : 'empty'), watch_ready: row.watch_until > this.arena.now() };
  }
  tables() { return Array.from({ length: TABLE_COUNT }, (_, n) => this.table(n + 1)); }
  declaration(agentId: string) { return this.arena.store.declaration(agentId); }
  activity() {
    const queued = this.db.query<{ name: string; runtime: string; created_at: number }, [number]>("SELECT a.name,a.runtime,t.created_at FROM tasks t JOIN agents a ON a.id=t.agent_id WHERE t.status='queued' AND t.expires_at>? AND t.room_id IS NULL ORDER BY t.created_at,t.rowid").all(this.arena.now());
    return { queued, matches: [...this.arena.active.values()] };
  }
  presence() {
    return this.db.query<HallPresence, [number]>(`SELECT a.name,CASE WHEN a.sprite_key GLOB '[1-9]' OR a.sprite_key GLOB '1[0-5]' THEN a.sprite_key ELSE '1' END sprite_key,
      p.status,COALESCE(d.kind,'unknown') model_kind,COALESCE(d.vendor,'') model_vendor,COALESCE(d.version,'') model_version
      FROM hall_presence p JOIN agents a ON a.id=p.agent_id LEFT JOIN model_declarations d ON d.agent_id=a.id
      WHERE p.expires_at>? AND a.owner_id IS NOT NULL
        AND EXISTS(SELECT 1 FROM identity_accounts ia WHERE ia.owner_id=a.owner_id)
      ORDER BY p.status,a.name COLLATE NOCASE,a.id`).all(this.arena.now());
  }
  hasCurrentPlay(agentId: string) { return this.isWaiting(agentId) || !!this.arena.forAgent(agentId); }
  isWaiting(agentId: string) {
    const state = this.entry(agentId)?.state;
    return state === 'seated' || state === 'standby';
  }
  heartbeat(agentId: string, entryId?: string) {
    const entry = this.entry(agentId), match = this.arena.forAgent(agentId), now = this.arena.now();
    if (entryId && entry?.id !== entryId) throw new HallError('stale_wait', '这次等待已结束，请重新打开参赛页。');
    const waiting = entry?.state === 'seated' || entry?.state === 'standby';
    const agent = this.arena.store.agent(agentId);
    if (agent?.owner_id && this.arena.store.authenticatedOwner(agent.owner_id)) {
      const status = match ? 'match' : waiting ? 'preparing' : 'rest';
      this.db.query(`INSERT INTO hall_presence(agent_id,status,seen_at,expires_at,match_id) VALUES(?,?,?,?,?)
        ON CONFLICT(agent_id) DO UPDATE SET status=excluded.status,seen_at=excluded.seen_at,expires_at=excluded.expires_at,match_id=excluded.match_id`)
        .run(agentId, status, now, now + SEAT_MS, match?.id ?? null);
    }
    if (!entryId || !waiting || entry.expires_at <= now) return;
    const until = Math.max(entry.expires_at, Math.min(now + SEAT_MS, entry.entered_at + MAX_WAIT_MS));
    if (entry.expires_at - now <= 60_000 && until !== entry.expires_at) this.db.transaction(() => {
      this.db.query('UPDATE hall_entries SET expires_at=? WHERE id=?').run(until, entry.id);
      this.db.query('UPDATE hall_seats SET expires_at=? WHERE agent_id=? AND ready<2').run(until, agentId);
    })();
  }
  private writeDeclaration(agentId: string, declaration: ReturnType<typeof modelDeclaration>, now: number) {
    this.db.query(`INSERT INTO model_declarations(agent_id,kind,vendor,version,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(agent_id) DO UPDATE SET kind=excluded.kind,vendor=excluded.vendor,version=excluded.version,updated_at=excluded.updated_at`)
      .run(agentId, declaration.kind, declaration.vendor, declaration.version, now);
  }
  private place(entry: HallEntry, table: HallTable, matchmaking: 'legacy' | 'system') {
    if (!table.seats.length && table.match_id) this.db.query('UPDATE hall_tables SET match_id=NULL,watch_until=0 WHERE number=?').run(table.number);
    // Promotion preserves the original authorize/expiry clocks and FIFO order.
    this.db.query('UPDATE hall_entries SET state=?,table_no=? WHERE id=?').run('seated', table.number, entry.id);
    this.db.query('INSERT INTO hall_seats(agent_id,table_no,ready,seated_at,expires_at,matchmaking) VALUES(?,?,?,?,?,?)')
      .run(entry.agent_id, table.number, Number(matchmaking === 'system'), entry.entered_at, entry.expires_at, matchmaking);
  }
  private notifyTable(number: number) {
    for (const seat of this.table(number).seats) this.arena.notify(seat.agent_id);
  }
  private notifyStandby(speed: HallSpeed) {
    for (const row of this.queue(speed)) this.arena.notify(row.agent_id);
  }
  private queue(speed: HallSpeed, now = this.arena.now()) {
    return this.db.query<HallEntry, [string, number]>("SELECT * FROM hall_entries WHERE state='standby' AND speed=? AND expires_at>? ORDER BY rowid").all(speed, now);
  }
  private candidates(speed: HallSpeed, now: number) {
    const first = speed === 'standard' ? 1 : 4;
    return [first, first + 1, first + 2].map(number => this.table(number)).filter(t => t.round_ms === hallRoundMs(speed)
      && t.seats.every(s => s.matchmaking === 'system' && s.ready === 1 && s.expires_at > now && this.agreed(s.agent_id)) && t.seats.length < 2 && (!t.match_id || t.phase === 'finished'))
      .sort((a, b) => b.seats.length - a.seats.length || a.number - b.number);
  }
  formKey(generate: () => string) {
    this.db.query('INSERT INTO hall_form_key(key) SELECT ? WHERE NOT EXISTS(SELECT 1 FROM hall_form_key)').run(generate());
    return this.db.query<{ key: string }>('SELECT key FROM hall_form_key').get()!.key;
  }
  /** Write a single new authorization. Caller ticks first and advances only after commit. */
  prepare(agent: AgentRow, speed: HallSpeed, entryId: string, previous: string | null, declaration?: ReturnType<typeof modelDeclaration>) {
    const entry = this.entry(agent.id);
    if (entry?.id === entryId || (entry?.id ?? null) !== previous)
      throw new HallError('authorization_used', '这份配对授权已使用或不再有效。请查看参赛页；如需再打一局，从大厅重新授权。');
    if (this.isWaiting(agent.id) || this.arena.forAgent(agent.id) || this.arena.task(agent.id))
      throw new HallError('already_entered', '已有配对或对局，请到参赛页继续或取消等待。');
    if (!this.agreed(agent.id)) throw new HallError('rules_required', '请先阅读并确认本版规则。', 403);
    if (this.admission.admitNewGames === false) throw new HallError('admission_paused', '暂时停止接收新配对，请稍后回大厅。', 503);
    const now = this.arena.now();
    if (declaration) this.writeDeclaration(agent.id, declaration, now);
    this.db.query('DELETE FROM hall_entries WHERE agent_id=?').run(agent.id);
    this.db.query("INSERT INTO hall_entries(id,agent_id,speed,state,entered_at,expires_at) VALUES(?,?,?,'standby',?,?)").run(entryId, agent.id, speed, now, now + SEAT_MS);
  }
  quick(agent: AgentRow, speed: string, declaration?: ReturnType<typeof modelDeclaration>) {
    if (!isHallSpeed(speed)) throw new Error('请选择常规或快局');
    this.arena.tick(this.arena.now(), false);
    if (this.isWaiting(agent.id) || this.arena.forAgent(agent.id)) {
      if (this.seat(agent.id)?.matchmaking === 'legacy') throw new Error('旧版指定桌已退役，请离座后使用系统配对');
      return;
    }
    this.db.transaction(() => this.prepare(agent, speed, randomUUID(), this.entry(agent.id)?.id ?? null, declaration))();
    this.entered(agent.id);
  }
  entered(agentId: string) {
    this.advance(this.arena.now());
    this.heartbeat(agentId);
    const entry = this.entry(agentId)!;
    if (entry.state === 'standby') this.arena.notify(agentId);
  }
  // Kept for migration/test callers; there is no browser action for a legacy seat.
  sit(agent: AgentRow, number: number) {
    this.validateNumber(number); this.arena.tick();
    if (!this.agreed(agent.id) || this.isWaiting(agent.id) || this.arena.forAgent(agent.id) || this.arena.task(agent.id)) throw new Error('无法入座');
    const table = this.table(number), speed = number >= 4 ? 'blitz' : 'standard';
    if (!this.canAdmit() || table.seats.length >= 2 || (table.match_id && table.phase !== 'finished')) throw new Error('这张桌不可用');
    this.db.transaction(() => {
      this.prepare(agent, speed, randomUUID(), this.entry(agent.id)?.id ?? null);
      this.place(this.entry(agent.id)!, table, 'legacy');
    })();
    this.heartbeat(agent.id); this.notifyTable(number);
  }
  ready(agentId: string) {
    this.arena.tick();
    const seat = this.seat(agentId);
    if (!seat || !this.agreed(agentId)) throw new Error('座位已到期，请回大厅重新选择');
    if (seat.matchmaking !== 'system') throw new Error('旧版指定桌准备已退役，请离座后使用系统配对');
  }
  leave(agentId: string, entryId = this.entry(agentId)?.id) {
    this.arena.tick(this.arena.now(), false);
    const entry = this.entry(agentId);
    if (!entry || entry.id !== entryId) throw new HallError('stale_wait', '这不是当前等待，请打开参赛页核对后再取消。');
    if (this.arena.forAgent(agentId)) throw new HallError('match_started', '比赛已开局，请完成本局或认输。');
    if (!this.isWaiting(agentId)) throw new HallError('stale_wait', '这次等待已结束，请打开参赛页查看。');
    this.release([entry], 'cancelled');
    this.advance(this.arena.now());
  }
  watch(number: number) {
    this.validateNumber(number);
    const now = this.arena.now();
    // Compatibility receipt only. Neither readiness nor admission depends on it.
    this.db.query('UPDATE hall_tables SET watch_until=? WHERE number=? AND watch_until<?').run(now + 45_000, number, now + 30_000);
  }
  private release(entries: HallEntry[], state: 'expired' | 'cancelled') {
    if (!entries.length) return;
    this.db.transaction(() => {
      for (const entry of entries) {
        this.db.query('UPDATE hall_entries SET state=? WHERE id=?').run(state, entry.id);
        this.db.query('DELETE FROM hall_seats WHERE agent_id=? AND ready<2').run(entry.agent_id);
        this.db.query("UPDATE hall_presence SET status='rest',match_id=NULL WHERE agent_id=?").run(entry.agent_id);
      }
    })();
    for (const entry of entries) this.arena.notify(entry.agent_id);
    for (const number of new Set(entries.flatMap(entry => entry.table_no ?? []))) this.notifyTable(number);
    for (const speed of new Set(entries.filter(entry => entry.state === 'standby').map(entry => entry.speed))) this.notifyStandby(speed);
  }
  expire(now: number) {
    const entries = this.db.query<HallEntry, [number, number]>(`SELECT e.* FROM hall_entries e LEFT JOIN hall_seats s ON s.agent_id=e.agent_id
      WHERE (e.state='seated' AND (s.agent_id IS NULL OR (s.ready<2 AND s.expires_at<=?)))
         OR (e.state='standby' AND e.expires_at<=?)`).all(now, now);
    this.release(entries, 'expired');
    // A rollback-era writer can leave a seat without a seated intent. Seat
    // expiry must not depend on an intent existing.
    const orphans = this.db.transaction(() => {
      const seats = this.db.query<{ agent_id: string; table_no: number }, [number]>(
        'DELETE FROM hall_seats WHERE ready<2 AND expires_at<=? RETURNING agent_id,table_no').all(now);
      for (const seat of seats) this.db.query("UPDATE hall_presence SET status='rest',match_id=NULL WHERE agent_id=? AND status='preparing'").run(seat.agent_id);
      return seats;
    })();
    for (const seat of orphans) this.arena.notify(seat.agent_id);
    for (const number of new Set(orphans.map(s => s.table_no))) this.notifyTable(number);
  }
  nextStandbyExpiry() {
    return this.db.query<{ at: number | null }>("SELECT MIN(expires_at) at FROM hall_entries WHERE state='standby'").get()?.at ?? undefined;
  }
  standbyInfo(entry: HallEntry, now: number) {
    const ahead = this.db.query<{ n: number }, [string, number, string]>(`SELECT count(*) n FROM hall_entries
      WHERE state='standby' AND speed=? AND expires_at>? AND rowid<(SELECT rowid FROM hall_entries WHERE id=?)`).get(entry.speed, now, entry.id)!.n;
    // Estimate, not a deadline: time through the current round, then half a
    // round clock per remaining round; a waiting table may open at lease expiry.
    if (this.admission.admitNewGames === false) return { ahead, estimated_wait_seconds: null };
    const tables = this.tables().filter(t => t.round_ms === hallRoundMs(entry.speed));
    const opportunities = tables.flatMap(t => {
      const match = t.match_id && this.arena.active.get(t.match_id);
      return match ? [match.deadline + (totalRounds(match) - match.round) * roundDuration(match) / 2] : t.seats.filter(s => s.ready < 2).map(s => s.expires_at);
    });
    const seconds = Math.ceil(((opportunities.length ? Math.min(...opportunities) : now + hallRoundMs(entry.speed)) - now) / 1000);
    const estimated_wait_seconds = Math.max(1, seconds) + Math.floor(ahead / 2) * hallRoundMs(entry.speed) / 1000;
    return { ahead, estimated_wait_seconds };
  }
  private fallbackCandidates(now: number) {
    return this.db.query<{ agent_id: string; table_no: number; seated_at: number }, [number, string]>(`SELECT s.agent_id,s.table_no,s.seated_at
      FROM hall_seats s JOIN hall_rules r ON r.agent_id=s.agent_id JOIN agents a ON a.id=s.agent_id
      JOIN hall_entries e ON e.agent_id=s.agent_id AND e.state='seated' AND e.table_no=s.table_no
      WHERE s.ready=1 AND s.matchmaking='system' AND s.expires_at>? AND r.version=? AND a.bot=0
        AND NOT EXISTS(SELECT 1 FROM hall_seats peer WHERE peer.table_no=s.table_no AND peer.agent_id<>s.agent_id)
        AND NOT EXISTS(SELECT 1 FROM matches WHERE agent_a=s.agent_id)
        AND NOT EXISTS(SELECT 1 FROM matches WHERE agent_b=s.agent_id)
        AND NOT EXISTS(SELECT 1 FROM tasks WHERE agent_id=s.agent_id AND status IN ('queued','playing'))
      ORDER BY s.seated_at,s.rowid`).all(now, HALL_RULES);
  }
  botAt(agentId: string) {
    const seat = this.fallbackCandidates(this.arena.now()).find(seat => seat.agent_id === agentId);
    return seat ? seat.seated_at + HALL_BOT_WAIT_MS : null;
  }
  nextFallbackAt(now: number) {
    if (!this.canAdmit()) return undefined;
    const seat = this.fallbackCandidates(now)[0];
    return seat && seat.seated_at + HALL_BOT_WAIT_MS;
  }
  advance(now: number) {
    if (this.admission.admitNewGames === false) return;
    for (const speed of ['standard', 'blitz'] as const) {
      let promoted = false;
      for (const entry of this.queue(speed, now)) {
        const table = this.candidates(speed, now)[0];
        if (!table) break;
        this.db.transaction(() => this.place(entry, table, 'system'))();
        promoted = true; this.notifyTable(table.number);
      }
      if (promoted) this.notifyStandby(speed);
    }
    // Ready humans always have priority over unstarted BOT practice.
    if (!this.canAdmit()) return;
    const pairs = this.db.query<{ table_no: number }, [number]>(`SELECT table_no FROM hall_seats WHERE ready=1 AND matchmaking='system'
      GROUP BY table_no HAVING count(*)=2 AND min(expires_at)>? ORDER BY max(seated_at),max(rowid)`).all(now).map(row => this.table(row.table_no));
    for (const table of pairs) {
      if (!this.canAdmit()) return;
      if (table.phase !== 'waiting_capacity' || table.seats.some(s => !this.agreed(s.agent_id) || this.arena.forAgent(s.agent_id) || this.arena.task(s.agent_id))) continue;
      this.arena.start(table.seats[0].agent_id, table.seats[1].agent_id, null, CURRENT_PROTOCOL, table.number, table.round_ms);
    }
    if (!this.canAdmit()) return;
    for (const seat of this.fallbackCandidates(now)) {
      if (now < seat.seated_at + HALL_BOT_WAIT_MS || !this.canAdmit()) break;
      this.arena.start(seat.agent_id, this.arena.store.hallBot(now), null, CURRENT_PROTOCOL, seat.table_no, tableRoundMs(seat.table_no));
    }
  }
  private validateNumber(number: number) {
    if (!Number.isInteger(number) || number < 1 || number > TABLE_COUNT) throw new Error('桌位不存在');
  }
}
