import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
const assetFiles = ['arena.css', 'arena.js', 'membership-lounge.css', ...Array.from({ length: 15 }, (_, i) => `characters/${i + 1}.png`), 'favicon.svg', 'lilita-one.ttf', 'lilita-one.LICENSE.txt', 'characters/ATTRIBUTION.txt', 'characters/CC0-1.0.txt'];
const assetHash = createHash('sha256');
for (const name of assetFiles) assetHash.update(readFileSync(new URL(`../public/${name}`, import.meta.url)));
export const assetVersion = assetHash.digest('hex').slice(0, 12);
export const readAsset = async (name: string) => Bun.file(new URL(`../public/${name}`, import.meta.url)).arrayBuffer();
