#!/bin/sh
set -eu

if [ "$#" -ne 0 ]; then
  echo 'Configure the target and variables in wrangler.jsonc and CLOUDFLARE_ACCOUNT_ID.' >&2
  exit 2
fi
bun run cf:verify
bunx --no-install wrangler whoami
exec bunx --no-install wrangler deploy --keep-vars --durable-objects-code-update-mode immediate
