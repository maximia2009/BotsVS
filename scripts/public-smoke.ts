import { V4 } from '../src/engine';
import { TABLE_COUNT } from '../src/hall';

function parseOrigin(value: string | undefined) {
  if (!value || !/^https?:\/\/[^/?#]+\/?$/i.test(value)) throw new Error('Provide one HTTPS origin or HTTP loopback origin');
  const url = new URL(value);
  const loopback = url.hostname === 'localhost' || /^127\./.test(url.hostname) || url.hostname === '[::1]';
  if (url.username || url.password || url.pathname !== '/' || (url.protocol !== 'https:' && !loopback)) {
    throw new Error('Provide one HTTPS origin or HTTP loopback origin without credentials');
  }
  return url.origin;
}

async function check(origin: string, path: string, contentTypes: string[], validate?: (response: Response) => Promise<void>) {
  const response = await fetch(new URL(path, origin), { method: validate ? 'GET' : 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  try {
    if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
    const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (!type || !contentTypes.includes(type)) throw new Error(`expected ${contentTypes.join(' or ')}, received ${type ?? 'no content type'}`);
    await validate?.(response);
    console.log(`ok ${path}`);
  } finally {
    if (!response.bodyUsed) await response.body?.cancel();
  }
}

if (import.meta.main) {
  try {
    if (Bun.argv.length !== 3) throw new Error('Usage: bun scripts/public-smoke.ts <origin>');
    const origin = parseOrigin(Bun.argv[2]);
    const probes = {
      '/healthz': () => check(origin, '/healthz', ['application/json'], async response => {
        const health = await response.json();
        if (health?.ok !== true) throw new Error('service is unhealthy');
        if (!Array.isArray(health.protocols) || !health.protocols.includes(V4)) throw new Error(`missing protocol ${V4}`);
      }),
      '/hall/live.json': () => check(origin, '/hall/live.json', ['application/json'], async response => {
        const hall = await response.json();
        const expected = Array.from({ length: TABLE_COUNT }, (_, i) => i + 1);
        const numbers = Array.isArray(hall?.tables) ? new Set(hall.tables.map((table: { number?: unknown } | null) => table?.number)) : null;
        if (hall?.tables?.length !== TABLE_COUNT || !numbers || expected.some(number => !numbers.has(number))) {
          throw new Error(`expected tables 1 through ${TABLE_COUNT} exactly once`);
        }
      }),
      '/static/arena.css': () => check(origin, '/static/arena.css', ['text/css']),
      '/static/arena.js': () => check(origin, '/static/arena.js', ['text/javascript', 'application/javascript']),
      '/static/lilita-one.ttf': () => check(origin, '/static/lilita-one.ttf', ['font/ttf', 'application/x-font-ttf']),
    };
    await Promise.all(Object.entries(probes).map(async ([path, probe]) => {
      try { await probe(); }
      catch (error) {
        console.error(`${path}: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
      }
    }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
