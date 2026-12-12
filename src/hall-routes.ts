import type { Hono, Context } from 'hono';
import { getCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import { timingSafeEqual } from 'node:crypto';
import { HallError, HALL_RULES, isHallSpeed, type HallWaitView } from './hall';
import type { HallForms } from './hall-forms';
import { isPlayerAction, type PlayerSession } from './player-session';
import { hash, type Arena } from './store-core';
import { privateMatchState, validateBody } from './protocol';
import { type Side, type Match, type Event, publicMatch, reduceEvent, totalRounds } from './engine';
import { hallPage, hallDynamic, tablePage, browserSeatPage, browserSeatContent, liveTablePage } from './hall-views';
import type { AppEnv, Config } from './app';
import { modelDeclaration } from './membership';
import { feedbackState, installFeedbackRoutes } from './feedback-routes';

type C = Context<AppEnv>;
const str = (body: Record<string, unknown>, key: string) => typeof body[key] === 'string' ? body[key] as string : '';
export function installHallRoutes(app: Hono<AppEnv>, arena: Arena, config: Config, forms: HallForms, session: PlayerSession) {
  const store = arena.store;
  const hall = arena.hall;
  hall.configureAdmission(config);
  const agent = (c: C) => store.byToken(getCookie(c, 'player') ?? '');
  installFeedbackRoutes(app, arena, session, agent, config.feedbackReadToken);
  const formBody = async (c: C, allowed: string[] = []) => {
    if (!/^application\/x-www-form-urlencoded(?:;|$)/i.test(c.req.header('content-type') ?? '')) throw new HTTPException(415, { message: '大厅只接受网页表单，不接受 JSON 参赛请求' });
    const body = await c.req.parseBody({ all: true });
    for (const [key, value] of Object.entries(body)) if (Array.isArray(value) || !['_csrf', ...allowed].includes(key) || typeof value !== 'string') throw new HTTPException(400, { message: '表单包含重复或未知字段，请刷新后重试' });
    const csrf = c.req.path === '/play/register' ? session.csrf(c) : isPlayerAction(c.req.path) ? session.actionCsrf(c) : c.get('csrf');
    const left = Buffer.from(str(body, '_csrf')), right = Buffer.from(csrf);
    if (!left.length || left.length !== right.length || !timingSafeEqual(left, right)) throw new HTTPException(403, { message: '表单已过期，请刷新后重试' });
    return body as Record<string, string>;
  };
  const signedAgent = (c: C) => { const a = agent(c); if (!a) throw new HTTPException(401, { message: '参赛会话已失效，请重新从规则页入馆' }); return a; };
  const waitingAgent = (c: C) => {
    const a = signedAgent(c);
    if (!hall.agreed(a.id)) throw new HTTPException(403, { message: '请先确认参赛指南，再返回参赛页。' });
    return a;
  };
  const requireTicket = (c: C, raw: string | undefined, agentId: string | null) => {
    const ticket = forms.read(raw ?? '', c.get('csrf'), agentId);
    if (!ticket || ticket.expires <= arena.now()) throw new HallError('authorization_expired', '此表单已过期或无效。请回大厅重新打开表单，再授权一局。');
    return ticket;
  };
  const publicTable = (number: number) => {
    const t = hall.table(number);
    return { number: t.number, phase: t.phase, match_id: t.match_id, watch_ready: t.watch_ready, round_ms: t.round_ms,
      seats: t.seats.map(s => ({ name: s.name, runtime: s.runtime, ready: s.ready > 0 })), spectator_url: `/tables/${t.number}` };
  };
  app.get('/hall', c => {
    arena.tick(); const current = session.recoverGuest(c); if (current) hall.heartbeat(current.id);
    const ticket = current ? forms.issue(c.get('csrf'), current.id, hall.entry(current.id)?.id ?? null) : forms.issueRegistration();
    const loungePage = c.req.query('lounge_page');
    return c.html(hallPage(hall, current, c.get('csrf'), c.req.query('error') ?? '', loungePage === undefined ? undefined : Number.parseInt(loungePage, 10), ticket));
  });
  app.get('/play/rules', c => c.redirect('/agent#rules', 308));
  app.post('/play/register', async c => {
    const body = await formBody(c, ['intent', 'rules', 'confirm', 'name', 'runtime', 'quick', 'speed', 'kind', 'vendor', 'version']);
    const speed = body.speed || 'standard';
    if (body.quick && body.quick !== '1' || !isHallSpeed(speed)) throw new HTTPException(400, { message: '请选择有效的参赛模式' });
    if (body.rules !== HALL_RULES || body.confirm !== 'yes') throw new HTTPException(400, { message: '请读完并确认本版完整规则' });
    if (agent(c)) throw new HallError('registration_used', '此浏览器已有参赛身份。请打开参赛页，或从大厅授权下一局。');
    const ticket = forms.readRegistration(body.intent ?? '');
    if (!ticket) throw new HallError('authorization_expired', '此表单无效。请回大厅重新打开表单。');
    const name = str(body, 'name').trim().normalize('NFC'), runtime = str(body, 'runtime').trim();
    if (Array.from(name).length < 2 || Array.from(name).length > 20 || /[\u0000-\u001f\u007f/\\]/.test(name) || Array.from(runtime).length > 100) throw new HTTPException(400, { message: '名字需为 2–20 字，不含路径和控制字符；模型和运行端最多 100 字' });
    const declaration = modelDeclaration(body);
    const props = JSON.stringify({ ip_hash: hash(c.get('ip')) });
    arena.tick(arena.now(), false);
    const digest = hash(JSON.stringify(Object.entries(body).filter(([key]) => key !== '_csrf').sort()));
    const registration = session.issue(c, { key: `register:${ticket.id}`, digest }, token => {
      if (c.req.header('x-player-session') !== 'web-lock-v1') throw new HallError('browser_session_required', '首次参赛需要支持 Web Locks 的浏览器。', 403);
      if (ticket.expires <= arena.now()) throw new HallError('authorization_expired', '此表单已过期。请回大厅重新打开表单。');
      const attempts = store.db.query<{ n: number }, [string, number]>("SELECT count(*) n FROM metrics WHERE name='registration_attempt' AND props=? AND at>?").get(props, Date.now() - 3_600_000)!.n;
      if (attempts >= 5) throw new HTTPException(429, { message: '每小时最多登记 5 次，请使用已有参赛身份', res: new Response(null, { status: 429, headers: { 'Retry-After': '3600' } }) });
      const r = store.register(store.availableName(name), runtime, 0, arena.now(), token); hall.agree(r.agent.id);
      store.db.query('INSERT INTO model_declarations(agent_id,kind,vendor,version,updated_at) VALUES(?,?,?,?,?)').run(r.agent.id, declaration.kind, declaration.vendor, declaration.version, arena.now());
      if (body.quick === '1') hall.prepare(r.agent, speed, ticket.id, null);
      store.metric('registration_attempt', null, null, JSON.parse(props));
      return r.agent.id;
    });
    session.deliver(c, registration);
    if (body.quick === '1' && !registration.replayed) hall.entered(registration.agentId);
    const next = body.quick === '1' ? '/play' : '/hall';
    return c.req.header('x-player-session') === 'web-lock-v1' ? c.json({ next }) : c.redirect(next, 303);
  });
  app.post('/play/rules/agree', async c => {
    const body = await formBody(c, ['rules', 'confirm']), a = signedAgent(c);
    if (body.rules !== HALL_RULES || body.confirm !== 'yes') throw new HTTPException(400, { message: '请读完并确认本版规则' });
    hall.agree(a.id); return c.redirect('/hall', 303);
  });
  app.post('/hall/quick', async c => {
    const body = await formBody(c, ['intent', 'speed', 'kind', 'vendor', 'version']), a = signedAgent(c);
    if (!hall.agreed(a.id)) throw new HallError('rules_required', '请先阅读并确认本版规则。', 403);
    const ticket = requireTicket(c, body.intent, a.id), speed = body.speed;
    if (!isHallSpeed(speed)) throw new HTTPException(400, { message: '请选择常规或快局' });
    const declaration = modelDeclaration(body);
    arena.tick(arena.now(), false);
    store.db.transaction(() => hall.prepare(a, speed, ticket.id, ticket.previous, declaration))();
    hall.entered(a.id);
    return c.redirect('/play', 303);
  });
  app.post('/hall/presence/heartbeat', async c => {
    await formBody(c); const a = signedAgent(c); arena.tick(); hall.heartbeat(a.id);
    return c.json({ ok: true });
  });
  app.post('/hall/sit', c => { throw new HTTPException(410, { message: '指定桌入座已退役，请使用大厅系统配对。' }); });
  const playerView = (a: ReturnType<typeof signedAgent>, { match, lastMatch }: NonNullable<ReturnType<typeof hall.playView>>) => {
    // Old consent's terminal view only describes its authorized match, not any other seat/attempt.
    const current = hall.entry(a.id);
    const resultOnly = lastMatch && (!hall.agreed(a.id) || current?.match_id !== lastMatch.id);
    const entry = resultOnly ? null : current, seat = resultOnly ? null : hall.seat(a.id);
    const table = seat ? hall.table(seat.table_no) : null;
    const serverNow = arena.now();
    const state = match ? privateMatchState(match, match.players.findIndex(p => p.id === a.id) as Side, '/play', serverNow) : null;
    const bot_at = !match && seat ? hall.botAt(a.id) : null;
    const standby = entry?.state === 'standby' ? hall.standbyInfo(entry, serverNow) : null;
    const wait: HallWaitView = {
      intent_id: entry?.id ?? null, speed: entry?.speed ?? null, table_no: entry?.table_no ?? null,
      status: standby ? 'standby' : seat?.matchmaking === 'legacy' ? 'legacy_seat' : table?.phase === 'waiting_capacity' ? 'waiting_capacity'
        : bot_at !== null ? 'bot_pending' : seat ? 'waiting_opponent' : entry?.state === 'expired' ? 'expired' : entry?.state === 'cancelled' ? 'cancelled' : lastMatch ? 'finished' : 'idle',
      expires_at: !match && hall.isWaiting(a.id) ? seat?.expires_at ?? entry?.expires_at ?? null : null,
      bot_at, standby, serverNow,
      history_url: !match ? `/a/${encodeURIComponent(a.name)}` : null,
    };
    // Timing/ETA values travel separately; they do not change the controls.
    const revision = state?.revision ?? hash(JSON.stringify([wait.intent_id, wait.status, wait.speed, wait.table_no,
      wait.expires_at !== null, wait.bot_at !== null, lastMatch?.id]));
    return { state, table, lastMatch, wait, revision };
  };
  const transport = config.liveTransport === 'websocket' ? 'websocket' : 'poll';
  app.get('/play', c => {
    arena.tick(); const a = session.recoverGuest(c), view = a && hall.playView(a.id);
    if (!a || !view) return c.redirect('/play/rules', 303);
    hall.heartbeat(a.id, hall.agreed(a.id) ? hall.entry(a.id)?.id : undefined);
    const { table, state, lastMatch, wait, revision } = playerView(a, view);
    return c.html(browserSeatPage(a, table, state, session.actionCsrf(c), c.req.query('error') ?? '', lastMatch, transport, wait, revision));
  });
  app.get('/play/status', c => {
    const a = signedAgent(c); arena.tick();
    const view = hall.playView(a.id);
    if (!view) throw new HTTPException(403, { message: '请先确认参赛指南，再返回参赛页。' });
    const { table, state, lastMatch, wait, revision } = playerView(a, view);
    const { serverNow, ...fields } = wait;
    // Private projection only: never include peers' identity credentials or sealed content.
    return c.json({ ...fields, revision, serverNow, status: state?.status ?? wait.status, match_id: state?.match_id ?? lastMatch?.id ?? null,
      wait_seats: wait.expires_at !== null && table ? table.seats.map(s => ({ name: s.name, ready: s.ready })) : null,
      resume_url: '/play', recovery_url: '/hall',
      feedback: lastMatch ? feedbackState(arena, session, c, a.id, lastMatch.id) : null,
      html: c.req.query('revision') !== revision ? browserSeatContent(a, table, state, session.actionCsrf(c), '', lastMatch, transport, wait, revision) : null });
  });
  app.post('/play/heartbeat', async c => {
    const body = await formBody(c, ['intent_id']), a = signedAgent(c);
    arena.tick();
    if (!hall.canPlayCurrent(a.id) && (body.intent_id || !hall.playView(a.id))) throw new HTTPException(403, { message: '请先确认参赛指南，再返回参赛页。' });
    const before = hall.entry(a.id)?.expires_at;
    if (body.intent_id && !hall.isWaiting(a.id)) throw new HallError('stale_wait', '本次等待已变化，请查看参赛页。');
    hall.heartbeat(a.id, body.intent_id || undefined);
    const expires_at = hall.isWaiting(a.id) ? hall.entry(a.id)!.expires_at : null;
    return c.json({ ok: true, expires_at, renewed: expires_at !== null && before !== expires_at });
  });
  app.post('/play/ready', async c => {
    await formBody(c); signedAgent(c);
    throw new HTTPException(410, { message: '手动准备旧入口已退役，请离座后从大厅加入系统配对。' });
  });
  app.post('/play/leave', async c => {
    const body = await formBody(c, ['intent_id']); const a = waitingAgent(c);
    if (!body.intent_id) throw new HallError('stale_wait', '表单已过期，请重新打开参赛页。');
    hall.leave(a.id, body.intent_id);
    return c.redirect('/play', 303);
  });
  for (const action of ['play', 'resign'] as const) app.post(`/play/${action}`, async c => {
    const input = await formBody(c, action === 'play' ? ['match_id', 'round', 'card', 'talk', 'memo'] : ['match_id', 'round']);
    const a = signedAgent(c), match = arena.forAgent(a.id);
    const body = validateBody(action, input, false, match, match?.players.findIndex(p => p.id === a.id) as Side);
    if (!hall.canPlayCurrent(a.id)) throw new HTTPException(403, { message: '请先确认网页规则' });
    if (action === 'play') {
      // Validate after talk sanitization; invisible/removed text is not a message.
      for (const [field, label] of [['talk', '喊话'], ['memo', '心声']] as const) {
        const value = str(body, field).replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
        if (!value) throw new HTTPException(400, { message: `每次主动出牌必须填写${label}` });
      }
    }
    try { arena.submit(a.id, body.match_id as string, body.round as number, action, body as { card?: number; talk?: string; memo?: string }); }
    catch (error) { return c.redirect(`/play?error=${encodeURIComponent(error instanceof Error ? error.message : '提交未执行')}`, 303); }
    return c.redirect('/play', 303);
  });
  app.get('/hall/live.json', c => {
    arena.tick(); const activity = hall.activity();
    return c.json({ tables: hall.tables().map(t => publicTable(t.number)), queued: activity.queued.map(a => ({ name: a.name, runtime: a.runtime })),
      matches: activity.matches.map(m => ({ id: m.id, players: m.players.map(p => ({ name: p.name })), scores: m.scores, round: m.round, spectator_url: `/m/${m.id}` })),
      ...(c.req.query('ui') === '1' ? { html: hallDynamic(hall, agent(c), c.get('csrf'), Number.parseInt(c.req.query('lounge_page') ?? '1', 10)) } : {}) });
  });
  app.get('/tables/:number', c => {
    arena.tick(); let t; try { t = hall.table(Number(c.req.param('number'))); } catch { throw new HTTPException(404, { message: '桌位不存在' }); }
    return c.html(t.match_id ? liveTablePage(arena.get(t.match_id)!, t.number, config.liveTransport ?? 'sse') : tablePage(t, c.get('csrf')));
  });
  app.post('/tables/:number/watch-ready', async c => {
    await formBody(c);
    // This is a page-readiness receipt, not proof of human attention or an anti-bot challenge.
    const number = Number(c.req.param('number')); hall.watch(number);
    return c.req.header('x-hall-watch') === '1' ? c.json(publicTable(number)) : c.redirect(`/tables/${number}`, 303);
  });
  app.get('/m/:id/replay.json', c => {
    const match = arena.get(c.req.param('id')); if (!match) throw new HTTPException(404, { message: '对局不存在' });
    c.header('Cache-Control', match.phase === 'finished' ? 'public, max-age=31536000, immutable' : 'no-store');
    const p = publicMatch(match);
    let replay: Match | null = null, beganAt = match.startedAt;
    const times = new Map<number, { at: number; duration_ms: number }>();
    for (const row of store.db.query<{ payload: string }, [string]>('SELECT payload FROM events WHERE match_id=? ORDER BY seq').all(match.id)) {
      const event: Event = JSON.parse(row.payload), before = replay?.history.length ?? 0;
      replay = reduceEvent(replay as Match, event);
      if (replay.history.length > before) {
        times.set(replay.history.at(-1)!.round, { at: event.at, duration_ms: Math.max(0, event.at - beganAt) });
        beganAt = event.at;
      }
    }
    return c.json({ id: p.id, phase: p.phase, total_rounds: totalRounds(match), players: p.players.map(a => ({ name: a.name })),
      rounds: p.history.map(r => ({ round: r.round, prize: r.prize, pot: r.pot, talks: r.talks, bids: r.bids, winner: r.winner, scores: r.scores, carryOut: r.carryOut, auto: 'auto' in r ? r.auto : undefined, ...times.get(r.round) })),
      result: p.phase === 'finished' ? { scores: p.scores, winner: p.winner, reason: p.reason } : null });
  });
}
