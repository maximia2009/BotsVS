import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { stageCloudflareAssets } from '../scripts/build-cloudflare';

test('Cloudflare deploy config preserves SQLite and keeps secrets out of public variables', async () => {
  const source = await readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  const parsed = ts.parseConfigFileTextToJson('wrangler.jsonc', source);
  expect(parsed.error).toBeUndefined();
  const config = parsed.config;
  expect(config.durable_objects.bindings).toEqual([{ name: 'ARENA', class_name: 'ArenaObject' }]);
  expect(config.migrations[0]).toEqual({ tag: 'v1', new_sqlite_classes: ['ArenaObject'] });
  for (const migration of config.migrations) {
    expect(migration.deleted_classes ?? []).not.toContain('ArenaObject');
    expect(migration.renamed_classes?.some(({ from }: { from: string }) => from === 'ArenaObject') ?? false).toBe(false);
  }
  expect(config.observability.enabled).toBe(false);
  expect(config.upload_source_maps).toBe(false);
  expect(config.assets.directory).toBe('./.cloudflare/assets');
  expect(Object.keys(config.vars ?? {}).filter(key => /secret|token|password|credential/i.test(key))).toEqual([]);
});

test('Cloudflare stages only public assets and removes leftover generated files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arena-assets-'));
  try {
    await mkdir(join(root, 'assets', 'static'), { recursive: true });
    await writeFile(join(root, 'assets', '.dev.vars'), 'synthetic-secret');
    await writeFile(join(root, 'assets', 'static', 'arena.sqlite'), 'synthetic-db');
    await stageCloudflareAssets(pathToFileURL(root + '/'));
    expect((await readdir(join(root, 'assets'))).sort()).toEqual(['_headers', 'static']);
    expect((await readdir(join(root, 'assets', 'static'))).sort()).toEqual([
      'arena.css', 'arena.js', 'characters', 'favicon.svg', 'lilita-one.LICENSE.txt', 'lilita-one.ttf', 'membership-lounge.css',
    ]);
    const characters = await readdir(join(root, 'assets', 'static', 'characters'));
    expect(characters.sort()).toEqual([
      ...Array.from({ length: 15 }, (_, i) => `${i + 1}.png`), 'ATTRIBUTION.txt', 'CC0-1.0.txt',
    ].sort());
  } finally { await rm(root, { recursive: true, force: true }); }
});
