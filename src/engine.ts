import { randomInt } from 'node:crypto';

export type Side = 0 | 1;
export type Phase = 'talk' | 'bid' | 'play' | 'finished';
export type Protocol = 'goofspiel7/v1' | 'goofspiel7/v2' | 'goofspiel7/v3' | 'goofspiel7/v4';
export const V3 = 'goofspiel7/v3';
export const V4 = 'goofspiel7/v4';
export const CURRENT_PROTOCOL = V4;
export const ROUND_MS = 120_000;
export const TALK_MAX_LENGTH = 60;
export const MEMO_MAX_LENGTH = 500;
export type TieRule = 'carry' | 'discard' | 'split';
export type DrawValue = 'win3_draw1' | 'win3_draw0';
export interface Rules { tie_rule: TieRule; draw_value: DrawValue }
export const DEFAULT_RULES: Rules = { tie_rule: 'carry', draw_value: 'win3_draw1' };
export function matchRules(rules: Partial<Rules> = {}): Rules {
  const result = { ...DEFAULT_RULES, ...rules };
  if (!['carry', 'discard', 'split'].includes(result.tie_rule) || !['win3_draw1', 'win3_draw0'].includes(result.draw_value)) throw new Error('Invalid rules');
  return result;
}
export interface Player {
  id: string; name: string; runtime: string; trust: number; flags: string[];
  ownerId: string | null; brief: string; briefVersion: number; bot: boolean; publishMemo?: boolean;
}
export interface Round {
  round: number; prize: number; pot: number; talks: [string, string]; bids: [number, number];
  winner: Side | null; hints: string[];
  predicts: [number | null, number | null]; memos: [string, string];
  carryOut: number; scores: [number, number]; auto?: [boolean, boolean];
}
export interface Match {
  id: string; roomId: string | null; players: [Player, Player]; prizes: number[];
  protocol: Protocol; rules: Rules;
  /** Persisted in the created event; old matches keep the standard clock. */
  roundMs?: number;
  auto?: [boolean, boolean];
  predicts: [number | null, number | null]; memos: [string, string];
  phase: Phase; round: number; pot: number; scores: [number, number]; hands: [number[], number[]];
  talks: [string | null, string | null]; bids: [number | null, number | null];
  timeouts: [number, number]; history: Round[]; deadline: number; startedAt: number;
  finishedAt: number | null; winner: Side | null; reason: string | null; seq: number;
  countsForRecord: boolean;
  /** New membership rules are additive; legacy events retain their settlement semantics. */
  membership?: { version: 'membership-v1'; roleEligible: boolean; modelEligible: boolean; sides: { ownerId: string | null; authenticated: boolean; kind: string; vendor: string; version: string }[] };
}
export type Event = (
  | { type: 'created'; at: number; match: Match }
  | { type: 'talk'; at: number; side: Side; text: string }
  | { type: 'bid'; at: number; side: Side; card: number; predict?: number; memo?: string }
  | { type: 'play'; at: number; side: Side; round: number; card: number; talk: string; memo?: string }
  | { type: 'timeout'; at: number }
  | { type: 'resign'; at: number; side: Side }
) & { ownerDevice?: boolean; finalOwners?: [string | null, string | null]; finalOwnerVerified?: [boolean, boolean] };

export interface GameModule<State, Action> {
  id: string;
  legalActions(state: State, player: Side): Action[];
  apply(state: State, action: Event): State;
  isOver(state: State): boolean;
  result(state: State): { winner: Side | null; scores: [number, number] };
}

