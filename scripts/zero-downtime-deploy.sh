#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
APP_NAME="sports-stream"
PORT="${PORT:-5001}"

cd "$APP_DIR"
echo "==> [Zero-Downtime Deploy] Target: $APP_DIR | PM2 App: $APP_NAME"

# 0. Backup live whitelist.json so VPS partner IPs/domains are NEVER lost
WHITELIST_PATH="backend/config/whitelist.json"
WHITELIST_BACKUP="/tmp/internation_whitelist.live.bak"
if [ -f "$WHITELIST_PATH" ]; then
  cp -f "$WHITELIST_PATH" "$WHITELIST_BACKUP"
  echo "==> Backed up live whitelist.json to $WHITELIST_BACKUP"
fi

if [ "${1:-}" = "--pull" ]; then
  echo "==> Pulling latest main while preserving live whitelist.json..."
  git checkout -- "$WHITELIST_PATH" frontend/dist frontend/public package-lock.json 2>/dev/null || true
  git pull origin main
  if [ -f "$WHITELIST_BACKUP" ]; then
    cp -f "$WHITELIST_BACKUP" "$WHITELIST_PATH"
    echo "==> Restored live VPS whitelist.json cleanly"
  fi
fi

# 1. Install missing production packages (e.g. ioredis) without touching dev tools
if [ ! -d "node_modules/ioredis" ]; then
  echo "==> Installing production dependencies (ioredis)..."
  npm install --omit=dev
fi

# 2. Check Redis status (optional local Pub/Sub acceleration)
if command -v redis-cli >/dev/null 2>&1; then
  echo "==> Redis status: $(redis-cli ping 2>/dev/null || echo 'UNREACHABLE - IPC fallback active')"
fi

# 3. Syntax check before touching live process
echo "==> Checking syntax..."
node -c cluster.js
node -c backend/server.js
node -c backend/services/distributorService.js
node -c backend/services/securityService.js
node -c backend/services/casinoService.js
node -c backend/services/telemetryService.js

# 2. Detect current PM2 script for sports-stream ONLY (other PM2 apps untouched)
CURRENT_SCRIPT="$(pm2 jlist 2>/dev/null | node -e '
  let s = "";
  process.stdin.on("data", d => s += d);
  process.stdin.on("end", () => {
    try {
      const list = JSON.parse(s);
      const app = list.find(p => p.name === "sports-stream");
      console.log(app?.pm2_env?.pm_exec_path || "");
    } catch { console.log(""); }
  });
')"

if echo "$CURRENT_SCRIPT" | grep -q "cluster\.js$" && pm2 pid "$APP_NAME" | grep -Eq '^[1-9][0-9]*$'; then
  echo "==> Sending SIGUSR2 for 0-downtime rolling worker reload..."
  pm2 sendSignal SIGUSR2 "$APP_NAME"
  sleep 3
else
  echo "==> Switching $APP_NAME to 8-worker Node Cluster (ecosystem.config.cjs)..."
  if pm2 describe "$APP_NAME" >/dev/null 2>&1; then
    pm2 delete "$APP_NAME"
  fi
  pm2 start ecosystem.config.cjs --only "$APP_NAME"
  pm2 save
fi

# 3. Verify live health endpoint
for i in $(seq 1 15); do
  if curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
    echo "==> Health check passed:"
    curl -sS "http://127.0.0.1:${PORT}/api/health"
    echo ""
    exit 0
  fi
  sleep 1
done

echo "WARNING: Health check did not respond on 127.0.0.1:${PORT}/api/health within 15s (verify PORT)."
exit 1
