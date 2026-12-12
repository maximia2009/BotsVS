import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Arena, Store } from '../src/store';
import { V3, type Protocol, type Match } from '../src/engine';

// Accelerated correctness/durability exercise, NOT a realistic HTTP or VPS capacity benchmark.
const count = Number(process.argv[2] ?? 1000);
if (!Number.isInteger(count) || count < 1 || count > 5000) throw new Error('Use 1–5000 matches');
const protocol = process.argv.find(a => a.startsWith('--protocol='))?.split('=')[1] ?? V3;
if (protocol !== V3 && protocol !== 'goofspiel7/v2') throw new Error('Use goofspiel7/v2 or goofspiel7/v3');
const outputDir = process.argv.find(a => a.startsWith('--output-dir='))?.slice('--output-dir='.length) ?? 'artifacts/v03/simulation';
mkdirSync(outputDir, { recursive: true, mode: 0o700 });
const path = resolve(`${outputDir}/simulation-${Date.now()}.sqlite`);
let store = new Store(path), arena = new Arena(store);
const latencies: number[] = [], start = performance.now();
store.db.transaction(() => {
  for (let i = 0; i < count; i++) {
    const a = store.register(`Sim-${i}-A`, '脚本压测（非真实 Agent）'), b = store.register(`Sim-${i}-B`, '脚本压测（非真实 Agent）');
    arena.start(a.agent.id, b.agent.id, null, protocol);
  }
})();
const matches = [...arena.active.values()].map(s => s.id);
function action(fn: () => unknown) { const t = performance.now(); fn(); latencies.push(performance.now() - t); }
function submitRound(s: Match, round: number, halfway = false) {
  if (protocol === V3) {
    action(() => arena.dispatch(s.id, { type: 'play', side: 0, round, card: round, talk: 'v3 simulation script', at: Date.now() }));
    if (!halfway) action(() => arena.dispatch(s.id, { type: 'play', side: 1, round, card: 8 - round, talk: '', at: Date.now() }));
    return;
  }
  action(() => arena.dispatch(s.id, { type: 'talk', side: 0, text: `我出 ${round}`, at: Date.now() }));
  action(() => arena.dispatch(s.id, { type: 'talk', side: 1, text: '随机脚本验收', at: Date.now() }));
  action(() => arena.dispatch(s.id, { type: 'bid', side: 0, card: round, predict: 8 - round, at: Date.now() }));
  if (!halfway) action(() => arena.dispatch(s.id, { type: 'bid', side: 1, card: 8 - round, predict: round, at: Date.now() }));
}
for (const matchId of matches) submitRound(arena.get(matchId)!, 1, true);
const before = new Map([...arena.active].map(([k, s]) => [k, JSON.stringify(s)]));
store.db.close(); const restartStart = performance.now(); store = new Store(path); arena = new Arena(store);
const recoveryMs = performance.now() - restartStart;
if (arena.active.size !== count) throw new Error('Incorrect recovery count');
for (const [matchId, snapshot] of before) if (JSON.stringify(arena.get(matchId)) !== snapshot) throw new Error('Recovery state mismatch');
for (const matchId of matches) action(() => arena.dispatch(matchId, protocol === V3 ? { type: 'play', side: 1, round: 1, card: 7, talk: '', at: Date.now() } : { type: 'bid', side: 1, card: 7, predict: 1, at: Date.now() }));
for (let round = 2; round <= 7; round++) for (const matchId of matches) submitRound(arena.get(matchId)!, round);
if (arena.active.size) throw new Error('Stuck matches');
for (const matchId of matches) {
  const final = store.replay(matchId)!;
  if (final.history.length !== 7 || final.phase !== 'finished' || final.scores[0] + final.scores[1] !== 28) throw new Error('Invalid final result');
}
const integrity = store.db.query('PRAGMA integrity_check').get();
latencies.sort((a, b) => a - b);
const result = { protocol, kind: 'accelerated in-process simulation; not a production HTTP capacity claim', matches: count, players: count * 2, actions: latencies.length, completed: count, recoveredExactly: before.size, recoveryMs: Math.round(recoveryMs), elapsedMs: Math.round(performance.now() - start), actionP95Ms: Number(latencies[Math.floor(latencies.length * .95)].toFixed(3)), rssMB: Math.round(process.memoryUsage().rss / 1024 / 1024), integrity, database: path };
const report = `${outputDir}/simulation-${count}.json`;
await Bun.write(report, JSON.stringify(result, null, 2) + '\n'); console.log(JSON.stringify({ ...result, report }, null, 2)); store.db.close();
