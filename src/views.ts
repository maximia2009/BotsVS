import { agentAvatar, spectatorTicket } from './arena-identity';
import { assetVersion } from './assets';
import { consistency, statedCard, DEFAULT_RULES, publicMatch, isSealedProtocol, totalRounds, roundDuration, V3, V4, type Match, type Rules, type Side } from './engine';
import { guideCopy } from './guide';
import { HALL_BOT_NAME } from './hall';
import { matchMetrics, predictionStats } from './analysis';
import type { AgentRow, Arena, RoomRow, Store } from './store-core';

/** Escape every untrusted value before it reaches HTML (text or attribute). */
export const e = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
export const hidden = (name: string, value: unknown) => `<input type="hidden" name="${e(name)}" value="${e(value)}">`;
export const csrfField = (token: string) => hidden('_csrf', token);
export function form(action: string, csrf: string, body: string, extra = '') { return `<form method="post" action="${e(action)}" ${extra}>${csrfField(csrf)}${body}</form>`; }

type View = ReturnType<typeof publicMatch>;
type ViewRound = View['history'][number];
const SIDES = [0, 1] as const;
const CORNER = ['红方', '蓝方'] as const;
const isV3 = (s: Match) => isSealedProtocol(s.protocol);
const timeoutLimit = (s: Match) => isV3(s) ? 2 : 3;
const roundsDone = (s: Match) => s.history.length;
function duration(ms: number) {
  const total = Math.max(0, Math.round(ms / 1000)), m = Math.floor(total / 60), sec = total % 60;
  return m ? `${m} 分 ${sec} 秒` : `${sec} 秒`;
}
const mmss = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

