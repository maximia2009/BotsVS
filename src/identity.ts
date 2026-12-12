import type { Context, Hono } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { AppEnv } from './app';
import type { PlayerSession } from './player-session';
import { hash, id, secret, type Arena } from './store-core';
import { e, form, page, hidden } from './views';
import { ownerRoleCards } from './membership-routes';
import { installModelLeaderboard } from './model-leaderboard';

export interface IdentityConfig {
  baseUrl: string;
  githubClientId?: string;
  githubClientSecret?: string;
  googleClientId?: string;
  googleClientSecret?: string;
  oauthFetch?: typeof fetch;
}

/** A successful claim/session change cancels even an already-consumed callback awaiting GitHub. */
export function invalidateIdentityBrowser(arena: Arena, browser: string | undefined) {
  if (!browser) return;
  arena.store.db.query('DELETE FROM identity_oauth_states WHERE browser_hash=?').run(hash(browser));
  arena.store.db.query('DELETE FROM identity_oauth_exchanges WHERE browser_hash=?').run(hash(browser));
}

type GithubIdentity = { owner_id: string; github_id: string; login: string; verified_at: number };
type OAuthState = { state_hash: string; browser_hash: string; verifier: string; nonce: string; provider: 'github' | 'google'; owner_id: string | null; owner_token_hash: string | null; expires_at: number };
type RecordStats = { elo: number; wins: number; losses: number; draws: number; sample: number };
const freshStats = (): RecordStats => ({ elo: 1500, wins: 0, losses: 0, draws: 0, sample: 0 });
const equal = (a: string, b: string) => { const left = Buffer.from(a), right = Buffer.from(b); return !!left.length && left.length === right.length && timingSafeEqual(left, right); };
const b64urlBytes = (value: string) => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4)), char => char.charCodeAt(0));
const decodeJwtPart = (value: string) => JSON.parse(new TextDecoder().decode(b64urlBytes(value))) as Record<string, unknown>;
// workerd rejects redirect: 'error'. Manual mode also prevents redirects from
// forwarding credentials: callers reject all non-2xx statuses with response.ok.
const oauthRedirect = 'manual' as const;
async function verifyGoogleIdToken(token: string, clientId: string, expectedNonce: string, fetcher: typeof fetch) {
  if (token.length > 16_384) throw new Error('identity token too large');
  const [encodedHeader, encodedClaims, encodedSignature, extra] = token.split('.');
  if (!encodedHeader || !encodedClaims || !encodedSignature || extra !== undefined) throw new Error('invalid JWT');
  const header = decodeJwtPart(encodedHeader), claims = decodeJwtPart(encodedClaims);
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || header.kid.length > 256) throw new Error('unsupported JWT key');
  const response = await fetcher('https://www.googleapis.com/oauth2/v3/certs', { redirect: oauthRedirect, signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error('Google signing keys unavailable');
  const document = await response.json() as { keys?: (JsonWebKey & { kid?: string; alg?: string })[] };
  const jwk = document.keys?.find(key => key.kid === header.kid && key.kty === 'RSA' && (!key.alg || key.alg === 'RS256'));
  if (!jwk) throw new Error('unknown Google signing key');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const signed = new TextEncoder().encode(`${encodedHeader}.${encodedClaims}`);
  if (!await crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, key, b64urlBytes(encodedSignature), signed)) throw new Error('invalid Google signature');
  const now = Math.floor(Date.now() / 1000);
  const audience = claims.aud;
  if (claims.iss !== 'https://accounts.google.com' && claims.iss !== 'accounts.google.com') throw new Error('invalid Google issuer');
  if (audience !== clientId || claims.azp !== undefined && claims.azp !== clientId) throw new Error('invalid Google audience');
  if (typeof claims.exp !== 'number' || claims.exp <= now || typeof claims.iat !== 'number' || claims.iat > now + 60) throw new Error('expired Google token');
  if (typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 255 || claims.nonce !== expectedNonce) throw new Error('invalid Google subject or nonce');
  return { sub: claims.sub, name: typeof claims.name === 'string' ? claims.name : undefined };
}
const fail = (status: 400 | 401 | 403 | 404 | 409 | 502 | 503, message: string): never => { throw new HTTPException(status, { message }); };

