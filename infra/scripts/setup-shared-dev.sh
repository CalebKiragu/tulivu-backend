#!/usr/bin/env bash
set -Eeuo pipefail

# Idempotent shared-host dev environment setup on tulivu-systems.
# Run as ubuntu on the host after prod is healthy. Review before running.
# - Creates tulivu_dev DB/user in existing tulivu-postgres (if missing)
# - Creates /home/ubuntu/tulivu.env.dev from prod env with dev overrides
# - Enables dev Caddy host and reloads Caddy
# - Brings up tulivu-dev-api container (separate compose project)
#
# IMPORTANT: Review generated /home/ubuntu/tulivu.env.dev before starting dev.
# Do NOT reuse prod SESSION_SECRET / DATABASE_URL credentials blindly.

INFRA_DIR="${INFRA_DIR:-/opt/tulivu/infra}"
PROD_ENV="${PROD_ENV:-/home/ubuntu/tulivu.env}"
DEV_ENV="${DEV_ENV:-/home/ubuntu/tulivu.env.dev}"
POSTGRES_CONTAINER="${POSTGRES_CONTAINER:-tulivu-postgres}"
DEV_DB="${DEV_DB:-tulivu_dev}"
DEV_USER="${DEV_USER:-tulivu_dev}"

log() { printf '[setup-shared-dev] %s\n' "$*"; }
die() { printf '[setup-shared-dev] ERROR: %s\n' "$*" >&2; exit 1; }

[[ -f "$PROD_ENV" ]] || die "missing $PROD_ENV"

# 1) Create dev DB/user if missing (idempotent). Password is URL-safe random unless provided.
DEV_DB_PASSWORD="${DEV_DB_PASSWORD:-$(openssl rand -hex 24)}"
log "Ensuring dev DB/user exists in $POSTGRES_CONTAINER"
docker exec -i "$POSTGRES_CONTAINER" psql -U postgres -v ON_ERROR_STOP=1 <<SQL
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${DEV_USER}') THEN
    CREATE ROLE ${DEV_USER} LOGIN PASSWORD '${DEV_DB_PASSWORD}';
  ELSE
    ALTER ROLE ${DEV_USER} PASSWORD '${DEV_DB_PASSWORD}';
  END IF;
END
\$\$;
SELECT 'CREATE DATABASE ${DEV_DB} OWNER ${DEV_USER}'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '${DEV_DB}')\gexec
GRANT ALL PRIVILEGES ON DATABASE ${DEV_DB} TO ${DEV_USER};
SQL

# 2) Create dev env file if missing
if [[ ! -f "$DEV_ENV" ]]; then
  log "Creating $DEV_ENV from $PROD_ENV with dev overrides"
  cp "$PROD_ENV" "$DEV_ENV"
  chmod 600 "$DEV_ENV"
  python3 - "$DEV_ENV" "$DEV_DB" "$DEV_USER" "$DEV_DB_PASSWORD" <<'PY'
import re,sys
path,db,user,pw=sys.argv[1:5]
text=open(path).read()
def set_kv(t,k,v):
    pat=re.compile(r'^'+re.escape(k)+r'=.*$',re.M)
    line=f"{k}={v}"
    return pat.sub(line,t,1) if pat.search(t) else t.rstrip()+"\n"+line+"\n"
text=set_kv(text,'NODE_ENV','production')
text=set_kv(text,'PORT','8787')
text=set_kv(text,'HOST','0.0.0.0')
text=set_kv(text,'AUTH_MODE','demo')
text=set_kv(text,'ADAPTER_MODE','demo')
text=set_kv(text,'WORKFLOW_INLINE','false')
text=set_kv(text,'PUBLIC_BASE_URL','https://dev-api.tulivu.app')
text=set_kv(text,'FRONTEND_URL','https://dev.tulivu.app')
text=set_kv(text,'CORS_ORIGIN','https://dev.tulivu.app,https://dev.d1od9e2r6kgpgt.amplifyapp.com')
text=set_kv(text,'DATABASE_URL',f'postgres://{user}:{pw}@tulivu-postgres:5432/{db}')
# New session secret for dev isolation
import secrets
text=set_kv(text,'SESSION_SECRET',secrets.token_hex(32))
open(path,'w').write(text)
PY
  log "Created $DEV_ENV (review it, especially provider keys you want isolated/shared)"
else
  log "$DEV_ENV already exists; leaving as-is"
fi

# 3) Enable dev Caddy host (idempotent append if missing)
CADDYFILE="${CADDYFILE:-/home/ubuntu/caddy/Caddyfile}"
if [[ -f "$CADDYFILE" ]] && ! grep -q "dev-api.tulivu.app" "$CADDYFILE"; then
  log "Appending dev-api.tulivu.app block to $CADDYFILE"
  cat >> "$CADDYFILE" <<'CADDY'

dev-api.tulivu.app {
	encode zstd gzip
	reverse_proxy tulivu-dev-api:8787
	header {
		-Server
		Strict-Transport-Security "max-age=31536000; includeSubDomains"
		X-Content-Type-Options "nosniff"
		Referrer-Policy "strict-origin-when-cross-origin"
		X-Frame-Options "DENY"
	}
}
CADDY
  docker exec tulivu-caddy caddy reload --config /etc/caddy/Caddyfile || log "Caddy reload failed; check manually"
else
  log "Caddy dev host already present or Caddyfile missing"
fi

# 4) Start dev API container if image exists (separate name/port/env/db)
IMAGE="${IMAGE:-tulivu-api:latest}"
if docker image inspect "$IMAGE" >/dev/null 2>&1; then
  log "Starting tulivu-dev-api using $IMAGE"
  docker rm -f tulivu-dev-api >/dev/null 2>&1 || true
  docker run -d --name tulivu-dev-api --restart unless-stopped \
    --network tulivu \
    --env-file "$DEV_ENV" \
    -p 127.0.0.1:8788:8787 \
    --memory 384m --cpus 0.5 --pids-limit 128 \
    --cap-drop ALL --security-opt no-new-privileges \
    --read-only --tmpfs /tmp:rw,size=128m,mode=1777 \
    --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 \
    --health-cmd "node -e \"fetch('http://127.0.0.1:8787/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\"" \
    --health-interval 30s --health-timeout 5s --health-retries 5 --health-start-period 40s \
    "$IMAGE"
  log "Dev API started on 127.0.0.1:8788 -> container 8787"
else
  log "Image $IMAGE not found; build/pull it then rerun this script"
fi

log "Done. Verify: curl -sS http://127.0.0.1:8788/api/health && curl -sS https://dev-api.tulivu.app/api/health"
