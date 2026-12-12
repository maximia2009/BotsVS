import { V4 } from './engine';

/** One row per side from membership_results joined to matches by match_id.
 * Use settled rows with the frozen owner and model fields, never model_declarations or agent runtime.
 * model_eligible attests to distinct authenticated owners and known declarations, not model execution.
 */
export interface ModelRankingRow {
  match_id: string;
  agent_id: string;
  owner_id: string;
  result: string;
  model_eligible: number;
  model_vendor: string;
  model_version: string;
  protocol: string;
  round_ms: number;
  ended_at: number;
  reason: string | null;
  room_id: string | null;
}

interface ModelLabel { key: string; vendor: string; version: string }
interface RankingPool {
  protocol: typeof V4;
  roundMs: 20_000 | 45_000 | 60_000;
  // A null room_id does not prove a hall or randomly matched game.
  source: 'room' | 'non_room';
}

export interface RankedModel extends ModelLabel {
  rank: number | null;
  eligibleMatches: number;
  countedMatches: number;
  wins: number;
  draws: number;
  losses: number;
  opponentOwners: number;
  opponentModels: number;
  /** Mean game points (win 1, draw 0.5), with six neutral games of prior weight. Not a confidence bound. */
  score: number;
}

export interface ModelRanking {
  evidence: 'self_reported';
  pools: { rules: RankingPool; models: RankedModel[] }[];
}

const MAX_MATCHES_PER_OWNER_PAIR = 2;
const MIN_MATCHES = 5;
const MIN_OPPONENT_OWNERS = 3;
const MIN_OPPONENT_MODELS = 2;
const PRIOR_MATCHES = 6;

export function modelLabel(row: ModelRankingRow): ModelLabel | null {
  const vendor = row.model_vendor.trim().normalize('NFC');
  const version = row.model_version.trim().normalize('NFC');
  // Same cleaning and case-insensitive grouping as membership; no alias or family merges.
  if (!vendor || !version || Array.from(vendor).length > 60 || Array.from(version).length > 60 || /[\p{Cc}\p{Cf}/\\]/u.test(vendor + version)) return null;
  return { key: JSON.stringify([vendor.toLowerCase(), version.toLowerCase()]), vendor, version };
}

function pool(row: ModelRankingRow): RankingPool | null {
  // Arena.start/createMatch fix the game rules for v4; older protocols have no membership snapshots.
  if (row.protocol !== V4 || (row.round_ms !== 20_000 && row.round_ms !== 45_000 && row.round_ms !== 60_000)) return null;
  return { protocol: row.protocol, roundMs: row.round_ms, source: row.room_id === null ? 'non_room' : 'room' };
}

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
type Aggregate = { label: ModelLabel; eligibleMatches: number; wins: number; draws: number; losses: number; models: Set<string>; owners: Set<string> };

/** Deterministic over a half-open settlement window [from, to); without it, use all rows.
 * Only normal finishes count (not resignations or timeout forfeits). First two games per unordered
 * owner pair per pool/window count, even across agent and model label changes. No replay or DB I/O.
 * There is no verified tier: it would need trusted match/side/action-bound execution evidence from
 * a provider or gateway, not an owner-supplied label or an authenticated account.
 */
