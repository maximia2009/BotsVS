import type { Context, Hono } from 'hono';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { AppEnv } from './app';
import { FEEDBACK_CATEGORIES, FEEDBACK_MAX_CHARS, parseFeedback } from './feedback-store';
import type { PlayerSession } from './player-session';
import type { AgentRow, Arena } from './store-core';

type C = Context<AppEnv>;
const error = (c: C, status: 400 | 401 | 403 | 404 | 409 | 415, code: string) => c.json({ ok: false, code }, status);
const digest = (value: string) => createHash('sha256').update(value).digest();

export function feedbackState(arena: Arena, session: PlayerSession, c: C, agentId: string, matchId: string) {
  const state = arena.store.feedback.status(agentId, matchId);
  return state && {
    match_id: matchId, status: state.submitted_at === null ? 'available' as const : 'submitted' as const,
    url: `/play/feedback/${encodeURIComponent(matchId)}`, csrf: session.actionCsrf(c),
    categories: FEEDBACK_CATEGORIES, max_message_chars: FEEDBACK_MAX_CHARS,
  };
}

export function installFeedbackRoutes(app: Hono<AppEnv>, arena: Arena, session: PlayerSession,
  agent: (c: C) => AgentRow | null, readToken?: string) {
  app.get('/play/feedback/:matchId', c => {
    const a = agent(c);
    if (!a) return error(c, 401, 'player_session_required');
    const state = feedbackState(arena, session, c, a.id, c.req.param('matchId'));
    return state ? c.json(state) : error(c, 404, 'feedback_unavailable');
  });
  app.post('/play/feedback/:matchId', async c => {
    const a = agent(c);
    if (!a) return error(c, 401, 'player_session_required');
    if (!/^application\/x-www-form-urlencoded(?:;|$)/i.test(c.req.header('content-type') ?? '')) return error(c, 415, 'form_required');
    const form = await c.req.parseBody({ all: true });
    if (typeof form._csrf !== 'string' || !session.matchesActionCsrf(c, form._csrf)) return error(c, 403, 'invalid_csrf');
    const input = parseFeedback(form.category, form.message);
    if (!input || Object.keys(form).some(key => !['_csrf', 'category', 'message'].includes(key))) return error(c, 400, 'invalid_feedback');
    const matchId = c.req.param('matchId');
    const result = arena.store.feedback.submit(a.id, matchId, input, arena.now());
    if (result.kind === 'not_found') return error(c, 404, 'feedback_unavailable');
    if (result.kind === 'conflict') return error(c, 409, 'feedback_already_submitted');
    return c.json({ ok: true, match_id: matchId, status: 'submitted', submitted_at: result.submitted_at }, result.kind === 'created' ? 201 : 200);
  });

  const expected = readToken ? digest(readToken) : null;
  app.get('/internal/feedback', c => {
    const token = c.req.header('Authorization')?.match(/^Bearer (\S+)$/i)?.[1];
    if (!expected || !token || !timingSafeEqual(digest(token), expected)) return error(c, 404, 'not_found');
    const matchId = c.req.query('match_id');
    const limit = Number(c.req.query('limit') ?? 20), offset = Number(c.req.query('offset') ?? 0);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) return error(c, 400, 'invalid_pagination');
    return c.json({ issues: arena.store.feedback.list(matchId, limit, offset) });
  });
}
