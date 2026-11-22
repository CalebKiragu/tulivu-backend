# Tulivu Backend Infra (AWS production deploy pattern)

This directory contains infrastructure-as-code and host scripts for deploying Tulivu backend to AWS (default: Lightsail host + Docker Compose + Caddy, ECR images, SSM Parameter Store secrets, GitHub Actions OIDC CI/CD).

> **Status: scaffold/template.** Review and adapt before using against production. Live production (`tulivu-prod`, us-west-2) is currently manually managed; cutover requires Phase 6 of `docs/REPO_SPLIT_AND_ALIGNMENT_PLAN.md`.

## Layout

```text
infra/
  compose.yml              # Shared infra: Postgres, Caddy (project: tulivu-infra)
  compose.prod.yml         # Prod API app (project: tulivu-prod)
  compose.dev.yml          # Dev API app (project: tulivu-dev) - optional until dev env exists
  .env.example             # Shared infra env (host-owned, non-SSM)
  .env.prod.example        # Prod app env template (host-owned keys + SSM-managed block)
  .env.dev.example         # Dev app env template
  caddy/Caddyfile          # Caddy TLS/reverse proxy template
  init-db/001-init.sql     # Optional Postgres init for dev/prod DB roles (first boot only)
  scripts/
    deploy.sh              # Serialized, health-gated deploy; migrate-before-swap; rollback by sha-*
    ssm-sync.sh            # SSM -> .env.<env> managed block; recreate api only on change
    push-secrets.sh        # Workstation/break-glass push to SSM (no values logged)
    backup.sh              # pg_dump per DB, local retention, optional S3 upload
    restore.sh             # Guarded restore (explicit confirmation required)
    init-host.sh           # Host bootstrap (dirs, docker checks, cron/logrotate, timers)
    install-secrets-sync.sh
  systemd/
    tulivu-secrets-sync.service
    tulivu-secrets-sync.timer
```

## Key invariants (do not violate)
- Deploy immutable `sha-<commit>` images from ECR; never build prod images ad-hoc on host.
- Secrets live in SSM Parameter Store (`/<tulivu>/<env>/<KEY>`, SecureString, `aws/ssm`); never in git, image layers, build args, or logs.
- Split IAM: CI push, CI secret-write per env, host runtime (ECR pull/backups; no SSM secret read), host secrets-read (SSM read only; never in app container).
- `deploy.sh` and `ssm-sync.sh` share flock lock; env sync recreates `api` only, pinned to currently running image tag with `--pull never`.
- Migrations before swap; additive/expand-contract only. Health-gated rollout; rollback by prior `sha-*`.
- DB/Redis private to Docker network; only Caddy publishes 80/443.

## Before first production cutover
1. Verify fresh backup + restore point for `tulivu-postgres` data.
2. Decide volume/cert migration strategy (preserve existing Docker volumes and Caddy certs/data).
3. Bootstrap AWS resources (OIDC, IAM roles/users, ECR repo, SSM path permissions, backup bucket alignment).
4. Create host env files from examples (0600), seed SSM, install secrets sync timer.
5. Run cutover in a maintenance window with rollback command ready.
