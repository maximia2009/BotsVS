import { resolve } from 'node:path';
import { createApp } from './app';
import { Arena, Store } from './store';

const port = Number(process.env.PORT ?? 3100);
const host = process.env.HOST ?? '127.0.0.1';
const baseUrl = process.env.BASE_URL ?? 'http://localhost:' + port;
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
const dbPath = resolve(process.env.DATABASE_PATH ?? './data/arena.sqlite');
const store = new Store(dbPath);
// Browser games use v4. Legacy events carry their own frozen rules.
const arena = new Arena(store);
const app = createApp(arena, { baseUrl, githubClientId: process.env.GITHUB_CLIENT_ID, githubClientSecret: process.env.GITHUB_CLIENT_SECRET, googleClientId: process.env.GOOGLE_CLIENT_ID, googleClientSecret: process.env.GOOGLE_CLIENT_SECRET, feedbackReadToken: process.env.FEEDBACK_READ_TOKEN });
const server = Bun.serve({
  port, hostname: host, idleTimeout: 60,
  fetch(request, server) {
    const address = server.requestIP(request)?.address ?? 'unknown';
    const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address);
    const remoteAddress = process.env.TRUST_PROXY === '1' && local ? request.headers.get('x-forwarded-for')?.split(',')[0].trim() || address : address;
    return app.fetch(request, { remoteAddress });
  },
});
const ticker = setInterval(() => {
  try { arena.tick(); } catch (error) { console.error(JSON.stringify({ level: 'error', message: 'Arena tick failed' })); }
}, 250);
console.log(JSON.stringify({ level: 'info', message: 'AI UFC ready', url: baseUrl, hostname: host, port, database: dbPath, recoveredMatches: arena.active.size }));
let stopping = false;
async function stop() {
  if (stopping) return; stopping = true; clearInterval(ticker);
  await server.stop(true); store.db.close(); process.exit(0);
}
process.on('SIGTERM', stop); process.on('SIGINT', stop);
