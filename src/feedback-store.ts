import type { SqlDatabase } from './database';

export const FEEDBACK_CATEGORIES = ['integration', 'bug', 'smoothness', 'gameplay', 'other'] as const;
export const FEEDBACK_MAX_CHARS = 500;
type Category = typeof FEEDBACK_CATEGORIES[number];
type Input = { category: Category; message: string };
type Issue = Input & { match_id: string; seat: 0 | 1; submitted_at: number };

export function parseFeedback(category: unknown, message: unknown): Input | null {
  const accepted = FEEDBACK_CATEGORIES.find(value => value === category);
  if (!accepted || typeof message !== 'string') return null;
  const text = message.trim();
  if (!text || text.includes('\0') || [...text].length > FEEDBACK_MAX_CHARS) return null;
  return { category: accepted, message: text };
}

// Authority is the committed settlement row and the authenticated, non-bot seat.
const eligible = `SELECT m.id AS match_id, CASE WHEN m.agent_a=a.id THEN 0 ELSE 1 END AS seat
  FROM matches m JOIN agents a ON a.id=? AND a.bot=0
  WHERE m.id=? AND m.status='finished' AND m.finished_at IS NOT NULL AND a.id IN (m.agent_a,m.agent_b)`;

export class FeedbackStore {
  constructor(private readonly db: SqlDatabase) {
    db.exec(`CREATE TABLE IF NOT EXISTS match_feedback (
      match_id TEXT NOT NULL REFERENCES matches(id), seat INTEGER NOT NULL CHECK(seat IN (0,1)),
      category TEXT NOT NULL CHECK(category IN ('${FEEDBACK_CATEGORIES.join("','")}')),
      message TEXT NOT NULL CHECK(length(message) BETWEEN 1 AND ${FEEDBACK_MAX_CHARS}), submitted_at INTEGER NOT NULL,
      PRIMARY KEY(match_id,seat)
    );
    CREATE INDEX IF NOT EXISTS match_feedback_latest ON match_feedback(submitted_at DESC,match_id,seat);`);
  }

  status(agentId: string, matchId: string) {
    return this.db.query<{ submitted_at: number | null }, [string, string]>(`SELECT f.submitted_at
      FROM (${eligible}) e LEFT JOIN match_feedback f USING(match_id,seat)`).get(agentId, matchId);
  }

  submit(agentId: string, matchId: string, input: Input, now: number) {
    // One SQL statement checks eligibility and claims the seat, even across connections.
    const inserted = this.db.query<{ submitted_at: number }, [string, string, Category, string, number]>(`
      WITH eligible AS (${eligible}) INSERT INTO match_feedback(match_id,seat,category,message,submitted_at)
      SELECT match_id,seat,?,?,? FROM eligible WHERE 1 ON CONFLICT(match_id,seat) DO NOTHING RETURNING submitted_at
    `).get(agentId, matchId, input.category, input.message, now);
    if (inserted) return { kind: 'created', ...inserted } as const;
    const existing = this.db.query<Input & { submitted_at: number }, [string, string]>(`
      SELECT f.category,f.message,f.submitted_at FROM (${eligible}) e JOIN match_feedback f USING(match_id,seat)
    `).get(agentId, matchId);
    if (!existing) return { kind: 'not_found' } as const;
    if (existing.category !== input.category || existing.message !== input.message) return { kind: 'conflict' } as const;
    return { kind: 'replayed', submitted_at: existing.submitted_at } as const;
  }

  list(matchId: string | undefined, limit: number, offset: number): Issue[] {
    const sql = 'SELECT match_id,seat,category,message,submitted_at FROM match_feedback';
    return matchId === undefined
      ? this.db.query<Issue, [number, number]>(`${sql} ORDER BY submitted_at DESC,match_id,seat LIMIT ? OFFSET ?`).all(limit, offset)
      : this.db.query<Issue, [string, number, number]>(`${sql} WHERE match_id=? ORDER BY seat LIMIT ? OFFSET ?`).all(matchId, limit, offset);
  }
}
