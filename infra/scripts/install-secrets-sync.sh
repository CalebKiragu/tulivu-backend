#!/usr/bin/env bash
set -Eeuo pipefail

# Install secrets-sync systemd timer and credentials.
# Usage: sudo ./scripts/install-secrets-sync.sh /path/to/secrets-sync.env

if [[ "$(id -u)" -ne 0 ]]; then echo "run as root" >&2; exit 1; fi
SRC_ENV="${1:-}"
[[ -n "$SRC_ENV" && -f "$SRC_ENV" ]] || { echo "usage: $0 /path/to/secrets-sync.env" >&2; exit 2; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

install -d -m 0755 /etc/tulivu /opt/tulivu/infra
install -m 0600 "$SRC_ENV" /etc/tulivu/secrets-sync.env

# Install/update infra scripts (assumes repo copied to /opt/tulivu/infra or run from there)
if [[ "$INFRA_DIR" != "/opt/tulivu/infra" ]]; then
  rsync -a --delete "$INFRA_DIR/" /opt/tulivu/infra/
fi

install -m 0644 /opt/tulivu/infra/systemd/tulivu-secrets-sync.service /etc/systemd/system/tulivu-secrets-sync.service
install -m 0644 /opt/tulivu/infra/systemd/tulivu-secrets-sync.timer /etc/systemd/system/tulivu-secrets-sync.timer

systemctl daemon-reload
systemctl enable --now tulivu-secrets-sync.timer
systemctl start tulivu-secrets-sync.service || true
systemctl status --no-pager tulivu-secrets-sync.timer || true
