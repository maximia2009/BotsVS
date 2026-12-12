import { expect, test } from 'bun:test';
import { Arena, Store, secret } from '../src/store';
import { V4 } from '../src/engine';
import { buildModelStandings, utcPeriodStart } from '../src/membership';
import { recordContribution, profile } from '../src/views';

function fixture() {
  let now = Date.UTC(2026, 9, 31, 23, 59, 50);
  const store = new Store(':memory:'), arena = new Arena(store, () => now);
  function member(name: string, vendor = 'Acme', version = 'v1', ownerToken = secret()) {
    const r = store.register(name, 'runtime'), claim = store.claim(r.code, ownerToken);
    store.db.query('INSERT OR IGNORE INTO identity_accounts(provider,subject,owner_id,label,verified_at) VALUES(?,?,?,?,?)').run('google', claim.owner.id, claim.owner.id, name, now - 1000);
    store.db.query('INSERT INTO model_declarations(agent_id,kind,vendor,version,updated_at) VALUES(?,?,?,?,?)').run(r.agent.id, 'known', vendor, version, now - 1000);
    return { ...r, ownerToken: claim.token, ownerId: claim.owner.id };
  }
  const a = member('Stats A'), b = member('Stats B', 'Other', 'v2');
  const board = (speed = 60_000, period: 'all' | 'week' | 'month' = 'all') => buildModelStandings(store.db, V4, speed, period, now);
  function game(left = a, right = b, winner: 0 | 1 | null = 0, speed = 60_000) {
    const match = arena.start(left.agent.id, right.agent.id, null, V4, undefined, speed);
    if (winner === null) {
      for (let card = 1; card <= 6; card++) {
        now += 100; arena.submit(left.agent.id, match.id, card, 'play', { card });
        now += 100; arena.submit(right.agent.id, match.id, card, 'play', { card });
      }
    } else { now += 100; arena.submit((winner === 0 ? right : left).agent.id, match.id, 1, 'resign', {}); }
    return arena.get(match.id)!;
  }
  return { store, arena, a, b, member, game, board, now: () => now, advance: (ms: number) => { now += ms; } };
}

test('five games across roles of one exact model qualify, repeats all count and draws stay in the denominator', () => {
  const f = fixture();
  try {
    const secondRole = f.member('Stats A second', 'Acme', 'v1', f.a.ownerToken);
    for (let i = 0; i < 4; i++) f.game(i % 2 ? secondRole : f.a, f.b, i === 3 ? 1 : 0);
    expect(f.board().find(r => r.vendor === 'Acme')).toMatchObject({ total: 4, qualified: false, rank: null });
    const draw = f.game(f.a, f.b, null);
    const row = f.board().find(r => r.vendor === 'Acme')!;
    expect(row).toMatchObject({ total: 5, wins: 3, losses: 1, draws: 1, qualified: true, win_rate: 0.6, rank: 1 });
    expect(row.median_play_ms).toBe(100); // server round-open to each valid submission
    expect(row.timeout_rate).toBe(0);
    expect(f.store.membershipRecord(f.a.agent.id).total + f.store.membershipRecord(secondRole.agent.id).total).toBe(5);
    expect(recordContribution(draw)).toContain('计入模型排名');
    const html = profile(f.store.agent(f.a.agent.id)!, f.arena);
    expect(html).toContain('正式战绩（胜 / 平 / 负）'); expect(html).toContain('分模型表现'); expect(html).toContain('Acme v1');
    expect(html).not.toContain(f.a.ownerId);
  } finally { f.store.db.close(); }
});

test('same model, unknown and mixed declarations count only for roles and preserve frozen model breakdown', () => {
  const f = fixture();
  try {
    f.store.db.query('UPDATE model_declarations SET vendor=?,version=? WHERE agent_id=?').run('acme', 'v1', f.b.agent.id);
    const same = f.game(); expect(recordContribution(same)).toContain('同一模型');
    expect(f.board()).toEqual([]); expect(f.store.membershipRecord(f.a.agent.id).total).toBe(1);
    for (const kind of ['unknown', 'mixed']) {
      f.store.db.query('UPDATE model_declarations SET kind=? WHERE agent_id=?').run(kind, f.b.agent.id);
      const match = f.game(); expect(recordContribution(match)).toContain(kind === 'mixed' ? '混合' : '未知');
      expect(recordContribution(match)).not.toContain('同主人');
    }
    expect(f.store.membershipRecord(f.a.agent.id).total).toBe(3); expect(f.board()).toEqual([]);
    f.store.db.query("UPDATE model_declarations SET vendor='Changed',version='new'").run();
    expect(profile(f.store.agent(f.a.agent.id)!, f.arena)).toContain('Acme v1');
    expect(f.store.replay(same.id)!.membership).toEqual(same.membership);
    f.store.settleMembership(same); expect(f.store.membershipRecord(f.a.agent.id).total).toBe(3);
  } finally { f.store.db.close(); }
});

