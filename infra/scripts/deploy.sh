#!/usr/bin/env bash
set -Eeuo pipefail

# Deploy Tulivu backend to a host environment.
# Usage: ./scripts/deploy.sh <dev|prod> [sha-<commit>|tag]
#
# Invariants:
# - Serialized with flock (shared with ssm-sync.sh)
# - Pull immutable ECR image tag
# - Optional migration step before swap (see MIGRATE_COMMAND)
# - Recreate api, wait for health, rollback info on failure

ENV_NAME="${1:-}"
IMAGE_TAG="${2:-}"
if [[ "$ENV_NAME" != "dev" && "$ENV_NAME" != "prod" ]]; then
  echo "usage: $0 <dev|prod> [image-tag]" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
LOCK_FILE="/var/lock/tulivu-env-sync.lock"
COMPOSE_INFRA=(docker compose -p tulivu-infra -f "$INFRA_DIR/compose.yml" --env-file "$INFRA_DIR/.env")
if [[ "$ENV_NAME" == "prod" ]]; then
  COMPOSE_APP=(docker compose -p tulivu-prod -f "$INFRA_DIR/compose.prod.yml" --env-file "$INFRA_DIR/.env.prod")
  APP_CONTAINER="tulivu-prod-api"
else
  COMPOSE_APP=(docker compose -p tulivu-dev -f "$INFRA_DIR/compose.dev.yml" --env-file "$INFRA_DIR/.env.dev")
  APP_CONTAINER="tulivu-dev-api"
fi

mkdir -p "$(dirname "$LOCK_FILE")"
exec 9>"$LOCK_FILE"
flock -x 9

cd "$INFRA_DIR"
[[ -f .env ]] || { echo "missing infra/.env" >&2; exit 1; }
[[ -f ".env.$ENV_NAME" ]] || { echo "missing infra/.env.$ENV_NAME" >&2; exit 1; }

# Load infra vars for ECR/AWS.
set -a
# shellcheck disable=SC1091
source .env
set +a

: "${AWS_REGION:=us-west-2}"
: "${ECR_REGISTRY:?ECR_REGISTRY required in infra/.env}"
if [[ -z "$IMAGE_TAG" ]]; then
  IMAGE_TAG="$ENV_NAME"
fi
export ECR_REGISTRY IMAGE_TAG

echo "[deploy] env=$ENV_NAME tag=$IMAGE_TAG registry=$ECR_REGISTRY region=$AWS_REGION"

# Ensure shared infra is up.
"${COMPOSE_INFRA[@]}" up -d

# ECR login (host credentials/profile must allow ECR pull).
aws ecr get-login-password --region "$AWS_REGION" | docker login --username AWS --password-stdin "$ECR_REGISTRY"

# Pull target image.
"${COMPOSE_APP[@]}" pull api

# Prune old unused images (best effort; keep currently used images).
docker image prune -f >/dev/null || true

# Migrations before swap (additive/expand-contract required).
# Tulivu currently runs migrations at boot. Set MIGRATE_COMMAND to an explicit
# command when a pre-swap migration path is available.
if [[ -n "${MIGRATE_COMMAND:-}" ]]; then
  echo "[deploy] running migrations: $MIGRATE_COMMAND"
  # shellcheck disable=SC2086
  "${COMPOSE_APP[@]}" run --rm --no-deps --entrypoint sh api -lc "$MIGRATE_COMMAND"
else
  echo "[deploy] MIGRATE_COMMAND not set; relying on boot-time migrations (current behavior). Ensure migrations are additive."
fi

# Roll out.
"${COMPOSE_APP[@]}" up -d --remove-orphans --no-build

# Health wait.
echo "[deploy] waiting for health..."
for i in $(seq 1 60); do
  status="$(docker inspect --format='{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$APP_CONTAINER" 2>/dev/null || true)"
  if [[ "$status" == "healthy" ]]; then
    echo "[deploy] healthy: $APP_CONTAINER ($IMAGE_TAG)"
    docker image prune -f >/dev/null || true
    exit 0
  fi
  if [[ "$status" == "unhealthy" ]]; then
    echo "[deploy] container unhealthy: $APP_CONTAINER" >&2
    docker logs --tail=200 "$APP_CONTAINER" >&2 || true
    exit 1
  fi
  sleep 5
done

echo "[deploy] timed out waiting for health: $APP_CONTAINER" >&2
docker logs --tail=200 "$APP_CONTAINER" >&2 || true
exit 1
