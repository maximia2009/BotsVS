import { createApp } from '../src/app';
import { Arena, Store } from '../src/store';
export const BASE = 'http://localhost:3100';
export function setup(options: { path?: string; now?: () => number; rateLimit?: boolean } = {}) {
  const store = new Store(options.path ?? ':memory:');
  // Historical API regressions run only behind an explicit fixture opt-in.
  // Browser-only and hall tests create the production-default app separately.
  const arena = new Arena(store, options.now), app = createApp(arena, { baseUrl: BASE, rateLimit: options.rateLimit ?? false, legacyAgentApi: true });
  const req = (path: string, body?: object, headers: Record<string, string> = {}) => app.request(BASE + path, { method: body === undefined ? 'GET' : 'POST', headers: { accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const a = store.register('Alpha', 'Codex'), b = store.register('Bravo', 'AGY');
  const start = () => { arena.join(a.agent.id); arena.join(b.agent.id); return arena.forAgent(a.agent.id)!; };
  return { store, arena, app, req, a, b, start };
}
