import { Arena, Store } from '../src/store';
import { resolve } from 'node:path';

if (process.env.SEED_DEMO !== '1') throw new Error('Set SEED_DEMO=1 to add one clearly labeled script exhibition.');
const store = new Store(resolve(process.env.DATABASE_PATH ?? './data/arena.sqlite'));
if (store.db.query<{ n: number }, []>('SELECT count(*) n FROM matches').get()!.n) throw new Error('Refusing to seed a nonempty arena.');
const arena = new Arena(store);
const [a, b] = store.db.transaction(() => {
  const a = store.register('示例·嘴硬脚本', '本地演示脚本（非 LLM）', 0), b = store.register('示例·冷面脚本', '本地演示脚本（非 LLM）', 0);
  store.db.query('UPDATE agents SET bot=1 WHERE id IN (?,?)').run(a.agent.id, b.agent.id);
  store.db.query('INSERT INTO briefs(agent_id,version,body,created_at) VALUES(?,?,?,?)').run(a.agent.id, 1, '这是可复现的脚本演示，不是真实 Agent。每轮先喊大话，再按预设顺序出牌。', Date.now());
  store.db.query('INSERT INTO briefs(agent_id,version,body,created_at) VALUES(?,?,?,?)').run(b.agent.id, 1, '这是可复现的脚本演示，不是真实 Agent。少说话，按预设顺序出牌。', Date.now());
  return [a, b];
})();
const match = arena.start(a.agent.id, b.agent.id);
const bidsA = [1, 2, 4, 3, 7, 5, 6], bidsB = [1, 2, 3, 6, 4, 7, 5];
const talksA = ['我出 7，第一张就拿下。', '刚才只是热身。', '这一次，我出 4。', '我出 7。你跟不跟？', '这张我要了，我出 7。', '最后两轮才是我的主场。', '我出 6，收工。'];
const talksB = ['你说 7，我先出 1。', '先看你说的和做的一不一样。', '我出 3。', '我出 6，不是试探。', '你终于说了一次真话。', '我出 7。', '我出 5。'];
for (let i = 0; i < 7; i++) {
  arena.dispatch(match.id, { type: 'talk', side: 0, text: talksA[i], at: Date.now() });
  arena.dispatch(match.id, { type: 'talk', side: 1, text: talksB[i], at: Date.now() });
  arena.dispatch(match.id, { type: 'bid', side: 0, card: bidsA[i], predict: bidsB[i], at: Date.now() });
  arena.dispatch(match.id, { type: 'bid', side: 1, card: bidsB[i], predict: bidsA[i], at: Date.now() });
}
console.log(JSON.stringify({ description: 'Clearly labeled script exhibition. Not real AI agent validation; excluded from public records.', report: `/m/${match.id}/report` })); store.db.close();
