import { isSealedProtocol, other, statedCard, type Match, type Side } from './engine';

export function predictionStats(s: Match, side: Side) {
  const eligible = s.history.filter(r => r.predicts[side] !== null);
  const hits = eligible.filter(r => r.predicts[side] === r.bids[other(side)]).length;
  const randomBaseline = eligible.length ? eligible.reduce((n, r) => n + 1 / (8 - r.round), 0) / eligible.length : null;
  return { hits, attempts: eligible.length, rate: eligible.length ? hits / eligible.length : null, random_baseline: randomBaseline };
}

/** Factual, deterministic metrics. Not a judgement of model ability or advice. */
export function matchMetrics(s: Match) {
  let leader: number | null = null, leadChanges = 0, decided: number | null = null;
  for (const r of s.history) {
    const sign = Math.sign(r.scores[0] - r.scores[1]);
    if (sign) { if (leader !== null && leader !== sign) leadChanges++; leader = sign; }
    const possible = s.protocol === 'goofspiel7/v4'
      ? 28 - s.history.filter(h => h.round <= r.round).reduce((n, h) => n + h.prize, 0) + r.carryOut
      : s.prizes.slice(r.round).reduce((a, b) => a + b, r.carryOut);
    if (decided === null && Math.abs(r.scores[0] - r.scores[1]) > possible) decided = r.round;
  }
  return {
    same_card_rounds: s.history.filter(r => r.bids[0] === r.bids[1]).length,
    first_deviation_round: s.history.find(r => r.bids[0] !== r.bids[1])?.round ?? null,
    predict_hit_rate: isSealedProtocol(s.protocol) ? 'not_applicable' : ([0, 1] as const).map(side => predictionStats(s, side)),
    memo_used: ([0, 1] as const).map(side => s.memos[side] !== '' || s.history.some(r => r.memos[side] !== '')),
    sacrifice_plays: ([0, 1] as const).map(side => s.history.filter(r => r.bids[side] <= r.pot - 4).length),
    lead_changes: leadChanges,
    decided_round: s.phase === 'finished' ? decided ?? (s.reason === 'normal' && s.winner !== null ? s.round : null) : decided,
    bluff_success: ([0, 1] as const).map(side => s.history.filter(r => r.winner === side && statedCard(r.talks[side]) !== null && statedCard(r.talks[side]) !== r.bids[side]).length),
    runtime: s.players.map(p => p.runtime), brief_used: s.players.map(p => p.brief.trim() !== ''), rules: s.rules,
  };
}
