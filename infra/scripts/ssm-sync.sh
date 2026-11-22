#!/usr/bin/env bash
set -Eeuo pipefail

# Sync SSM Parameter Store secrets into infra/.env.<env> managed block.
# Usage: ./scripts/ssm-sync.sh <dev|prod>
#
# - Source of truth: SSM /tulivu/<env>/<KEY> SecureString (aws/ssm)
# - Reads SSM with credentials from /etc/tulivu/secrets-sync.env (or SECRETS_SYNC_ENV)
# - Rewrites ONLY the managed block; leaves host-owned keys untouched
# - No-op if content hash unchanged
# - Recreates only api service, pinned to currently running image tag, --pull never
# - Rolls back env file and recreates api on failure

ENV_NAME="${1:-}"
if [[ "$ENV_NAME" != "dev" && "$ENV_NAME" != "prod" ]]; then
  echo "usage: $0 <dev|prod>" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
LOCK_FILE="/var/lock/tulivu-env-sync.lock"
SECRETS_SYNC_ENV="${SECRETS_SYNC_ENV:-/etc/tulivu/secrets-sync.env}"
SSM_PREFIX="/tulivu/${ENV_NAME}/"
MANAGED_START="# >>> TULIVU_SSM_MANAGED_START"
MANAGED_END="# <<< TULIVU_SSM_MANAGED_END"
ENV_FILE="$INFRA_DIR/.env.$ENV_NAME"
BACKUP_DIR="$INFRA_DIR/.env-backups"
if [[ "$ENV_NAME" == "prod" ]]; then
  COMPOSE_APP=(docker compose -p tulivu-prod -f "$INFRA_DIR/compose.prod.yml" --env-file "$ENV_FILE")
  APP_CONTAINER="tulivu-prod-api"
else
  COMPOSE_APP=(docker compose -p tulivu-dev -f "$INFRA_DIR/compose.dev.yml" --env-file "$ENV_FILE")
  APP_CONTAINER="tulivu-dev-api"
fi

mkdir -p "$(dirname "$LOCK_FILE")" "$BACKUP_DIR"
exec 9>"$LOCK_FILE"
flock -x 9

[[ -f "$ENV_FILE" ]] || { echo "missing $ENV_FILE" >&2; exit 1; }
[[ -f "$SECRETS_SYNC_ENV" ]] || { echo "missing secrets sync env: $SECRETS_SYNC_ENV" >&2; exit 1; }

# Read SSM with scoped secrets-read credentials only in this process.
TMP_PARAMS="$(mktemp)"
TMP_BLOCK="$(mktemp)"
TMP_ENV="$(mktemp)"
cleanup() { rm -f "$TMP_PARAMS" "$TMP_BLOCK" "$TMP_ENV"; }
trap cleanup EXIT

(
  set -a
  # shellcheck disable=SC1090
  source "$SECRETS_SYNC_ENV"
  set +a
  : "${AWS_REGION:=us-west-2}"
  aws ssm get-parameters-by-path \
    --path "$SSM_PREFIX" \
    --with-decryption \
    --recursive \
    --region "$AWS_REGION" \
    --output json > "$TMP_PARAMS"
)

# Build managed block from SSM parameters (validates keys/values, no value echo).
python3 - "$TMP_PARAMS" "$TMP_BLOCK" "$SSM_PREFIX" <<'PY'
import json, re, sys
params_path, out_path, prefix = sys.argv[1], sys.argv[2], sys.argv[3]
data = json.load(open(params_path))
items = data.get("Parameters", [])
kv = {}
key_re = re.compile(r"^[A-Z_][A-Z0-9_]*$")
for p in items:
    name = p.get("Name", "")
    if not name.startswith(prefix):
        continue
    key = name[len(prefix):]
    if not key_re.match(key):
        raise SystemExit(f"invalid SSM key name: {key!r}")
    value = p.get("Value", "")
    if "\n" in value or "\r" in value or "\t" in value:
        raise SystemExit(f"unsafe value for {key}: contains newline/tab")
    if "\x00" in value:
        raise SystemExit(f"unsafe value for {key}: contains NUL")
    # dotenv-safe: reject bare quotes/newlines issues by requiring simple quoting when needed
    kv[key] = value
