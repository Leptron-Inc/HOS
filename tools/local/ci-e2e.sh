#!/usr/bin/env bash
# Full-stack end-to-end check for CI (Linux): a disposable PostgreSQL (PG_ADMIN_URL, trust auth), the
# development identity service, cell API and worker, Control Plane, both web apps, then the browser
# journey (tools/local/browser-check.mjs). Development stack only; no cloud resources.
#
#   PG_ADMIN_URL=postgres://hos_ci@localhost:5432/hos_ci HOS_BROWSER=$(which google-chrome) \
#     bash tools/local/ci-e2e.sh
#
# Requires: pnpm install and pnpm build already run; psql; a Chromium-family browser.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
: "${PG_ADMIN_URL:?set PG_ADMIN_URL to the disposable PostgreSQL administrator URL}"
server="${PG_ADMIN_URL%/*}"
logs="$root/.local/logs"
mkdir -p "$logs"
pids=()
cleanup() {
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
}
trap cleanup EXIT

echo "== keys and environment files"
node tools/local/setup.mjs --pg "$server" --force-env
printf 'CP_ADMIN_URL=%s/postgres\nCP_MIGRATOR_URL=%s/hos_cp\n' "$server" "${server/:\/\/*@/://hos_cp_owner@}" >> apps/control-plane/.env

echo "== cell database: bootstrap and migrate"
psql "$PG_ADMIN_URL" -v ON_ERROR_STOP=1 -c 'CREATE DATABASE hos_dev'
(cd apps/api && NODE_ENV=development HOS_DB_ADMIN_URL="$server/hos_dev" node dist/kernel/database/migration/cli.js bootstrap)
(cd apps/api && NODE_ENV=development HOS_DB_MIGRATOR_URL="${server/:\/\/*@/://hos_migrator@}/hos_dev" node dist/kernel/database/migration/cli.js migrate)

echo "== Control Plane database and first operator"
(cd apps/control-plane && pnpm run db:setup:local && pnpm run grant:local -- leptron.admin "Leptron CI Admin")

start() {
  local name="$1" dir="$2"
  shift 2
  (cd "$dir" && exec "$@") >"$logs/$name.out.log" 2>"$logs/$name.err.log" &
  pids+=("$!")
}
echo "== start the stack"
start idp . node tools/dev-identity/server.mjs
start api apps/api node --env-file-if-exists=.env dist/main.js
start worker apps/api node --env-file-if-exists=.env dist/main-worker.js
start cp apps/control-plane node --env-file-if-exists=.env dist/main.js
start web apps/web node node_modules/vite/bin/vite.js --host 127.0.0.1
start cpweb apps/control-plane-web node node_modules/vite/bin/vite.js --host 127.0.0.1

for i in $(seq 1 90); do
  ok=0
  for url in http://127.0.0.1:4100/health http://127.0.0.1:3000/health/ready http://127.0.0.1:4000/health/ready http://127.0.0.1:5173 http://127.0.0.1:5174; do
    [ "$(curl -s -o /dev/null -w '%{http_code}' "$url")" = "200" ] && ok=$((ok + 1))
  done
  [ "$ok" = 5 ] && break
  sleep 1
done
if [ "$ok" != 5 ]; then
  echo "stack did not become healthy"; tail -n 30 "$logs"/*.err.log; exit 1
fi

echo "== browser journey"
node tools/local/browser-check.mjs
