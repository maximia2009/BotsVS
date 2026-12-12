#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BUN="$(command -v bun)"
LABEL="cn.ai-ufc-2.arena"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"
mkdir -p "$HOME/Library/LaunchAgents" "$ROOT/data/logs"
chmod 700 "$ROOT/data"
if launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
  echo "Service already installed. Use launchctl kickstart -k $DOMAIN/$LABEL after updates."
  exit 0
fi
if lsof -nP -iTCP:3100 -sTCP:LISTEN >/dev/null 2>&1; then
  echo "Port 3100 is in use; refusing to replace another service." >&2
  exit 1
fi
export ROOT BUN LABEL PLIST
python3 - <<'PY'
import os, plistlib
root = os.environ['ROOT']
config = {'Label': os.environ['LABEL'], 'ProgramArguments': [os.environ['BUN'], 'src/server.ts'], 'WorkingDirectory': root, 'EnvironmentVariables': {'HOST': '127.0.0.1', 'PORT': '3100', 'BASE_URL': 'http://localhost:3100', 'DATABASE_PATH': root + '/data/arena.sqlite', 'TRUST_PROXY': '0'}, 'RunAtLoad': True, 'KeepAlive': True, 'ThrottleInterval': 5, 'StandardOutPath': root + '/data/logs/server.log', 'StandardErrorPath': root + '/data/logs/error.log'}
with open(os.environ['PLIST'], 'wb') as f: plistlib.dump(config, f)
PY
launchctl bootstrap "$DOMAIN" "$PLIST"
echo "Installed: $LABEL — http://localhost:3100"
echo "Stop: launchctl bootout $DOMAIN/$LABEL"
