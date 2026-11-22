#!/usr/bin/env bash
set -Eeuo pipefail

# Host bootstrap for Tulivu infra. Run as root on a fresh/target host.
# Idempotent where possible. Review before running.

if [[ "$(id -u)" -ne 0 ]]; then echo "run as root" >&2; exit 1; fi

APT_PACKAGES=(ca-certificates curl gnupg jq python3 awscli)
apt-get update -y
apt-get install -y "${APT_PACKAGES[@]}"

# Docker should be installed; verify.
command -v docker >/dev/null || { echo "docker not installed" >&2; exit 1; }
docker compose version >/dev/null || { echo "docker compose plugin not available" >&2; exit 1; }

# Disable distro caddy if present (containerized Caddy should own 80/443).
if systemctl list-unit-files | grep -q '^caddy.service'; then
  systemctl disable --now caddy || true
fi

install -d -m 0755 /opt/tulivu/infra /var/log/tulivu /home/ubuntu/backups/tulivu /etc/tulivu
touch /var/log/tulivu/backup.log
chmod 0644 /var/log/tulivu/backup.log

# Logrotate
cat >/etc/logrotate.d/tulivu <<'ROT'
/var/log/tulivu/*.log {
  weekly
  rotate 8
  compress
  delaycompress
  missingok
  notifempty
  copytruncate
}
ROT

echo "Host bootstrap base complete. Next: copy infra files to /opt/tulivu/infra, create env files (0600), install secrets sync, then deploy."
