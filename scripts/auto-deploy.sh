#!/bin/bash
# =====================================================================
# RealSalePro - Automatic Deployment Script for AWS Lightsail
# Runs every minute via cron. If new code is pushed to 'main',
# it automatically pulls, restarts the Node.js backend, and reloads Nginx.
# =====================================================================

REPO_DIR="/var/www/salespro"

if [ ! -d "$REPO_DIR" ]; then
  exit 0
fi

cd "$REPO_DIR"

# Silently fetch remote changes
git fetch origin main > /dev/null 2>&1 || exit 0

LOCAL=$(git rev-parse HEAD)
REMOTE=$(git rev-parse origin/main)

# If new commits are detected on remote main
if [ "$LOCAL" != "$REMOTE" ]; then
  echo "--------------------------------------------------------"
  echo "🚀 [$(date '+%Y-%m-%d %H:%M:%S')] New commit detected on main! Auto-deploying..."
  echo "Local:  $LOCAL"
  echo "Remote: $REMOTE"
  
  # dist/ is no longer committed. Keep a copy of the live build: the first pull after dist/ left
  # Git deletes the tracked copy.
  rm -rf /tmp/salespro-dist-live
  if [ -d dist ]; then cp -a dist /tmp/salespro-dist-live; fi

  # Move to exactly what is on origin/main. reset (not pull) also copes with rewritten history,
  # where a pull would try to merge the old and new histories. Local edits on the server are
  # discarded: the server must only ever run committed code. Untracked files (.env, dist/) stay.
  git reset --hard origin/main

  if [ ! -d dist ] && [ -d /tmp/salespro-dist-live ]; then cp -a /tmp/salespro-dist-live dist; fi

  # If package.json changed or dependencies are missing, install them
  if [ ! -d "node_modules/lenis" ] || git diff --name-only HEAD@{1} HEAD 2>/dev/null | grep -q "package.json"; then
    echo "📦 Installing missing npm dependencies..."
    npm install --no-audit || true
  fi

  # Build into a fresh folder and swap it in only if the build succeeds, so a failed build never
  # leaves the site with a half-written or empty dist/.
  echo "🔨 Building frontend assets (Vite)..."
  rm -rf dist.new
  if NODE_OPTIONS="--max-old-space-size=1536" BUILD_OUT_DIR=dist.new npm run build; then
    rm -rf dist.prev
    if [ -d dist ]; then mv dist dist.prev; fi
    mv dist.new dist
    echo "✅ Frontend built and swapped in"
  else
    echo "❌ Frontend build failed; keeping the previous dist/ live"
    rm -rf dist.new
  fi

  # Restart Node.js backend with PM2 and reload environment variables
  pm2 restart salespro-api --update-env > /dev/null 2>&1 || true
  
  # Reload Nginx for updated frontend assets
  sudo systemctl reload nginx > /dev/null 2>&1 || true
  
  echo "✅ [$(date '+%Y-%m-%d %H:%M:%S')] Auto-deploy finished successfully!"
  echo "--------------------------------------------------------"
fi
