import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { assetVersion } from '../src/assets';
import { createApp } from '../src/app';
import { Arena, Store } from '../src/store';

test('Cloudflare build removes stale staging assets and keeps the source assets untouched', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aiufc-build-allowlist-'));
  try {
    await mkdir(join(root, 'scripts'));
    await cp('scripts/build-cloudflare.ts', join(root, 'scripts/build-cloudflare.ts'));
    await cp('public', join(root, 'public'), { recursive: true });
    await mkdir(join(root, '.cloudflare/assets/data'), { recursive: true });
    await writeFile(join(root, '.cloudflare/assets/data/stale.sqlite'), 'must not upload');
    const result = Bun.spawnSync([process.execPath, 'scripts/build-cloudflare.ts'], { cwd: root });
    expect(result.exitCode).toBe(0);
    expect((await readdir(join(root, '.cloudflare/assets'))).sort()).toEqual(['_headers', 'static']);
    expect(await readFile(join(root, 'public/characters/1.png'))).toEqual(readFileSync('public/characters/1.png'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Bun serves the explicit CSS, fifteen sprites and CC0 assets with one content hash and strict CSP', async () => {
  const store = new Store(':memory:'), app = createApp(new Arena(store), { baseUrl: 'https://arena.test', rateLimit: false });
  try {
    const files = ['arena.css', 'arena.js', 'membership-lounge.css', ...Array.from({ length: 15 }, (_, i) => `characters/${i + 1}.png`), 'favicon.svg', 'lilita-one.ttf', 'lilita-one.LICENSE.txt', 'characters/ATTRIBUTION.txt', 'characters/CC0-1.0.txt'];
    const hash = createHash('sha256');
    for (const file of files) {
      const bytes = readFileSync(`public/${file}`); hash.update(bytes);
      const r = await app.request(`/static/${file}`); expect(r.status).toBe(200);
      expect(Buffer.from(await r.arrayBuffer()).equals(bytes)).toBe(true);
      expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    }
    expect(hash.digest('hex').slice(0, 12)).toBe(assetVersion);
    for (const file of ['characters/16.png', 'characters/private.txt', '.env', 'characters/archive.zip']) expect((await app.request(`/static/${file}`)).status).toBe(404);
    const hall = await app.request('/hall'); expect(hall.headers.get('content-security-policy')).toContain("style-src 'self'");
    expect(hall.headers.get('content-security-policy')).not.toContain('unsafe-inline');
    expect(await hall.text()).toContain(`/static/membership-lounge.css?v=${assetVersion}`);
  } finally { store.db.close(); }
});