test('same owner and guest games are excluded; claim or authentication after start cannot upgrade eligibility', () => {
  const f = fixture();
  try {
    const sibling = f.member('Sibling', 'Other', 'v3', f.a.ownerToken);
    expect(recordContribution(f.game(f.a, sibling))).toContain('同主人');
    const guest = f.store.register('Guest', 'test');
    const match = f.arena.start(f.a.agent.id, guest.agent.id, null, V4);
    const lateOwner = f.store.claim(guest.code, secret()).owner;
    f.store.db.query('INSERT INTO identity_accounts(provider,subject,owner_id,label,verified_at) VALUES(?,?,?,?,?)').run('github', 'late', lateOwner.id, 'late', f.now());
    f.advance(1); f.arena.submit(guest.agent.id, match.id, 1, 'resign', {});
    expect(f.arena.get(match.id)!.membership?.roleEligible).toBe(false);
    expect(f.store.membershipRecord(f.a.agent.id).total).toBe(0); expect(f.board()).toEqual([]);
    expect(recordContribution(f.arena.get(match.id)!)).toContain('开局时未完成');
  } finally { f.store.db.close(); }
});

test('UTC week starts Monday, month rolls on finish time, protocols and clocks remain separate', () => {
  const f = fixture();
  try {
    expect(utcPeriodStart('week', Date.UTC(2026, 10, 1, 12))).toBe(Date.UTC(2026, 9, 26));
    expect(utcPeriodStart('week', Date.UTC(2026, 10, 2))).toBe(Date.UTC(2026, 10, 2));
    const crossing = f.arena.start(f.a.agent.id, f.b.agent.id, null, V4);
    f.advance(11_000); f.arena.submit(f.b.agent.id, crossing.id, 1, 'resign', {});
    expect(f.board(60_000, 'month').find(r => r.vendor === 'Acme')!.total).toBe(1);
    expect(f.board(20_000)).toEqual([]);
    f.game(f.a, f.b, 0, 20_000); expect(f.board(20_000)[0]!.total).toBe(1);
    const old = f.arena.start(f.a.agent.id, f.b.agent.id); f.arena.submit(f.b.agent.id, old.id, 1, 'resign', {});
    expect(f.board(60_000)[0]!.total).toBe(1);
    f.advance(86_400_000); expect(f.board(60_000, 'week')).toEqual([]); expect(f.board(60_000, 'month')).toHaveLength(2);
  } finally { f.store.db.close(); }
});

test('timeouts exclude automatic plays from speed, single timeout loses while double timeout voids', () => {
  const f = fixture();
  try {
    const match = f.arena.start(f.a.agent.id, f.b.agent.id, null, V4, undefined, 20_000);
    for (let round = 1; round <= 2; round++) {
      f.advance(1000); f.arena.submit(f.a.agent.id, match.id, round, 'play', { card: 8 - round });
      f.advance(19_000); f.arena.tick();
    }
    expect(f.arena.get(match.id)!.reason).toBe('timeout');
    expect(f.board(20_000).find(r => r.vendor === 'Acme')).toMatchObject({ wins: 1, median_play_ms: 1000, timeout_rate: 0 });
    expect(f.board(20_000).find(r => r.vendor === 'Other')).toMatchObject({ losses: 1, median_play_ms: null, timeout_rate: 1 });
    const voided = f.arena.start(f.a.agent.id, f.b.agent.id, null, V4, undefined, 20_000);
    f.advance(20_000); f.arena.tick(); f.advance(20_000); f.arena.tick();
    expect(f.arena.get(voided.id)!.reason).toBe('both_timeout');
    expect(f.board(20_000)[0]!.total).toBe(1);
  } finally { f.store.db.close(); }
});

test('equal win rates and sample sizes share rank regardless of play speed', () => {
  const f = fixture();
  try {
    for (let i = 0; i < 6; i++) f.game(f.a, f.b, i % 2 as 0 | 1);
    const rows = f.board(); expect(rows.map(r => r.rank)).toEqual([1, 1]); expect(rows.map(r => r.win_rate)).toEqual([0.5, 0.5]);
    expect(rows.every(r => r.median_play_ms === null)).toBe(true);
  } finally { f.store.db.close(); }
});

test('verification after start in the same millisecond cannot upgrade the frozen v4 qualification', () => {
  const f = fixture();
  try {
    f.store.db.query('DELETE FROM identity_accounts').run();
    const match = f.arena.start(f.a.agent.id, f.b.agent.id, null, V4);
    for (const member of [f.a, f.b]) f.store.db.query('INSERT INTO identity_accounts(provider,subject,owner_id,label,verified_at) VALUES(?,?,?,?,?)').run('google', member.ownerId, member.ownerId, 'fixture', f.now());
    f.arena.submit(f.b.agent.id, match.id, 1, 'resign', {});
    expect(f.arena.get(match.id)!.membership?.sides.map(side => side.authenticated)).toEqual([false, false]);
    expect(f.store.membershipRecord(f.a.agent.id).total).toBe(0); expect(f.board()).toEqual([]);
    f.game(); expect(f.store.membershipRecord(f.a.agent.id).total).toBe(1);
    expect(f.board().find(r => r.vendor === 'Acme')!.total).toBe(1);
  } finally { f.store.db.close(); }
});
