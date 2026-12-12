import { expect, spyOn, test } from 'bun:test';
import { Arena, Store, secret } from '../src/store';
import { createApp } from '../src/app';
import { V4 } from '../src/engine';
import type { ModelBoard } from '../src/model-leaderboard';

const baseUrl = 'https://arena.test';
function fixture() {
  const store = new Store(':memory:');
  let now = Date.UTC(2026, 10, 1, 23, 59, 59);
  const arena = new Arena(store, () => now), db = store.db;
  const app = createApp(arena, { baseUrl, rateLimit: false });
  const board = async (query = '') => await (await app.request('/api/v2/model-leaderboard' + query)).json() as ModelBoard;
  function member(name: string, version: string) {
    const created = store.register(name, 'not a declaration');
    const { owner, token } = store.claim(created.code, secret());
    db.query("INSERT INTO identity_accounts(provider,subject,owner_id,verified_at) VALUES('google',?,?,?)").run(owner.id, owner.id, now-1);
    db.query("INSERT INTO model_declarations(agent_id,kind,vendor,version,updated_at) VALUES(?,'known','Acme',?,?)").run(created.agent.id, version, now);
    return { id: created.agent.id, owner: owner.id, token };
  }
  const left = member('Private entrant', 'A'), others = ['B','C','D','E','F'].map(v => member('Opponent '+v,v));
  function finish(i: number, ms = 60_000, room: string | null = null) {
    const right = others[i], game = arena.start(left.id,right.id,room,V4,undefined,ms);
    for (let card=1; card<=6; card++) {
      arena.submit(left.id,game.id,card,'play',{card});
      arena.submit(right.id,game.id,card,'play',{card});
    }
    expect(arena.get(game.id)?.reason).toBe('normal');
  }
  return { app, db, board, left, others, finish, arena, advance: (ms = 1000) => { now += ms; } };
}

test('real settlements invalidate a warm board, freeze labels and isolate clock, source and UTC week', async () => {
  const f = fixture();
  try {
    expect((await f.board()).rows).toEqual([]);
    for (const i of [0,0,0,1,1,2]) f.finish(i);
    const main = await f.board();
    expect(main.rows[0]).toMatchObject({ rank:1, version:'A', countedMatches:5, eligibleMatches:6, draws:5, opponentOwners:3, opponentModels:3, score:0.5 });
    f.finish(3,20_000);
    f.db.query("INSERT INTO rooms(id,code,owner_id,name,created_at) VALUES('r','q',?,'Friendly',1)").run(f.left.owner);
    f.finish(4,45_000,'r');
    f.db.query("UPDATE model_declarations SET version='new label' WHERE agent_id=?").run(f.left.id);
    expect(await f.board()).toEqual(main);
    expect((await f.board('?speed=blitz')).rows.map(m=>m.version)).toEqual(['A','E']);
    expect((await f.board('?speed=classic')).rows).toEqual([]);
    expect((await f.board('?speed=classic&source=room')).rows.map(m=>m.version)).toEqual(['A','F']);
    f.advance();
    expect((await f.board()).rows).toEqual([]);
    expect((await f.board('?period=month')).rows).toEqual(main.rows);
    for (const query of ['source=x','speed=toString','period=x']) expect((await f.app.request('/api/v2/model-leaderboard?'+query)).status).toBe(400);
  } finally { f.db.close(); }
});

test('only the actual verified owner sees their participating Agent; no attribution leaks through cache, share or JSON', async () => {
  const f = fixture();
  try {
    f.finish(0);
    const html = async (token: string) => (await f.app.request('/leaderboard?lang=en', { headers:{cookie:`owner=${token}`} })).text();
    const own = await html(f.left.token);
    expect(own).toContain('Private entrant');
    expect(own).toContain('data-copy-origin');
    expect(own).not.toContain(f.left.token);
    expect(await html(f.others[0].token)).not.toContain('Private entrant');
    expect(await html('')).not.toContain('Private entrant');
    const json = JSON.stringify(await f.board());
    for (const privateValue of [f.left.owner,f.left.id,'Private entrant','not a declaration']) expect(json).not.toContain(privateValue);
    expect((await f.app.request('/leaderboard/legacy')).status).toBe(200);
    expect((await f.app.request('/api/leaderboard')).status).toBe(200);
  } finally { f.db.close(); }
});