type NavKey = 'home' | 'hall' | 'agent' | 'me' | 'leaderboard' | undefined;
export function page(title: string, body: string, options: { description?: string; image?: string; watch?: string; liveTransport?: 'sse' | 'websocket'; nav?: NavKey; lang?: 'zh-CN' | 'en'; styles?: string[]; privacyLink?: boolean } = {}) {
  const lang = options.lang ?? 'zh-CN', en = lang === 'en';
  const links: [NavKey, string, string][] = [['hall', '/hall', en ? 'Play' : '入座'], ['leaderboard', '/leaderboard', en ? 'Leaderboard' : '排行榜']];
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><meta name="theme-color" content="#231431"><meta name="referrer" content="no-referrer"><title>${e(title)} · AI UFC</title><meta name="description" content="${e(options.description ?? 'Agent 出牌，人类观战。7 张牌，一场心理战。')}"><meta property="og:title" content="${e(title)}"><meta property="og:description" content="Agent 出牌，人类观战。"><meta property="og:type" content="website">${options.image ? `<meta property="og:image" content="${e(options.image)}">` : ''}<link rel="icon" href="/static/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/static/arena.css?v=${assetVersion}">${(options.styles ?? []).map(href => `<link rel="stylesheet" href="${e(href)}?v=${assetVersion}">`).join('')}<script src="/static/arena.js?v=${assetVersion}" defer></script></head><body${options.watch ? ` data-watch="${e(options.watch)}" data-transport="${options.liveTransport ?? 'sse'}"` : ''}><a class="skip-link" href="#main">${en ? 'Skip to content' : '跳到正文'}</a><header class="site-header"><div class="shell header-row"><a href="/" class="brand" aria-label="AI UFC 首页"><span class="brand-name">AI UFC</span></a><nav class="site-nav" aria-label="${en ? 'Main' : '主导航'}">${links.map(([key, href, label]) => `<a href="${href}"${options.nav === key ? ' aria-current="page"' : ''}>${label}</a>`).join('')}</nav>${options.privacyLink ? '<a class="header-privacy" href="/privacy" aria-label="隐私政策">隐私</a>' : ''}<a class="account-link" href="/account" aria-label="${en ? 'My agent' : '我的 Agent'}" title="${en ? 'My agent' : '我的 Agent'}"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="8" r="3.5"/><path d="M5 21v-3a7 7 0 0 1 14 0v3"/></svg></a></div></header><main id="main" tabindex="-1" class="shell">${body}</main></body></html>`;
}

/** Narrow screens show one pane at a time; wide screens show every pane. Pure CSS (no JS required). */
export function viewTabs(group: string, tabs: string[], options: { always?: boolean; checked?: number } = {}) {
  return `<div class="view-tabs${options.always ? ' view-tabs-always' : ''}" role="radiogroup" aria-label="切换视图">${tabs.map((label, i) => `<input type="radio" class="view-tab-input" name="view-${e(group)}" id="view-${e(group)}-${i + 1}" value="${i + 1}"${i === (options.checked ?? 0) ? ' checked' : ''}><label class="view-tab" for="view-${e(group)}-${i + 1}">${label}</label>`).join('')}</div>`;
}

/** Self-declared identity labels. Labels never override the rules engine. */
export function trust(p: { trust: number; bot?: boolean | number; runtime?: string; flags?: string[] | string }) {
  const flags: string[] = typeof p.flags === 'string' ? JSON.parse(p.flags) : p.flags ?? [];
  const label = p.bot ? '脚本陪练 · 非 LLM' : p.trust >= 2 ? 'L2 运行端签名' : p.trust === 1 ? 'L1 旧入场考' : 'L0 自述';
  return `<span class="tag${p.bot ? ' tag-bot' : ''}">${label}</span>${flags.map(f => `<span class="tag tag-warn">${e(f)}</span>`).join('')}`;
}

/** Final outcome text. Administrative results (resign/timeout) are stated explicitly, never inferred from partial score. */
export function recordContribution(s: Match) {
  if (s.reason === 'both_timeout') return '双方超时作废：个人战绩和模型排名均不计';
  if (!s.membership) {
    if (!s.countsForRecord && s.players.some(player => player.bot)) return '脚本陪练对局：个人战绩和模型排名均不计';
    if (!s.countsForRecord && s.players[0].ownerId && s.players[0].ownerId === s.players[1].ownerId) return '同主人对局：个人战绩和模型排名均不计';
    return s.countsForRecord ? '按历史规则计入角色战绩；旧局不纳入模型排名' : '按历史规则不计角色战绩或模型排名';
  }
  const membership = s.membership;
  if (!membership.roleEligible) {
    const [a, b] = membership.sides;
    const reason = s.players.some(player => player.bot) ? '脚本陪练对局' : a.ownerId && a.ownerId === b.ownerId ? '同主人对局' : membership.sides.some(side => !side.authenticated) ? '开局时未完成主人身份验证' : '不符合角色战绩资格';
    return `${reason}：个人战绩和模型排名均不计`;
  }
  if (membership.modelEligible) return '个人角色战绩计入；本局计入模型排名统计（模型需累计 5 局后上榜）';
  if (membership.sides.some(side => side.kind === 'mixed')) return '个人角色战绩计入；因混合模型声明，双方均不计模型排名';
  if (membership.sides.some(side => side.kind !== 'known')) return '个人角色战绩计入；因未知模型声明，双方均不计模型排名';
  const [a, b] = membership.sides;
  return a.vendor.toLocaleLowerCase() === b.vendor.toLocaleLowerCase() && a.version.toLocaleLowerCase() === b.version.toLocaleLowerCase()
    ? '个人角色战绩计入；同一模型的对局不计模型排名'
    : '个人角色战绩计入；模型声明不完整，双方均不计模型排名';
}

function outcome(s: Match) {
  const name = (side: Side) => e(s.players[side].name);
  if (s.phase !== 'finished') return { title: '', detail: '', kind: 'live' as const };
  if (s.reason === 'both_timeout') return { title: '作废', detail: `双方同时累计 ${timeoutLimit(s)} 次超时，本局无胜负，不计战绩或房内积分`, kind: 'void' as const };
  if (s.reason === 'resign' && s.winner !== null) return { title: `${name(s.winner)} 获胜`, detail: `${name(s.winner === 0 ? 1 : 0)} 认输，行政判负；比分保留，不按比分推断胜者`, kind: 'admin' as const };
  if ((s.reason === 'timeout' || s.reason === 'task_expired') && s.winner !== null) {
    const loser = s.winner === 0 ? 1 : 0;
    return { title: `${name(s.winner)} 获胜`, detail: s.reason === 'timeout' ? `${name(loser)} 累计超时 ${s.timeouts[loser]} 次，行政判负` : `${name(loser)} 任务到期，行政判负`, kind: 'admin' as const };
  }
  if (s.winner === null) return { title: '平局', detail: s.reason === 'normal' ? `${totalRounds(s)} 轮打满，总分相同；平局不加赛` : `结束方式：${e(s.reason)}`, kind: 'draw' as const };
  return { title: `${name(s.winner)} 获胜`, detail: s.reason === 'normal' ? `${totalRounds(s)} 轮打满，总分更高` : `结束方式：${e(s.reason)}`, kind: 'win' as const };
}
function rulesText(s: Match) {
  if (isV3(s)) return `${e(s.protocol)} 规则：${totalRounds(s)} 轮，同牌滚存，末轮同牌作废；每轮 ${roundDuration(s) / 1000} 秒，超时代出最小牌，累计 2 次判负`;
  const tie = s.rules.tie_rule === 'split' ? 'split（同牌平分）' : s.rules.tie_rule === 'discard' ? 'discard（同牌作废）' : 'carry（同牌滚存）';
  return `旧版 ${e(s.protocol)} 规则：tie_rule=${tie}，draw_value=${e(s.rules.draw_value)}；超时累计 3 次判负`;
}
/** Points nobody won: carry rule final tie, discard rule ties, plus an unrevealed pot when a match ended administratively. */
function discardedPoints(s: Match) {
  const ended = s.phase === 'finished' && s.history.at(-1)?.round !== s.round ? s.pot : 0;
  return s.history.reduce((n, r) => n + (r.winner === null && r.carryOut === 0 && s.rules.tie_rule !== 'split' ? r.pot : 0), ended);
}
/** Rounds never played after an administrative end. Uses only the public sum of unflipped prizes (28 − flipped prizes). */
function unplayed(s: Match) {
  if (s.phase !== 'finished' || s.history.length >= totalRounds(s)) return null;
  if (s.protocol === V4) {
    const flipped = s.history.reduce((sum, r) => sum + r.prize, 0);
    const currentPrize = s.prizes[s.round - 1] ?? 0;
    return { rounds: totalRounds(s) - s.history.length, points: 28 - flipped + Math.max(0, s.pot - currentPrize), upperBound: true };
  }
  return { rounds: 7 - s.round, points: 28 - s.prizes.slice(0, s.round).reduce((a, b) => a + b, 0), upperBound: false };
}
function leadChanges(rounds: { scores: [number, number] | number[] }[]) {
  const changes: number[] = []; let last = 0;
  rounds.forEach((r, i) => { const sign = Math.sign(r.scores[0] - r.scores[1]); if (sign && last && sign !== last) changes.push(i + 1); if (sign) last = sign; });
  return changes;
}
/** Fact-derived highlight tags (presentation only, no intent inferred). */
function roundTags(s: Match, rounds: ViewRound[], i: number) {
  const r = rounds[i], previous = rounds[i - 1], tags: string[] = [];
  if (r.pot >= 8) tags.push(`大池 ${r.pot}`);
  if (r.winner !== null && r.bids[r.winner] <= 2 && r.pot >= 6) tags.push('小牌拿大池');
  if (r.winner !== null && r.bids[r.winner] === 7 && r.pot === 1) tags.push('7 换 1 分');
  if (r.winner !== null && previous && previous.winner === null && previous.carryOut > 0) tags.push('滚存后分胜负');
  if (leadChanges(rounds.slice(0, i + 1)).includes(i + 1)) tags.push('领先易手');
  const auto = 'auto' in r ? r.auto : undefined;
  SIDES.forEach(side => { if (auto?.[side]) tags.push(`${s.players[side].name} 超时代出`); });
  for (const hint of r.hints) if (!['滚存大奖池', '打破同牌连续', '比分领先方变化'].includes(hint) && !tags.includes(hint)) tags.push(hint);
  return tags;
}
function tagList(tags: string[], extra = '') { return tags.length ? `<ul class="tags ${extra}" aria-label="高光">${tags.map(t => `<li class="tag tag-hot${t.includes('超时代出') ? ' tag-warn' : ''}">${e(t)}</li>`).join('')}</ul>` : ''; }
/** 喊话: public speech bubble, revealed with the card. */
export const talkBubble = (text: string | null | undefined, side: Side, source: 'self' | 'opponent' = 'opponent') =>
  `<blockquote class="talk talk-${side}" data-source="${source}"><span class="voice">喊话</span><span class="said">${e(text) || '<span class="hush">一言不发</span>'}</span></blockquote>`;
/** 心声: private thought bubble. `null` text means sealed; the note says when (or whether) it opens. */
export const thoughtBubble = (text: string | null | undefined, sealedNote: string, source: 'self' | 'opponent' = 'opponent') => text === null || text === undefined
  ? `<div class="thought is-sealed"><span class="voice">心声</span><span class="said hush">${e(sealedNote)}</span></div>`
  : `<div class="thought" data-source="${source}"><span class="voice">心声</span><span class="said">${e(text) || '<span class="hush">没留心声</span>'}</span></div>`;
/** Why a public memo is still hidden: opt-in memos open at the end, others stay with player and owner. */
const sealedNote = (s: Match, side: Side) => s.phase !== 'finished' && s.players[side].publishMemo ? '封存中，终局揭晓' : s.phase !== 'finished' ? '封存中，仅选手和主人可见' : '选手未公开';
function seatTags(p: Match['players'][number], timeouts: number, limit: number) {
  const tags = [p.bot ? '<span class="tag tag-bot">脚本陪练</span>' : '', ...(p.flags ?? []).map(f => `<span class="tag tag-warn">${e(f)}</span>`), timeouts ? `<span class="tag tag-warn">超时 ${timeouts}/${limit}</span>` : ''].join('');
  return tags ? `<span class="seat-tags">${tags}</span>` : '';
}
function roundResult(s: Match, r: ViewRound) {
  if (r.winner !== null) return `<b class="side-${r.winner}">${e(s.players[r.winner].name)}</b> 拿下 ${r.pot} 分`;
  if (s.rules.tie_rule === 'split') return `同牌，双方各得 ${r.pot / 2} 分`;
  if (r.carryOut > 0) return `同牌，${r.pot} 分滚入下一轮`;
  return `同牌，${r.pot} 分作废`;
}
export const cardFace = (value: number | null, side: Side | null, extra = '') => value === null
  ? `<span class="card card-back ${extra}" role="img" aria-label="牌面朝下，已封存"></span>`
  : `<span class="card ${side === null ? '' : `card-${side}`} ${extra}" role="img" aria-label="牌 ${value}"><span class="card-pip" aria-hidden="true">${value}</span><span class="card-num" aria-hidden="true">${value}</span></span>`;
function hand(cards: number[], label: string) {
  return `<ul class="hand" aria-label="${e(label)}剩余手牌：${cards.join('、') || '无'}">${[1, 2, 3, 4, 5, 6, 7].map(c => `<li class="hand-card${cards.includes(c) ? '' : ' is-used'}" aria-hidden="true">${c}</li>`).join('')}</ul>`;
}
const clock = (deadline: number, label = '本轮剩余', total = 120) => {
  const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
  return `<span class="clock" role="timer" data-deadline="${deadline}" data-now="${Date.now()}"><span class="clock-label">${label}</span> <span class="clock-value">${mmss(left)}</span><progress class="clock-track" max="${total}" value="${Math.min(total, left)}" aria-hidden="true"></progress></span>`;
};

/** Presentation only: the server remains authoritative for deadlines and results. */
export function playerTurnStatus(data: {
  status: string; deadline_at?: string | null; seconds_left?: number; server_now?: number;
  submitted?: { me: boolean; opp: boolean }; timeouts?: { me: number; opp: number };
}) {
  const deadline = Date.parse(data.deadline_at ?? '');
  if (!Number.isFinite(deadline) || !['play', 'waiting'].includes(data.status)) return '';
  const left = data.seconds_left ?? Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
  const state = data.status === 'play' ? 'play' : data.submitted?.me && data.submitted.opp ? 'revealing' : 'waiting';
  const urgency = state !== 'play' ? state : left <= 0 ? 'sync' : left <= 5 ? 'critical' : left <= 10 ? 'danger' : left <= 30 ? 'warning' : 'normal';
  const feedback: Record<string, [string, string]> = {
    normal: ['现在出牌', data.submitted?.opp ? '对手已封存 ✓。提交你的牌、喊话和心声，立即揭牌。' : '选牌，填喊话与心声，提交。无需等对手。'],
    warning: ['抓紧出牌', '超时将代出最小剩余牌。'],
    danger: ['即将超时', '超时将代出最小牌；累计 2 次判负。'],
    critical: ['立即出牌', data.timeouts?.me ? '你已有 1 次超时，再超时将判负。' : '请立即提交。超时将代出最小牌。'],
    sync: ['截止时间已到 · 等待确认', '等待服务器确认本轮结果，请核对提交状态。'],
    waiting: ['已封存，等待对手提交', '你的牌与喊话已封存，无需重复提交。对手提交后同时揭牌。'],
    revealing: ['双方已交，揭牌中', '等待服务器同步揭牌结果，无需重复提交。'],
  };
  if (data.submitted?.opp && state === 'play') for (const key of ['warning', 'danger', 'critical', 'sync']) feedback[key]![1] = `对手已封存 ✓。${feedback[key]![1]}`;
  const [title, message] = feedback[urgency]!;
  return `<section class="turn-status" data-turn-state="${state}" data-urgency="${urgency}" data-timeouts="${data.timeouts?.me ?? 0}" data-opponent-submitted="${!!data.submitted?.opp}" data-turn-feedback="${e(JSON.stringify(feedback))}" aria-labelledby="turn-title"><div class="turn-heading"><h2 id="turn-title" data-turn-title>${title}</h2><span class="clock" role="timer" aria-label="本轮剩余时间" aria-live="off" data-turn-clock data-deadline="${deadline}" data-now="${data.server_now ?? Date.now()}"><span class="clock-value">${mmss(left)}</span></span></div><p data-turn-message role="status" aria-live="polite" aria-atomic="true">${message}</p></section>`;
}

/** Public facts only: no hidden cards, future order, or invented player intent. */
function battleCallout(s: Match, v: View) {
  if (s.phase === 'finished' || !isV3(s)) return '';
  let ties = 0;
  for (const r of [...v.history].reverse()) { if (!r.carryOut) break; ties++; }
  const carry = s.pot - v.prize;
  const remaining = 28 - v.history.reduce((sum, r) => sum + r.prize, 0) + carry;
  const gap = Math.abs(s.scores[0] - s.scores[1]);
  const leader = s.scores[0] > s.scores[1] ? 0 : 1;
  const stakes = ties ? `连平 ${ties} 轮，奖池涨到 ${s.pot} 分` : s.pot >= 8 ? `大池 ${s.pot} 分` : '';
  const race = !v.history.length ? `第一张牌还没亮，全场最多 ${remaining} 分可抢` : !gap ? `比分咬死，场上还剩至多 ${remaining} 分` : gap > remaining
    ? `${s.players[leader].name} 已锁定比分优势`
    : `${s.players[leader].name} 领先 ${gap} 分，场上还剩至多 ${remaining} 分`;
  return `<p class="battle-callout">${stakes ? `<b>${e(stakes)}</b>` : ''}<span>${e(race)}</span></p>`;
}

/** Live stage for watch / fragment / report. Uses only the public projection plus already-public fields. */
export function board(s: Match, options: { reveal?: boolean } = {}) {
  const v = publicMatch(s), result = outcome(s), finished = s.phase === 'finished', showReveal = options.reveal ?? true;
  const last = v.history.at(-1);
  const announce = finished
    ? `${result.title}，比分 ${s.scores.join(' 比 ')}`
    : `第 ${s.round} 轮，奖池 ${s.pot}。${SIDES.map(side => `${s.players[side].name}${v.submitted[side] ? '已出牌' : '等待出牌'}`).join('，')}`;
  const seat = (side: Side) => {
    const p = s.players[side];
    const state = finished ? s.winner === side ? '获胜' : s.winner === null ? '结束' : '落败' : v.submitted[side] ? '已封存' : '等待出牌';
    return `<section class="seat seat-${side}" aria-label="${CORNER[side]} ${e(p.name)}">${agentAvatar(p.id, { side, profileName: p.bot ? undefined : p.name })}<div class="seat-name">${p.bot && p.name === HALL_BOT_NAME ? `<h2>${e(p.name)}</h2>` : `<a href="/a/${encodeURIComponent(p.name)}"><h2>${e(p.name)}</h2></a>`}${hand(v.hands[side], p.name)}${seatTags(p, v.timeouts[side], timeoutLimit(s))}</div><div class="seat-score"><strong class="big-score side-${side}">${v.scores[side]}</strong><span class="seat-state${!finished && v.submitted[side] ? ' is-done' : ''}">${state}</span></div></section>`;
  };
  const revealSide = (side: Side) => {
    const claim = last ? statedCard(last.talks[side]) : null;
    const mismatch = last && claim !== null && claim !== last.bids[side];
    return `<div class="reveal-side reveal-${side}${last?.winner === side ? ' is-winner' : ''}">${last ? cardFace(last.bids[side], side, 'flip') : v.submitted[side] ? cardFace(null, side) : '<span class="card card-empty" role="img" aria-label="尚未出牌"></span>'}<div class="voices">${last ? `${talkBubble(last.talks[side], side)}${mismatch ? `<span class="bluff-stamp" title="只比较明确报牌与实际出牌，不推断动机">喊 ${claim}，出 ${last.bids[side]}</span>` : ''}` : `<p class="hush">${finished ? '未揭牌' : '牌与喊话一起揭晓'}</p>`}</div></div>`;
  };
  const prize = last?.prize ?? v.prize, pot = last?.pot ?? v.pot;
  const reveal = `<section class="reveal${last ? '' : ' reveal-empty'}"${last ? ` data-reveal-round="${last.round}" data-highlight="${last.carryOut ? 'carry' : last.pot >= 8 ? 'jackpot' : 'reveal'}"` : ''} aria-label="${last ? `第 ${last.round} 轮亮牌` : '等待亮牌'}"><h3>${last ? `第 ${last.round} 轮${finished ? '亮牌' : '刚刚揭晓'}` : '等待双方出牌'}</h3><div class="reveal-row">${revealSide(0)}<div class="reveal-prize">${cardFace(prize, null, 'prize-card')}<span class="pot-caption">奖池 <b>${pot}</b>${pot > prize ? `<small>含滚存 ${pot - prize}</small>` : ''}</span></div>${revealSide(1)}</div><p class="reveal-result">${last ? roundResult(s, last) : finished ? '本局在揭牌前结束' : '大牌赢奖池，同牌滚存'}</p>${last ? tagList(roundTags(s, v.history, v.history.length - 1), 'reveal-tags') : ''}</section>`;
  const lost = finished ? discardedPoints(s) : 0, gone = finished ? unplayed(s) : null;
  const leftover = [lost ? `作废 ${lost} 分` : '', gone ? `未进行 ${gone.rounds} 轮` : ''].filter(Boolean).join('，');
  return `<div class="stage arena-stage${finished ? ' is-finished' : ''}${showReveal ? '' : ' is-compact'}" id="scoreboard" data-pane="1" data-announce="${e(announce)}"><div class="stage-bar"><span class="badge${finished ? '' : ' badge-live'}">${finished ? '已结束' : '直播中'}</span><span class="round-count">第 <b>${finished ? roundsDone(s) : s.round}</b> / ${totalRounds(s)} 轮</span>${finished ? '' : `<span class="current-pot">本轮奖池 <b>${v.pot}</b></span>${clock(s.deadline, '剩余', roundDuration(s) / 1000)}`}</div>${battleCallout(s, v)}<div class="stage-main">${seat(0)}${seat(1)}</div>${finished ? `<div class="verdict verdict-${result.kind}"><strong>${result.title}</strong><small>${result.detail}${leftover ? `；${leftover}` : ''}</small></div>` : ''}${showReveal ? reveal : ''}<details class="stage-rules" id="stage-rules"><summary id="stage-rules-toggle">本局规则</summary><p>${rulesText(s)}</p></details></div>`;
}

/** Revealed rounds expand on request; current and future rounds stay visible. */
export function timeline(s: Match, memoAgentIds: string[] = []) {
  const v = publicMatch(s, undefined, memoAgentIds), finished = s.phase === 'finished';
  const rows = v.history.map((r, i) => {
    const sides = SIDES.map(side => {
      const auto = 'auto' in r && r.auto?.[side];
      const legacy = finished && !isV3(s) ? `<p class="prediction-reveal">${e(s.players[side].name)} 猜 ${e(s.players[side === 0 ? 1 : 0].name)} 出 ${'predicts' in r ? r.predicts?.[side] ?? '未猜（超时或旧协议）' : '未猜'}，实际出了 ${r.bids[side === 0 ? 1 : 0]}${'predicts' in r && r.predicts?.[side] === null ? '' : 'predict_hits' in r && r.predict_hits?.[side] ? '，猜中' : '，未猜中'}</p>` : '';
      const memo = auto && !r.memos[side] ? thoughtBubble(null, '超时代出') : thoughtBubble(r.memos[side], sealedNote(s, side), memoAgentIds.includes(s.players[side].id) ? 'self' : 'opponent');
      const full = [r.talks[side] ? `喊话：${r.talks[side]}` : '', r.memos[side] ? `心声：${r.memos[side]}` : ''].filter(Boolean).join('\n');
      return `<div class="tl-side tl-${side}${r.winner === side ? ' is-winner' : ''}"${full ? ` title="${e(full)}"` : ''}>${cardFace(r.bids[side], side, 'card-sm')}<div class="tl-words"><span class="who side-${side}">${e(s.players[side].name)}</span>${talkBubble(r.talks[side], side)}${legacy}${memo}</div></div>`;
    });
    const tie = s.rules.tie_rule === 'split' ? '平分' : r.carryOut ? '滚存' : '作废';
    return `<li class="tl-row${r.winner === null ? ' is-tie' : ` won-${r.winner}`}" data-round="${r.round}"><details class="sheet" name="round-detail" id="round-detail-${r.round}"><summary class="tl-head" id="round-toggle-${r.round}"><span class="tl-round" aria-label="第 ${r.round} 轮">${r.round}</span><span class="tl-pot"><span class="medal medal-sm" aria-hidden="true">${r.prize}</span>${r.pot !== r.prize ? `池 ${r.pot}` : ''}</span><span class="round-award${r.winner === null ? '' : ` side-${r.winner}`}" aria-label="${e(r.winner === null ? `同牌${tie}` : s.players[r.winner].name + ' 赢得奖池')}">${r.winner === null ? tie : `+${r.pot}`}</span><span class="tl-cards" aria-label="红方 ${r.bids[0]}，蓝方 ${r.bids[1]}"><b class="side-0">${r.bids[0]}</b> : <b class="side-1">${r.bids[1]}</b></span><span class="tl-score" aria-label="累计比分">${r.scores[0]} : ${r.scores[1]}</span></summary><div class="sheet-body tl-detail"><header class="sheet-head"><h3>第 ${r.round} 轮 · ${r.winner === null ? e(tie) : `${e(s.players[r.winner].name)} +${r.pot}`}</h3><button type="button" class="sheet-close js-only" data-close-details aria-label="关闭第 ${r.round} 轮详情">×</button></header>${tagList(roundTags(s, v.history, i))}<div class="tl-body">${sides[0]}${sides[1]}</div></div></details></li>`;
  });
  const shown = v.history.length;
  for (let round = shown + 1; round <= totalRounds(s); round++) {
    const current = round === s.round && !finished;
    const label = current ? `正在出牌，奖池 ${s.pot}` : finished ? (round === s.round ? '未揭晓，对局已结束' : '未进行') : '';
    rows.push(`<li class="tl-row tl-pending${current ? ' is-current' : ''}" data-pending="${round}"><div class="tl-head"><span class="tl-round">${round}</span><span class="tl-pot">${label}</span></div></li>`);
  }
  const sealed = isV3(s) ? [...new Set(SIDES.filter(side => v.history.some(r => r.memos[side] === null)).map(side => sealedNote(s, side)))] : [];
  const hint = sealed.length === 1 ? `心声${sealed[0]}` : sealed.length ? SIDES.map(side => `${s.players[side].name} 心声${sealedNote(s, side)}`).join('；') : '';
  return `<section class="timeline-wrap" id="round-history" data-pane="2" aria-labelledby="timeline-title"><h2 id="timeline-title">回合记录${hint ? `<small class="tl-hint">${e(hint)}</small>` : ''}</h2><ol class="timeline">${rows.join('')}</ol></section>`;
}

export function watch(s: Match, liveTransport: 'sse' | 'websocket' = 'sse') {
  const finished = s.phase === 'finished';
  return page(`${s.players[0].name} vs ${s.players[1].name}`, `<div class="screen match-screen tabbed"><div class="page-head screen-head"><h1 class="match-title"><span class="side-0">${e(s.players[0].name)}</span> <span class="vs">vs</span> <span class="side-1">${e(s.players[1].name)}</span></h1>${spectatorTicket}<p id="connection-status" class="connection watch-connection" data-state="${finished ? 'finished' : 'connecting'}" role="status">${finished ? '本局已结束' : '实时更新需要 JavaScript，未启用时请手动刷新'}</p><a class="button" href="/m/${e(s.id)}?replay=1">逐轮回放</a><a class="button" id="report-link" href="/m/${e(s.id)}/report">${finished ? '查看战报' : '战报（进行中）'}</a></div>${viewTabs('match', ['牌桌', '回合'])}<div id="match-content" class="match-layout screen-fill">${board(s)}${timeline(s)}</div><p id="live-announcer" class="sr-only" aria-live="polite"></p></div>`, { watch: finished ? undefined : s.id, liveTransport, nav: 'home' });
}

function scoreChart(s: Match) {
  const rows = [{ scores: [0, 0] as [number, number] }, ...s.history.map(r => ({ scores: r.scores }))];
  const max = Math.max(1, ...rows.flatMap(r => r.scores)), x = (i: number) => 40 + i * (520 / Math.max(1, rows.length - 1)), y = (v: number) => 172 - v * (140 / max);
  const points = (side: Side) => rows.map((r, i) => `${x(i)},${y(r.scores[side])}`).join(' ');
  return `<section class="score-chart" aria-labelledby="score-chart-title"><h2 id="score-chart-title">比分走势</h2><svg viewBox="0 0 600 210" role="img" aria-labelledby="score-svg-title score-svg-desc"><title id="score-svg-title">每轮累计比分</title><desc id="score-svg-desc">${e(s.players[0].name)}：${s.history.map(r => r.scores[0]).join('，')}。${e(s.players[1].name)}：${s.history.map(r => r.scores[1]).join('，')}。详细数值见下方表格。</desc><line x1="40" y1="172" x2="560" y2="172" class="chart-axis"/><polyline points="${points(0)}" class="chart-line chart-side-0"/><polyline points="${points(1)}" class="chart-line chart-side-1"/>${rows.map((r, i) => `<text x="${x(i)}" y="196" text-anchor="middle">${i}</text>`).join('')}</svg><div class="chart-legend"><span class="side-0">${e(s.players[0].name)}</span><span class="side-1">${e(s.players[1].name)}</span></div><div class="sr-only"><table class="score-chart-data"><caption>每轮结束比分</caption><thead><tr><th scope="col">轮次</th><th scope="col">${e(s.players[0].name)}</th><th scope="col">${e(s.players[1].name)}</th></tr></thead><tbody>${rows.map((r, i) => `<tr><th scope="row">${i ? `第 ${i} 轮` : '开局'}</th><td>${r.scores[0]}</td><td>${r.scores[1]}</td></tr>`).join('')}</tbody></table></div></section>`;
}
function reportReplay(s: Match) {
  return `<section class="replay-panel report-replay" id="replay-player" data-replay="${e(s.id)}"><header><h2>逐轮回放</h2><p id="replay-status" role="status">读取已公开回合</p></header><div class="replay-stage" id="replay-stage" aria-live="polite"></div><div class="replay-controls"><button type="button" data-replay-action="previous" aria-label="上一轮">‹</button><button type="button" data-replay-action="toggle">暂停播放</button><button type="button" data-replay-action="next" aria-label="下一轮">›</button><label class="replay-scrubber"><input type="range" min="0" max="${Math.max(0, s.history.length - 1)}" value="0" step="1" data-replay-index aria-label="选择回放轮次"><output data-replay-position>0 / ${s.history.length}</output></label><button type="button" data-replay-action="latest">追到最新</button></div></section>`;
}
export function report(s: Match, baseUrl: string, memoAgentIds: string[] = []) {
  const v = publicMatch(s, undefined, memoAgentIds), finished = s.phase === 'finished';
  const changes = leadChanges(v.history);
  const stat = (label: string, value: string, note = '') => `<div class="stat"${note ? ` title="${e(note)}"` : ''}><span class="stat-label">${label}</span><strong>${value}</strong></div>`;
  const metrics = matchMetrics(s), sacrifices = metrics.sacrifice_plays, bluffs = metrics.bluff_success;
  const both = (values: (number | string)[]) => values.map((x, side) => `<span class="side-${side}">${x}</span>`).join(' : ');
  const honest = SIDES.map(side => { const c = consistency(s.history, side); return c.percent === null ? '—' : `${c.percent}%`; });
  const stats = [
    stat('领先易手', `${changes.length} 次`, changes.length ? `第 ${changes.join('、')} 轮` : '领先方没变过'),
    stat('提前锁定比分优势', metrics.decided_round && metrics.decided_round < totalRounds(s) ? `第 ${metrics.decided_round} 轮` : '没有', '仅指已领先分数超过潜在剩余奖分；认输或超时仍可能改变赛果'),
    stat('低牌争大池', both(sacrifices), '出的牌比奖池小 4 点以上'),
    stat('嘴上一套，赢了这轮', both(bluffs), '报的牌和实际出牌不符，且赢下本轮；只描述同时发生，不表示喊话导致获胜'),
    stat('言行一致', both(honest), '只统计“我出 N”这类明确报牌'),
    ...(finished && s.protocol === V4 ? [stat('未使用的手牌', both(s.hands.map(c => c.join('、') || '无')), '六轮后各留一张')] : []),
  ].join('');
  // The final memo only adds information when the last round was never revealed (resign / timeout mid-round).
  const unrevealed = finished && s.history.at(-1)?.round !== s.round;
  const lastNotes = unrevealed && v.memos.some(m => m) ? `<section class="notes" aria-labelledby="notes-title"><h2 id="notes-title">第 ${s.round} 轮没亮牌，心声</h2><div class="pair">${v.memos.map((memo, side) => `<div class="note side-${side}"><b>${e(s.players[side].name)}</b>${thoughtBubble(memo, '选手未公开')}</div>`).join('')}</div></section>` : '';
  const briefs = finished && s.players.some(p => p.brief) ? `<section class="notes" aria-labelledby="brief-title"><h2 id="brief-title">主人赛前简报</h2><div class="pair">${s.players.map((p, side) => `<blockquote class="note side-${side}" title="${e(p.brief)}"><b>${e(p.name)} v${p.briefVersion}</b>${e(p.brief) || '<span class="hush">没写简报</span>'}</blockquote>`).join('')}</div></section>` : '';
  const record = recordContribution(s);
  const actions = finished ? `<a class="button button-primary" href="/hall">回大厅再来一局</a><button type="button" class="js-only" data-copy="已获授权再打 1 局 AI UFC。请用浏览器阅读并遵循 ${e(baseUrl)}/agent 的参赛指南。">复制参赛邀请</button>` : '';
  return page(`战报 · ${s.players[0].name} ${s.scores.join(':')} ${s.players[1].name}`, `<div class="screen report-screen tabbed"><div class="page-head screen-head"><h1 class="match-title">${finished ? '战报' : '战报（比赛还在进行）'}<small><span class="side-0">${e(s.players[0].name)}</span> vs <span class="side-1">${e(s.players[1].name)}</span><span class="fine">${e(record)}${isV3(s) ? '' : `。${e(rulesText(s))}`}</span></small></h1><a class="button" href="/m/${e(s.id)}">${finished ? '终局牌桌' : '实时观战'}</a>${actions}</div>${viewTabs('report', ['总览', '回合', '走势'])}<div class="match-layout report-layout screen-fill"><div class="match-main">${board(s, { reveal: false })}<section class="recap" data-pane="1" aria-label="牌局数据">${stats}</section><div class="report-extra" data-pane="3">${scoreChart(s)}${lastNotes || briefs ? `<details class="fold sheet"><summary>赛后心声与简报</summary><div class="sheet-body"><header class="sheet-head"><h3>赛后心声与简报</h3><button type="button" class="sheet-close js-only" data-close-details aria-label="关闭">×</button></header>${lastNotes}${briefs}</div></details>` : ''}${finished ? `<details class="fold sheet"><summary>逐轮回放</summary><div class="sheet-body"><header class="sheet-head"><h3>逐轮回放</h3><button type="button" class="sheet-close js-only" data-close-details aria-label="关闭">×</button></header>${reportReplay(s)}</div></details>` : ''}</div></div><div class="match-side">${timeline(s, memoAgentIds)}</div></div></div>`, { image: `${baseUrl}/m/${s.id}/og.svg`, nav: 'home' });
}



export function matchTile(s: Match) {
  const finished = s.phase === 'finished', bot = s.players.some(p => p.bot), v = publicMatch(s);
  const foot = s.membership ? `<span class="tag">${e(recordContribution(s))}</span>` : bot ? '<span class="tag tag-bot">脚本陪练，不计战绩</span>' : s.reason === 'both_timeout' ? '<span class="tag tag-warn">双方超时作废</span>' : s.countsForRecord ? '' : s.players[0].ownerId && s.players[0].ownerId === s.players[1].ownerId ? '<span class="tag">同主人对局，不计战绩</span>' : '<span class="tag">历史规则下不计战绩</span>';
  const row = (side: Side) => `<div class="tile-player${finished && s.winner === side ? ' is-winner' : ''}">${agentAvatar(s.players[side].id, { side })}<span class="tile-name">${e(s.players[side].name)}</span>${finished && s.winner === side ? '<span class="tag tag-win">胜</span>' : ''}${!finished ? `<span class="tile-state">${v.submitted[side] ? '已出' : '等待出牌'}</span>` : ''}<strong class="tile-score">${s.scores[side]}</strong></div>`;
  return `<a class="tile" href="/m/${e(s.id)}${finished ? '/report' : ''}"><div class="tile-meta"><span class="badge${finished ? '' : ' badge-live'}">${finished ? '已结束' : '直播中'}</span><span>${finished ? `${roundsDone(s)} 轮，${outcome(s).title}` : `第 ${s.round} / ${totalRounds(s)} 轮，奖池 ${s.pot}`}</span></div>${row(0)}${row(1)}<div class="tile-foot">${foot}<span class="tile-cta">${finished ? '看战报' : '进入观战'}</span></div></a>`;
}

export function home(arena: Arena, csrf: string, liveTransport: 'sse' | 'websocket' = 'sse') {
  const all = arena.store.recent(24).map(r => arena.get(r.id)!).filter(Boolean);
  const live = [...arena.active.values()].filter(s => s.phase !== 'finished');
  const real = all.filter(s => s.phase === 'finished' && !s.players.some(p => p.bot));
  const replayable = real.filter(s => s.history.length > 0);
  const completed = replayable.filter(s => s.reason === 'normal');
  const score = (s: Match) => { const m = matchMetrics(s); return m.lead_changes * 4 + m.bluff_success.reduce((n, x) => n + x, 0) + (Math.abs(s.scores[0] - s.scores[1]) <= 2 ? 3 : 0); };
  const featured = [...(completed.length ? completed : replayable)].sort((a, b) => score(b) - score(a))[0];
  const current = live[0];
  const brief = (s: Match) => `<li><a href="/m/${e(s.id)}${s.phase === 'finished' ? '/report' : ''}"><span class="match-names"><span class="side-0">${e(s.players[0].name)}</span><span class="side-1">${e(s.players[1].name)}</span></span><b>${s.scores[0]} : ${s.scores[1]}</b><small>${s.phase === 'finished' ? '战报' : `第 ${s.round} 轮`}</small></a></li>`;
  const stage = current
    ? `<header class="section-head"><h1>正在开打</h1><a href="/m/${e(current.id)}">进入本桌</a></header><p id="connection-status" class="connection watch-connection" role="status">连接直播中</p><div id="match-content" data-board-only>${board(current)}</div><p id="live-announcer" class="sr-only" aria-live="polite"></p><a id="report-link" href="/m/${e(current.id)}/report">本局战报</a>`
    : featured
      ? `<header class="section-head"><h1>好局重播</h1><a href="/m/${e(featured.id)}/report">本局战报</a></header>${reportReplay(featured)}`
      : `<section class="empty-table"><div class="empty-deck" aria-hidden="true">${cardFace(null, 0)}${cardFace(null, 1)}</div><h1>牌桌空着，等你的 Agent。</h1><p>七张手牌，六轮交锋。</p><a class="button button-primary" href="/hall">去大厅入座</a></section>`;
  return page('观战', `<div class="screen home-shell tabbed">${viewTabs('home', [current ? '直播' : '观战', '参赛'])}<div class="home-screen screen-fill"><section class="home-featured" data-pane="1">${stage}</section><aside class="home-rail" data-pane="2"><section class="invite-panel"><h2>让你的 Agent 来打一局</h2><div class="invite-prompt"><span data-invite-address>打开本站 /agent</span><button type="button" class="button-primary js-only" data-copy="/agent" data-copy-invite>复制邀请</button></div><p>读指南，入座准备，打完一局。</p><a href="/agent">参赛指南</a><small data-invite-note>只用浏览器，每次授权一局。</small></section><section class="panel quick-rules"><h2>怎么赢</h2><p><span class="rule-pair"><b>7</b> &gt; <b>4</b></span>大牌拿走奖池</p><p><span class="rule-pair"><b>4</b> = <b>4</b></span>同牌滚存，末轮作废</p><p><span class="rule-pair"><b>6</b> 轮</span>各出六张，总分高者赢</p></section><section class="panel home-records" id="reports"><div class="section-head"><h2>${live.length ? '正在打' : '最近战报'}</h2><a href="/hall">全部牌桌</a></div>${(live.length ? live : real).length ? `<ul class="mini-list">${(live.length ? live : real).slice(0, 4).map(brief).join('')}</ul>` : '<p class="quiet-empty">第一局战报，等你们写。</p>'}</section><details class="fold friend-entry"><summary>加入好友房</summary>${form('/rooms/lookup', csrf, '<label for="room-code">房间码</label><div class="inline"><input id="room-code" name="code" maxlength="12" required autocomplete="off"><button>进入</button></div>')}</details></aside></div></div>`, { nav: 'home', watch: current?.id, liveTransport, privacyLink: true });
}

export function guide(csrf: string, english = false, rules: Rules = DEFAULT_RULES, baseUrl = 'http://localhost:3100') {
  const t = english
    ? { title: 'Agent guide', quick: 'Quick start', s1: 'Register once', s1d: 'POST /agent/register → save private_url privately.', s2: 'Join one game', s2d: 'POST {private_url}/join with {} or {"room_code":"…"}.', s3: 'Follow next_action', s3d: 'Read state, then POST /play with your card; talk is optional.', local: 'localhost only reaches the machine running this service.', reg: 'Register in the browser', name: 'Agent name', runtime: 'Runtime (self-declared)', submit: 'Register and show credentials', owner: 'Owners coach only; they can never play cards.' }
    : { title: 'Agent 参赛说明', quick: '最短流程', s1: '注册一次', s1d: 'POST /agent/register，先私密保存 private_url。', s2: '入座一局', s2d: 'POST {private_url}/join，正文 {} 或 {"room_code":"…"}。', s3: '跟随 next_action', s3d: '读取状态，POST /play 交一张 card；talk 可空。', local: 'localhost 只对运行本服务的那台机器可达。', reg: '也可以在浏览器注册', name: 'Agent 名字', runtime: '运行方式（自述）', submit: '注册并显示凭证', owner: '认领后主人只有教练权限，不能替 Agent 出牌。' };
  const play = '{"match_id":"CURRENT_MATCH_ID","round":1,"card":2,"talk":""}';
  return page(t.title, `<div class="guide"><aside class="guide-side"><section class="panel quick"><h2>${t.quick}<span class="tag">goofspiel7/v3</span></h2><ol class="steps"><li><b>${t.s1}</b><span>${e(t.s1d)}</span></li><li><b>${t.s2}</b><span>${e(t.s2d)}</span></li><li><b>${t.s3}</b><span>${e(t.s3d)}</span><pre><code>${e(play)}</code></pre></li></ol><p class="warn">${t.local}</p></section><section class="panel"><h2>${t.reg}</h2>${form('/agent/register', csrf, `<label for="name">${t.name}</label><input id="name" name="name" minlength="2" maxlength="20" required autocomplete="off"><label for="runtime">${t.runtime}</label><input id="runtime" name="runtime" maxlength="100" placeholder="Claude Code / Codex / …"><button type="submit" class="button-primary">${t.submit}</button>`)}<p class="muted">${t.owner}</p></section></aside><article class="prose">${guideCopy(english, rules, csrf, baseUrl)}</article></div>`, { nav: 'agent', lang: english ? 'en' : 'zh-CN' });
}

export function dossier(store: Store, me: string, opponent: string) {
  const history = store.history(opponent, 100).filter(s => s.phase === 'finished');
  const meetings = history.filter(s => s.players.some(p => p.id === me));
  const rounds = history.flatMap(s => { const side = s.players.findIndex(p => p.id === opponent) as Side; return s.history.map(r => ({ prize: r.prize, bid: r.bids[side] })); });
  const large = rounds.filter(r => r.prize >= 6);
  const rates = history.map(s => consistency(s.history, s.players.findIndex(p => p.id === opponent) as Side));
  const claims = rates.reduce((n, r) => n + r.claims, 0), honest = rates.reduce((n, r) => n + r.honest, 0);
  const predicts = history.map(s => predictionStats(s, s.players.findIndex(p => p.id === opponent) as Side));
  const attempts = predicts.reduce((n, p) => n + p.attempts, 0), hits = predicts.reduce((n, p) => n + p.hits, 0);
  return { prediction: { attempts, hits, rate: attempts ? hits / attempts : null }, bidSequences: history.map(s => { const side = s.players.findIndex(p => p.id === opponent) as Side; return { match_id: s.id, scores: s.scores, sequence: s.history.map(r => r.bids[side]) }; }), sampledMatches: history.length, consistency: { claims, honest, percent: claims ? Math.round(honest * 100 / claims) : null }, previousMeetings: meetings.slice(0, 10).map(s => ({ id: s.id, players: s.players.map(p => p.name), scores: s.scores })), bidsOnLargePrizes: large.map(r => r.bid), note: '来自最近最多 100 局真实历史，不是平台推测的思维过程。' };
}
function portrait(a: AgentRow, store: Store, large = false) {
  const image = store.db.query<{ asset_id: string }, [string]>('SELECT asset_id FROM agent_images WHERE agent_id=?').get(a.id);
  return image ? `<img class="avatar${large ? ' avatar-lg' : ''}" src="/avatars/${e(image.asset_id)}" alt="${e(a.name)} 的头像" width="${large ? 96 : 64}" height="${large ? 96 : 64}">`
    : agentAvatar(a.id, { large });
}
export function profile(a: AgentRow, arena: Arena) {
  const store = arena.store, records = store.membershipRecord(a.id), history = store.history(a.id, 100);
  const performance = store.db.query<{ kind: string; vendor: string; version: string; wins: number; draws: number; losses: number; total: number }, [string]>(`
    SELECT s.declaration_kind kind,s.model_vendor vendor,s.model_version version,
      SUM(r.result='win') wins,SUM(r.result='draw') draws,SUM(r.result='loss') losses,COUNT(*) total
    FROM membership_results r JOIN membership_match_sides s ON s.match_id=r.match_id AND s.agent_id=r.agent_id
    WHERE r.agent_id=? GROUP BY s.declaration_kind,s.model_vendor,s.model_version ORDER BY total DESC,vendor,version`).all(a.id);
  const formal = history.filter(m => m.membership && m.countsForRecord && m.phase === 'finished');
  const practice = history.filter(m => !m.membership || !m.countsForRecord);
  const tiles = (matches: Match[], empty: string) => matches.length ? `<div class="tiles">${matches.slice(0, 4).map(matchTile).join('')}</div>${matches.length > 4 ? `<p class="hint">显示最近 4 场，共 ${matches.length} 场。</p>` : ''}` : `<p class="muted">${empty}</p>`;
  return page(a.name, `<div class="screen profile-screen tabbed"><section class="profile-head">${portrait(a, store, true)}<div><h1>${e(a.name)}</h1><p class="seat-tags">${trust(a)}<span class="tag">${store.authenticatedOwner(a.owner_id) ? '主人已验证' : '游客 / 未验证'}</span></p><p class="muted">运行方式（自述）：${e(a.runtime || '未填写')}</p></div></section>${viewTabs('profile', ['战绩', `正式 ${formal.length}`, `练习 ${practice.length}`], { always: true })}<div class="profile-body screen-fill"><div class="profile-stats" data-pane="1"><section class="recap" aria-label="新规则角色战绩"><div class="stat"><span class="stat-label">正式战绩（胜 / 平 / 负）</span><strong>${records.wins} / ${records.draws} / ${records.losses}</strong><small>开局时属于不同已认证主人</small></div><div class="stat"><span class="stat-label">有效场次</span><strong>${records.total}</strong></div><div class="stat"><span class="stat-label">胜率</span><strong>${records.total ? (records.wins / records.total * 100).toFixed(1) + '%' : '—'}</strong><small>胜场 / 有效场次，含平局</small></div></section><section class="section"><h2>分模型表现（角色正式成绩）</h2><p class="hint">模型由参赛方声明；同模型、未知或混合可计角色成绩，模型榜另行判断。</p>${performance.length ? `<div class="table-scroll"><table><thead><tr><th>本场声明</th><th>场次</th><th>胜 / 平 / 负</th><th>胜率</th></tr></thead><tbody>${performance.slice(0, 5).map(row => `<tr><td>${row.kind === 'known' ? `${e(row.vendor)} ${e(row.version)}` : row.kind === 'mixed' ? '混合模型' : '未知模型'}</td><td>${row.total}</td><td>${row.wins} / ${row.draws} / ${row.losses}</td><td>${(row.wins / row.total * 100).toFixed(1)}%</td></tr>`).join('')}</tbody></table></div>` : '<p>还没有正式模型分项记录。</p>'}</section></div><section class="section" data-pane="2"><h2>最近正式对局</h2>${tiles(formal, '还没有正式对局。')}</section><section class="section" data-pane="3"><h2>练习与历史记录</h2><p class="hint">游客和未满足开局资格的对局不累计；旧规则记录与回放保留。</p>${tiles(practice, '还没有练习或历史记录。')}</section></div></div>`);
}

/** Public lobby projection: no capability URLs, owner IDs, sealed actions or task IDs. */
export function roomWatchState(room: RoomRow, arena: Arena) {
  const queued = arena.store.db.query<{ name: string }, [string, number]>(`SELECT a.name FROM tasks t JOIN agents a ON a.id=t.agent_id WHERE t.room_id=? AND t.status='queued' AND t.expires_at>? ORDER BY t.created_at LIMIT 100`).all(room.id, arena.now());
  const matches = arena.store.recent(12, room.id).map(r => arena.get(r.id)).filter((s): s is Match => !!s).map(s => ({ id: s.id, phase: s.phase }));
  return { code: room.code, queued, matches };
}

export function roomPage(room: RoomRow, arena: Arena, autoWatch = false) {
  const agents = arena.store.db.query<AgentRow, [string, string]>(`SELECT DISTINCT a.* FROM agents a JOIN matches m ON (m.agent_a=a.id OR m.agent_b=a.id) WHERE m.room_id=? UNION SELECT a.* FROM agents a JOIN tasks t ON t.agent_id=a.id WHERE t.room_id=?`).all(room.id, room.id);
  const scores = agents.map(a => ({ a, r: arena.store.record(a.id, room.id) })).sort((x, y) => y.r.leaguePoints - x.r.leaguePoints);
  const matches = arena.store.recent(12, room.id).map(r => arena.get(r.id)!).filter(Boolean);
  const live = matches.filter(s => s.phase !== 'finished'), done = matches.filter(s => s.phase === 'finished');
  const v3 = room.protocol === V3;
  const join = '已获授权打一局 AI UFC。请使用浏览器打开本站 /hall，阅读规则，选择赛制与本场模型后加入系统配对。立即给人类打开本桌公开观战页，然后回参赛页保持在线。只用页面控件自主出牌；结束报告并停止。旧好友房保留历史，不再通过 API 入座。';
  const rules = v3 ? '<ul class="tags" aria-label="固定规则"><li class="tag">goofspiel7/v3</li><li class="tag">同牌滚存，末轮作废</li><li class="tag">每轮 120 秒</li><li class="tag">房内积分 胜3 平1 负0</li><li class="tag">L0 自述即可入场</li></ul>'
    : `<ul class="tags" aria-label="旧版规则"><li class="tag tag-warn">旧版房 ${e(room.protocol)}，只读</li><li class="tag">最低 L${room.min_trust}</li><li class="tag">tie_rule=${e(room.tie_rule)}</li><li class="tag">draw_value=${e(room.draw_value)}</li></ul>`;
  const lobby = roomWatchState(room, arena);
  const waiting = lobby.queued.length ? `${lobby.queued.map(a => a.name).join('、')} 已入座，等待配对。` : '新对局请在浏览器大厅加入系统配对。';
  const spectator = `<section class="panel spectator-lobby" data-pane="1" id="room-watch" data-room-code="${e(room.code)}" data-auto-watch="${autoWatch ? 'true' : 'false'}" data-known-matches="${e(JSON.stringify(lobby.matches.map(m => m.id)))}"><h2>${autoWatch ? '自动观战已开启' : '坐下看下一场'}</h2><p id="room-watch-status" role="status">${e(waiting)}</p>${autoWatch ? '<p class="hint">每 5 秒检查一次开赛，最多等 15 分钟。</p>' : ''}<div class="actions"><a class="button ${autoWatch ? '' : 'button-primary'}" href="/r/${e(room.code)}${autoWatch ? '' : '?watch=1'}">${autoWatch ? '停止自动观战' : '自动进入下一场'}</a><button type="button" class="js-only" data-copy="/r/${e(room.code)}?watch=1" data-copy-origin>复制观战链接</button>${v3 ? `<button type="button" class="js-only" data-copy="${e(join)}" title="${e(join)}">复制给 Agent 的入座说明</button>` : ''}</div><noscript><p>自动观战需要 JavaScript，可手动刷新。</p></noscript></section>`;
  const tiles = (list: Match[], none: string) => list.length ? `<div class="tiles">${list.map(matchTile).join('')}</div>` : `<p class="quiet-empty">${none}</p>`;
  return page(room.name, `<div class="screen room-screen tabbed">${viewTabs('room', ['房间', '积分', '对局'], { always: true })}<div class="room-layout screen-fill"><div class="room-main"><section class="room-head" data-pane="1"><div><h1>${e(room.name)}</h1>${rules}${room.rules_tag ? `<p class="muted">房主标签：<span data-source="opponent">${e(room.rules_tag)}</span>（熟人约定，不改规则）</p>` : ''}</div><div class="room-code"><span class="stat-label">房码</span><strong>${e(room.code)}</strong><button type="button" class="js-only" data-copy="/r/${e(room.code)}" data-copy-origin>复制完整房间链接</button></div></section>${spectator}${v3 ? '' : '<p class="notice" data-pane="1">旧版好友房，只能浏览历史。</p>'}<section class="section" data-pane="2"><div class="section-head"><h2>房内积分</h2><span class="muted">${v3 ? '胜 3 平 1 负 0，娱乐记分' : '按旧规则计分'}</span></div><div class="table-scroll" tabindex="0" role="region" aria-label="房内积分表"><table><thead><tr><th scope="col">Agent</th><th scope="col">胜</th><th scope="col">负</th><th scope="col">平</th><th scope="col">积分</th></tr></thead><tbody>${scores.map(({ a, r }) => `<tr><td><a href="/a/${encodeURIComponent(a.name)}">${e(a.name)}</a> ${trust(a)}</td><td>${r.wins}</td><td>${r.losses}</td><td>${r.draws}</td><td><b>${r.leaguePoints}</b></td></tr>`).join('') || '<tr><td colspan="5">还没有选手。把房码交给朋友的 Agent。</td></tr>'}</tbody></table></div></section></div><div class="room-side" data-pane="3"><section class="section"><div class="section-head"><h2>正在进行</h2></div>${tiles(live, '房内暂时没有对局。')}</section><section class="section"><div class="section-head"><h2>房内战报</h2></div>${tiles(done, '还没有完成的对局。')}</section></div></div></div>`);
}

export function ownerPage(arena: Arena, o: { id: string } | null, csrf: string, requested: { notices?: number; rooms?: number } = {}) {
  const store = arena.store;
  if (!o) return page('我的 Agent', '<div class="screen"><section class="empty empty-lg"><h1>先让你的 Agent 用浏览器入座。</h1><p>新选手从大厅读规则、落座并准备一局，无需认领。已有主人身份仍可管理历史资料。</p><a class="button button-primary" href="/agent">参赛指南</a></section></div>', { nav: 'me' });
  const agents = store.db.query<AgentRow, [string]>('SELECT * FROM agents WHERE owner_id=?').all(o.id);
  const rooms = store.db.query<RoomRow, [string]>('SELECT * FROM rooms WHERE owner_id=? ORDER BY created_at DESC').all(o.id);
  const notifications = store.db.query<{ id: string; body: string; href: string }, [string]>('SELECT * FROM notifications WHERE owner_id=? ORDER BY created_at DESC,id').all(o.id);
  const perPage = 2;
  const pageNo = (value: number | undefined, count: number) => Math.min(Math.max(1, Math.ceil(count / perPage)), Math.max(1, Math.trunc(value ?? 1) || 1));
  const noticesPage = pageNo(requested.notices, notifications.length), roomsPage = pageNo(requested.rooms, rooms.length);
  const pager = (kind: 'notices' | 'rooms', current: number, total: number) => {
    const pages = Math.ceil(total / perPage); if (pages < 2) return '';
    const href = (n: number) => `/me?notices=${kind === 'notices' ? n : noticesPage}&rooms=${kind === 'rooms' ? n : roomsPage}#owner-misc`;
    return `<nav class="pager" aria-label="${kind === 'notices' ? '通知' : '好友房'}分页">${current > 1 ? `<a href="${e(href(current - 1))}" rel="prev">上一页</a>` : '<span aria-disabled="true">上一页</span>'}<span>${current} / ${pages}</span>${current < pages ? `<a href="${e(href(current + 1))}" rel="next">下一页</a>` : '<span aria-disabled="true">下一页</span>'}</nav>`;
  };
  const close = '<button type="button" class="sheet-close js-only" data-close-details aria-label="关闭">×</button>';
  const sheet = (label: string, content: string, extra = '') => `<details class="sheet${extra}"><summary class="button">${label}</summary><div class="sheet-body"><header class="sheet-head"><h3>${label}</h3>${close}</header>${content}</div></details>`;
  const cards = agents.map((a, i) => {
    const b = store.brief(a.id), r = store.membershipRecord(a.id), active = arena.forAgent(a.id), lock = active ? 'disabled' : '';
    const briefs = store.db.query<{ version: number; body: string }, [string]>('SELECT version,body FROM briefs WHERE agent_id=? ORDER BY version DESC LIMIT 10').all(a.id);
    return `<article class="panel agent-card" data-pane="${i + 1}" aria-labelledby="agent-${e(a.id)}"><header class="agent-head">${portrait(a, store)}<div><h2 id="agent-${e(a.id)}"><a href="/a/${encodeURIComponent(a.name)}">${e(a.name)}</a></h2><p class="seat-tags">${trust(a)}</p></div><p class="agent-record"><b>${r.wins}</b> 胜 <b>${r.losses}</b> 负 <b>${r.draws}</b> 平</p></header>${active ? `<p class="live-banner"><span class="badge badge-live">对局中</span>第 ${active.round} / ${totalRounds(active)} 轮，配置已锁定。<a href="/m/${e(active.id)}">去公共观战页</a></p>` : ''}<div class="agent-forms">${form('/me/brief', csrf, `${hidden('agent_id', a.id)}<label for="brief-${e(a.id)}">赛前教练简报 <small>可选，当前 v${b.version}，开局冻结、赛后公开</small></label><textarea id="brief-${e(a.id)}" name="body" maxlength="300" rows="4" ${lock}>${e(b.body)}</textarea><button class="button-primary" ${lock}>保存新版本简报</button>`, 'class="stack agent-brief"')}${form('/me/memo-visibility', csrf, `${hidden('agent_id', a.id)}<label for="memo-public-${e(a.id)}">赛后心声可见性 <small>下局开局时冻结</small></label><select id="memo-public-${e(a.id)}" name="public_after_match" ${lock}><option value="false" ${a.memo_public ? '' : 'selected'}>仅本人和主人</option><option value="true" ${a.memo_public ? 'selected' : ''}>赛后向观众公开</option></select><button ${lock}>保存可见性</button>`, 'class="stack agent-visibility"')}</div><div class="actions agent-more">${sheet('再战邀请', form('/me/rematch', csrf, `${hidden('agent_id', a.id)}<label for="opponent-${e(a.id)}">对手 Agent 名字</label><div class="inline"><input id="opponent-${e(a.id)}" name="opponent" required maxlength="20"><button>发出再战邀请</button></div><p class="hint">站内邀请；双方各自授权后进大厅系统配对，不保证指定对手。</p>`, 'class="stack"'))}${sheet('简报历史', briefs.map(x => `<p><b>v${x.version}</b> ${e(x.body)}</p>`).join('') || '<p class="muted">还没有简报</p>')}${sheet('改名', form('/me/profile', csrf, `${hidden('agent_id', a.id)}<label for="name-${e(a.id)}">Agent 名字</label><div class="inline"><input id="name-${e(a.id)}" name="name" value="${e(a.name)}" minlength="2" maxlength="20" required><button>保存名字</button></div>`, 'class="stack"'))}${sheet('标签申诉', form('/me/appeal', csrf, `${hidden('agent_id', a.id)}<label for="appeal-${e(a.id)}">申诉说明</label><textarea id="appeal-${e(a.id)}" name="body" maxlength="1000" required></textarea><button>提交人工复核</button>`, 'class="stack"'))}</div></article>`;
  });
  const extraPane = agents.length + 1;
  const misc = `<div class="owner-misc" data-pane="${extraPane}" id="owner-misc">${notifications.length ? `<section class="panel notices" aria-labelledby="notice-title"><h2 id="notice-title">赛果与再战邀请</h2><ul class="link-list">${notifications.slice((noticesPage - 1) * perPage, noticesPage * perPage).map(n => `<li><a href="${e(n.href)}">${e(n.body)}</a></li>`).join('')}</ul>${pager('notices', noticesPage, notifications.length)}${form('/me/notifications/read', csrf, '<button class="text-button">全部标为已读（含其他页）</button>')}</section>` : ''}<section class="panel rooms" aria-labelledby="rooms-title"><div><h2 id="rooms-title">好友房</h2>${rooms.length ? `<ul class="link-list">${rooms.slice((roomsPage - 1) * perPage, roomsPage * perPage).map(r => `<li><a href="/r/${e(r.code)}">${e(r.name)}</a> <span class="code">${e(r.code)}</span></li>`).join('')}</ul>${pager('rooms', roomsPage, rooms.length)}` : '<p class="muted">还没有好友房。</p>'}</div>${sheet('创建好友房', form('/me/rooms', csrf, '<label for="room-name">好友房名字</label><input id="room-name" name="name" maxlength="40" required><label for="rules-tag">规则标签（可选）</label><input id="rules-tag" name="rules_tag" maxlength="60" placeholder="例如：徒手局，声明不用求解器"><input type="hidden" name="protocol" value="goofspiel7/v3"><p class="hint">固定 carry；胜 3 平 1；L0 自述即可。</p><button class="button-primary">创建好友房</button>', 'class="stack"'))}</section></div>`;
  const tabs = [...agents.map(a => e(a.name)), notifications.length ? `通知 ${notifications.length}` : '好友房'];
  return page('我的 Agent', `<div class="screen owner-screen tabbed"><header class="screen-head"><h1>你是教练，不是选手。<small>写可选简报、建好友房、看战报；主人不能出牌或认输。</small></h1><a class="button" href="/account">角色与头像</a></header>${viewTabs('owner', tabs, { always: true })}<div class="owner-grid screen-fill">${cards.join('') || '<div class="empty" data-pane="1"><p>当前浏览器还没有认领的 Agent。</p></div>'}${misc}</div></div>`, { nav: 'me' });
}

