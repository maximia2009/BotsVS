import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, copyFile, rm } from 'node:fs/promises';

export async function stageCloudflareAssets(output: URL) {
  // Remove old staging contents before copying the explicit allowlist.
  const assets = new URL('assets/', output);
  await rm(assets, { recursive: true, force: true });
  const target = new URL('static/', assets);
  await mkdir(new URL('characters/', target), { recursive: true });
  const characters = Array.from({ length: 15 }, (_, i) => `characters/${i + 1}.png`);
  const hashedFiles = ['arena.css', 'arena.js', 'membership-lounge.css', ...characters];
  const files = [...hashedFiles, 'favicon.svg', 'lilita-one.ttf', 'lilita-one.LICENSE.txt', 'characters/ATTRIBUTION.txt', 'characters/CC0-1.0.txt'];
  const hash = createHash('sha256');
  for (const file of files) {
    const source = new URL(`../public/${file}`, import.meta.url);
    hash.update(await readFile(source));
    await copyFile(source, new URL(file, target));
  }
  await writeFile(new URL('assets-module.ts', output), `export const assetVersion = '${hash.digest('hex').slice(0, 12)}';\nexport async function readAsset(_name: string): Promise<ArrayBuffer> { throw new Error('Static assets must be served by the ASSETS binding'); }\n`);
  await writeFile(new URL('_headers', assets), '/static/*\n  Cache-Control: public, max-age=3600\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: no-referrer\n');
  return files.length;
}

if (import.meta.main) {
  const count = await stageCloudflareAssets(new URL('../.cloudflare/', import.meta.url));
  console.log(`Prepared ${count} allowlisted public assets.`);
}
