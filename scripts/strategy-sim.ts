import { mkdirSync } from 'node:fs';
import { cards, createMatch, other, reduceEvent, V3, type Protocol, type Match, type Player, type Side, type TieRule } from '../src/engine';
import { matchMetrics } from '../src/analysis';

export const strategyNames = ['greedy', 'mirror', 'random', 'conserve', 'anti-greedy', 'history-learning'] as const;
export type StrategyName = typeof strategyNames[number];
type Observation = { hand: number[]; opp: number[]; prize: number; pot: number; history: { prize: number; pot: number; my: number; opp: number }[] };
type Decision = { card: number; predict: number };
export function seededRandom(seed: number) {
  let state = seed >>> 0;
  return () => { state = (state + 0x6d2b79f5) >>> 0; let x = Math.imul(state ^ state >>> 15, 1 | state); x ^= x + Math.imul(x ^ x >>> 7, 61 | x); return ((x ^ x >>> 14) >>> 0) / 4294967296; };
}
function policy(name: StrategyName, hand: number[], prize: number, pot: number, predict: number, rng: () => number): number {
  const min = Math.min(...hand), max = Math.max(...hand);
  if (name === 'greedy') return max;
  if (name === 'mirror') return hand.includes(prize) ? prize : [...hand].sort((a, b) => Math.abs(a - prize) - Math.abs(b - prize) || a - b)[0];
  if (name === 'random') return hand[Math.floor(rng() * hand.length)];
  if (name === 'conserve') return pot >= 4 ? max : min;
  return [...hand].sort((a, b) => a - b).find(card => card > predict) ?? min;
}
export function strategyDecision(name: StrategyName, o: Observation, rng: () => number): Decision {
  let predict = o.opp[Math.floor(rng() * o.opp.length)];
  if (name === 'anti-greedy') predict = Math.max(...o.opp);
  if (name === 'history-learning') {
    // Fit only observable fixed policies. No opponent identity, future prize order, hidden bid or memo.
    const models: StrategyName[] = ['greedy', 'mirror', 'conserve', 'anti-greedy'];
    const errors = models.map(model => {
      const oppHand = cards(), myHand = cards(); let misses = 0;
      for (const r of o.history) {
        const expected = policy(model, oppHand, r.prize, r.pot, Math.max(...myHand), () => 0);
        if (expected !== r.opp) misses++;
        oppHand.splice(oppHand.indexOf(r.opp), 1); myHand.splice(myHand.indexOf(r.my), 1);
      }
      return misses;
    });
    const best = models[errors.indexOf(Math.min(...errors))];
    predict = policy(best, o.opp, o.prize, o.pot, Math.max(...o.hand), () => 0);
  }
  return { card: policy(name, o.hand, o.prize, o.pot, predict, rng), predict };
}
function observe(s: Match, side: Side): Observation {
  return { hand: [...s.hands[side]], opp: [...s.hands[other(side)]], prize: s.prizes[s.round - 1], pot: s.pot,
    history: s.history.map(r => ({ prize: r.prize, pot: r.pot, my: r.bids[side], opp: r.bids[other(side)] })) };
}
const player = (name: string): Player => ({ id: name, name, runtime: 'offline strategy script (not LLM)', trust: 0, flags: [], ownerId: null, brief: '', briefVersion: 0, bot: true });
export function simulateGame(a: StrategyName, b: StrategyName, rule: TieRule, seed: number, protocol: Protocol = V3) {
  const prizeRng = seededRandom(seed), rngs = [seededRandom(seed ^ 0xa53a), seededRandom(seed ^ 0xb74b)];
  const prizes = cards();
  for (let i = prizes.length - 1; i > 0; i--) { const j = Math.floor(prizeRng() * (i + 1)); [prizes[i], prizes[j]] = [prizes[j], prizes[i]]; }
  let s = createMatch('offline', [player(a), player(b)], 0, null, prizes, { tie_rule: rule, draw_value: 'win3_draw1' }, protocol);
  while (s.phase !== 'finished') {
    const decisions = ([0, 1] as const).map(side => strategyDecision(side === 0 ? a : b, observe(s, side), rngs[side]));
    if (protocol === V3) {
      for (const side of [0, 1] as const) s = reduceEvent(s, { type: 'play', side, round: s.round, card: decisions[side].card, talk: '', at: s.deadline - 1 });
      continue;
    }
    for (const side of [0, 1] as const) s = reduceEvent(s, { type: 'talk', side, text: '', at: s.deadline - 1 });
    for (const side of [0, 1] as const) s = reduceEvent(s, { type: 'bid', side, ...decisions[side], at: s.deadline - 1 });
  }
  return s;
}
type Cell = { games: number; wins: number; losses: number; draws: number; win_rate: number };
export function runStrategySim(gamesPerPair = 300, seed = 20261023, protocol: Protocol = V3) {
  if (!Number.isSafeInteger(gamesPerPair) || gamesPerPair < 1 || gamesPerPair > 10000 || !Number.isSafeInteger(seed)) throw new Error('Use 1–10000 games per ordered pair and an integer seed');
  const rules = (protocol === V3 ? ['carry'] as const : ['carry', 'discard', 'split'] as const).map(rule => {
    const matrix: Record<string, Record<string, Cell>> = {};
    const ties = Array(7).fill(0) as number[], greedyScores = new Map<string, number>();
    let games = 0, draws = 0, leadChanges = 0, leadChangeGames = 0, firstDeviationBy3 = 0, lateOrLeadChange = 0;
    for (let a = 0; a < strategyNames.length; a++) {
      const row: Record<string, Cell> = {}; matrix[strategyNames[a]] = row;
      for (let b = 0; b < strategyNames.length; b++) {
        const cell: Cell = { games: gamesPerPair, wins: 0, losses: 0, draws: 0, win_rate: 0 };
        for (let i = 0; i < gamesPerPair; i++) {
          const s = simulateGame(strategyNames[a], strategyNames[b], rule, seed + b * gamesPerPair + i, protocol);
          const metrics = matchMetrics(s); games++;
          if (s.winner === null) { draws++; cell.draws++; } else if (s.winner === 0) cell.wins++; else cell.losses++;
          for (const r of s.history) if (r.bids[0] === r.bids[1]) ties[r.round - 1]++;
          leadChanges += metrics.lead_changes;
          if (metrics.lead_changes) leadChangeGames++;
          if (metrics.first_deviation_round !== null && metrics.first_deviation_round <= 3) firstDeviationBy3++;
          if (metrics.lead_changes || metrics.decided_round !== null && metrics.decided_round > 5) lateOrLeadChange++;
          if (a === 0 && b === 0) { const score = s.scores.join(':'); greedyScores.set(score, (greedyScores.get(score) ?? 0) + 1); }
        }
        cell.win_rate = cell.wins / cell.games; row[strategyNames[b]] = cell;
      }
    }
    const fixed = ['greedy', 'mirror', 'conserve', 'anti-greedy'] as const;
    const uplift = fixed.map(opponent => ({ opponent, learner_win_rate: matrix['history-learning'][opponent].win_rate,
      baseline: 'anti-greedy (same response policy, frozen maximum-card predictor)', baseline_win_rate: matrix['anti-greedy'][opponent].win_rate,
      random_reference_win_rate: matrix.random[opponent].win_rate,
      uplift_percentage_points: 100 * (matrix['history-learning'][opponent].win_rate - matrix['anti-greedy'][opponent].win_rate) }));
    return { rule, games, round_tie_rates: ties.map(n => n / games), total_round_tie_rate: ties.reduce((a, b) => a + b, 0) / (games * 7),
      match_draw_rate: draws / games, greedy_vs_greedy: { ...matrix.greedy.greedy, score_distribution: Object.fromEntries(greedyScores) },
      history_learning_vs_fixed: { comparisons: uplift, mean_uplift_percentage_points: uplift.reduce((n, r) => n + r.uplift_percentage_points, 0) / uplift.length },
      lead_changes: { total: leadChanges, per_game: leadChanges / games, games_with_change_rate: leadChangeGames / games },
      first_deviation_by_round3_rate: firstDeviationBy3 / games, lead_change_or_decided_after_round5_rate: lateOrLeadChange / games, matrix };
  });
  return { kind: 'offline strategy-pool rule-selection experiment; NOT evidence of real Agent playability or model ability', protocol,
    seed, games_per_ordered_pair: gamesPerPair, strategies: strategyNames, strategy_definitions: {
      greedy: 'remaining maximum, descending', mirror: 'prize number (nearest remaining if unavailable; lower breaks ties)', random: 'uniform remaining card',
      conserve: 'minimum when pot < 4, otherwise maximum', 'anti-greedy': 'predict remaining opponent maximum; smallest winning card if available, otherwise minimum',
      'history-learning': 'fit greedy/mirror/conserve/anti-greedy to all observed moves; predict best-fit next move, then smallest winning card or minimum; no future information',
    }, methodology: 'All ordered pairs including self-play, equal games each. The same seeds/prize orders are reused across rules and, for a given opponent, across tested strategies. Learning uplift uses an ablation: anti-greedy has the same smallest-winning-card response but never updates its maximum-card prediction. Random is an additional reference only. The learner knows the candidate policy family, so this is a closed-pool rule probe, not a claim of generic learning or globally optimal play. Draw scoring changes friend-room league points only, not match scores, so win3_draw0/1 need no separate simulated games.',
    rules };
}
if (import.meta.main) {
  const count = Number(process.argv[2] ?? 300), seed = Number(process.argv[3] ?? 20261023);
  if (count * strategyNames.length ** 2 < 10000) throw new Error('At least 10,000 games per rule required (minimum 278 games per ordered pair)');
  const protocol = process.argv.find(a => a.startsWith('--protocol='))?.split('=')[1] ?? V3;
  if (protocol !== V3 && protocol !== 'goofspiel7/v2') throw new Error('Use goofspiel7/v2 or goofspiel7/v3');
  const output = process.argv.find(a => a.startsWith('--output='))?.slice('--output='.length) ?? 'artifacts/v03/strategy-sim.json';
  const report = runStrategySim(count, seed, protocol);
  mkdirSync('artifacts/v03', { recursive: true }); await Bun.write(output, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ artifact: output, ...report, rules: report.rules.map(({ matrix, ...summary }) => summary) }, null, 2));
}
