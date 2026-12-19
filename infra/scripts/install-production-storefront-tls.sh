#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

container=tulivu-caddy
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
tar -xf - -C "$work" fullchain.pem privkey.pem storefronts.caddy
openssl x509 -in "$work/fullchain.pem" -noout -checkhost storefront-tls-check.tulivu.app | grep -q 'does match'
cmp -s <(openssl x509 -in "$work/fullchain.pem" -pubkey -noout) <(openssl pkey -in "$work/privkey.pem" -pubout)

exec 9>/home/ubuntu/.tulivu-release.lock
flock -w 120 9
config=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/etc/caddy/Caddyfile"}}{{.Source}}{{end}}{{end}}' "$container")
test -n "$config"
test -w "$config"
cp "$config" "$work/previous"

serial=$(openssl x509 -in "$work/fullchain.pem" -noout -serial | cut -d= -f2)
[[ "$serial" =~ ^[A-F0-9]+$ ]]
target="/data/tulivu-storefront/production/$serial"
docker exec "$container" mkdir -p "$target"
docker cp "$work/fullchain.pem" "$container:$target/fullchain.pem"
docker cp "$work/privkey.pem" "$container:$target/privkey.pem"
docker exec "$container" chmod 600 "$target/privkey.pem"
sed "s@/etc/caddy/storefront-certs/dev/@$target/@g" "$work/storefronts.caddy" > "$work/site"
python3 - "$work/previous" "$work/site" "$work/candidate" <<'PY'
from pathlib import Path
import sys

start = "# BEGIN MANAGED PRODUCTION STOREFRONT"
end = "# END MANAGED PRODUCTION STOREFRONT"
current = Path(sys.argv[1]).read_text()
before, mark, rest = current.partition(start)
if mark:
    tail = rest.split(end, 1)
    if len(tail) != 2:
        raise SystemExit("Existing managed Caddy block is incomplete.")
    current = before + tail[1]
Path(sys.argv[3]).write_text(f"{current.rstrip()}\n\n{start}\n{Path(sys.argv[2]).read_text().rstrip()}\n{end}\n")
PY
docker cp "$work/candidate" "$container:$target/Caddyfile"
docker exec "$container" caddy validate --config "$target/Caddyfile" --adapter caddyfile
rollback() {
  cat "$work/previous" > "$config"
  docker exec "$container" caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
}
trap rollback ERR
cat "$work/candidate" > "$config"
docker exec "$container" caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
curl --max-time 15 -fsS https://dev.tulivu.app/ -o /dev/null
curl --max-time 15 -fsS https://tulivu.app/ -o /dev/null
status=$(curl --max-time 15 -sS --resolve storefront-tls-check.tulivu.app:443:127.0.0.1 \
  -o "$work/probe" -w '%{http_code}' https://storefront-tls-check.tulivu.app/)
if [[ "$status" != 200 ]]; then
  [[ "$status" == 404 ]]
  grep -q 'Storefront unavailable' "$work/probe"
fi
test "$(curl --max-time 15 -sS --resolve storefront-tls-check.tulivu.app:443:127.0.0.1 -o /dev/null -w '%{http_code}' https://storefront-tls-check.tulivu.app/api/auth/me)" = 404
trap - ERR
