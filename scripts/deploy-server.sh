#!/usr/bin/env bash
# =====================================================================================
# RealSalePro: server-side deploy step (AWS Lightsail). Called by .github/workflows/deploy-lightsail.yml
# after the checkout has been moved to the new commit:
#
#   DEPLOY_PREV_SHA=<commit before the update> bash scripts/deploy-server.sh
#
# 1. installs dependencies (frontend always, backend when server/package*.json changed)
# 2. builds the frontend into dist.new and swaps it in only if the build succeeds
# 3. restarts the API and waits for /health
# 4. if the API does not become healthy: rolls back code and frontend to DEPLOY_PREV_SHA, restarts, fails
#
# The whole body is a function that bash reads completely before running, because a rollback rewrites
# this file on disk while it runs.
# =====================================================================================

main() {
  set -euo pipefail
  local app_dir="${APP_DIR:-/var/www/salespro}"
  local api_name="${API_NAME:-salespro-api}"
  local health_url="${HEALTH_URL:-http://127.0.0.1:5001/health}"
  local prev="${DEPLOY_PREV_SHA:-}"
  cd "$app_dir"
  local new
  new="$(git rev-parse HEAD)"
  echo "🚀 Deploying ${new:0:7} (previous: ${prev:0:7})"

  npm install --no-audit --no-fund

  if [ -n "$prev" ] && ! git diff --quiet "$prev" "$new" -- server/package.json server/package-lock.json 2>/dev/null; then
    echo "📦 Backend dependencies changed; installing"
    npm --prefix server install --omit=dev --no-audit --no-fund
  elif [ ! -d server/node_modules ]; then
    npm --prefix server install --omit=dev --no-audit --no-fund
  fi

  local swapped=false
  rm -rf dist.new
  if NODE_OPTIONS="--max-old-space-size=1536" BUILD_OUT_DIR=dist.new npm run build; then
    rm -rf dist.prev
    if [ -d dist ]; then mv dist dist.prev; fi
    mv dist.new dist
    swapped=true
    echo "✅ Frontend built and swapped in"
  else
    rm -rf dist.new
    echo "❌ Frontend build failed; the previous frontend stays live"
    rollback "$prev" false "$api_name" "$health_url"
    return 1
  fi

  pm2 restart "$api_name" --update-env
  if wait_healthy "$health_url"; then
    sudo systemctl reload nginx || sudo nginx -s reload
    echo "✅ Deployment of ${new:0:7} finished; API healthy"
    return 0
  fi

  echo "❌ API did not become healthy after the restart. Recent API log:"
  pm2 logs "$api_name" --lines 40 --nostream --err 2>/dev/null | tail -40 || true
  rollback "$prev" "$swapped" "$api_name" "$health_url"
  return 1
}

wait_healthy() {
  local url="$1"
  for _ in $(seq 1 30); do
    if curl -fsS --max-time 3 "$url" > /dev/null 2>&1; then return 0; fi
    sleep 2
  done
  return 1
}

rollback() {
  local prev="$1" swapped="$2" api_name="$3" health_url="$4"
  if [ -z "$prev" ]; then
    echo "⚠️  No previous commit known; not rolling back"
    return 0
  fi
  echo "↩️  Rolling back to ${prev:0:7}"
  git reset --hard "$prev"
  if [ "$swapped" = true ] && [ -d dist.prev ]; then
    rm -rf dist
    mv dist.prev dist
  fi
  pm2 restart "$api_name" --update-env || true
  if wait_healthy "$health_url"; then
    echo "↩️  Rolled back; API healthy on ${prev:0:7}"
  else
    echo "🚨 API is still unhealthy after the rollback. Check: pm2 logs $api_name"
  fi
}

main "$@"; exit $?
