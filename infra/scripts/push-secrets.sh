#!/usr/bin/env bash
set -Eeuo pipefail

# Push secrets from a local env file to SSM Parameter Store.
# Usage:
#   ./scripts/push-secrets.sh <dev|prod> --from-file .env.push [--dry-run] [--delete KEY]
#
# NEVER commit .env.push. Delete it after use. Never echo secret values.

ENV_NAME="${1:-}"; shift || true
if [[ "$ENV_NAME" != "dev" && "$ENV_NAME" != "prod" ]]; then
  echo "usage: $0 <dev|prod> --from-file FILE [--dry-run] [--delete KEY]" >&2
  exit 2
fi

FROM_FILE=""
DRY_RUN=0
DELETE_KEY=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --from-file) FROM_FILE="${2:-}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --delete) DELETE_KEY="${2:-}"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

: "${AWS_REGION:=us-west-2}"
PREFIX="/tulivu/${ENV_NAME}/"
: "${AWS_PROFILE:?Set AWS_PROFILE to the confirmed named AWS CLI profile.}"

if [[ -n "$DELETE_KEY" ]]; then
  [[ "$DELETE_KEY" =~ ^[A-Z_][A-Z0-9_]*$ ]] || { echo "invalid key" >&2; exit 2; }
  if [[ "$DRY_RUN" == "1" ]]; then echo "[dry-run] delete ${PREFIX}${DELETE_KEY}"; exit 0; fi
  aws ssm delete-parameter --name "${PREFIX}${DELETE_KEY}" --region "$AWS_REGION" --profile "$AWS_PROFILE"
  echo "deleted ${PREFIX}${DELETE_KEY}"
  exit 0
fi

[[ -n "$FROM_FILE" && -f "$FROM_FILE" ]] || { echo "missing --from-file" >&2; exit 2; }

# Parse KEY=VALUE lines, ignore comments/blank. Values are passed via env/stdin to python, not echoed.
python3 - "$FROM_FILE" "$PREFIX" "$AWS_REGION" "$DRY_RUN" <<'PY'
import os, re, subprocess, sys, json
path, prefix, region, dry_run = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4] == '1'
key_re = re.compile(r'^[A-Z_][A-Z0-9_]*$')
items = []
for raw in open(path, encoding='utf-8'):
    line = raw.rstrip('\n')
    if not line or line.lstrip().startswith('#'): continue
    if '=' not in line: raise SystemExit(f'invalid line (no =): {line[:40]!r}')
    k, v = line.split('=', 1)
    k = k.strip()
    if not key_re.match(k): raise SystemExit(f'invalid key: {k!r}')
    if v == '': raise SystemExit(f'empty value for {k} (remove key or set value)')
    if (v.startswith('"') and v.endswith('"')) or (v.startswith("'") and v.endswith("'")):
        v = v[1:-1]
    items.append((k, v))
if not items:
    raise SystemExit('no keys found')
for k, v in items:
    name = prefix + k
    if dry_run:
        print(f'[dry-run] put {name} ({len(v)} chars)')
        continue
    # Pass value via file descriptor/env to avoid argv exposure in process list where possible.
    payload = json.dumps({'Name': name, 'Value': v, 'Type': 'SecureString', 'Overwrite': True, 'Tier': 'Standard'})
    subprocess.run(['aws','ssm','put-parameter','--cli-input-json', 'file:///dev/stdin', '--region', region, '--profile', os.environ['AWS_PROFILE']], input=payload, text=True, check=True, stdout=subprocess.DEVNULL)
    print(f'put {name}')
PY
