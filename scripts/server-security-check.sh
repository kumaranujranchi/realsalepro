#!/usr/bin/env bash
# =====================================================================================
# RealSalePro: read-only security check of the production server (AWS Lightsail).
#
#   bash /var/www/salespro/scripts/server-security-check.sh
#
# Changes nothing. Prints PASS / WARN / FAIL lines and never prints secret values. Some checks need
# passwordless sudo and are skipped (INFO) without it. Exit code 1 if any FAIL.
# =====================================================================================

APP_DIR="${APP_DIR:-/var/www/salespro}"
ENV_FILE="${APP_ENV_FILE:-/etc/realsalepro/api.env}"
SITE_HOST="${SITE_HOST:-realsalepro.com}"
API_PORT="${API_PORT:-5001}"

fails=0
pass() { printf '  PASS  %s\n' "$*"; }
warn() { printf '  WARN  %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*"; fails=$((fails + 1)); }
info() { printf '  INFO  %s\n' "$*"; }
have_sudo() { sudo -n true 2> /dev/null; }

echo "== 1. Secrets on disk"
if [ -f "$ENV_FILE" ]; then
  mode=$(stat -c '%a' "$ENV_FILE")
  owner=$(stat -c '%U' "$ENV_FILE")
  if [ "$mode" = "600" ] || [ "$mode" = "400" ]; then pass "$ENV_FILE exists, mode $mode, owner $owner"; else fail "$ENV_FILE has mode $mode; run: chmod 600 $ENV_FILE"; fi
  for key in NODE_ENV JWT_SECRET FACEBOOK_APP_SECRET CREDENTIALS_MASTER_KEY API_HOST CORS_MODE; do
    if grep -qE "^${key}=.+" "$ENV_FILE"; then pass "$key is set in $ENV_FILE"; else warn "$key is not set in $ENV_FILE"; fi
  done
  if grep -qE '^(DATABASE_URL|PGPASSWORD)=.+' "$ENV_FILE"; then pass "database credentials set in $ENV_FILE"; else warn "neither DATABASE_URL nor PGPASSWORD is set in $ENV_FILE"; fi
else
  warn "$ENV_FILE does not exist yet (see docs/production-server.md, step 1)"
fi
for f in "$APP_DIR/server/.env" "$APP_DIR/.env"; do
  if [ -f "$f" ]; then warn "secrets file inside the checkout: $f (move to $ENV_FILE, then delete it)"; else pass "no $f"; fi
done
if [ -d "$APP_DIR/server/data" ]; then warn "$APP_DIR/server/data exists (old data export with personal data): archive offline and delete"; else pass "no server/data export in the checkout"; fi

echo "== 2. Files reachable over the web (fetched through nginx on this machine)"
for p in /.env /server/.env /.git/config /.git/HEAD /server/data/ /SECURITY.md /server/package.json /scripts/deploy-server.sh; do
  tmp=$(mktemp)
  code=$(curl -s -o "$tmp" -w '%{http_code}' --max-time 5 -H "Host: $SITE_HOST" "http://127.0.0.1$p" || echo 000)
  if [ "$code" != "200" ]; then
    pass "$p -> $code"
  elif head -c 200 "$tmp" | grep -qi '<!doctype\|<html'; then
    pass "$p -> 200 but it is the app page (SPA fallback), not the file"
  elif grep -qE 'JWT_SECRET|DATABASE_URL|PGPASSWORD|repositoryformatversion|^ref: refs/|"dependencies"|#!/usr/bin/env' "$tmp"; then
    fail "$p is served as a file. Fix the nginx root/deny rules NOW (docs/production-server.md, step 4)"
  else
    warn "$p -> 200 with unexpected content; check it by hand"
  fi
  rm -f "$tmp"
done

echo "== 3. Network"
if command -v ss > /dev/null; then
  listeners=$(ss -tlnH 2> /dev/null)
  if echo "$listeners" | awk '{print $4}' | grep -qE '^(0\.0\.0\.0|\*|\[::\]):5432$'; then fail "PostgreSQL listens on all interfaces (5432); bind it to localhost (listen_addresses = 'localhost')"; else pass "PostgreSQL is not listening on a public interface"; fi
  if echo "$listeners" | awk '{print $4}' | grep -qE "^(0\.0\.0\.0|\*|\[::\]):${API_PORT}$"; then warn "API listens on all interfaces (:$API_PORT); set API_HOST=127.0.0.1 in $ENV_FILE"; else pass "API is not listening on a public interface"; fi
else
  info "ss not available; skipped port checks"
fi
if have_sudo && command -v ufw > /dev/null; then
  info "ufw: $(sudo -n ufw status 2> /dev/null | head -1)"
fi
info "Also check the Lightsail console > Networking: only 22 (your IP if possible), 80 and 443 should be open"

echo "== 4. SSH"
if have_sudo; then
  sshd_cfg=$(sudo -n sshd -T 2> /dev/null)
  if echo "$sshd_cfg" | grep -qi '^passwordauthentication no'; then pass "SSH password login disabled"; else fail "SSH password login is enabled (PasswordAuthentication yes)"; fi
  if echo "$sshd_cfg" | grep -qiE '^permitrootlogin (no|prohibit-password|without-password)'; then pass "root cannot log in with a password"; else warn "PermitRootLogin allows passwords"; fi
else
  info "no passwordless sudo; skipped sshd checks"
fi
if [ -f "$HOME/.ssh/authorized_keys" ]; then info "$(grep -cE '^(ssh|ecdsa|sk-)' "$HOME/.ssh/authorized_keys") key(s) in ~/.ssh/authorized_keys: remove any you do not recognise"; fi

echo "== 5. Deployment"
if crontab -l 2> /dev/null | grep -q 'auto-deploy'; then warn "a cron job still runs auto-deploy.sh; remove it (crontab -e): deploys run only from GitHub Actions now"; else pass "no auto-deploy cron job"; fi
if [ -d "$APP_DIR/.git" ]; then
  remote=$(git -C "$APP_DIR" remote get-url origin 2> /dev/null)
  if echo "$remote" | grep -qE '://[^/@]+@'; then fail "the git remote URL contains credentials; use a read-only deploy key instead (git remote set-url origin git@github.com:OWNER/REPO.git)"; else pass "git remote URL has no embedded credentials"; fi
  changed=$(git -C "$APP_DIR" status --porcelain --untracked-files=no 2> /dev/null | wc -l)
  if [ "$changed" -eq 0 ]; then pass "no local edits to tracked files"; else warn "$changed tracked file(s) edited on the server; the next deploy discards them"; fi
fi
if code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:${API_PORT}/health"); [ "$code" = "200" ]; then pass "API /health is 200"; else fail "API /health returned $code"; fi
if command -v pm2 > /dev/null; then
  restarts=$(pm2 jlist 2> /dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const p=JSON.parse(s).find(x=>x.name==="salespro-api");console.log(p?p.pm2_env.restart_time:"?")}catch{console.log("?")}})' 2> /dev/null)
  info "PM2 salespro-api restart count: ${restarts:-?} (a number that keeps growing means crashes: pm2 logs salespro-api)"
fi

echo "== 6. System"
if [ -f /var/run/reboot-required ]; then warn "a reboot is required to finish security updates"; else pass "no pending reboot"; fi
if dpkg -s unattended-upgrades > /dev/null 2>&1; then pass "unattended-upgrades installed"; else warn "unattended-upgrades not installed (sudo apt install unattended-upgrades)"; fi
info "Node $(node -v 2> /dev/null || echo 'not found'); nginx $(nginx -v 2>&1 | sed 's/.*\///')"

echo
if [ "$fails" -gt 0 ]; then
  echo "❌ $fails check(s) FAILED"
  exit 1
fi
echo "✅ No failures (review any WARN lines)"
