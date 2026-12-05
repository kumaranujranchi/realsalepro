# Production server (AWS Lightsail): setup and hardening

The checklist for the Lightsail instance that runs realsalepro.com. Run the steps in order; each one can be checked on its own with `scripts/server-security-check.sh`, which only reads and never prints secret values.

```bash
bash /var/www/salespro/scripts/server-security-check.sh
```

Layout: code in `/var/www/salespro` (git checkout, deployed by `.github/workflows/deploy-lightsail.yml`), the API under PM2 as `salespro-api` on `127.0.0.1:5001`, nginx serving `dist/` and proxying `/api/`.

---

## 1. Move secrets out of the checkout

The API reads `/etc/realsalepro/api.env` first (`server/src/config/loadEnv.js`). A secrets file inside the checkout can be served by a misconfigured web server, copied with the code, or committed by mistake.

```bash
sudo mkdir -p /etc/realsalepro
sudo cp /var/www/salespro/server/.env /etc/realsalepro/api.env    # start from the current values
sudo chown "$(whoami)":"$(whoami)" /etc/realsalepro/api.env      # the user PM2 runs as
sudo chmod 600 /etc/realsalepro/api.env
sudo chmod 700 /etc/realsalepro
```

Edit `/etc/realsalepro/api.env` so it contains at least the following (see `server/.env.example` for everything):

```ini
NODE_ENV=production
PORT=5001
API_HOST=127.0.0.1             # API reachable only through nginx
JWT_SECRET=...                 # openssl rand -base64 48
DATABASE_URL=...               # or PGHOST/PGUSER/PGPASSWORD/PGDATABASE
FACEBOOK_APP_SECRET=...
CREDENTIALS_MASTER_KEY=...     # openssl rand -base64 32; ALSO keep a copy in a password manager
CREDENTIAL_VAULT_MODE=dual
CORS_MODE=report               # switch to enforce in step 6
WHATSAPP_WEBHOOK_SIGNATURE_MODE=log
```

With `API_HOST=127.0.0.1` the API listens on IPv4 localhost only. Anything on the server that calls it directly must use `127.0.0.1:5001`, not `localhost:5001`: `localhost` can resolve to IPv6 `::1` first and be refused. The nginx config and the deploy script already use `127.0.0.1`; check any cron jobs or custom scripts.

Restart and confirm the API picked up the new file. The startup log lists the env files it loaded (paths only):

```bash
pm2 restart salespro-api --update-env
pm2 logs salespro-api --lines 30 --nostream | grep -E "Env files loaded|Secrets are loaded|vault"
curl -fsS http://127.0.0.1:5001/health
```

When the log shows only `/etc/realsalepro/api.env`, delete the copies in the checkout:

```bash
shred -u /var/www/salespro/server/.env /var/www/salespro/.env 2>/dev/null || rm -f /var/www/salespro/server/.env /var/www/salespro/.env
pm2 restart salespro-api --update-env && curl -fsS http://127.0.0.1:5001/health
```

Also remove the old data export if it exists on the server (it holds personal data): archive it somewhere offline first if it is needed, then `rm -rf /var/www/salespro/server/data`.

## 2. One deploy path

Deploys run only from GitHub Actions (on every push to `main`): one at a time, with a health check and an automatic rollback (`scripts/deploy-server.sh`). Remove the old cron job, which ran `scripts/auto-deploy.sh` every minute and could race the Action:

```bash
crontab -l | grep -v auto-deploy | crontab -
crontab -l    # confirm it is gone
```

In GitHub (Settings > Secrets and variables > Actions), add `LIGHTSAIL_HOST_FINGERPRINT` so the Action verifies it is talking to the real server:

```bash
ssh-keygen -l -E sha256 -f /etc/ssh/ssh_host_ed25519_key.pub | awk '{print $2}'
```

The server should fetch code with a read-only **deploy key**, not a personal token. If `git remote get-url origin` shows a token or password, replace it:

