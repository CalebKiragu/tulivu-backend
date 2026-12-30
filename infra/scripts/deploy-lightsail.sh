#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

environment="${1:-}"
revision="${2:-}"
trigger="${3:-}"
[[ "$revision" =~ ^[0-9a-f]{40}$ ]]
case "$environment" in
  prod) app=tulivu-api; port=8787; domain=api.tulivu.app ;;
  dev) app=tulivu-dev-api; port=8788; domain=dev-api.tulivu.app ;;
  *) echo "Expected prod or dev" >&2; exit 2 ;;
esac

root=/home/ubuntu/tulivu-rds
env_file="$root/$environment/api.env"
runtime_env=(--env-file "$env_file")
if [[ "$environment" == dev ]]; then
  for optional_env in "$root/dev/api-checkout.env" "$root/dev/api-meta.env" "$root/dev/api-google-ads.env"; do
    if [[ -s "$optional_env" ]]; then runtime_env+=(--env-file "$optional_env"); fi
  done
fi
if [[ "$environment" == prod && -s "$root/prod/api-verification.env" ]]; then
  runtime_env+=(--env-file "$root/prod/api-verification.env")
fi
if [[ -s "$root/$environment/api-billing.env" ]]; then
  runtime_env+=(--env-file "$root/$environment/api-billing.env")
fi
ca="$root/global-bundle.pem"
assets="/home/ubuntu/tulivu-assets/$environment"
image="tulivu-api:github-$revision"
backup="$app-ci-rollback"
previous="$app-ci-previous-$$"

exec 9>/home/ubuntu/.tulivu-release.lock
flock -w 120 9
test -s "$env_file"
test -s "$ca"
test -d "$assets"
test "$(docker inspect -f '{{.State.Running}}' "$app")" = true
test "$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")" = "$revision"

check_health() {
  curl -fsS --max-time 5 "$1/api/health" |
    python3 -c 'import json,sys; body=json.load(sys.stdin); sys.exit(not (body.get("ok") and body.get("revision")==sys.argv[1]))' "$revision"
}

if [[ "$trigger" != workflow_dispatch && "$(docker inspect -f '{{.Config.Image}}' "$app")" == "$image" ]] && check_health "https://$domain"; then
  echo "$environment already runs $revision"
  exit 0
fi

rollback() {
  status=$?
  trap - ERR
  if docker container inspect "$previous" >/dev/null 2>&1; then
    docker rm -f "$app" >/dev/null 2>&1 || true
    docker rename "$previous" "$app"
  fi
  docker start "$app" >/dev/null
  echo "$environment rolled back after deployment failure" >&2
  exit "$status"
}

trap rollback ERR
docker stop -t 30 "$app" >/dev/null
docker rename "$app" "$previous"
docker run -d --name "$app" --restart unless-stopped --init --network tulivu \
  "${runtime_env[@]}" --env AUTH_MODE=required --publish "127.0.0.1:$port:8787" \
  --volume "$assets:/opt/tulivu-assets" --volume "$ca:/cert/rds.pem:ro" \
  --health-cmd "node -e \"fetch('http://127.0.0.1:8787/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\"" \
  --health-interval 10s --health-timeout 5s --health-retries 5 "$image" >/dev/null
ready=0
for attempt in {1..30}; do
  if check_health "http://127.0.0.1:$port" 2>/dev/null && check_health "https://$domain" 2>/dev/null; then
    ready=1
    break
  fi
  sleep 2
done
test "$ready" = 1
trap - ERR

if docker container inspect "$backup" >/dev/null 2>&1; then
  obsolete_image="$(docker inspect -f '{{.Config.Image}}' "$backup")"
  docker rm "$backup" >/dev/null
  if [[ "$obsolete_image" == tulivu-api:github-* ]]; then
    docker image rm "$obsolete_image" >/dev/null 2>&1 || true
  fi
fi
docker rename "$previous" "$backup"
echo "$environment is healthy on $revision"
