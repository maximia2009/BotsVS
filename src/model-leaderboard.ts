import type { Context, Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import type { AppEnv } from './app';
import type { Arena } from './store-core';
import { V4 } from './engine';
import { legacyModelSample, utcPeriodStart } from './membership';
import { modelLabel, rankModels, type ModelRankingRow } from './model-ranking';
import { modelLeaderboardPage } from './model-leaderboard-view';

const clocks = { standard: 60_000, blitz: 20_000, classic: 45_000 };
const matchLimit = 1000;
// Limit the index walk *before* looking up matches. The cap covers both sources,
// including forfeits. Keep both sides adjacent even on tied settlement times.
const sampleSql = `SELECT r.*, m.reason, m.room_id FROM (
  SELECT * FROM membership_results INDEXED BY membership_board_recent
  WHERE model_eligible=1 AND protocol=? AND round_ms=? AND ended_at BETWEEN ? AND ?
  ORDER BY ended_at DESC, match_id DESC, agent_id DESC LIMIT ?
) r CROSS JOIN matches m ON m.id=r.match_id WHERE m.status='finished'`;

function sample(arena: Arena, roundMs: number, from: number, now: number) {
  const rows = arena.store.db.query<ModelRankingRow>(sampleSql).all(V4, roundMs, from, now, 2 * matchLimit + 1);
  const truncated = rows.length > 2 * matchLimit;
  if (truncated) rows.pop(); // rankModels rejects any incomplete pair at the boundary.
  const ranking = rankModels(rows);
  // Only retain provenance for a private, per-request lookup. No owner or agent IDs in public JSON.
  const entries = new Map<string, Set<string>>();
  for (const row of rows) {
    if (row.reason !== 'normal') continue;
    const key = modelLabel(row)?.key;
    if (!key) continue;
    const id = JSON.stringify([row.room_id === null ? 'non_room' : 'room', row.owner_id, row.agent_id]);
    if (!entries.has(id)) entries.set(id, new Set());
    entries.get(id)!.add(key);
  }
  return { ranking, entries, truncated };
}

export type ModelBoard = ReturnType<ReturnType<typeof boards>['current']>['board'];
function boards(arena: Arena) {
  const db = arena.store.db;
  db.exec(`CREATE INDEX IF NOT EXISTS membership_board_recent ON membership_results(protocol,round_ms,ended_at,match_id,agent_id) WHERE model_eligible=1;
    CREATE INDEX IF NOT EXISTS membership_board_owner ON agents(owner_id);`);
  // Settlements are append-only. A rowid high-water probe also sees a second game
  // ending at the same millisecond. Bounded to three clocks × three UTC windows.
  let lastRow: number | undefined;
  function cached<T>(load: (f: ReturnType<typeof filters>) => T) {
    const cache = new Map<string, { at: number; value: T }>();
    return {
      clear: () => cache.clear(),
      get(f: ReturnType<typeof filters>) {
        const hit = cache.get(f.key);
        if (hit && hit.at >= f.from && hit.at <= f.now && f.now - hit.at < 60_000) return hit.value;
        const value = load(f);
        cache.set(f.key, { at: f.now, value });
        return value;
      },
    };
  }
  const cache = cached(({ roundMs, from, now }) => sample(arena, roundMs, from, now));
  const legacyCache = cached(({ roundMs, period, now }) => {
    const present = db.query('SELECT 1 FROM membership_results WHERE model_eligible=1 AND protocol=? AND round_ms=? LIMIT 1').get(V4, roundMs);
    return { protocols: present ? [V4] : [], ...legacyModelSample(db, V4, roundMs, period, now, matchLimit) };
  });
  function filters(c: Context<AppEnv>) {
    const period = c.req.query('period') ?? 'week', speed = c.req.query('speed') ?? 'standard';
    if (period !== 'week' && period !== 'month' && period !== 'all') throw new HTTPException(400, { message: '榜单周期无效。' });
    if (speed !== 'standard' && speed !== 'blitz' && speed !== 'classic') throw new HTTPException(400, { message: '时钟无效。' });
    const now = arena.now(), roundMs = clocks[speed], from = utcPeriodStart(period, now);
    const high = db.query<{ id: number }>('SELECT rowid AS id FROM membership_results ORDER BY rowid DESC LIMIT 1').get()?.id;
    if (lastRow !== high) { cache.clear(); legacyCache.clear(); lastRow = high; }
    return { period, speed, now, roundMs, from, key: `${period}:${speed}` } as const;
  }
  function legacy(c: Context<AppEnv>) {
    const f = filters(c);
    const { period, speed, roundMs } = f;
    if (speed === 'classic') throw new HTTPException(400, { message: '赛制无效。' });
    return { period, speed, roundMs, protocol: V4, ...legacyCache.get(f) };
  }
  function current(c: Context<AppEnv>) {
    const f = filters(c);
    const { period, speed, roundMs } = f;
    const source = c.req.query('source') ?? 'non_room';
    if (source !== 'room' && source !== 'non_room') throw new HTTPException(400, { message: '赛制无效。' });
    const data = cache.get(f);
    const rows = data.ranking.pools.find(p => p.rules.source === source)?.models ?? [];
    return { entries: data.entries, board: { period, speed, source, roundMs, protocol: V4, protocols: [V4],
      evidence: data.ranking.evidence, matchLimit, truncated: data.truncated, rows } };
  }
  return { current, legacy };
}

export function installModelLeaderboard(app: Hono<AppEnv>, arena: Arena, privateResponse: (c: Context<AppEnv>) => void) {
  const { current: read, legacy } = boards(arena);
  app.get('/api/model-leaderboard', c => { privateResponse(c); return c.json(legacy(c)); });
  app.get('/api/v2/model-leaderboard', c => { privateResponse(c); return c.json(read(c).board); });
  app.get('/leaderboard', c => {
    privateResponse(c);
    const { board, entries } = read(c);
    const token = getCookie(c, 'owner'), store = arena.store, owner = token && store.owner(token);
    const mine = new Map<string, string[]>();
    if (owner && store.authenticatedOwner(owner.id, arena.now())) {
      const roles = store.db.query<{ id: string; name: string }>('SELECT id,name FROM agents WHERE owner_id=? AND bot=0 LIMIT 5').all(owner.id);
      for (const role of roles) {
        for (const key of entries.get(JSON.stringify([board.source, owner.id, role.id])) ?? []) {
          if (!mine.has(key)) mine.set(key, []);
          mine.get(key)!.push(role.name);
        }
      }
    }
    const lang = c.req.query('lang');
    const en = lang === 'en' || (!lang && /^en\b/i.test(c.req.header('accept-language') ?? ''));
    return c.html(modelLeaderboardPage(board, mine, en, Number(c.req.query('page'))));
  });
}
