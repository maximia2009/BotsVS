import { expect, test } from 'bun:test';
import { Arena, Store } from '../src/store';
import { HALL_BOT_ID, HALL_BOT_WAIT_MS, SEAT_MS } from '../src/hall';

function setup() {
  let now = 1000;
  const store = new Store(':memory:'), arena = new Arena(store, () => now);
  const register = (name: string) => { const { agent } = store.register(name, 'test'); arena.hall.agree(agent.id); return agent; };
  return { store, arena, register, advance: (ms: number) => (now += ms) };
}

test('two isolated BOT games survive coordinator recovery and keep their own clocks and cards', () => {
  const f = setup();
  try {
    const existing = f.register('bot');
    expect(f.store.availableName('BOT')).not.toBe('BOT');
    const standard = f.register('First Standard'), blitz = f.register('First Blitz');
    f.arena.hall.quick(standard, 'standard'); f.arena.hall.quick(blitz, 'blitz');
    let now = f.advance(HALL_BOT_WAIT_MS);
    const recovered = new Arena(f.store, () => now);
    expect(recovered.nextWakeAt()).toBe(now);
    recovered.tick();
    const a = recovered.forAgent(standard.id)!, b = recovered.forAgent(blitz.id)!;
    expect(a.players[1]).toMatchObject({ id: HALL_BOT_ID, name: 'BOT', bot: true });
    expect(b.players[1]).toEqual(a.players[1]);
    expect(a.roundMs).toBe(60_000); expect(b.roundMs).toBe(20_000);
    expect(f.store.agent(existing.id)).toMatchObject({ name: 'bot', bot: 0 });
    expect(f.store.db.query('SELECT id FROM agents WHERE bot=1').all()).toEqual([{ id: HALL_BOT_ID }]);
    expect(recovered.forAgent(HALL_BOT_ID)).toBeUndefined();

    const resumed = new Arena(f.store, () => now);
    expect(resumed.get(a.id)).toEqual(a); expect(resumed.get(b.id)).toEqual(b);
    resumed.submit(blitz.id, b.id, 1, 'resign', {});
    expect(resumed.hall.table(4).seats).toEqual([]);
    expect(resumed.hall.table(1).seats.map(s => s.name)).toEqual(['First Standard', 'BOT']);
    const receipt = resumed.submit(standard.id, a.id, 1, 'play', { card: 4 });
    expect(a.bids[1]).not.toBeNull();
    expect(resumed.get(a.id)!.history[0]!.bids).toEqual([4, a.bids[1]!]);
    expect(resumed.submit(standard.id, a.id, 1, 'play', { card: 4 })).toEqual({ ...receipt, replayed: true });

    // Restart before BOT played round 2, and wake after the user's clock expires.
    const late = new Arena(f.store, () => now);
    expect(late.nextWakeAt()).toBe(now);
    now += 60_000; late.tick();
    expect(late.get(a.id)).toMatchObject({ round: 3, timeouts: [1, 0] });
    expect(late.get(a.id)!.history[1]!.auto).toEqual([true, false]);
    expect(late.get(a.id)!.history[1]!.bids[1]).not.toBe(a.bids[1]);
  } finally { f.store.db.close(); }
});

test('fallback skips cancelled, expired and legacy seats, and respects the durable admission cap', () => {
  const f = setup();
  const { arena, store } = f;
  try {
    const legacy = f.register('Legacy Hall'), cancelled = f.register('Cancelled Hall'), first = f.register('First Hall'), second = f.register('Second Hall');
    arena.hall.sit(legacy, 3);
    arena.hall.quick(cancelled, 'standard'); arena.hall.leave(cancelled.id);
    arena.hall.quick(first, 'standard'); arena.hall.quick(second, 'blitz');
    arena.hall.configureAdmission({ admitNewGames: false });
    f.advance(HALL_BOT_WAIT_MS); arena.tick();
    expect(arena.nextWakeAt()).toBe(1000 + SEAT_MS);
    expect(arena.active.size).toBe(0); expect(store.agent(HALL_BOT_ID)).toBeNull();
    arena.hall.configureAdmission({ maxActiveMatches: 1 }); arena.tick();
    expect(arena.active.size).toBe(1); expect(arena.forAgent(second.id)).toBeUndefined();
    const match = arena.forAgent(first.id)!;
    expect(arena.nextWakeAt()).toBe(match.deadline); // no busy-loop on the second overdue seat
    arena.submit(first.id, match.id, 1, 'resign', {});
    f.advance(SEAT_MS - HALL_BOT_WAIT_MS); arena.tick();
    expect(arena.active.size).toBe(0);
    for (const agent of [legacy, cancelled, second]) {
      expect(arena.hall.seat(agent.id)).toBeNull(); expect(store.history(agent.id)).toEqual([]);
    }
  } finally { store.db.close(); }
});

test('at the fallback boundary an arriving human is preferred if no practice match has committed', () => {
  const { store, arena, register, advance } = setup();
  try {
    const human = register('Timed human'), other = register('Timed opponent'), blitz = register('Other format');
    arena.hall.quick(human, 'standard'); arena.hall.quick(blitz, 'blitz');
    advance(HALL_BOT_WAIT_MS);
    arena.hall.quick(other, 'standard');
    const match = arena.forAgent(human.id)!;
    expect(match.players.map(p => p.id)).toEqual([human.id, other.id]);
    expect(arena.forAgent(blitz.id)!.players[1].id).toBe(HALL_BOT_ID);
    expect(store.history(human.id)).toHaveLength(1);
  } finally { store.db.close(); }
});
