#!/usr/bin/env bash
set -Eeuo pipefail

# Backup Tulivu Postgres DB(s) to local dir and optionally upload to S3.
# Intended to run as root cron. Env loaded from infra/.env.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
set -a
# shellcheck disable=SC1091
source "$INFRA_DIR/.env"
set +a

: "${BACKUP_DIR:=/home/ubuntu/backups/tulivu}"
: "${BACKUP_RETENTION_DAYS:=14}"
: "${S3_BACKUP_REGION:=${AWS_REGION:-us-west-2}}"
TS="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$BACKUP_DIR"
umask 077

# Backup prod DB by default; adjust DB list as needed.
DBS=(${BACKUP_DBS:-tulivu_prod tulivu})
for db in "${DBS[@]}"; do
  out="$BACKUP_DIR/${db}_${TS}.dump"
  echo "[backup] dumping $db -> $out"
  docker exec -t tulivu-postgres pg_dump -U "${POSTGRES_USER:-postgres}" -Fc -d "$db" > "$out" || {
    echo "[backup] failed: $db" >&2
    rm -f "$out"
    continue
  }
  gzip -f "$out"
  out_gz="$out.gz"
  if [[ -n "${S3_BACKUP_BUCKET:-}" ]]; then
    key="${S3_BACKUP_PREFIX:-tulivu}/${db}/${db}_${TS}.dump.gz"
    echo "[backup] uploading s3://$S3_BACKUP_BUCKET/$key"
    aws s3 cp "$out_gz" "s3://$S3_BACKUP_BUCKET/$key" --region "$S3_BACKUP_REGION" >/dev/null
  fi
done

# Local retention
find "$BACKUP_DIR" -type f -name '*.dump.gz' -mtime +"$BACKUP_RETENTION_DAYS" -delete
echo "[backup] complete"