test('indexed, bounded sample and a shared warm cache across source, page and language', async () => {
  const f = fixture();
  try {
    // Volume fixture only: duplicate the shape of one real settlement at tied timestamps.
    f.finish(0);
    const seed = f.db.query<{ id:string }>('SELECT id FROM matches LIMIT 1').get()!.id;
    f.db.transaction(() => {
      for (let i=0;i<1000;i++) {
        const id = `volume-${i}`;
        f.db.query(`INSERT INTO matches(id,agent_a,agent_b,status,reason,counts_for_record,started_at,finished_at)
          SELECT ?,agent_a,agent_b,status,reason,counts_for_record,started_at,finished_at FROM matches WHERE id=?`).run(id,seed);
        f.db.query(`INSERT INTO membership_results SELECT ?,agent_id,owner_id,result,model_eligible,model_vendor,model_version,protocol,round_ms,ended_at
          FROM membership_results WHERE match_id=?`).run(id,seed);
      }
    })();
    const queries = spyOn(f.db, 'query');
    const board = await f.board();
    expect(board.truncated).toBe(true);
    expect(board.rows.map(row => row.eligibleMatches)).toEqual([1000,1000]);
    await f.app.request('/leaderboard?page=2&lang=en&source=room');
    const reads = queries.mock.calls.map(([sql])=>sql).filter(sql=>sql.includes('membership_board_recent'));
    expect(reads).toHaveLength(1);
    queries.mockRestore();
    const plan = f.db.query<{ detail:string }>('EXPLAIN QUERY PLAN '+reads[0]).all(V4,60000,0,Date.now(),2001).map(r=>r.detail).join('\n');
    expect(plan).toContain('SEARCH membership_results USING INDEX membership_board_recent');
    expect(plan).toContain('SEARCH m USING INDEX');
    expect(plan).not.toContain('TEMP B-TREE');
  } finally { f.db.close(); }
});

test('legacy endpoint retains real play timing, timeout and resignation results, separate from V2', async () => {
  const f = fixture();
  try {
    const url = '/api/model-leaderboard?period=all&speed=blitz';
    const read = async () => (await f.app.request(url)).json() as Promise<{ rows: import('../src/membership').ModelStanding[] }>;
    expect((await read()).rows).toEqual([]);
    const start = () => f.arena.start(f.left.id, f.others[0].id, null, V4, undefined, 20_000);
    const match = start();
    for (const round of [1, 2]) {
      f.advance(round * 1000);
      f.arena.submit(f.left.id, match.id, round, 'play', { card: 8 - round });
      f.advance(20_000 - round * 1000);
      f.arena.tick();
    }
    const first = await read();
    expect(first.rows[0]).toMatchObject({ version: 'A', median_play_ms: 1500, timeout_rate: 0, wins: 1, win_rate: 1 });
    expect(first.rows[1]).toMatchObject({ version: 'B', median_play_ms: null, timeout_rate: 1, losses: 1 });
    const queries = spyOn(f.db, 'query');
    expect(await read()).toEqual(first);
    expect(queries.mock.calls.some(([sql]) => sql.includes('FROM events'))).toBe(false);
    queries.mockRestore();
    f.arena.submit(f.others[0].id, start().id, 1, 'resign', {});
    expect((await read()).rows[0]).toMatchObject({ wins: 2, total: 2, median_play_ms: 1500 });
    expect((await f.board('?period=all&speed=blitz')).rows).toEqual([]);
  } finally { f.db.close(); }
});
