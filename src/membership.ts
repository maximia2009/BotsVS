import type { SqlDatabase } from './database';
import { reduceEvent, type Event, type Match } from './engine';

export type ModelPeriod = 'week' | 'month' | 'all';
export type ModelStanding = {
  rank: number | null;
  vendor: string;
  version: string;
  protocol: string;
  round_ms: number;
  wins: number;
  draws: number;
  losses: number;
  total: number;
  win_rate: number;
  median_play_ms: number | null;
  timeout_rate: number;
  qualified: boolean;
};

export function utcPeriodStart(period: ModelPeriod, now: number) {
  if (period === 'all') return 0;
  const date = new Date(now);
  if (period === 'month') return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  const mondayOffset = (date.getUTCDay() + 6) % 7;
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - mondayOffset);
}

export function buildModelStandings(db: SqlDatabase, protocol: string, roundMs: number, period: ModelPeriod, now: number): ModelStanding[] {
  return legacyModelSample(db, protocol, roundMs, period, now).rows;
}

// Legacy win-rate board counts forfeits, combines sources and does not cap owner pairs.
// Walk backwards using membership_board_recent; reverse to preserve first-seen spelling.
export function legacyModelSample(db: SqlDatabase, protocol: string, roundMs: number, period: ModelPeriod, now: number, matchLimit = 1000) {
  const rows = db.query<{ match_id: string; agent_id: string; result: string; model_vendor: string; model_version: string }>(
    `SELECT match_id,agent_id,result,model_vendor,model_version FROM membership_results
      WHERE model_eligible=1 AND protocol=? AND round_ms=? AND ended_at>=?
      ORDER BY ended_at DESC,match_id DESC,agent_id DESC LIMIT ?`).all(
    protocol, roundMs, utcPeriodStart(period, now), 2 * matchLimit + 1);
  const truncated = rows.length > 2 * matchLimit;
  if (truncated) rows.pop();
  rows.reverse();
  const grouped = new Map<string, { vendor: string; version: string; wins: number; draws: number; losses: number; times: number[]; timeouts: number; opportunities: number }>();
  const matchRows = new Map<string, { agent_id: string; result: string; model_vendor: string; model_version: string }[]>();
  for (const row of rows) {
    const key = `${row.model_vendor.toLowerCase()}\u0000${row.model_version.toLowerCase()}`;
    let aggregate = grouped.get(key);
    if (!aggregate) {
      aggregate = { vendor: row.model_vendor, version: row.model_version, wins: 0, draws: 0, losses: 0, times: [], timeouts: 0, opportunities: 0 };
      grouped.set(key, aggregate);
    }
    if (row.result === 'win') aggregate.wins++;
    else if (row.result === 'draw') aggregate.draws++;
    else aggregate.losses++;
    const matches = matchRows.get(row.match_id) ?? [];
    matches.push(row); matchRows.set(row.match_id, matches);
  }
  for (const [matchId, entrants] of matchRows) {
    // V4: one creation and at most two actions per round. Replay once per match,
    // never count partial telemetry when a log is incomplete or unreadable.
    const events = db.query<{ payload: string }, [string]>(
      'SELECT payload FROM events WHERE match_id=? ORDER BY seq LIMIT 16').all(matchId);
    const manual: { side: number; ms: number }[] = [];
    let match: Match | null = null, start = 0;
    try {
      for (const row of events) {
        const event = JSON.parse(row.payload) as Event;
        const beforeRound: number = match?.round ?? 1;
        if (event.type === 'play') manual.push({ side: event.side, ms: Math.max(0, event.at - start) });
        match = reduceEvent(match as Match, event);
        if (event.type === 'created') start = match.startedAt;
        else if (match.round > beforeRound) start = event.at;
      }
    } catch { continue; }
    if (!match || match.phase !== 'finished') continue;
    for (const entrant of entrants) {
      const aggregate = grouped.get(`${entrant.model_vendor.toLowerCase()}\u0000${entrant.model_version.toLowerCase()}`)!;
      const side = match.players.findIndex(player => player.id === entrant.agent_id);
      if (side < 0) continue;
      aggregate.times.push(...manual.filter(sample => sample.side === side).map(sample => sample.ms));
      aggregate.timeouts += match.timeouts[side as 0 | 1];
      aggregate.opportunities += manual.filter(sample => sample.side === side).length + match.timeouts[side as 0 | 1];
    }
  }
  const median = (values: number[]) => {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
  };
  const standings = [...grouped.values()].map(row => {
    const total = row.wins + row.draws + row.losses;
    return { rank: null as number | null, vendor: row.vendor, version: row.version, protocol, round_ms: roundMs,
      wins: row.wins, draws: row.draws, losses: row.losses, total, win_rate: total ? row.wins / total : 0,
      median_play_ms: median(row.times), timeout_rate: row.opportunities ? row.timeouts / row.opportunities : 0,
      qualified: total >= 5 };
  }).sort((a, b) => b.win_rate - a.win_rate || b.total - a.total || a.vendor.localeCompare(b.vendor) || a.version.localeCompare(b.version));
  let previous: ModelStanding | undefined, rank = 0;
  standings.forEach(row => {
    if (!row.qualified) return;
    rank++;
    if (previous && previous.wins * row.total === row.wins * previous.total && previous.total === row.total) row.rank = previous.rank;
    else row.rank = rank;
    previous = row;
  });
  return { rows: standings, truncated, matchLimit };
}

export function modelDeclaration(fields: Record<string, unknown>) {
  const kind = fields.kind ?? 'unknown';
  if (kind !== 'known' && kind !== 'mixed' && kind !== 'unknown') throw new Error('请选择有效的模型声明。');
  const clean = (value: unknown) => typeof value === 'string' ? value.trim().normalize('NFC') : '';
  const vendor = clean(fields.vendor), version = clean(fields.version);
  if (kind === 'known' && (!vendor || !version || Array.from(vendor).length > 60 || Array.from(version).length > 60 || /[\p{Cc}\p{Cf}/\\]/u.test(vendor + version)))
    throw new Error('已知模型需要有效的供应商和精确版本，最多各 60 字。');
  return { kind, vendor: kind === 'known' ? vendor : '', version: kind === 'known' ? version : '' };
}
