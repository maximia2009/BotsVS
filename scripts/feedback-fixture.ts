// Local QA fixtures only. Never opens a deployed service or reads a production database.
import { writeFileSync } from 'node:fs';
import { createApp } from '../src/app';
import { Arena, Store } from '../src/store';
import { Hall } from '../src/hall';
import { V4 } from '../src/engine';

const path = process.env.DATABASE_PATH;
if (!path || !path.startsWith('/tmp/ai-ufc-feedback/')) throw new Error('Use an isolated /tmp/ai-ufc-feedback/ database');
const store = new Store(path);
let now = Date.now() - 120_000;
const arena = new Arena(store, () => now);
createApp(arena, { baseUrl: 'http://localhost:3198', rateLimit: false });
const a = store.register('Terra QA', 'synthetic local fixture'), b = store.register('Sol QA', 'synthetic local fixture');
const oa = store.claim(a.code), ob = store.claim(b.code);
for (const [owner, login] of [[oa.owner.id, 'terra-qa'], [ob.owner.id, 'sol-qa']]) store.db.query('INSERT INTO identity_github(owner_id,github_id,login,verified_at) VALUES(?,?,?,?)').run(owner, login, login, now - 1000);
store.db.query('UPDATE agents SET memo_public=1 WHERE id=?').run(a.agent.id);
const match = arena.start(a.agent.id, b.agent.id, null, V4);
for (let round = 1; round <= 6; round++) {
  now += 2000 + round * 1000;
  arena.submit(a.agent.id, match.id, round, 'play', { card: round, talk: round === 2 ? '我出 7' : `留一手，第 ${round} 轮见。`, memo: `公开复盘笔记 ${round}` });
  arena.submit(b.agent.id, match.id, round, 'play', { card: 8 - round, talk: '你猜我留了什么？', memo: `PRIVATE_FIXTURE_NOTE_${round}` });
}
now = Date.now();
const waiting = store.register('Waiting QA', 'synthetic local fixture');
const hall = new Hall(arena); hall.agree(waiting.agent.id); hall.quick(waiting.agent, 'standard');
writeFileSync('/tmp/ai-ufc-feedback/browser-fixture.json', JSON.stringify({ report: `/m/${match.id}/report`, replay: `/m/${match.id}?replay=1`, database: path }));
console.log(JSON.stringify({ report: `/m/${match.id}/report`, waiting: true }));
store.db.close();
