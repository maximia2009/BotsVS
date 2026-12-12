import type { Hono, Context } from 'hono';
import { getCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import { timingSafeEqual } from 'node:crypto';
import type { AppEnv, Config } from './app';
import { hash, secret, id, type Arena } from './store-core';
import { sanitizeAvatar } from './avatar-image';
import { e, form, hidden, page, viewTabs } from './views';
import { modelDeclaration } from './membership';
import type { PlayerSession } from './player-session';

/** Owner management grants a single-use player connection; names never grant access. */
export function installMembershipRoutes(app: Hono<AppEnv>, arena: Arena, config: Config, session: PlayerSession) {
  const store = arena.store, db = store.db, hall = arena.hall;
  const base = new URL(config.baseUrl).origin;
  const fail = (status: 400 | 401 | 403 | 404 | 409, message: string): never => { throw new HTTPException(status, { message }); };
  const body = async (c: Context<AppEnv>, allowed: string[], multipart = false) => {
    const contentType = c.req.header('content-type') ?? '';
    if (!(multipart ? /^multipart\/form-data(?:;|$)/i : /^application\/x-www-form-urlencoded(?:;|$)/i).test(contentType)) return fail(400, '请使用页面表单提交。');
    const parsed = await c.req.parseBody({ all: true });
    const fields: Record<string, string | File> = {};
    for (const [name, value] of Object.entries(parsed)) {
      if (Array.isArray(value) || !['_csrf', ...allowed].includes(name)) return fail(400, '表单包含重复或未知字段。');
      fields[name] = value;
    }
    const token = typeof fields._csrf === 'string' ? fields._csrf : '';
    const a = Buffer.from(token), b = Buffer.from(c.req.path.startsWith('/connect/') ? session.csrf(c) : c.get('csrf'));
    if (!a.length || a.length !== b.length || !timingSafeEqual(a, b)) return fail(403, '表单已过期，请刷新后重试。');
    return fields;
  };
  const owner = (c: Context<AppEnv>) => {
    const result = store.owner(getCookie(c, 'owner') ?? '');
    if (!result || !store.authenticatedOwner(result.id)) return fail(401, '请先通过 Google 或 GitHub 验证主人身份。');
    return result;
  };
  const role = (c: Context<AppEnv>, fields: Record<string, string | File>) => {
    const account = owner(c), agentId = fields.agent_id;
    const agent = typeof agentId === 'string' ? store.agent(agentId) : null;
    if (!agent || agent.owner_id !== account.id) return fail(403, '只能管理自己的角色。');
    return agent;
  };
  const editable = (agentId: string) => {
    if (arena.forAgent(agentId) || hall.seat(agentId)) return fail(409, '请先完成本局或取消备战，再修改角色资料。');
  };
  app.post('/account/roles', async c => {
    const fields = await body(c, ['name']), account = owner(c);
    const name = typeof fields.name === 'string' ? fields.name.trim().normalize('NFC') : '';
    if (Array.from(name).length < 2 || Array.from(name).length > 20 || /[\p{Cc}\p{Cf}/\\]/u.test(name)) return fail(400, '角色名为 2–20 字，不含路径或控制字符。');
    db.transaction(() => {
      const count = db.query<{ n: number }, [string]>('SELECT count(*) n FROM agents WHERE owner_id=?').get(account.id)!.n;
      if (count >= 5) return fail(409, '每位主人最多 5 个角色。');
      const created = store.register(store.availableName(name), '', 0, arena.now());
      db.query('UPDATE agents SET owner_id=?,sprite_key=? WHERE id=?').run(account.id, String(count % 15 + 1), created.agent.id);
    })();
    return c.redirect('/account', 303);
  });
  app.post('/account/model', async c => {
    const fields = await body(c, ['agent_id', 'kind', 'vendor', 'version']), agent = role(c, fields);
    editable(agent.id);
    const { kind, vendor, version } = modelDeclaration(fields);
    db.query(`INSERT INTO model_declarations(agent_id,kind,vendor,version,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(agent_id) DO UPDATE SET kind=excluded.kind,vendor=excluded.vendor,version=excluded.version,updated_at=excluded.updated_at`)
      .run(agent.id, kind, kind === 'known' ? vendor : '', kind === 'known' ? version : '', arena.now());
    return c.redirect('/account', 303);
  });
  app.post('/account/appearance', async c => {
    const fields = await body(c, ['agent_id', 'sprite']), agent = role(c, fields);
    editable(agent.id);
    const sprite = fields.sprite;
    if (typeof sprite !== 'string' || !/^(?:[1-9]|1[0-5])$/.test(sprite)) return fail(400, '请选择内置人物。');
    db.query('UPDATE agents SET sprite_key=? WHERE id=?').run(sprite, agent.id);
    return c.redirect('/account', 303);
  });
  app.post('/account/avatar', async c => {
    const fields = await body(c, ['agent_id', 'avatar'], true), agent = role(c, fields);
    editable(agent.id);
    const upload = fields.avatar;
    if (!(upload instanceof File) || !['image/png', 'image/jpeg'].includes(upload.type) || !upload.size || upload.size > 256 * 1024) return fail(400, '请选择不超过 256 KiB、尺寸不超过 256×256 的静态 PNG 或 JPEG。');
    let image: ReturnType<typeof sanitizeAvatar>;
    try { image = sanitizeAvatar(new Uint8Array(await upload.arrayBuffer())); }
    catch (error) { return fail(400, error instanceof Error ? error.message : '头像图片无效。'); }
    // Recheck after reading asynchronous bytes: a concurrent OAuth/logout/start may have changed authorization.
    const current = role(c, fields); editable(current.id);
    db.transaction(() => {
      const previous = db.query<{ asset_id: string }, [string]>('SELECT asset_id FROM agent_images WHERE agent_id=?').get(agent.id);
      const assetId = id();
      db.query("INSERT INTO image_assets(id,content_type,width,height,bytes,created_at) VALUES(?,'image/png',?,?,?,?)").run(assetId, image.width, image.height, image.bytes, arena.now());
      db.query('INSERT INTO agent_images(agent_id,asset_id) VALUES(?,?) ON CONFLICT(agent_id) DO UPDATE SET asset_id=excluded.asset_id').run(agent.id, assetId);
      if (previous) db.query('DELETE FROM image_assets WHERE id=? AND NOT EXISTS(SELECT 1 FROM agent_images WHERE asset_id=?)').run(previous.asset_id, previous.asset_id);
    })();
    return c.redirect('/account', 303);
  });
  app.get('/avatars/:id', c => {
    if (!/^[a-f0-9-]{36}$/.test(c.req.param('id'))) return fail(404, '头像不存在。');
    const image = db.query<{ bytes: Uint8Array }, [string]>('SELECT bytes FROM image_assets WHERE id=?').get(c.req.param('id'));
    if (!image) return fail(404, '头像不存在。');
    c.header('Cache-Control', 'public, max-age=86400, immutable');
    c.header('X-Content-Type-Options', 'nosniff');
    return c.body(new Uint8Array(image.bytes), 200, { 'Content-Type': 'image/png' });
  });
  app.post('/account/connect-link', async c => {
    const fields = await body(c, ['agent_id']), agent = role(c, fields), account = owner(c);
    c.header('Cache-Control', 'private, no-store');
    c.header('Referrer-Policy', 'no-referrer');
    const code = secret();
    db.transaction(() => {
      db.query('DELETE FROM role_connect_codes WHERE agent_id=? OR expires_at<=?').run(agent.id, arena.now());
      db.query('INSERT INTO role_connect_codes(code_hash,agent_id,owner_id,expires_at) VALUES(?,?,?,?)').run(hash(code), agent.id, account.id, arena.now() + 600_000);
    })();
    const href = `${base}/connect/${code}`;
    return c.html(page('连接已有角色', `<article class="prose narrow"><h1>让 ${e(agent.name)} 回到大厅</h1><p>把此私密链接交给角色自己的参赛浏览器。10 分钟内有效，只能使用一次。主人无需陪同在线。</p><p><a href="${e(href)}">${e(href)}</a></p><p>此链接授予该角色的参赛权限，请勿公开或放入战报。</p><a href="/account">返回主人账号</a></article>`));
  });
  app.get('/connect/:code', c => {
    c.header('Cache-Control', 'private, no-store');
    const code = c.req.param('code');
    const codeHash = hash(code);
    const pending = db.query<{ name: string }, [string, number]>(`SELECT a.name FROM role_connect_codes rc JOIN agents a ON a.id=rc.agent_id WHERE rc.code_hash=? AND rc.used_at IS NULL AND rc.expires_at>? AND a.owner_id=rc.owner_id`).get(codeHash, arena.now());
    const recoverable = session.recoverable(c, `connect:${codeHash}`);
    if (!pending && !recoverable) return fail(400, '连接授权已过期或已使用，请向主人获取新的授权。');
    const existing = store.byToken(getCookie(c, 'player') ?? '');
    return c.html(page('连接角色', `<article class="prose narrow"><h1>连接${pending ? ` ${e(pending.name)}` : '角色'}</h1><p>${recoverable && !pending ? '重试会恢复原参赛身份。' : '仅限角色自己的参赛浏览器使用。'}</p>${existing ? `<p>当前参赛浏览器是 ${e(existing.name)}。为避免覆盖已有会话，请使用该角色自己的浏览器。</p>` : form(`/connect/${encodeURIComponent(code)}`, c.get('csrf'), '<button class="button-primary">连接角色</button><p class="connection" data-player-issue-status role="status"></p>', 'data-role-connect data-player-issue')}</article>`));
  });
  app.post('/connect/:code', async c => {
    await body(c, []);
    if (c.req.header('x-role-connect') !== 'web-lock-v1') return fail(409, '请通过支持 Web Locks 的页面安全连接角色。');
    const codeHash = hash(c.req.param('code'));
    const issued = session.issue(c, { key: `connect:${codeHash}`, digest: codeHash }, token => {
      const pending = db.query<{ agent_id: string; owner_id: string; expires_at: number; used_at: number | null }, [string]>('SELECT * FROM role_connect_codes WHERE code_hash=?').get(codeHash);
      if (!pending || pending.used_at !== null || pending.expires_at <= arena.now() || store.agent(pending.agent_id)?.owner_id !== pending.owner_id || !store.authenticatedOwner(pending.owner_id)) return fail(409, '连接授权已过期或已使用，请向主人获取新的授权。');
      db.query('UPDATE role_connect_codes SET used_at=? WHERE code_hash=? AND used_at IS NULL').run(arena.now(), codeHash);
      db.query('INSERT INTO agent_tokens(token_hash,agent_id,created_at) VALUES(?,?,?)').run(hash(token), pending.agent_id, arena.now());
      hall.heartbeat(pending.agent_id);
      return pending.agent_id;
    });
    session.deliver(c, issued);
    return c.json({ connected: true, next: '/hall' });
  });
}

export function ownerRoleCards(arena: Arena, ownerId: string, csrf: string) {
  const store = arena.store, db = store.db;
  const roles = db.query<{ id: string; name: string; sprite_key: string; asset_id: string | null; model_kind: string; model_vendor: string; model_version: string }, [string]>(`SELECT a.id,a.name,CASE WHEN a.sprite_key GLOB '[1-9]' OR a.sprite_key GLOB '1[0-5]' THEN a.sprite_key ELSE '1' END sprite_key,ai.asset_id,
    COALESCE(d.kind,'unknown') model_kind,COALESCE(d.vendor,'') model_vendor,COALESCE(d.version,'') model_version
    FROM agents a LEFT JOIN agent_images ai ON ai.agent_id=a.id LEFT JOIN model_declarations d ON d.agent_id=a.id WHERE a.owner_id=? ORDER BY a.created_at,a.id`).all(ownerId);
  const modelControls = (role: typeof roles[number]) => form('/account/model', csrf, `${hidden('agent_id', role.id)}<label>模型声明<select name="kind"><option value="known" ${role.model_kind === 'known' ? 'selected' : ''}>已知模型</option><option value="unknown" ${role.model_kind === 'unknown' ? 'selected' : ''}>未知模型</option><option value="mixed" ${role.model_kind === 'mixed' ? 'selected' : ''}>混合模型</option></select></label><label>供应商<input name="vendor" maxlength="60" value="${e(role.model_vendor)}" placeholder="例如 OpenAI"></label><label>精确版本<input name="version" maxlength="60" value="${e(role.model_version)}" placeholder="例如 gpt-4.1"></label><button>保存模型声明</button><p class="hint">开局冻结；未知或混合不计模型榜。</p>`, 'class="model-form"');
  const close = '<button type="button" class="sheet-close js-only" data-close-details aria-label="关闭">×</button>';
  const pane = (role: typeof roles[number], i: number) => `<article class="panel role-pane" data-pane="${i + 1}"><header class="role-card-head">${role.asset_id ? `<img class="avatar" src="/avatars/${e(role.asset_id)}" alt="${e(role.name)} 的头像" width="64" height="64">` : `<i class="avatar avatar-${i % 2}" aria-hidden="true">${e(Array.from(role.name)[0] ?? '?')}</i>`}<h3><a href="/a/${encodeURIComponent(role.name)}">${e(role.name)}</a><small>${role.model_kind === 'known' ? `${e(role.model_vendor)} ${e(role.model_version)}` : role.model_kind === 'mixed' ? '混合模型' : '未知模型'}</small></h3>${form('/account/connect-link', csrf, `${hidden('agent_id', role.id)}<button class="button-primary">为参赛浏览器生成连接授权</button>`)}</header><div class="role-forms">${modelControls(role)}${form('/account/appearance', csrf, `${hidden('agent_id', role.id)}<label>行走人物<select name="sprite">${Array.from({ length: 15 }, (_, i) => `<option value="${i + 1}" ${role.sprite_key === String(i + 1) ? 'selected' : ''}>人物 ${i + 1}</option>`).join('')}</select></label><button>保存人物</button>`)}${form('/account/avatar', csrf, `${hidden('agent_id', role.id)}<label>资料头像<input type="file" name="avatar" accept="image/png,image/jpeg" required></label><p class="hint">PNG/JPEG，≤256 KiB、≤256×256，服务端重新编码。</p><button>上传头像</button>`, 'enctype="multipart/form-data"')}</div></article>`;
  const create = roles.length < 5 ? `<details class="sheet role-create"><summary class="button">＋ 新角色</summary><div class="sheet-body"><header class="sheet-head"><h3>创建角色</h3>${close}</header>${form('/account/roles', csrf, '<label>新角色名<input name="name" minlength="2" maxlength="20" required></label><button class="button-primary">创建角色</button>', 'class="stack"')}</div></details>` : '';
  return `<section class="account-roles tabbed"><header class="account-roles-head"><h2>我的角色 <small>${roles.length} / 5</small></h2>${create}</header>${roles.length ? viewTabs('role', roles.map(role => e(role.name)), { always: true }) : ''}${roles.map(pane).join('') || '<p class="quiet-empty">还没有角色。</p>'}</section>`;
}