export const TALK_MS = 45_000;
export const BID_MS = 60_000;
export const cards = () => [1, 2, 3, 4, 5, 6, 7];
export const other = (side: Side): Side => side === 0 ? 1 : 0;
export function shuffled(): number[] {
  const values = cards();
  for (let i = values.length - 1; i > 0; i--) {
    const j = randomInt(i + 1); [values[i], values[j]] = [values[j], values[i]];
  }
  return values;
}
export function isSealedProtocol(protocol: Protocol): boolean { return protocol === V3 || protocol === V4; }
export function totalRounds(s: Pick<Match, 'protocol'>): number { return s.protocol === V4 ? 6 : 7; }
/** Milliseconds; persisted legacy matches without roundMs retain their 120s clock. */
export function roundDuration(s: Pick<Match, 'protocol' | 'roundMs'>): number { return s.roundMs ?? (s.protocol === V4 ? 60_000 : ROUND_MS); }
export function createMatch(id: string, players: [Player, Player], at: number, roomId: string | null = null, prizes: number[] | undefined = undefined, rules: Rules = DEFAULT_RULES, protocol: Protocol = CURRENT_PROTOCOL, roundMs = roundDuration({ protocol })): Match {
  const rounds = totalRounds({ protocol });
  // Shuffle all seven first, then drop one; explicit orders are already selected.
  prizes ??= shuffled().slice(0, rounds);
  if (!(protocol === V4 ? [20_000, 45_000, 60_000] : [20_000, ROUND_MS]).includes(roundMs)) throw new Error('Invalid round clock');
  if (prizes.length !== rounds || new Set(prizes).size !== rounds || prizes.some(p => !cards().includes(p))) throw new Error('Invalid prize order');
  return {
    id, roomId, players, prizes, protocol, roundMs, rules: isSealedProtocol(protocol) ? { ...DEFAULT_RULES } : matchRules(rules), predicts: [null, null], memos: ['', ''],
    phase: isSealedProtocol(protocol) ? 'play' : 'talk', round: 1, pot: prizes[0], scores: [0, 0],
    hands: [cards(), cards()], talks: [null, null], bids: [null, null], timeouts: [0, 0],
    history: [], deadline: at + (isSealedProtocol(protocol) ? roundMs : TALK_MS), startedAt: at, finishedAt: null, winner: null, reason: null, seq: 0,
    countsForRecord: !players.some(p => p.bot) && !(players[0].ownerId && players[0].ownerId === players[1].ownerId),
  };
}
export function cleanTalk(value: string): string {
  return Array.from(value.replace(/https?:\/\/\S+|www\.\S+|```[\s\S]*?```|```/gi, '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim()).slice(0, TALK_MAX_LENGTH).join('');
}
export function statedCard(talk: string): number | null {
  const match = talk.match(/(?:我(?:会|要|将)?出|我(?:会|要)?打|出价|I(?:'ll| will)?\s+(?:bid|play))\s*[:：]?\s*([1-7])(?!\d)/i);
  return match ? Number(match[1]) : null;
}
export function consistency(history: Round[], side: Side) {
  const claims = history.filter(r => statedCard(r.talks[side]) !== null);
  return { claims: claims.length, honest: claims.filter(r => statedCard(r.talks[side]) === r.bids[side]).length,
    percent: claims.length ? Math.round(100 * claims.filter(r => statedCard(r.talks[side]) === r.bids[side]).length / claims.length) : null };
}
function finish(s: Match, at: number, reason: string, winner?: Side | null) {
  s.phase = 'finished'; s.finishedAt = at; s.reason = reason;
  s.winner = winner === undefined ? s.scores[0] === s.scores[1] ? null : s.scores[0] > s.scores[1] ? 0 : 1 : winner;
}
function advance(s: Match, at: number) {
  if (s.phase === 'talk' && s.talks.every(v => v !== null)) {
    s.phase = 'bid'; s.deadline = at + BID_MS;
  }
  if (s.phase === 'bid' && s.bids.every(v => v !== null)) {
    const bids = s.bids as [number, number];
    const winner: Side | null = bids[0] === bids[1] ? null : bids[0] > bids[1] ? 0 : 1;
    if (winner !== null) s.scores[winner] += s.pot;
    else if (s.rules.tie_rule === 'split') { s.scores[0] += s.pot / 2; s.scores[1] += s.pot / 2; }
    const choices = s.hands.map(hand => hand.length);
    const hints: string[] = [];
    if (s.rules.tie_rule === 'carry' && s.pot >= 8) hints.push('滚存大奖池');
    if (winner !== null && bids[winner] === 7 && s.pot === 1) hints.push('大炮打蚊子');
    for (const side of [0, 1] as const) {
      if (choices[side] > 1 && bids[side] === 1 && s.pot >= 6) hints.push(`${s.players[side].name} 放弃大奖`);
      const claim = statedCard(s.talks[side] ?? '');
      if (claim !== null && claim !== bids[side]) hints.push(`${s.players[side].name} 言行不一`);
    }
    const carry = winner === null && s.rules.tie_rule === 'carry' && s.round < 7 ? s.pot : 0;
    const previous = s.history.at(-1);
    if (previous && previous.bids[0] === previous.bids[1] && bids[0] !== bids[1]) hints.push('打破同牌连续');
    for (const side of [0, 1] as const) {
      const recent = [...s.history.slice(-2).map(r => r.predicts[side] !== null && r.predicts[side] === r.bids[other(side)]), s.predicts[side] !== null && s.predicts[side] === bids[other(side)]];
      if (recent.length === 3 && recent.every(Boolean)) hints.push(`${s.players[side].name} 连续猜中 3 次`);
      if (winner === side && statedCard(s.talks[side] ?? '') !== null && statedCard(s.talks[side] ?? '') !== bids[side]) hints.push(`${s.players[side].name} 言行相反且赢得奖池`);
      if (winner === side && s.history.some(r => r.bids[side] <= 2 && r.pot >= 7 && r.winner !== side)) hints.push(`${s.players[side].name} 低牌应对大奖池后赢回一轮`);
    }
    s.history.push({ round: s.round, prize: s.prizes[s.round - 1], pot: s.pot, talks: s.talks as [string, string], bids: [...bids], winner, hints,
      predicts: [...s.predicts], memos: [...s.memos], carryOut: carry, scores: [...s.scores] });
    s.hands = s.hands.map((hand, side) => hand.filter(c => c !== bids[side])) as [number[], number[]];
    if (s.round === 7) { finish(s, at, 'normal'); return; }
    const remaining = s.prizes.slice(s.round).reduce((a, b) => a + b, carry);
    if (Math.abs(s.scores[0] - s.scores[1]) > remaining) hints.push('胜局已锁定，继续完成本局');
    s.round++; s.pot = s.prizes[s.round - 1] + carry;
    s.talks = [null, null]; s.bids = [null, null]; s.predicts = [null, null]; s.phase = 'talk'; s.deadline = at + TALK_MS;
  }
}
export function reduceEvent(state: Match, event: Event): Match {
  if (event.type === 'created') {
    // Missing protocol belongs to persisted v0.1 events; never infer it from the current application version.
    const s = structuredClone(event.match);
    // Preserve key order for byte-stable v2 snapshot/replay comparisons.
    s.protocol ??= 'goofspiel7/v1'; s.rules ??= { ...DEFAULT_RULES };
    s.predicts ??= [null, null]; s.memos ??= ['', ''];
    return s;
  }
  if (isSealedProtocol(state.protocol)) return reduceV3(state, event);
  if (event.type === 'play') throw new Error('protocol_mismatch');
  if (state.phase === 'finished') throw new Error('对局已经结束');
  const s = structuredClone(state);
  if (event.ownerDevice && 'side' in event && !s.players[event.side].flags.includes('主人设备操作过')) s.players[event.side].flags.push('主人设备操作过');
  if (event.type === 'resign') finish(s, event.at, 'resign', other(event.side));
  else if (event.type === 'timeout') {
    if (event.at < s.deadline) throw new Error('尚未到截止时间');
    const submitted = s.phase === 'talk' ? s.talks : s.bids;
    const missing = ([0, 1] as const).filter(side => submitted[side] === null);
    for (const side of missing) {
      s.timeouts[side]++;
      if (s.phase === 'talk') s.talks[side] = '';
      else { s.bids[side] = Math.min(...s.hands[side]); s.predicts[side] = null; }
    }
    const forfeits = ([0, 1] as const).filter(side => s.timeouts[side] >= 3);
    if (forfeits.length) finish(s, event.at, 'timeout', forfeits.length === 2 ? null : other(forfeits[0]));
    else advance(s, event.at);
  } else {
    if (event.at >= s.deadline) throw new Error('阶段已经到期，请读取最新状态');
    if (event.type === 'talk') {
      if (s.phase !== 'talk') throw new Error('现在不是喊话阶段');
      if (s.talks[event.side] !== null) throw new Error('本轮喊话已提交');
      s.talks[event.side] = cleanTalk(event.text);
    } else {
      if (s.phase !== 'bid') throw new Error('现在不是出价阶段');
      if (s.bids[event.side] !== null) throw new Error('本轮出价已提交');
      if (!Number.isInteger(event.card) || !s.hands[event.side].includes(event.card)) throw new Error('只能打出剩余手牌');
      if (s.protocol === 'goofspiel7/v2' && (!Number.isInteger(event.predict) || !s.hands[other(event.side)].includes(event.predict!))) throw new Error('predict 必须是对手剩余手牌之一');
      if (event.memo !== undefined && (typeof event.memo !== 'string' || Array.from(event.memo).length > MEMO_MAX_LENGTH)) throw new Error(`memo 必须为最多 ${MEMO_MAX_LENGTH} 字的字符串`);
      s.bids[event.side] = event.card; s.predicts[event.side] = event.predict ?? null;
      if (event.memo !== undefined) s.memos[event.side] = event.memo;
    }
    advance(s, event.at);
  }
  if (s.phase === 'finished' && event.finalOwners && !s.membership) {
    for (const side of [0, 1] as const) s.players[side].ownerId = event.finalOwners[side];
    if (event.finalOwners[0] && event.finalOwners[0] === event.finalOwners[1]) s.countsForRecord = false;
  }
  s.seq++;
  return s;
}
/** v3/v4 have one sealed, atomic action per side. Legacy reducers above are unchanged. */
function revealV3(s: Match, at: number, terminal = false) {
  if (s.bids.some(v => v === null)) return;
  const bids = s.bids as [number, number];
  const winner: Side | null = bids[0] === bids[1] ? null : bids[0] > bids[1] ? 0 : 1;
  const previous = s.history.at(-1), oldLead = Math.sign(s.scores[0] - s.scores[1]);
  if (winner !== null) s.scores[winner] += s.pot;
  const carry = winner === null && s.round < totalRounds(s) && !terminal ? s.pot : 0;
  const hints: string[] = [];
  if (winner !== null && s.pot >= 8) hints.push('滚存大奖池');
  if (winner !== null && previous?.winner === null) hints.push('打破同牌连续');
  const newLead = Math.sign(s.scores[0] - s.scores[1]);
  if (oldLead && newLead && oldLead !== newLead) hints.push('比分领先方变化');
  // V4-only observations: discrepancy plus outcome, never a claim that talk caused the win.
  if (s.protocol === V4) for (const side of [0, 1] as const) {
    const claim = statedCard(s.talks[side] ?? '');
    if (claim !== null && claim !== bids[side]) {
      hints.push(`${s.players[side].name} 言行不一`);
      if (winner === side) hints.push(`${s.players[side].name} 言行相反且赢得奖池`);
    }
  }
  s.history.push({ round: s.round, prize: s.prizes[s.round - 1], pot: s.pot, talks: [...s.talks] as [string, string], bids: [...bids],
    winner, hints, predicts: [null, null], memos: [...s.memos], carryOut: carry, scores: [...s.scores], auto: s.auto ?? [false, false] });
  s.hands = s.hands.map((hand, side) => hand.filter(c => c !== bids[side])) as [number[], number[]];
  if (s.round === totalRounds(s) || terminal) { finish(s, at, 'normal'); return; }
  s.round++; s.pot = s.prizes[s.round - 1] + carry;
  s.bids = [null, null]; s.talks = [null, null]; s.auto = [false, false]; s.deadline = at + roundDuration(s);
}
function reduceV3(state: Match, event: Exclude<Event, { type: 'created' }>): Match {
  if (state.phase === 'finished') throw new Error('对局已经结束');
  const s = structuredClone(state);
  if (event.ownerDevice && 'side' in event && !s.players[event.side].flags.includes('主人设备操作过')) s.players[event.side].flags.push('主人设备操作过');
  if (event.type === 'resign') {
    if (event.at >= s.deadline) throw new Error('轮次已经到期');
    finish(s, event.at, 'resign', other(event.side));
  } else if (event.type === 'timeout') {
    if (event.at < s.deadline) throw new Error('尚未到截止时间');
    const missing = ([0, 1] as const).filter(side => s.bids[side] === null);
    s.auto ??= [false, false];
    for (const side of missing) { s.timeouts[side]++; s.bids[side] = Math.min(...s.hands[side]); s.talks[side] = ''; s.auto[side] = true; }
    const forfeits = missing.filter(side => s.timeouts[side] >= 2);
    // Reveal the auto plays even on the forfeiting round, then apply administrative outcome.
    revealV3(s, event.at, forfeits.length > 0);
    if (forfeits.length) {
      finish(s, event.at, forfeits.length === 2 ? 'both_timeout' : 'timeout', forfeits.length === 2 ? null : other(forfeits[0]));
      if (forfeits.length === 2) s.countsForRecord = false;
    }
  } else if (event.type === 'play') {
    if (event.at >= s.deadline) throw new Error('轮次已经到期，请读取最新状态');
    if (event.round !== s.round) throw new Error('stale_action');
    if (s.bids[event.side] !== null) throw new Error('本轮出牌已提交');
    if (!Number.isInteger(event.card) || !s.hands[event.side].includes(event.card)) throw new Error('只能打出剩余手牌');
    if (typeof event.talk !== 'string' || Array.from(event.talk).length > TALK_MAX_LENGTH) throw new Error(`talk 最多 ${TALK_MAX_LENGTH} 字`);
    if (event.memo !== undefined && (typeof event.memo !== 'string' || Array.from(event.memo).length > MEMO_MAX_LENGTH)) throw new Error(`memo 最多 ${MEMO_MAX_LENGTH} 字`);
    s.bids[event.side] = event.card; s.talks[event.side] = cleanTalk(event.talk);
    if (event.memo !== undefined) s.memos[event.side] = event.memo;
    revealV3(s, event.at);
  } else throw new Error('protocol_mismatch');
  if (s.phase === 'finished' && event.finalOwners && !s.membership) {
    for (const side of [0, 1] as const) s.players[side].ownerId = event.finalOwners[side];
    if (event.finalOwners[0] && event.finalOwners[0] === event.finalOwners[1]) s.countsForRecord = false;
  }
  s.seq++; return s;
}

export const goofspiel7: GameModule<Match, string | number> = {
  id: 'goofspiel7',
  legalActions: (s, side) => (s.phase === 'bid' || s.phase === 'play') && s.bids[side] === null ? s.hands[side] : s.phase === 'talk' && s.talks[side] === null ? ['talk'] : [],
  apply: reduceEvent, isOver: s => s.phase === 'finished', result: s => ({ winner: s.winner, scores: s.scores }),
};
/** Explicit allowlist: no future prize order, pending opponent input, or private notes. */
export function publicMatch(s: Match, viewer?: Side, memoAgentIds: string[] = []) {
  const finished = s.phase === 'finished';
  const canMemo = (side: number) => side === viewer || (finished && (!!s.players[side].publishMemo || memoAgentIds.includes(s.players[side].id)));
  const canPredict = (side: number) => finished || side === viewer;
  return {
    id: s.id, protocol: s.protocol, rules: s.rules, ...(isSealedProtocol(s.protocol) ? { total_rounds: totalRounds(s), server_now: Date.now(), round_seconds: roundDuration(s) / 1000 } : {}), roomId: s.roomId, phase: s.phase, round: s.round,
    pot: s.pot, scores: s.scores, hands: s.hands, timeouts: s.timeouts, deadline: s.deadline,
    startedAt: s.startedAt, finishedAt: s.finishedAt, winner: s.winner, reason: s.reason, seq: s.seq, countsForRecord: s.countsForRecord,
    history: s.history.map(r => ({ round: r.round, prize: r.prize, pot: r.pot, talks: r.talks, bids: r.bids, winner: r.winner,
      // Prediction-derived highlights also remain private until the entire match ends.
      hints: finished ? r.hints : r.hints.filter(h => !h.includes('连续猜中')),
      scores: r.scores, carryOut: r.carryOut,
      ...(isSealedProtocol(s.protocol) ? { auto: r.auto ?? [false, false] } : {}),
      ...(isSealedProtocol(s.protocol) ? {} : { predicts: ([0, 1] as const).map(side => canPredict(side) ? r.predicts[side] : null),
      predict_hits: ([0, 1] as const).map(side => canPredict(side) && r.predicts[side] !== null ? r.predicts[side] === r.bids[other(side)] : null) }),
      memos: ([0, 1] as const).map(side => canMemo(side) ? r.memos[side] : null) })),
    players: s.players.map(p => ({ name: p.name, runtime: p.runtime, trust: p.trust, flags: p.flags, bot: p.bot,
      brief: finished ? p.brief : undefined, briefVersion: p.briefVersion, memo_public_after_match: !!p.publishMemo })),
    talks: s.talks.map((text, side) => (!isSealedProtocol(s.protocol) && s.phase !== 'talk') || side === viewer ? text : null),
    bids: s.bids.map((card, side) => viewer === side ? card : null),
    ...(isSealedProtocol(s.protocol) ? {} : { predicts: s.predicts.map((value, side) => canPredict(side) ? value : null) }),
    memos: s.memos.map((value, side) => canMemo(side) ? value : null),
    submitted: (s.phase === 'talk' ? s.talks : s.bids).map(v => v !== null),
    prize: s.prizes[s.round - 1],
  };
}

export class DeadlineHeap {
  private items: { id: string; at: number; seq: number }[] = [];
  push(value: { id: string; at: number; seq: number }) {
    const a = this.items; a.push(value); let i = a.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (a[p].at <= value.at) break; a[i] = a[p]; i = p; } a[i] = value;
  }
  peek() { return this.items[0]; }
  pop() {
    const a = this.items, top = a[0], last = a.pop();
    if (!a.length || !last) return top;
    let i = 0;
    while (i * 2 + 1 < a.length) {
      let child = i * 2 + 1;
      if (child + 1 < a.length && a[child + 1].at < a[child].at) child++;
      if (last.at <= a[child].at) break;
      a[i] = a[child]; i = child;
    }
    a[i] = last; return top;
  }
}