lines = []
for k in sorted(kv):
    v = kv[k]
    if v == "" or any(c.isspace() for c in v) or "#" in v or '"' in v or "'" in v or "$" in v or "`" in v:
        escaped = v.replace("\\", "\\\\").replace('"', '\\"')
        lines.append(f'{k}="{escaped}"')
    else:
        lines.append(f"{k}={v}")
with open(out_path, "w", encoding="utf-8") as f:
    f.write("\n".join(lines))
    if lines:
        f.write("\n")
print(f"{len(lines)} managed keys", file=sys.stderr)
PY

# Merge managed block into env file.
python3 - "$ENV_FILE" "$TMP_BLOCK" "$TMP_ENV" "$MANAGED_START" "$MANAGED_END" <<'PY'
import sys
env_path, block_path, out_path, start, end = sys.argv[1:6]
env = open(env_path, encoding="utf-8").read()
block = open(block_path, encoding="utf-8").read().rstrip("\n")
managed = start + "\n" + (block + "\n" if block else "") + end
if start in env and end in env:
    pre, rest = env.split(start, 1)
    _, post = rest.split(end, 1)
    new = pre.rstrip("\n") + "\n\n" + managed + post
else:
    new = env.rstrip("\n") + "\n\n" + managed + "\n"
with open(out_path, "w", encoding="utf-8") as f:
    f.write(new if new.endswith("\n") else new + "\n")
PY

old_hash="$(sha256sum "$ENV_FILE" | awk '{print $1}')"
new_hash="$(sha256sum "$TMP_ENV" | awk '{print $1}')"
if [[ "$old_hash" == "$new_hash" ]]; then
  echo "[ssm-sync] no change for $ENV_NAME"
  exit 0
fi

ts="$(date -u +%Y%m%dT%H%M%SZ)"
backup="$BACKUP_DIR/.env.$ENV_NAME.$ts.bak"
cp "$ENV_FILE" "$backup"
chmod 600 "$backup"

# Atomic replace.
cp "$TMP_ENV" "$ENV_FILE.tmp"
chmod 600 "$ENV_FILE.tmp"
mv "$ENV_FILE.tmp" "$ENV_FILE"

# Validate compose config.
if ! "${COMPOSE_APP[@]}" config -q >/dev/null 2>&1; then
  echo "[ssm-sync] compose config invalid, rolling back env" >&2
  cp "$backup" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  exit 1
fi

# If api not running, leave env updated for next deploy/start.
running_tag="$(docker inspect --format='{{.Config.Image}}' "$APP_CONTAINER" 2>/dev/null || true)"
if [[ -z "$running_tag" ]]; then
  echo "[ssm-sync] env updated; $APP_CONTAINER not running, skipping recreate"
  exit 0
fi

# Recreate only api, pinned to currently running image tag. Never pull/change build.
echo "[ssm-sync] recreating $APP_CONTAINER with current image: $running_tag"
if ! ECR_REGISTRY="${running_tag%%/*}" IMAGE_TAG="${running_tag##*:}" "${COMPOSE_APP[@]}" up -d --no-deps --pull never --force-recreate api; then
  echo "[ssm-sync] recreate failed, rolling back env" >&2
  cp "$backup" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  exit 1
fi

# Health check; rollback on failure.
for i in $(seq 1 40); do
  status="$(docker inspect --format='{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$APP_CONTAINER" 2>/dev/null || true)"
  if [[ "$status" == "healthy" || "$status" == "running" ]]; then
    echo "[ssm-sync] applied for $ENV_NAME"
    # Keep last 10 backups.
    ls -1t "$BACKUP_DIR"/.env."$ENV_NAME".*.bak 2>/dev/null | tail -n +11 | xargs -r rm -f
    exit 0
  fi
  if [[ "$status" == "unhealthy" ]]; then
    break
  fi
  sleep 5
done

echo "[ssm-sync] health failed after sync, rolling back env and recreating" >&2
docker logs --tail=150 "$APP_CONTAINER" >&2 || true
cp "$backup" "$ENV_FILE"
chmod 600 "$ENV_FILE"
ECR_REGISTRY="${running_tag%%/*}" IMAGE_TAG="${running_tag##*:}" "${COMPOSE_APP[@]}" up -d --no-deps --pull never --force-recreate api || true
exit 1