```bash
ssh-keygen -t ed25519 -f ~/.ssh/salespro_deploy -N ""        # add the .pub as a read-only Deploy key in GitHub
git -C /var/www/salespro remote set-url origin git@github.com:kumaranujranchi/salespro.git
```

Then revoke the old token on GitHub. (With the key name above, add a `Host github.com` entry with `IdentityFile ~/.ssh/salespro_deploy` to `~/.ssh/config`.)

## 3. Network and SSH

- Lightsail console > Networking > IPv4 firewall: allow only **22** (ideally restricted to your IP), **80** and **443**. Port 5432 (PostgreSQL) and 5001 (API) must not be open.
- PostgreSQL must listen on localhost only: `listen_addresses = 'localhost'` in `postgresql.conf`.
- SSH keys only: `PasswordAuthentication no` in `/etc/ssh/sshd_config`, then `sudo systemctl reload ssh`. Remove unknown keys from `~/.ssh/authorized_keys`.
- Automatic security updates: `sudo apt install unattended-upgrades && sudo dpkg-reconfigure -plow unattended-upgrades`.

## 4. nginx

```bash
sudo cp /var/www/salespro/config/nginx/realsalepro-http.conf /etc/nginx/conf.d/
sudo mkdir -p /etc/nginx/snippets
sudo cp /var/www/salespro/config/nginx/realsalepro-security.conf /etc/nginx/snippets/
```

In the site config (`/etc/nginx/sites-enabled/...`), inside the `server { }` block for realsalepro.com on 443, add above the other `location` blocks:

```nginx
include snippets/realsalepro-security.conf;
```

`root` must point at `/var/www/salespro/dist`, never at `/var/www/salespro`. Then:

```bash
sudo nginx -t && sudo systemctl reload nginx
bash /var/www/salespro/scripts/server-security-check.sh    # section 2 must be all PASS
```

The snippet blocks hidden files, repository folders and key/dump/log files, and writes access logs without query strings (lead-webhook URLs carry a token in the query string). Old access logs may contain those tokens: once tenants have their webhook token URLs, consider `sudo find /var/log/nginx -name 'access.log.*' -mtime +7 -delete`.

## 5. Database

- **Local database (same instance):** TLS is not needed; keep `API_HOST=127.0.0.1`, and keep PostgreSQL on localhost.
- **Remote database (e.g. RDS):** verify the certificate. Download the CA bundle and set:
  ```ini
  DATABASE_SSL=verify-full
  DATABASE_SSL_CA=/etc/realsalepro/rds-global-bundle.pem
  ```
  (`curl -o /etc/realsalepro/rds-global-bundle.pem https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem`)

Read-only login for the DPDP backup (`scripts/backup-dpdp-s3.sh`), so the backup job cannot change data:

```sql
CREATE ROLE dpdp_backup LOGIN PASSWORD '<long random password>';
GRANT CONNECT ON DATABASE salespro TO dpdp_backup;
GRANT USAGE ON SCHEMA public TO dpdp_backup;
GRANT SELECT ON dpdp_consent_logs TO dpdp_backup;
```

Then add `BACKUP_DATABASE_URL=postgres://dpdp_backup:<password>@localhost:5432/salespro` to `/etc/realsalepro/api.env`.

## 6. After 1–2 weeks of clean logs

```bash
pm2 logs salespro-api --lines 2000 --nostream | grep -E "\[CORS\]|signature|DEPRECATED tenant-id|\[vault\]"
```

When nothing unexpected shows up, tighten in `/etc/realsalepro/api.env`, then `pm2 restart salespro-api --update-env`:

```ini
CORS_MODE=enforce
WHATSAPP_WEBHOOK_SIGNATURE_MODE=enforce
LEAD_WEBHOOK_ALLOW_TENANT_ID=false
```

If a legitimate site shows up in the `[CORS]` lines (for example a second app domain), add it to `CORS_ALLOWED_ORIGINS` (comma separated) before enforcing.
