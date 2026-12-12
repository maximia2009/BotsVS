import { expect, test } from 'bun:test';
import { createApp } from '../src/app';
import { V3 } from '../src/engine';
import { setup } from './helpers';

const expected = ['GET /healthz', 'GET /hall/live.json', 'HEAD /static/arena.css', 'HEAD /static/arena.js', 'HEAD /static/lilita-one.ttf'];

async function runSmoke(args: string[]) {
  const child = Bun.spawn(['bun', 'scripts/public-smoke.ts', ...args], { stdout: 'pipe', stderr: 'pipe' });
  const [code, out, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out, error };
}

test('release smoke uses the current app, v4 health, and only the public read allowlist', async () => {
  const fixture = setup();
  const calls: string[] = [];
  const app = createApp(fixture.arena, { baseUrl: 'http://localhost', rateLimit: false });
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(request) {
    calls.push(`${request.method} ${new URL(request.url).pathname}`);
    return app.fetch(request);
  } });
  try {
    const result = await runSmoke([server.url.origin]);
    expect(result.code).toBe(0);
    expect(result.error).toBe('');
    expect(calls.sort()).toEqual([...expected].sort());
  } finally { server.stop(true); fixture.store.db.close(); }
});

test('release smoke rejects stale health, duplicate tables, wrong MIME and redirects without following them', async () => {
  const calls: string[] = [];
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(request) {
    const path = new URL(request.url).pathname;
    calls.push(path);
    switch (path) {
      case '/healthz': return Response.json({ ok: true, protocols: [V3] });
      case '/hall/live.json': return Response.json({ tables: [1, 2, 3, 4, 5, 5].map(number => ({ number })) });
      case '/static/arena.css': return new Response(null, { headers: { 'Content-Type': 'text/html' } });
      case '/static/arena.js': return new Response(null, { status: 302, headers: { Location: '/must-not-request' } });
      default: return new Response(null, { status: 404 });
    }
  } });
  try {
    const result = await runSmoke([server.url.origin]);
    expect(result.code).toBe(1);
    expect(result.error).toContain('/healthz: missing protocol');
    expect(result.error).toContain('/hall/live.json: expected tables');
    expect(result.error).toContain('/static/arena.css: expected text/css');
    expect(result.error).toContain('/static/arena.js: HTTP 302');
    expect(result.error).toContain('/static/lilita-one.ttf: HTTP 404');
    expect(calls).not.toContain('/must-not-request');
    for (const args of [[], ['http://192.0.2.24'], [server.url.origin + '/nested'], [server.url.origin + '?q=1'], [server.url.origin.replace('://', '://user:pass@')]]) {
      expect((await runSmoke(args)).code).toBe(1);
    }
    expect(calls).toHaveLength(5);
  } finally { server.stop(true); }
});
