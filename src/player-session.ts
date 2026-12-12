import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import type { AppEnv } from './app';
import { BROWSER_SESSION_SECONDS, HallError } from './hall';
import { hash, secret, type Arena } from './store-core';

type C = Context<AppEnv>;
type RequestKey = { key: string; digest: string };
type Receipt = { request_key: string | null; request_hash: string | null; agent_id: string | null; expires_at: number };
export const isPlayerAction = (path: string) => /^\/play\/(?:heartbeat|leave|ready|play|resign|feedback\/[^/]+)$/.test(path);
const occupied = () => new HallError('registration_used', '此浏览器已领取参赛身份。请打开参赛页（/play）继续。');

/** One browser cookie, initialized under the same origin-wide Web Lock by both entry points. */
export class PlayerSession {
  private readonly key: string;
  private readonly secure: boolean;
  private readonly cookieName: string;
  constructor(private readonly arena: Arena, baseUrl: string) {
    this.key = arena.hall.formKey(secret);
    this.secure = new URL(baseUrl).protocol === 'https:';
    this.cookieName = this.secure ? '__Host-player-browser' : 'player-browser';
  }
  private sign(domain: string, ...parts: string[]) {
    return createHmac('sha256', this.key).update(JSON.stringify([domain, ...parts])).digest('base64url');
  }
  private browser(c: C) {
    const [value, sig, extra] = (getCookie(c, this.cookieName) ?? '').split('.');
    if (extra !== undefined || !/^[\w-]{43}$/.test(value) || !sig || !/^[\w-]{43}$/.test(sig)) return null;
    return timingSafeEqual(Buffer.from(sig), Buffer.from(this.sign('browser', value))) ? value : null;
  }
  private cookie(c: C, name: string, value: string, maxAge = BROWSER_SESSION_SECONDS) {
    setCookie(c, name, value, { httpOnly: true, secure: this.secure, sameSite: 'Lax', path: '/', maxAge });
  }
  private markBrowser(c: C, value: string) {
    this.cookie(c, this.cookieName, `${value}.${this.sign('browser', value)}`);
  }
  install(app: Hono<AppEnv>) {
    app.post('/play/session', c => {
      // This non-simple header is only sent by the first-party page under Web Locks.
      // The shared origin middleware rejects cross-site requests; no CORS is enabled.
      if (c.req.header('x-player-session') !== 'web-lock-v1') throw new HallError('browser_session_required', '请从支持 Web Locks 的页面参赛。', 403);
      const browser = this.browser(c) ?? secret();
      this.markBrowser(c, browser);
      return c.json({ csrf: this.sign('issuance-csrf', browser) });
    });
  }
  // Only the issuing forms use this proof, independent of the shared CSRF cookie.
  csrf(c: C) {
    if (c.req.header('x-player-session') !== 'web-lock-v1') return c.get('csrf');
    const browser = this.browser(c);
    return browser ? this.sign('issuance-csrf', browser) : '';
  }
  actionCsrf(c: C) {
    const token = c.get('restoredPlayer') ?? getCookie(c, 'player');
    return token ? this.sign('player-action-csrf', token) : '';
  }
  matchesActionCsrf(c: C, proof: string) {
    const sent = Buffer.from(proof), expected = Buffer.from(this.actionCsrf(c));
    return sent.length > 0 && sent.length === expected.length && timingSafeEqual(sent, expected);
  }
  private receipt(browserHash: string, now: number) {
    return this.arena.store.db.query<Receipt, [string, number]>(`SELECT request_key,request_hash,agent_id,expires_at
      FROM hall_registration_receipts WHERE browser_hash=? AND expires_at>?`).get(browserHash, now);
  }
  private playerCookie(c: C, token: string, expires: number) {
    this.cookie(c, 'player', token, Math.ceil((expires - this.arena.now()) / 1000));
  }
  /** Navigation can restore a lost guest response, never issue a new identity. */
  recoverGuest(c: C) {
    const store = this.arena.store;
    const current = store.byToken(getCookie(c, 'player') ?? '');
    if (current) return current;
    const browser = this.browser(c);
    if (!browser) return null;
    const receipt = this.receipt(hash(browser), this.arena.now());
    if (!receipt?.request_key?.startsWith('register:') || !receipt.request_hash || !receipt.agent_id) return null;
    const token = this.sign('player', browser, receipt.request_key, receipt.request_hash);
    const agent = store.byToken(token);
    if (!agent || agent.id !== receipt.agent_id) return null;
    this.playerCookie(c, token, receipt.expires_at);
    c.set('restoredPlayer', token);
    return agent;
  }
  recoverable(c: C, requestKey: string) {
    const browser = this.browser(c);
    return !!browser && !!this.arena.store.db.query(`SELECT 1 FROM hall_registration_receipts
      WHERE browser_hash=? AND request_key=? AND expires_at>?`).get(hash(browser), requestKey, this.arena.now());
  }
  /** Issue or recover inside the transaction that owns all first-use side effects. */
  issue(c: C, request: RequestKey, create: (token: string) => string) {
    const browser = this.browser(c), db = this.arena.store.db, now = this.arena.now();
    if (!browser) throw new HallError('browser_session_required', '请返回原页面，重新提交。', 403);
    if (this.arena.store.byToken(getCookie(c, 'player') ?? '')) throw occupied();
    const browserHash = hash(browser);
    // Only token hashes are stored. The same browser proof and request can re-derive the token.
    const token = this.sign('player', browser, request.key, request.digest);
    return db.transaction(() => {
      const receipt = this.receipt(browserHash, now);
      if (receipt) {
        if (receipt.request_key !== request.key || receipt.request_hash !== request.digest || this.arena.store.byToken(token)?.id !== receipt.agent_id) throw occupied();
        return { agentId: receipt.agent_id, token, replayed: true, browser, expires: receipt.expires_at };
      }
      db.query('DELETE FROM hall_registration_receipts WHERE expires_at<=?').run(now);
      // Keep pre-upgrade CSRF receipts blocking stale submissions, but never use them for recovery.
      if (db.query(`SELECT 1 FROM hall_registration_receipts WHERE (browser_hash=? AND request_key IS NULL) OR request_key=?`).get(hash(c.get('csrf')), request.key)) throw occupied();
      const agentId = create(token), expires = now + BROWSER_SESSION_SECONDS * 1000;
      db.query('INSERT INTO hall_registration_receipts(browser_hash,expires_at,request_key,request_hash,agent_id) VALUES(?,?,?,?,?)')
        .run(browserHash, expires, request.key, request.digest, agentId);
      return { agentId, token, replayed: false, browser, expires };
    })();
  }
  deliver(c: C, { token, browser, expires }: ReturnType<PlayerSession['issue']>) {
    this.markBrowser(c, browser);
    this.playerCookie(c, token, expires);
  }
}
