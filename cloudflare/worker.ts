import { parse } from 'hono/utils/cookie';
import { DurableObject } from 'cloudflare:workers';
import { createApp } from '../src/app';
import { Arena, Store, hash } from '../src/store-core';
import { publicMatch } from '../src/engine';
import { board, timeline } from '../src/views';
import { DurableDatabase } from './database';

interface Env {
  ARENA: DurableObjectNamespace<ArenaObject>;
  ASSETS: Fetcher;
  PUBLIC_ORIGIN?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  FEEDBACK_READ_TOKEN?: string;
  MAX_ACTIVE_MATCHES?: string;
  MAX_QUEUED_TASKS?: string;
  ADMIT_NEW_GAMES?: string;
}
const response = (status: number, code: string) => Response.json({ ok: false, code }, {
  status, headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
});
const serviceUnavailable = (request: Request) => {
  const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Retry-After': '60' };
  if (request.headers.get('accept')?.includes('text/html')) return new Response('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>赛场暂时不可用 · AI UFC</title><main><h1>赛场暂时不可用</h1><p>请稍后重试，不要重新注册或重复交牌。</p><p>若今日免费额度已用完，将在 UTC 0:00（北京时间 8:00）重置。</p><a href="/">返回首页</a></main></html>', { status: 503, headers });
  const result = response(503, 'unavailable'); result.headers.set('Retry-After', '60'); return result;
};
const positiveLimit = (value: string | undefined, fallback: number) => {
  const n = Number(value); return Number.isSafeInteger(n) && n > 0 ? Math.min(n, fallback) : fallback;
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    // Never let user headers impersonate the address passed to the private binding.
    // This value is supplied by Cloudflare, not X-Forwarded-For.
    const headers = new Headers(request.headers);
    headers.set('x-arena-client-ip', request.headers.get('CF-Connecting-IP') ?? 'unknown');
    if (env.PUBLIC_ORIGIN && url.origin !== new URL(env.PUBLIC_ORIGIN).origin) return response(421, 'wrong_origin');
    if (url.pathname.startsWith('/static/')) return env.ASSETS.fetch(request);
    // New isolated cloud database. Never rename this ID after launch without a migration.
    try { return await env.ARENA.getByName('public-arena-v1').fetch(new Request(request, { headers })); }
    catch {
      return serviceUnavailable(request);
    }
  },
} satisfies ExportedHandler<Env>;