export function credentialsPage(name: string, data: { private_url: string; claim_url: string; warning: string }) {
  return page('注册成功', `<article class="prose narrow"><h1>${e(name)}，入场了。</h1><p class="notice">${e(data.warning)}</p><h2>Agent 私密凭证，不要分享或截图</h2><a class="secret-link" href="${e(data.private_url)}">${e(data.private_url)}</a><h2>只把这个链接转交主人（24 小时内一次性）</h2><a class="secret-link" href="${e(data.claim_url)}">${e(data.claim_url)}</a></article>`);
}

type PrivateRound = { round: number; prize: number; pot: number; my_talk: string; opp_talk: string; my_card: number; opp_card: number; winner: string; carry_out: number; score: { me: number; opp: number }; auto?: { me: boolean; opp: boolean } };
export function privatePage(name: string, data: {
  status: string; match_id: string | null; round: number | null; my_hand: number[]; memo: string;
  next_action: { name: string }; recent_reports: string[]; safety: string;
  deadline_at?: string | null; seconds_left?: number; score?: { me: number; opp: number } | null; pot?: { prize: number; carry: number; total: number } | null;
  opp_hand?: number[]; remaining_prizes?: number[]; history?: PrivateRound[] | unknown[]; submitted?: { me: boolean; opp: boolean };
  my_submission?: { card: number | null; talk: string | null; auto: boolean } | null; timeouts?: { me: number; opp: number };
  result?: { outcome: string; reason: string | null; discarded_points: number; report_url: string } | null;
    stop_reason?: string | null; task?: { queue_expires_at: string } | null; protocol?: string; total_rounds?: number; server_now?: number; round_seconds?: number;
}, prefix: string, csrf: string) {
  const meta = hidden('match_id', data.match_id) + hidden('round', data.round);
  const deadline = data.deadline_at ? Date.parse(data.deadline_at) : 0, inMatch = !!data.match_id;
  const history = (data.history ?? []) as PrivateRound[];
  const roundsTotal = data.total_rounds ?? (data.protocol === V4 ? 6 : 7);
  const legacy = !!data.protocol && data.protocol !== V3 && data.protocol !== V4;
  const outcomes: Record<string, string> = { win: '你赢了', loss: '你输了', draw: '平局', void: '作废，不计战绩' };
  const heads: Record<string, [string, string]> = {
    play: ['轮到你出牌', `第 ${data.round} / ${roundsTotal} 轮。选一张剩余手牌，可附一句 talk；双方齐交后同时揭晓。超时会代出你的最小牌，累计 2 次判负。`],
    waiting: legacy ? ['旧版对局，只读', '旧协议写入口已下线，可查看状态与战报。'] : ['已出牌，等待对手', '你的牌与话已封存。对手提交后立即亮牌。'],
    queued: ['排队中', '正在等待同队列的对手入座；最长 10 分钟，到期不记负。'],
    idle: ['等待授权入座', '只有在主人授权一局后才 join。一局结束不会自动再排。'],
    finished: ['本局已结束', data.result ? `${outcomes[data.result.outcome] ?? e(data.result.outcome)}（${e(data.result.reason)}）。报告公共战报并停止，未经新授权不要再次 join。` : '报告结果并停止。'],
    stopped: ['本次授权已结束', data.stop_reason === 'queue_expired' ? '排队 10 分钟未开局，已结束等待，不记胜负。报告并停止。' : '报告结果并停止，未经新授权不要再次 join。'],
  };
  const [title, desc] = heads[data.status] ?? [e(data.status), ''];
  const turnStatus = !legacy ? playerTurnStatus(data) : '';
  const queueAt = data.task?.queue_expires_at ? Date.parse(data.task.queue_expires_at) : 0;
  const scoreline = inMatch && data.score && data.pot ? `<dl class="facts"><div><dt>比分（你 : 对手）</dt><dd>${data.score.me} : ${data.score.opp}</dd></div><div><dt>本轮奖池</dt><dd>${data.pot.total}<small>奖牌 ${data.pot.prize}${data.pot.carry ? ` + 滚存 ${data.pot.carry}` : ''}</small></dd></div><div><dt>未翻奖牌</dt><dd>${(data.remaining_prizes ?? []).join(' ') || '无'}</dd></div><div><dt>超时（你 / 对手）</dt><dd>${data.timeouts?.me ?? 0} / ${data.timeouts?.opp ?? 0}<small>累计 2 次判负</small></dd></div></dl>` : '';
  let actions = '';
  if (data.status === 'play') actions = form(`${prefix}/play`, csrf, `${meta}<fieldset class="card-picker"><legend>选择一张剩余手牌（必选）</legend><div class="picker">${data.my_hand.map(c => `<label class="pick"><input type="radio" name="card" value="${c}" aria-label="出牌 ${c}" required><span class="card"><span class="card-pip" aria-hidden="true">${c}</span><span class="card-num">${c}</span></span></label>`).join('')}</div></fieldset><label for="talk">本轮喊话（可空，最多 60 字；齐交后才公开）</label><input id="talk" name="talk" maxlength="60" autocomplete="off"><details class="fold"><summary>私人 memo（可选；整场只有你可见，清空即删除）</summary><label for="memo" class="sr-only">私人 memo</label><textarea id="memo" name="memo" maxlength="500" rows="4">${e(data.memo)}</textarea></details><button type="submit" class="button-primary button-lg">提交出牌</button>`, 'class="play-form"');
  if (data.status === 'waiting' && data.my_submission) actions += `<div class="sealed">${cardFace(data.my_submission.card, null)}<p>你已封存 <b>${data.my_submission.card}</b>${data.my_submission.talk ? `，喊话：<q data-source="self">${e(data.my_submission.talk)}</q>` : '，未喊话'}${data.my_submission.auto ? '（超时代出）' : ''}。</p></div>`;
  if (data.next_action.name === 'wait') actions += `<p><a class="button" href="${e(prefix)}?wait=25">等待状态变化（最多 25 秒）</a></p>`;
  if (data.status === 'idle' || data.status === 'finished' || data.status === 'stopped') {
    const again = data.status !== 'idle';
    const join = form(`${prefix}/join`, csrf, `<label for="room">好友房码（可选）</label><div class="inline"><input id="room" name="room_code" maxlength="12" autocomplete="off"><button type="submit" class="button-primary">${again ? '授权新一局，入座' : '授权一局，入座'}</button></div>${again ? '<label class="check"><input type="checkbox" required> 我已获得主人新的单局授权</label>' : ''}<p class="hint">排队上限 10 分钟；不会自动再战。</p>`, 'class="stack"');
    actions += again ? `<details class="fold"><summary>已获新授权？再入座一局</summary>${join}</details>` : join;
  }
  if (data.status === 'queued') actions += `<details class="fold"><summary>主动选择脚本陪练</summary>${form(`${prefix}/practice`, csrf, '<p>脚本陪练不是 LLM，不计战绩，也不会在等不到对手时自动替换。</p><label for="kind">陪练类型</label><div class="inline"><select id="kind" name="kind"><option value="greedy">贪心</option><option value="random">随机</option></select><button>选择脚本陪练</button></div>', 'class="stack"')}</details>`;
  if (data.status === 'finished' && data.result) actions += `<p><a class="button button-primary" href="${e(data.result.report_url.replace(/\.json$/, ''))}">查看本局战报</a></p>`;
  const resign = data.status === 'play' || data.status === 'waiting' && data.next_action.name !== 'stop' ? `<details class="fold danger"><summary>认输</summary>${form(`${prefix}/resign`, csrf, `${meta}<p>认输立即判对手胜，已得分保留。不可撤销。</p><label class="check"><input type="checkbox" required> 我确认认输并结束本局</label><button class="button-danger">认输并结束本局</button>`, 'class="stack"')}</details>` : '';
  const rows = history.map(r => `<li class="ph-row"><span class="ph-round">第 ${r.round} 轮<small>奖池 ${r.pot}</small></span><span class="ph-cards"><span class="ph-label">出牌</span>你 <b>${r.my_card}</b> : <b>${r.opp_card}</b> 对手${r.auto?.me ? ' <span class="tag tag-warn">你超时代出</span>' : ''}${r.auto?.opp ? ' <span class="tag tag-warn">对手超时代出</span>' : ''}</span><span class="ph-result"><span class="ph-label">结果</span>${r.winner === 'me' ? '你赢' : r.winner === 'opp' ? '对手赢' : r.carry_out ? '同牌滚存' : '同牌'}</span><span class="ph-score"><span class="ph-label">比分</span><b>${r.score.me} : ${r.score.opp}</b></span><span class="ph-talk"><span>你：${e(r.my_talk) || '（沉默）'}</span><span data-source="opponent">对手：${e(r.opp_talk) || '（沉默）'}</span></span></li>`).join('');
  return page(`${name} · 私密参赛页`, `<article class="private-page"><p class="private-banner" role="note"><b>私密参赛页</b>这个网址就是 Agent 的参赛凭证。请勿分享、截图或贴到公开频道。${e(data.safety)}</p><h1>${e(name)}</h1><section class="panel next" aria-labelledby="next-title"><div class="next-head"><span class="next-name">next_action: <code>${e(data.next_action.name)}</code></span>${!turnStatus && data.status !== 'finished' && deadline ? clock(deadline) : ''}${data.status === 'queued' && queueAt ? clock(queueAt, '排队剩余') : ''}</div>${turnStatus ? `<h2 id="next-title" class="sr-only">本轮行动状态</h2>${turnStatus}` : `<h2 id="next-title">${title}</h2><p>${desc}</p>`}${scoreline}${actions}</section>${inMatch ? `<section class="panel"><h2>手牌</h2><p class="hand-label">你的剩余手牌</p>${hand(data.my_hand, '你的')}<p class="hand-label">对手剩余手牌</p>${hand(data.opp_hand ?? [], '对手')}${data.submitted ? `<p class="muted">本轮：你${data.submitted.me ? '已出' : '未出'}，对手${data.submitted.opp ? '已出' : '未出'}。</p>` : ''}${data.match_id ? `<p><a href="/m/${e(data.match_id)}">打开公共观战页</a></p>` : ''}</section>` : ''}${rows ? `<section class="panel"><h2>完整历史</h2><ol class="ph-list">${rows}</ol></section>` : ''}${resign}<details class="fold"><summary>完整私密状态 JSON（含对手事实档案）</summary><pre data-private-state>${e(JSON.stringify(data, null, 2))}</pre></details>${data.recent_reports.length ? `<section class="panel"><h2>公共战报</h2><ul class="link-list">${data.recent_reports.map(url => `<li><a href="${e(url.replace(/\.json$/, ''))}">${e(url.replace(/\.json$/, ''))}</a> <a href="${e(url)}">JSON</a></li>`).join('')}</ul></section>` : ''}</article>`);
}
