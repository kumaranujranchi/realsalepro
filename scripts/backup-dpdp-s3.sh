#!/usr/bin/env bash
# ==============================================================================
# RealSalePro - DPDP Act (India) Immutable 3-Year S3 Backup Automation
# Designed for AWS Lightsail -> AWS S3 Object Lock (Compliance Mode)
# ==============================================================================

set -euo pipefail

BACKUP_DATE=$(date +"%Y-%m-%d_%H%M%S")
TEMP_DIR="/tmp/realsalepro_dpdp_backups"
BACKUP_FILE="${TEMP_DIR}/dpdp_consent_audit_${BACKUP_DATE}.sql.gz"

# Read database settings from the API env file without executing it: `source` would run any shell code
# in the file. Only the variables listed below are taken, and only when not already set.
load_env_file() {
  local file="$1" line key value
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in '' | '#'*) continue ;; esac
    key="${line%%=*}"
    value="${line#*=}"
    # strip one pair of surrounding quotes
    if [[ "$value" =~ ^\"(.*)\"$ ]] || [[ "$value" =~ ^\'(.*)\'$ ]]; then value="${BASH_REMATCH[1]}"; fi
    case "$key" in
      BACKUP_DATABASE_URL | DATABASE_URL | PGHOST | PGPORT | PGUSER | PGPASSWORD | PGDATABASE | S3_BACKUP_BUCKET | S3_BACKUP_PREFIX)
        if [ -z "${!key:-}" ]; then export "$key=$value"; fi
        ;;
    esac
  done < "$file"
}

for f in "${APP_ENV_FILE:-}" /etc/realsalepro/api.env /var/www/salespro/server/.env ./server/.env; do
  if [ -n "$f" ] && [ -r "$f" ]; then
    load_env_file "$f"
    break
  fi
done

S3_BUCKET="${S3_BACKUP_BUCKET:-realsalepro-dpdp-immutable-backups}"
S3_PREFIX="${S3_BACKUP_PREFIX:-dpdp_audit_ledgers}"

# Prefer the dedicated read-only backup login (see docs/production-server.md).
DB_URL="${BACKUP_DATABASE_URL:-${DATABASE_URL:-}}"
export PGHOST="${PGHOST:-localhost}"
export PGPORT="${PGPORT:-5432}"
export PGUSER="${PGUSER:-salesprouser}"
export PGDATABASE="${PGDATABASE:-salespro}"

echo "======================================================================"
echo "  RealSalePro: DPDP 3-Year Immutable Audit Backup -> AWS S3"
echo "  Timestamp: $(date -u +"%Y-%m-%dT%H:%M:%SZ")"
echo "======================================================================"

# 1. Verify AWS CLI
if ! command -v aws &> /dev/null; then
  echo "❌ Error: AWS CLI is not installed on this Lightsail instance."
  echo "Install with: sudo apt-get update && sudo apt-get install -y awscli"
  exit 1
fi

# 2. Verify pg_dump
if ! command -v pg_dump &> /dev/null; then
  echo "❌ Error: pg_dump utility is not installed."
  echo "Install with: sudo apt-get install -y postgresql-client"
  exit 1
fi

mkdir -p "$TEMP_DIR"
chmod 700 "$TEMP_DIR"

echo "📦 Step 1: Exporting immutable table 'dpdp_consent_logs'..."
if [ -n "$DB_URL" ]; then
  pg_dump "$DB_URL" \
    --table=dpdp_consent_logs \
    --data-only \
    --inserts \
    --no-owner \
    --no-acl | gzip -9 > "$BACKUP_FILE"
else
  # pg_dump reads PGHOST, PGPORT, PGUSER, PGPASSWORD and PGDATABASE from the environment.
  pg_dump \
    --table=dpdp_consent_logs \
    --data-only \
    --inserts \
    --no-owner \
    --no-acl | gzip -9 > "$BACKUP_FILE"
fi

FILE_SIZE=$(ls -lh "$BACKUP_FILE" | awk '{print $5}')
echo "✔ Export completed: ${BACKUP_FILE} (${FILE_SIZE})"

# 3. Calculate SHA-256 Checksum for legal tamper-evidence
CHECKSUM=$(sha256sum "$BACKUP_FILE" | awk '{print $1}')
echo "🔒 Legal Integrity SHA-256: ${CHECKSUM}"

# 4. Upload to AWS S3 with Object Lock
echo "🚀 Step 2: Uploading snapshot to s3://${S3_BUCKET}/${S3_PREFIX}/..."
aws s3 cp "$BACKUP_FILE" "s3://${S3_BUCKET}/${S3_PREFIX}/dpdp_consent_audit_${BACKUP_DATE}.sql.gz" \
  --metadata "sha256=${CHECKSUM},dpdp_policy_version=v1.0-2026,retention=3years"

echo "✔ Upload confirmed! Target: s3://${S3_BUCKET}/${S3_PREFIX}/dpdp_consent_audit_${BACKUP_DATE}.sql.gz"

# 5. Clean up temporary local archive
rm -f "$BACKUP_FILE"

echo "======================================================================"
echo "✔ Immutable 3-Year S3 Backup successfully executed."
echo "======================================================================"
