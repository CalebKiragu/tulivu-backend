#!/usr/bin/env bash
set -Eeuo pipefail

# Guarded restore. DANGEROUS: overwrites target DB contents.
# Usage:
#   RESTORE_CONFIRM=yes ./scripts/restore.sh <db_name> <backup_file.dump.gz> [--from-s3 s3://bucket/key]

if [[ "${RESTORE_CONFIRM:-}" != "yes" ]]; then
  echo "Refusing restore. Set RESTORE_CONFIRM=yes and re-run." >&2
  exit 2
fi

DB_NAME="${1:-}"
BACKUP_FILE="${2:-}"
if [[ -z "$DB_NAME" || -z "$BACKUP_FILE" ]]; then
  echo "usage: RESTORE_CONFIRM=yes $0 <db_name> <backup_file.dump.gz> [--from-s3 s3://bucket/key]" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
set -a
# shellcheck disable=SC1091
source "$INFRA_DIR/.env"
set +a
: "${AWS_REGION:=us-west-2}"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

if [[ "${3:-}" == "--from-s3" ]]; then
  S3_URI="${4:-}"
  [[ -n "$S3_URI" ]] || { echo "missing s3 uri" >&2; exit 2; }
  aws s3 cp "$S3_URI" "$TMP/backup.dump.gz" --region "${S3_BACKUP_REGION:-$AWS_REGION}"
  BACKUP_FILE="$TMP/backup.dump.gz"
fi

[[ -f "$BACKUP_FILE" ]] || { echo "backup file not found: $BACKUP_FILE" >&2; exit 1; }

echo "[restore] restoring $BACKUP_FILE into $DB_NAME"
gunzip -c "$BACKUP_FILE" > "$TMP/backup.dump"
# Drop/recreate connections carefully; use pg_restore --clean --if-exists where appropriate.
docker exec -i tulivu-postgres pg_restore -U "${POSTGRES_USER:-postgres}" -d "$DB_NAME" --clean --if-exists --no-owner --no-privileges < "$TMP/backup.dump"
echo "[restore] complete"
