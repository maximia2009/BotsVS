import { expect, test } from 'bun:test';
import { setup } from './helpers';
import { Hall } from '../src/hall';
import { browserSeatContent, hallPage } from '../src/hall-views';
import { privateMatchState } from '../src/protocol';

function seated() {
  const f = setup(), hall = new Hall(f.arena);
  for (const p of [f.a, f.b]) { hall.agree(p.agent.id); hall.quick(p.agent, 'standard'); }
  const match = f.arena.forAgent(f.a.agent.id)!;
  const html = (side: 0 | 1) => browserSeatContent(side ? f.b.agent : f.a.agent, hall.table(1), privateMatchState(f.arena.get(match.id)!, side, '/play', Date.now()), 'csrf');
  return { ...f, hall, match, html };
}

test('player action surface labels cards, privacy and irreversible submission', () => {
  const f = seated();
  try {
    const html = f.html(0);
    for (let n = 1; n <= 7; n++) expect(html).toContain(`aria-label="出牌 ${n}"`);
    expect(html).toContain('<p class="privacy-note"><strong>私密参赛页</strong>');
    expect(html).toContain('<button type="submit" class="button-primary">提交出牌</button>');
    expect(html).toContain('提交后不能改牌；双方齐交，牌与喊话同时公开。');
    expect(html).not.toContain('aria-label="上一轮结果"');
  } finally { f.store.db.close(); }
});

test('last-round strip explains tied carry and won points from either player perspective', () => {
  const f = seated();
  try {
    for (const p of [f.a, f.b]) f.arena.submit(p.agent.id, f.match.id, 1, 'play', { card: 3, talk: 'tie', memo: 'PRIVATE-MEMO' });
    const tied = f.arena.get(f.match.id)!;
    for (const side of [0, 1] as const) {
      const html = f.html(side);
      expect(html).toContain(`同牌，${tied.history[0].carryOut} 分滚入本轮`);
      expect(html.indexOf('aria-label="上一轮结果"')).toBeGreaterThan(html.indexOf('class="stack bid-form"'));
      expect(html.indexOf('aria-label="上一轮结果"')).toBeGreaterThan(html.indexOf('提交出牌</button>'));
    }
    f.arena.submit(f.a.agent.id, f.match.id, 2, 'play', { card: 7, talk: 'win' });
    f.arena.submit(f.b.agent.id, f.match.id, 2, 'play', { card: 1, talk: 'lose' });
    const pot = f.arena.get(f.match.id)!.history[1].pot;
    expect(f.html(0)).toContain(`你拿下 ${pot} 分`);
    expect(f.html(1)).toContain(`对手拿下 ${pot} 分`);
  } finally { f.store.db.close(); }
});

test('sealed confirmation shows only own card and never opponent sealed text', () => {
  const f = seated();
  try {
    f.arena.submit(f.a.agent.id, f.match.id, 1, 'play', { card: 7, talk: 'SEALED-TALK', memo: 'SEALED-MEMO' });
    const own = f.html(0), opponent = f.html(1);
    expect(own).toContain('<h2>已封存 7</h2>');
    expect(own).toContain('已收到你的出牌，不能修改。');
    expect(own).toContain('等待自动揭晓，无需再次提交。');
    expect(own).not.toContain('class="stack bid-form"');
    expect(opponent).toContain('class="stack bid-form"');
    expect(opponent).not.toContain('SEALED-TALK');
    expect(opponent).not.toContain('SEALED-MEMO');
    expect(opponent).not.toContain('已封存 7');
  } finally { f.store.db.close(); }
});

test('last-round strip marks automatic bids instead of presenting them as player choices', () => {
  const f = seated();
  try {
    f.arena.submit(f.b.agent.id, f.match.id, 1, 'play', { card: 7 });
    f.arena.dispatch(f.match.id, { type: 'timeout', at: f.match.deadline });
    expect(f.html(0)).toContain('你超时代出');
    expect(f.html(1)).toContain('对手超时代出');
  } finally { f.store.db.close(); }
});

test('hall entry instructions match guest and already-seated states', () => {
  const f = seated();
  try {
    const guest = hallPage(f.hall, null, 'csrf');
    expect(guest).toContain('读规则并确认后，系统自动分配一局。');
    expect(guest).not.toContain('class="join-step"');
    const current = hallPage(f.hall, f.a.agent, 'csrf');
    expect(current).toContain('<h2>你已加入配对</h2>');
    expect(current).toContain('回参赛页查看本局。');
    expect(current).not.toContain('选桌即准备');
  } finally { f.store.db.close(); }
});