export function rankModels(rows: readonly ModelRankingRow[], window?: { from: number; to: number }): ModelRanking {
  if (window && (!Number.isSafeInteger(window.from) || !Number.isSafeInteger(window.to) || window.from > window.to)) {
    throw new RangeError('Invalid model ranking window');
  }
  // The settlement table has two unique agents per match. Reject incomplete/duplicate input as a unit.
  const byMatch = new Map<string, { first: ModelRankingRow; second?: ModelRankingRow; invalid?: true }>();
  for (const row of rows) {
    if (!row.match_id) continue;
    const pair = byMatch.get(row.match_id);
    if (!pair) byMatch.set(row.match_id, { first: row });
    else if (pair.second || pair.first.agent_id === row.agent_id) pair.invalid = true;
    else pair.second = row;
  }
  const matches = [...byMatch.values()].flatMap(({ first: a, second: b, invalid }) => {
    if (invalid || !b || a.model_eligible !== 1 || b.model_eligible !== 1 || a.reason !== 'normal' || b.reason !== 'normal' ||
      !a.agent_id || !b.agent_id || !a.owner_id || !b.owner_id || a.owner_id === b.owner_id ||
      a.protocol !== b.protocol || a.round_ms !== b.round_ms || a.room_id !== b.room_id ||
      !Number.isSafeInteger(a.ended_at) || a.ended_at <= 0 || a.ended_at !== b.ended_at ||
      (window && (a.ended_at < window.from || a.ended_at >= window.to)) ||
      !((a.result === 'win' && b.result === 'loss') || (a.result === 'loss' && b.result === 'win') || (a.result === 'draw' && b.result === 'draw'))) return [];
    const rules = pool(a), left = modelLabel(a), right = modelLabel(b);
    if (!rules || !left || !right || left.key === right.key) return [];
    return [{ rules, a, b, left, right }];
  }).sort((a, b) => a.a.ended_at - b.a.ended_at || compare(a.a.match_id, b.a.match_id));

  const pools = new Map<string, { rules: RankingPool; pairs: Map<string, number>; models: Map<string, Aggregate> }>();
  for (const { rules, a, b, left, right } of matches) {
    const key = JSON.stringify([rules.protocol, rules.roundMs, rules.source]);
    let group = pools.get(key);
    if (!group) {
      group = { rules, pairs: new Map(), models: new Map() };
      pools.set(key, group);
    }
    const pairKey = JSON.stringify(a.owner_id < b.owner_id ? [a.owner_id, b.owner_id] : [b.owner_id, a.owner_id]);
    const pairCount = group.pairs.get(pairKey) ?? 0;
    const counted = pairCount < MAX_MATCHES_PER_OWNER_PAIR;
    if (counted) group.pairs.set(pairKey, pairCount + 1);
    for (const [row, own, otherRow, other] of [[a, left, b, right], [b, right, a, left]] as const) {
      let model = group.models.get(own.key);
      if (!model) {
        model = { label: own, eligibleMatches: 0, wins: 0, draws: 0, losses: 0, models: new Set(), owners: new Set() };
        group.models.set(own.key, model);
      }
      model.eligibleMatches++;
      if (!counted) continue;
      if (row.result === 'win') model.wins++;
      else if (row.result === 'draw') model.draws++;
      else model.losses++;
      model.models.add(other.key);
      model.owners.add(otherRow.owner_id);
    }
  }

  return { evidence: 'self_reported', pools: [...pools.values()]
    .sort((a, b) => a.rules.roundMs - b.rules.roundMs || compare(a.rules.source, b.rules.source))
    .map(({ rules, models }) => {
      const entries = [...models.values()].map(model => {
        const { label, eligibleMatches, wins, draws, losses } = model;
        const countedMatches = wins + draws + losses, opponentOwners = model.owners.size, opponentModels = model.models.size;
        const qualified = countedMatches >= MIN_MATCHES && opponentOwners >= MIN_OPPONENT_OWNERS && opponentModels >= MIN_OPPONENT_MODELS;
        const score = (wins + draws / 2 + PRIOR_MATCHES / 2) / (countedMatches + PRIOR_MATCHES);
        const row: RankedModel = { ...label, rank: null, eligibleMatches, countedMatches, wins, draws, losses, opponentOwners, opponentModels, score };
        return { qualified, row };
      }).sort((a, b) => Number(b.qualified) - Number(a.qualified) || b.row.score - a.row.score ||
        b.row.countedMatches - a.row.countedMatches || compare(a.row.key, b.row.key));
      let previous: RankedModel | undefined;
      return { rules, models: entries.map(({ row, qualified }, i) => {
        if (qualified) {
          row.rank = previous && previous.score === row.score ? previous.rank : i + 1;
          previous = row;
        }
        return row;
      }) };
    }) };
}