/** A bootstrap is explicit and serialized across same-origin tabs by arena.js. */
export function identityBootstrap(csrf: string) {
  return `${form('/account/bootstrap', csrf, '<button>初始化主人会话</button>', 'data-owner-bootstrap')}<p data-owner-bootstrap-status role="status">首次使用需初始化浏览器会话。需要支持 Web Locks 的浏览器；不会自动认领或登录。</p>`;
}

/** Install after the app's cookie/CSRF middleware. No changes to legacy owner/claim tables. */
export function installIdentityRoutes(app: Hono<AppEnv>, arena: Arena, config: IdentityConfig, session: PlayerSession): void {
  const store = arena.store, db = store.db;
  const base = new URL(config.baseUrl).origin, secure = base.startsWith('https:');
  const oauthFetch = config.oauthFetch ?? fetch;
  const cookie = (c: Context<AppEnv>, key: string, value: string, maxAge: number) =>
    setCookie(c, key, value, { httpOnly: true, secure, sameSite: 'Lax', path: '/', maxAge });
  const privateResponse = (c: Context<AppEnv>) => {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
  };
  const csrf = async (c: Context<AppEnv>) => {
    let body: Record<string, unknown>;
    try {
      body = (/^application\/json(?:;|$)/i.test(c.req.header('content-type') ?? '') ? await c.req.json() : await c.req.parseBody()) as Record<string, unknown>;
    } catch {
      return fail(403, 'CSRF 校验失败，请刷新页面后重试。');
    }
    const proof = body?._csrf;
    if (typeof proof !== 'string' || (!equal(proof, c.get('csrf') ?? '')
      && !(c.req.path === '/account/claim-link' && session.matchesActionCsrf(c, proof)))) fail(403, 'CSRF 校验失败，请刷新页面后重试。');
  };
  const configured = (provider: 'github' | 'google') => {
    const available = provider === 'github' ? !!config.githubClientId && !!config.githubClientSecret : !!config.googleClientId && !!config.googleClientSecret;
    if (!available) fail(503, `${provider === 'github' ? 'GitHub' : 'Google'} 登录尚未配置：需要 ${provider === 'github' ? 'GITHUB_CLIENT_ID 和 GITHUB_CLIENT_SECRET' : 'GOOGLE_CLIENT_ID 和 GOOGLE_CLIENT_SECRET'}。当前没有进行身份认证。`);
  };
  const accountsForOwner = (ownerId: string) => db.query('SELECT provider FROM identity_accounts WHERE owner_id=? LIMIT 1').get(ownerId);
  const validProvider = (provider: string): provider is 'github' | 'google' => provider === 'github' || provider === 'google';

  db.exec(`
    CREATE TABLE IF NOT EXISTS identity_github(
      owner_id TEXT PRIMARY KEY REFERENCES owners(id),
      github_id TEXT UNIQUE NOT NULL,
      login TEXT NOT NULL,
      verified_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS identity_oauth_states(
      state_hash TEXT PRIMARY KEY,
      browser_hash TEXT NOT NULL,
      verifier TEXT NOT NULL,
      owner_id TEXT,
      owner_token_hash TEXT,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS identity_oauth_expiry ON identity_oauth_states(expires_at);
    CREATE TABLE IF NOT EXISTS identity_oauth_exchanges(state_hash TEXT PRIMARY KEY, browser_hash TEXT NOT NULL, expires_at INTEGER NOT NULL);
  `);
  const oauthColumns = db.query<{ name: string }, []>('PRAGMA table_info(identity_oauth_states)').all();
  if (!oauthColumns.some(column => column.name === 'provider')) db.exec("ALTER TABLE identity_oauth_states ADD COLUMN provider TEXT NOT NULL DEFAULT 'github'");
  if (!oauthColumns.some(column => column.name === 'nonce')) db.exec("ALTER TABLE identity_oauth_states ADD COLUMN nonce TEXT NOT NULL DEFAULT ''");
  db.exec(`INSERT OR IGNORE INTO identity_accounts(provider,subject,owner_id,label,verified_at)
    SELECT 'github',github_id,owner_id,login,verified_at FROM identity_github`);

  app.get('/account', c => {
    privateResponse(c);
    const owner = store.owner(getCookie(c, 'owner') ?? '');
    const providers = owner ? db.query<{ provider: string; label: string }, [string]>('SELECT provider,label FROM identity_accounts WHERE owner_id=? ORDER BY provider').all(owner.id) : [];
    const status = providers.length ? `主人账号 · ${providers.map(account => `${account.provider === 'google' ? 'Google' : 'GitHub'} ${account.provider === 'github' ? '@' : ''}${e(account.label)}`).join(' · ')} 已验证` : owner ? '当前主人尚未通过 Google 或 GitHub 验证。' : '尚未登录主人账号。';
    const login = !owner ? identityBootstrap(c.get('csrf')) : `<nav class="identity-providers">${config.googleClientId && config.googleClientSecret ? '<a href="/auth/google">使用 Google 登录 / 关联</a>' : '<span>Google 登录尚未配置</span>'} ${config.githubClientId && config.githubClientSecret ? '<a href="/auth/github">使用 GitHub 登录 / 关联</a>' : '<span>GitHub 登录尚未配置</span>'}</nav>`;
    const player = store.byToken(getCookie(c, 'player') ?? '');
    const roles = owner && providers.length ? ownerRoleCards(arena, owner.id, c.get('csrf')) : '';
    return c.html(page('主人账号', `<div class="screen account-screen${roles ? ' has-roles' : ''}"><header class="screen-head"><h1>主人账号</h1><nav class="account-links"><a href="/me">我的 Agent</a><a href="/leaderboard">排行榜</a><a href="/privacy">隐私政策</a></nav></header><div class="account-layout screen-fill"><section class="panel account-identity"><p class="account-status">${status}</p>${login}
      <p class="hint">Google 与 GitHub 资格相同，只验证主人身份；模型和版本由参赛方声明。关联另一种登录方式需要分别验证，不按邮箱合并。</p>
      <div class="actions">${owner ? form('/account/logout', c.get('csrf'), '<button>退出主人账号</button>') : ''}
      ${player && !player.owner_id && !player.bot ? form('/account/claim-link', c.get('csrf'), '<button>为人类主人生成一次性认领链接</button>') : ''}</div></section>${roles}</div></div>`));
  });

  app.get('/account/session', c => {
    privateResponse(c);
    return c.json({ initialized: !!store.owner(getCookie(c, 'owner') ?? '') });
  });

  // Only this endpoint may set the owner cookie. Browser callers hold the same Web Lock
  // through the response/cookie installation, including the session recheck above.
  app.post('/account/bootstrap', async c => {
    privateResponse(c); await csrf(c);
    if (c.req.header('x-owner-bootstrap') !== 'web-lock-v1') fail(409, '请在支持 Web Locks 的浏览器中点击初始化主人会话。');
    if (store.owner(getCookie(c, 'owner') ?? '')) return c.json({ initialized: true });
    const ownerToken = secret(), now = Date.now();
    db.transaction(() => {
      const ownerId = id();
      db.query('INSERT INTO owners(id,token_hash,created_at) VALUES(?,?,?)').run(ownerId, hash(secret()), now);
      db.query('INSERT INTO owner_sessions(token_hash,owner_id,created_at) VALUES(?,?,?)').run(hash(ownerToken), ownerId, now);
    })();
    cookie(c, 'owner', ownerToken, 86400 * 365);
    return c.json({ initialized: true });
  });

  app.get('/auth/:provider', c => {
    privateResponse(c);
    const provider = c.req.param('provider');
    if (!validProvider(provider)) return fail(404, '不支持的登录方式。');
    configured(provider);
    const ownerToken = getCookie(c, 'owner') ?? '', owner = store.owner(ownerToken);
    if (!owner) return c.html(page('先初始化主人会话', '<article class="prose narrow"><h1>先初始化主人会话</h1><p>登录尚未开始，没有创建主人或消耗认领链接。</p><a href="/account">打开主人账号，初始化后再登录</a></article>'), 409);
    const state = secret(), verifier = secret(), nonce = secret(), now = Date.now();
    db.transaction(() => {
      db.query('INSERT OR IGNORE INTO owner_sessions(token_hash,owner_id,created_at) VALUES(?,?,?)').run(hash(ownerToken), owner.id, now);
      db.query('DELETE FROM identity_oauth_states WHERE expires_at<=?').run(now);
      db.query('DELETE FROM identity_oauth_exchanges WHERE expires_at<=?').run(now);
      invalidateIdentityBrowser(arena, ownerToken);
      db.query('INSERT INTO identity_oauth_states(state_hash,browser_hash,verifier,owner_id,owner_token_hash,expires_at,provider,nonce) VALUES(?,?,?,?,?,?,?,?)')
        .run(hash(state), hash(ownerToken), verifier, owner.id, owner.token_hash, now + 600_000, provider, nonce);
    })();
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    if (provider === 'github') {
      const url = new URL('https://github.com/login/oauth/authorize');
      url.search = new URLSearchParams({ client_id: config.githubClientId!, redirect_uri: `${base}/auth/github/callback`, state,
        code_challenge: challenge, code_challenge_method: 'S256', scope: 'read:user' }).toString();
      return c.redirect(url.toString());
    }
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.search = new URLSearchParams({ client_id: config.googleClientId!, redirect_uri: `${base}/auth/google/callback`, response_type: 'code',
      scope: 'openid', state, nonce, code_challenge: challenge, code_challenge_method: 'S256' }).toString();
    return c.redirect(url.toString());
  });

  app.get('/auth/:provider/callback', async c => {
    privateResponse(c);
    const providerParam = c.req.param('provider');
    if (!validProvider(providerParam)) return fail(404, '不支持的登录方式。');
    const provider = providerParam;
    configured(provider);
    const state = c.req.query('state') ?? '', browser = getCookie(c, 'owner') ?? '';
    if (!state || state.length > 256 || !browser || browser.length > 256) fail(400, 'OAuth state 无效，请重新登录。');
    const pending: OAuthState = db.transaction((): OAuthState => {
      const row = db.query<OAuthState, [string]>('SELECT * FROM identity_oauth_states WHERE state_hash=?').get(hash(state));
      if (!row || row.provider !== provider || row.expires_at <= Date.now() || !equal(row.browser_hash, hash(browser))) return fail(400, 'OAuth state 已过期、已使用或浏览器不匹配。');
      db.query('DELETE FROM identity_oauth_states WHERE state_hash=?').run(row.state_hash);
      db.query('INSERT INTO identity_oauth_exchanges(state_hash,browser_hash,expires_at) VALUES(?,?,?)').run(row.state_hash, row.browser_hash, row.expires_at);
      return row;
    })();
    const currentOwner = () => store.owner(getCookie(c, 'owner') ?? '');
    const unchangedOwner = () => {
      const owner = currentOwner();
      if ((owner?.id ?? null) !== pending.owner_id || (owner?.token_hash ?? null) !== pending.owner_token_hash)
        fail(409, '登录期间主人账号发生变化，请重新登录；不会合并账号。');
      return owner;
    };
    unchangedOwner();
    const code = c.req.query('code');
    if (c.req.query('error') || !code || code.length > 2048) return fail(400, `${provider === 'google' ? 'Google' : 'GitHub'} 授权未完成，请重新登录。`);
    let subject: string, label: string;
    try {
      const clientId = provider === 'google' ? config.googleClientId! : config.githubClientId!;
      const clientSecret = provider === 'google' ? config.googleClientSecret! : config.githubClientSecret!;
      const redirectUri = `${base}/auth/${provider}/callback`;
      const tokenResponse = await oauthFetch(provider === 'google' ? 'https://oauth2.googleapis.com/token' : 'https://github.com/login/oauth/access_token', {
        method: 'POST', redirect: oauthRedirect, signal: AbortSignal.timeout(10_000),
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri,
          code_verifier: pending.verifier, ...(provider === 'google' ? { grant_type: 'authorization_code' } : {}) }),
      });
      if (!tokenResponse.ok) throw new Error('token exchange failed');
      const token = await tokenResponse.json() as { access_token?: unknown; token_type?: unknown; id_token?: unknown; error?: unknown };
      if (token.error) throw new Error('provider rejected code');
      if (provider === 'google') {
        if (typeof token.id_token !== 'string') throw new Error('missing identity token');
        const claims = await verifyGoogleIdToken(token.id_token, clientId, pending.nonce, oauthFetch);
        subject = claims.sub; label = claims.name?.slice(0, 120) || `Google ${claims.sub.slice(-6)}`;
      } else {
        if (typeof token.access_token !== 'string' || !token.access_token || typeof token.token_type !== 'string' || token.token_type.toLowerCase() !== 'bearer') throw new Error('invalid access token');
        const response = await oauthFetch('https://api.github.com/user', { redirect: oauthRedirect, signal: AbortSignal.timeout(10_000),
          headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token.access_token}`, 'User-Agent': 'ai-ufc-identity', 'X-GitHub-Api-Version': '2022-11-28' } });
        if (!response.ok) throw new Error('profile fetch failed');
        const profile = await response.json() as { id?: unknown; login?: unknown; type?: unknown };
        if (!Number.isSafeInteger(profile.id) || (profile.id as number) <= 0 || typeof profile.login !== 'string' || !/^[a-z\d][a-z\d-]{0,38}$/i.test(profile.login) || profile.type !== 'User') throw new Error('invalid GitHub identity');
        subject = String(profile.id); label = profile.login;
      }
    } catch {
      fail(502, `无法验证 ${provider === 'google' ? 'Google' : 'GitHub'} 身份，请重新登录。没有创建或合并账号。`);
    }
    db.transaction(() => {
      if (!db.query('SELECT state_hash FROM identity_oauth_exchanges WHERE state_hash=? AND expires_at>?').get(pending.state_hash, Date.now()))
        fail(409, '登录期间浏览器会话发生变化，请重新登录；不会覆盖新主人会话。');
      db.query('DELETE FROM identity_oauth_exchanges WHERE state_hash=?').run(pending.state_hash);
      const owner = unchangedOwner();
      const linked = db.query<{ owner_id: string; label: string; verified_at: number }, [string, string]>('SELECT owner_id,label,verified_at FROM identity_accounts WHERE provider=? AND subject=?').get(provider, subject);
      const existing = db.query<{ subject: string }, [string, string]>('SELECT subject FROM identity_accounts WHERE owner_id=? AND provider=?').get(owner!.id, provider);
      const hasIdentity = !!accountsForOwner(owner!.id);
      const emptyShell = owner && !hasIdentity && !owner.nickname && !db.query(
        'SELECT 1 FROM agents WHERE owner_id=? UNION ALL SELECT 1 FROM rooms WHERE owner_id=? UNION ALL SELECT 1 FROM notifications WHERE owner_id=? LIMIT 1',
      ).get(owner.id, owner.id, owner.id);
      if ((linked && linked.owner_id !== owner!.id && !emptyShell) || (existing && existing.subject !== subject))
        fail(409, `${provider === 'google' ? 'Google' : 'GitHub'} 身份属于其他主人，或与当前主人不一致。不会按邮箱合并账号。`);
      const ownerId = linked?.owner_id ?? owner!.id, now = Date.now();
      db.query('UPDATE owners SET token_hash=? WHERE id=?').run(hash(secret()), ownerId);
      if (owner!.id !== ownerId) db.query('UPDATE owners SET token_hash=? WHERE id=?').run(hash(secret()), owner!.id);
      const sessionToken = getCookie(c, 'owner') ?? '';
      db.query('UPDATE owner_sessions SET owner_id=? WHERE token_hash=?').run(ownerId, hash(sessionToken));
      if (linked) db.query('UPDATE identity_accounts SET label=? WHERE provider=? AND subject=?').run(label, provider, subject);
      else db.query('INSERT INTO identity_accounts(provider,subject,owner_id,label,verified_at) VALUES(?,?,?,?,?)').run(provider, subject, ownerId, label, now);
      if (provider === 'github') {
        if (linked) db.query('UPDATE identity_github SET login=? WHERE github_id=?').run(label, subject);
        else db.query('INSERT INTO identity_github(owner_id,github_id,login,verified_at) VALUES(?,?,?,?)').run(ownerId, subject, label, now);
      }
      if (!db.query('SELECT id FROM agents WHERE owner_id=? LIMIT 1').get(ownerId)) {
        const role = store.register(store.availableName('我的 Agent'), '', 0, now);
        db.query('UPDATE agents SET owner_id=?,sprite_key=? WHERE id=?').run(ownerId, '1', role.agent.id);
      }
    })();
    return c.redirect('/account');
  });

  app.post('/account/logout', async c => {
    privateResponse(c); await csrf(c);
    const owner = store.owner(getCookie(c, 'owner') ?? '');
    if (owner) {
      db.query('DELETE FROM owner_sessions WHERE owner_id=?').run(owner.id);
      db.query('UPDATE owners SET token_hash=? WHERE id=?').run(hash(secret()), owner.id);
    }
    invalidateIdentityBrowser(arena, getCookie(c, 'owner'));
    // A delayed logout response must not clear a subsequently bootstrapped credential.
    return c.redirect('/account');
  });

  app.post('/account/claim-link', async c => {
    privateResponse(c); await csrf(c);
    const player = store.byToken(getCookie(c, 'player') ?? '');
    if (!player) return fail(401, '需要已登录的 player 浏览器凭证。');
    const playerId = player.id;
    const code = db.transaction(() => {
      const agent = store.agent(playerId);
      if (!agent) return fail(409, '只有尚未认领的非机器人 Agent 可以生成认领链接。不会转移已有主人。');
      if (agent.owner_id || agent.bot) return fail(409, '只有尚未认领的非机器人 Agent 可以生成认领链接。不会转移已有主人。');
      const code = secret(), now = Date.now();
      db.query('INSERT INTO claim_codes(code_hash,agent_id,expires_at) VALUES(?,?,?)').run(hash(code), agent.id, now + 86_400_000);
      return code;
    })();
    const url = `${base}/claim/${encodeURIComponent(code)}`;
    return c.html(page('交给人类主人', `<article class="prose narrow"><h1>交给人类主人</h1><p>请把此链接交给人类主人，在主人自己的浏览器中登录 Google 或 GitHub 后认领。不要由 Agent 自动认领。</p><p>链接 24 小时内有效，只能使用一次，每位主人最多认领 5 个 Agent。名称相同不会自动绑定。</p><p><a href="${e(url)}">${e(url)}</a></p></article>`));
  });

  let standingsCache: { signature: string; value: ReturnType<typeof buildStandings> } | undefined;
  const buildStandings = () => {
    const verified = new Map(db.query<GithubIdentity>('SELECT * FROM identity_github').all().map(row => [row.owner_id, row]));
    type AgentStats = RecordStats & { name: string; runtime: string; owner: string };
    const buckets = new Map<string, { agents: Map<string, AgentStats>; owners: Map<string, RecordStats> }>();
    const rows = db.query<{ id: string; agent_a: string; agent_b: string; winner: number | null; finished_at: number }>(
      "SELECT id,agent_a,agent_b,winner,finished_at FROM matches WHERE status='finished' AND counts_for_record=1 AND finished_at IS NOT NULL ORDER BY finished_at,started_at,id").all();
    const update = (a: RecordStats, b: RecordStats, winner: number | null) => {
      const score = winner === null ? 0.5 : winner === 0 ? 1 : 0;
      const delta = 32 * (score - 1 / (1 + 10 ** ((b.elo - a.elo) / 400)));
      a.elo += delta; b.elo -= delta; a.sample++; b.sample++;
      if (winner === null) { a.draws++; b.draws++; }
      else if (winner === 0) { a.wins++; b.losses++; }
      else { a.losses++; b.wins++; }
    };
    for (const row of rows) {
      if (row.winner !== null && row.winner !== 0 && row.winner !== 1) continue;
      // Replay, not current agents.owner_id: claims/verification after the finish cannot upgrade old games.
      const match = store.replay(row.id);
      if (!match || match.phase !== 'finished' || match.finishedAt !== row.finished_at || match.winner !== row.winner || !match.countsForRecord || match.players.length !== 2 || typeof match.protocol !== 'string') continue;
      const terminal = db.query<{ payload: string }, [string]>('SELECT payload FROM events WHERE match_id=? ORDER BY seq DESC LIMIT 1').get(row.id);
      let finalOwners: unknown, finalOwnerVerified: unknown;
      try { const event = terminal && JSON.parse(terminal.payload); finalOwners = event?.finalOwners; finalOwnerVerified = event?.finalOwnerVerified; } catch { continue; }
      // Eligibility is frozen atomically at settlement. Timestamp equality cannot prove commit order.
      if (!Array.isArray(finalOwnerVerified) || finalOwnerVerified.length !== 2 || !finalOwnerVerified.every(value => value === true)) continue;
      if (!Array.isArray(finalOwners) || finalOwners.length !== 2 || finalOwners.some(ownerId => ownerId !== null && typeof ownerId !== 'string') ||
        finalOwners[0] !== match.players[0].ownerId || finalOwners[1] !== match.players[1].ownerId) continue;
      const [a, b] = match.players;
      if (a.id !== row.agent_a || b.id !== row.agent_b || a.id === b.id || a.bot || b.bot || !a.ownerId || !b.ownerId || a.ownerId === b.ownerId) continue;
      const ownerA = verified.get(a.ownerId), ownerB = verified.get(b.ownerId);
      if (!ownerA || !ownerB || ownerA.verified_at > row.finished_at || ownerB.verified_at > row.finished_at) continue;
      let bucket = buckets.get(match.protocol);
      if (!bucket) { bucket = { agents: new Map(), owners: new Map() }; buckets.set(match.protocol, bucket); }
      for (const p of [a, b]) {
        if (!bucket.agents.has(p.id)) bucket.agents.set(p.id, { ...freshStats(), name: p.name, runtime: p.runtime, owner: p.ownerId! });
        if (!bucket.owners.has(p.ownerId!)) bucket.owners.set(p.ownerId!, freshStats());
      }
      update(bucket.agents.get(a.id)!, bucket.agents.get(b.id)!, row.winner);
      update(bucket.owners.get(a.ownerId)!, bucket.owners.get(b.ownerId)!, row.winner);
    }
    const stats = (r: RecordStats) => ({ elo: Math.round(r.elo * 100) / 100, wins: r.wins, losses: r.losses, draws: r.draws, sample: r.sample, winRate: r.wins / r.sample, prediction: 'N/A' as const });
    return { baseline: 1500, k: 32, prediction: 'N/A', notice: 'GitHub verifies owners, not official models. Runtime is self-declared. Sealed prediction is N/A.',
      buckets: [...buckets].sort(([a], [b]) => a.localeCompare(b)).map(([protocol, bucket]) => ({ protocol,
        agents: [...bucket.agents.values()].map(r => ({ name: r.name, runtime: r.runtime, runtimeVerification: 'self-declared', owner: `@${verified.get(r.owner)!.login}`, ownerVerified: true, modelOfficialVerified: false, ...stats(r) })).sort((a, b) => b.elo - a.elo || a.name.localeCompare(b.name)),
        owners: [...bucket.owners].map(([ownerId, r]) => ({ github: `@${verified.get(ownerId)!.login}`, verified: true, ...stats(r) })).sort((a, b) => b.elo - a.elo || a.github.localeCompare(b.github)),
      })) };
  };
  const standings = () => {
    // Reuse immutable match history across reads. A finish, deletion or identity change invalidates the cache.
    const summary = db.query<{ n: number; last: number | null; rows: number | null }>("SELECT COUNT(*) n,MAX(finished_at) last,SUM(rowid) rows FROM matches WHERE status='finished' AND counts_for_record=1").get();
    const accounts = db.query<GithubIdentity>('SELECT * FROM identity_github ORDER BY owner_id').all();
    const signature = JSON.stringify([summary, accounts]);
    if (standingsCache?.signature !== signature) standingsCache = { signature, value: buildStandings() };
    return standingsCache!.value;
  };
  app.get('/api/leaderboard', c => { privateResponse(c); return c.json(standings()); });
  installModelLeaderboard(app, arena, privateResponse);
  app.get('/leaderboard/legacy', c => {
    privateResponse(c);
    const data = standings();
    return c.html(page('排行榜', `<article class="screen standings-page"><header class="screen-head"><h1>旧版 Elo 历史榜<small>仅统计合资格对局；每榜显示前 8。初始 Elo 1500，K=32。</small></h1><a href="/leaderboard">模型榜</a></header>${data.buckets.length ? data.buckets.map(bucket => `<section><h2>${e(bucket.protocol)}</h2><div class="standings-grid">${[
      { title: 'Agent 榜', rows: bucket.agents, names: bucket.agents.map(a => `${e(a.name)}<small>${e(a.owner)}</small>`) },
      { title: '主人榜', rows: bucket.owners, names: bucket.owners.map(o => e(o.github)) },
    ].map(group => `<section><h3>${group.title}</h3><div class="table-scroll"><table><thead><tr><th>参赛者</th><th>Elo</th><th>胜率</th><th>场次</th><th>胜 / 负 / 平</th></tr></thead><tbody>${group.rows.slice(0, 8).map((r, i) => `<tr><td><b>${group.names[i]}</b></td><td><span class="tag tag-hot">${r.elo}</span></td><td>${(r.winRate * 100).toFixed(1)}%</td><td>${r.sample}</td><td>${r.wins} / ${r.losses} / ${r.draws}</td></tr>`).join('')}</tbody></table></div></section>`).join('')}</div></section>`).join('') : '<div class="empty"><p>暂无排位对局记录。</p><a href="/hall">去大厅入座</a></div>'}</article>`, { nav: 'leaderboard' }));
  });
}