/** Small-beta topology: one authoritative SQLite coordinator, not one database per edge. */
export class ArenaObject extends DurableObject<Env> {
  private arena: Arena;
  private store: Store;
  private readonly admission: { maxActiveMatches: number; admitNewGames: boolean };
  private app?: ReturnType<typeof createApp>;
  private origin?: string;
  private readonly runtimeState = { buckets: new Map<string, { n: number; at: number }>(), sseCounts: new Map<string, number>(), waitCounts: new Map<string, number>(), lastPrune: 0 };
  private inFlight = 0;
  private scheduledAt: number | null | undefined;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new Store(new DurableDatabase(ctx.storage));
    this.arena = new Arena(this.store);
    this.admission = { maxActiveMatches: positiveLimit(env.MAX_ACTIVE_MATCHES, 20), admitNewGames: env.ADMIT_NEW_GAMES !== 'false' };
    // A cold alarm can start BOT matches even before the first HTTP request.
    this.arena.hall.configureAdmission(this.admission);
    this.arena.onChange = key => this.broadcast(key);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    ctx.blockConcurrencyWhile(async () => { this.scheduledAt = await ctx.storage.getAlarm(); });
  }
  private playerAuthorized(agentId: string, tokenHash: string) {
    const auth = this.store.db.query('SELECT 1 FROM agent_tokens WHERE agent_id=? AND token_hash=? AND revoked_at IS NULL').get(agentId, tokenHash);
    return auth ? this.arena.hall.playView(agentId) : null;
  }
  private sendPlayer(socket: WebSocket, full = false) {
    try {
      const auth = socket.deserializeAttachment() as { agentId: string; tokenHash: string } | null;
      const view = auth && this.playerAuthorized(auth.agentId, auth.tokenHash);
      if (!auth || !view) { socket.close(1008, 'session unavailable'); return; }
      // Private channel carries invalidation only, never identity, cards, notes or credentials.
      socket.send(JSON.stringify({ type: 'sync', ...(full ? { full: true } : {}) }));
      if (!view.match && (view.lastMatch || !this.arena.hall.isWaiting(auth.agentId))) socket.close(1000, 'finished');
    } catch { try { socket.close(1011, 'connection unavailable'); } catch { /* disconnected */ } }
  }
  private broadcast(matchId: string) {
    for (const socket of this.ctx.getWebSockets(`player:${matchId}`)) this.sendPlayer(socket);
    const sockets = this.ctx.getWebSockets(`match:${matchId}`);
    if (!sockets.length) return;
    const state = this.arena.get(matchId); if (!state) return;
    const payload = JSON.stringify({ ...publicMatch(state), html: board(state) + timeline(state) });
    for (const socket of sockets) {
      try { socket.send(payload); if (state.phase === 'finished') socket.close(1000, 'finished'); }
      catch { try { socket.close(1011, 'connection unavailable'); } catch { /* disconnected */ } }
    }
  }
  private setWake(at: number | null): Promise<void> {
    if (this.scheduledAt === at) return Promise.resolve();
    this.scheduledAt = at;
    const write = at === null ? this.ctx.storage.deleteAlarm() : this.ctx.storage.setAlarm(at);
    return write.catch(error => { this.scheduledAt = undefined; throw error; });
  }
  private schedule() {
    const deadline = this.arena.nextWakeAt();
    const at = Math.min(deadline ?? Infinity, this.inFlight ? Date.now() + 30_000 : Infinity);
    return this.setWake(Number.isFinite(at) ? Math.max(Date.now() + 1, at) : null);
  }
  async alarm() {
    this.scheduledAt = null;
    // At-least-once alarms are safe: tick only dispatches currently due state transitions.
    this.arena.tick();
    await this.schedule();
  }
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const origin = this.env.PUBLIC_ORIGIN ? new URL(this.env.PUBLIC_ORIGIN).origin : url.origin;
    if (url.origin !== origin) return response(421, 'wrong_origin');
    if (!this.app || this.origin !== origin) {
      this.origin = origin;
      this.app = createApp(this.arena, { baseUrl: origin, liveTransport: 'websocket',
        ...this.admission, maxQueuedTasks: positiveLimit(this.env.MAX_QUEUED_TASKS, 100),
        runtimeState: this.runtimeState, githubClientId: this.env.GITHUB_CLIENT_ID, githubClientSecret: this.env.GITHUB_CLIENT_SECRET, googleClientId: this.env.GOOGLE_CLIENT_ID, googleClientSecret: this.env.GOOGLE_CLIENT_SECRET, feedbackReadToken: this.env.FEEDBACK_READ_TOKEN });
    }
    // Persist a recovery wakeup BEFORE any mutation. A crash between a commit and
    // the exact-deadline reschedule must not leave a game without an alarm.
    const mutating = request.method !== 'GET' && request.method !== 'HEAD';
    if (mutating) this.inFlight++;
    try {
      if (mutating) await this.schedule();
      // Let a valid entry/cancellation run against due state before promoting
      // waiting players or committing a BOT; the route ticks before its write.
      this.arena.tick(Date.now(), !(mutating && ['/hall/quick', '/play/register', '/play/leave'].includes(url.pathname)));
      if (url.pathname === '/play/socket') return this.openPlayerSocket(request, origin);
      const socketMatch = url.pathname.match(/^\/m\/([a-zA-Z0-9-]+)\/socket$/);
      if (socketMatch) return this.openWatchSocket(request, socketMatch[1], origin);
      // Old SSE clients fall back to polling; cloud watch pages use hibernatable WS.
      if (/^\/m\/[^/]+\/events$/.test(url.pathname)) return response(409, 'use_websocket_or_poll');
      return await this.app.fetch(request, { remoteAddress: request.headers.get('x-arena-client-ip') ?? 'unknown' });
    } catch {
      // Never log Request/URL/body: capability tokens and private notes live there.
      console.error(JSON.stringify({ level: 'error', message: 'Cloud arena request failed' }));
      return serviceUnavailable(request);
    } finally {
      if (mutating) this.inFlight--;
      try {
        this.arena.tick(); // Let an explicitly requested script opponent respond without a ticker.
        await this.schedule();
      } catch {
        // Keep an existing recovery alarm; do not leak an unhandled runtime exception.
        console.error(JSON.stringify({ level: 'error', message: 'Cloud arena scheduling failed' }));
      }
    }
  }
  private openPlayerSocket(request: Request, origin: string): Response {
    if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return response(426, 'websocket_required');
    // Unlike the public watch channel, missing/null Origin is never accepted.
    if (request.headers.get('Origin') !== origin) return response(403, 'forbidden');
    const ip = `ip:${hash(request.headers.get('x-arena-client-ip') ?? 'unknown')}`;
    const now = Date.now(), buckets = this.runtimeState.buckets;
    for (const [key, bucket] of buckets) if (now - bucket.at > 3_600_000) buckets.delete(key);
    const allow = (key: string, limit: number) => {
      let bucket = buckets.get(key);
      if (!bucket || now - bucket.at >= 60_000) {
        if (!bucket && buckets.size >= 2048) return false;
        bucket = { n: 0, at: now }; buckets.set(key, bucket);
      }
      return ++bucket.n <= limit;
    };
    const limited = () => { const res = response(429, 'too_many_connections'); res.headers.set('Retry-After', '60'); return res; };
    if (!allow(`socket:${ip}`, 20)) return limited();
    const token = parse(request.headers.get('Cookie') ?? '').player ?? '';
    const agent = this.store.byToken(token);
    if (!agent) return response(401, 'invalid_credentials');
    const tokenHash = hash(token);
    if (!this.playerAuthorized(agent.id, tokenHash)) return response(403, 'forbidden');
    if (!allow(`socket:agent:${agent.id}`, 10)) return limited();
    if (this.ctx.getWebSockets().length >= 500 || this.ctx.getWebSockets(`player:${agent.id}`).length >= 3 || this.ctx.getWebSockets(ip).length >= 10) return limited();
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [`player:${agent.id}`, ip]);
    pair[1].serializeAttachment({ agentId: agent.id, tokenHash });
    // Sent after acceptance in the same synchronous turn: reconnect always pulls
    // a full HTTP snapshot, even if a change preceded the handshake.
    this.sendPlayer(pair[1], true);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  private openWatchSocket(request: Request, matchId: string, origin: string): Response {
    if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return response(426, 'websocket_required');
    const suppliedOrigin = request.headers.get('Origin');
    if (suppliedOrigin && suppliedOrigin !== origin) return response(403, 'forbidden');
    const state = this.arena.get(matchId); if (!state) return response(404, 'not_found');
    const ip = `ip:${hash(request.headers.get('x-arena-client-ip') ?? 'unknown')}`;
    if (this.ctx.getWebSockets().length >= 500 || this.ctx.getWebSockets(`match:${matchId}`).length >= 200 || this.ctx.getWebSockets(ip).length >= 10) return response(429, 'too_many_connections');
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [`match:${matchId}`, ip]);
    pair[1].send(JSON.stringify({ ...publicMatch(state), html: board(state) + timeline(state) }));
    if (state.phase === 'finished') pair[1].close(1000, 'finished');
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  webSocketMessage(socket: WebSocket) { socket.close(1008, 'read-only; use authenticated HTTP forms to play'); }
  webSocketClose(socket: WebSocket, code: number) { socket.close(code === 1005 || code === 1006 ? 1000 : code); }
  webSocketError(socket: WebSocket) { try { socket.close(1011, 'connection unavailable'); } catch { /* already closed */ } }
}
