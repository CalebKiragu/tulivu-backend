#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

# Run on Lightsail after stopping writes for the selected environment. Configure
# a libpq service and a separate mode-600 password file before running.
env_name="${1:-}"
case "$env_name" in
  prod) source_db=tulivu ;;
  dev) source_db=tulivu_dev ;;
  *) echo "usage: $0 <prod|dev>" >&2; exit 2 ;;
esac
: "${PGSERVICE:?Set a libpq service for the isolated RDS target.}"
: "${PGPASSFILE:?Set a private libpq password file.}"
: "${BACKUP_DIR:?Set a protected directory for the retained source backup.}"

target=(psql -X -qAt -v ON_ERROR_STOP=1)
target_info="$("${target[@]}" -c "select current_database() || ':' || ssl from pg_stat_ssl where pid = pg_backend_pid()")"
[[ "$target_info" == "$source_db:true" ]] || {
  echo "Target must be the matching Tulivu database over TLS." >&2
  exit 1
}
target_objects="$("${target[@]}" -c "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_%'")"
[[ "$target_objects" == 0 ]] || { echo "Restore requires an empty target database." >&2; exit 1; }

mkdir -p -- "$BACKUP_DIR"
archive="$(mktemp "$BACKUP_DIR/$source_db.XXXXXXXX.dump")"
docker exec tulivu-postgres sh -ec 'PGPASSWORD="$POSTGRES_PASSWORD" exec pg_dump -U "$POSTGRES_USER" -d "$1" --format=custom --no-owner --no-acl' sh "$source_db" > "$archive"
pg_restore --list "$archive" > /dev/null
echo "Source archive retained at $archive"
pg_restore --single-transaction --exit-on-error --no-owner --no-acl --no-tablespaces --dbname="service=$PGSERVICE" "$archive"

counts_sql="select format('select %L || chr(9) || count(*) from %I.%I;', schemaname || '.' || tablename, schemaname, tablename) from pg_tables where schemaname not in ('pg_catalog','information_schema') order by schemaname, tablename;"
verify_sql="$(mktemp)"
trap 'rm -f -- "$verify_sql"' EXIT
"${target[@]}" -c "$counts_sql" > "$verify_sql"
source_counts="$(docker exec -i tulivu-postgres sh -ec 'PGPASSWORD="$POSTGRES_PASSWORD" exec psql -X -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$1"' sh "$source_db" < "$verify_sql")"
target_counts="$("${target[@]}" -f "$verify_sql")"
[[ "$source_counts" == "$target_counts" ]] || { echo "Table counts differ. Keep the existing database active until verified." >&2; exit 1; }
echo "Row counts match on all restored tables."
