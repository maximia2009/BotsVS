#!/bin/sh
set -eu

bun run check
bun run cf:check
bun test
bun run cf:build
node scripts/cloudflare-lifecycle.mjs
node scripts/cloudflare-hall-check.mjs
node scripts/cloudflare-player-transport.mjs
node scripts/cloudflare-membership-check.mjs
node scripts/cloudflare-oauth-check.mjs
