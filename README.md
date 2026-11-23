# tulivu-backend

Tulivu API/backend (Fastify + Drizzle + Postgres/PGlite), deployed on AWS Lightsail (target: Docker Compose + Caddy, CI-built ECR images, SSM-managed secrets per `aws-production-deploy`).

## Scope
- API server (`server/`), DB schema/migrations (`drizzle/`), server tests (`tests/`), CLI.
- Production infra-as-code and deploy scripts (`infra/`) — scaffolded for alignment with the MenoDAO AWS deploy pattern.

## Local dev
```bash
git submodule update --init --recursive
pnpm install
cp .env.example .env
# set SESSION_SECRET for production-like runs; optional for local dev
pnpm dev
```

API default: `http://127.0.0.1:8787`.

## Quality
```bash
pnpm typecheck
pnpm test
```

## DB / migrations
- Migrations live in `drizzle/` and run at boot (current behavior).
- Generate after schema changes: `pnpm db:generate`.
- Production target state: additive/expand-contract migrations run before container swap via deploy script.

## Shared packages
`packages/` is a git submodule pointing to [`tulivu-packages`](https://github.com/CalebKiragu/tulivu-packages.git) (`shared`, `ad-platforms`). Pin updates by advancing the submodule ref in a PR.

```bash
git submodule update --init --recursive
```

## Branch / environment mapping
- `main` → production (`api.tulivu.app`, ECR tag `prod`/`sha-*`, deploy target `prod`)
- `dev` → development/staging (`dev-api.tulivu.app` when provisioned, ECR tag `dev`/`sha-*`, deploy target `dev`)

CI workflows in `.github/workflows/` trigger on both `dev` and `main`. Set `DEPLOY_ENABLED=true` only after the target environment host/infra is ready.

## Production deployment (target state)
See `infra/README.md` and workspace `docs/REPO_SPLIT_AND_ALIGNMENT_PLAN.md`.

- **CI/CD:** GitHub Actions + OIDC, build immutable `sha-*` image, push to ECR, deploy via SSH + `infra/scripts/deploy.sh <dev|prod> <sha-...>`.
- **Secrets:** SSM Parameter Store `/<tulivu>/<env>/<KEY>`; host sync timer merges managed block into `.env.<env>` and recreates `api` only on change.
- **Runtime:** Docker Compose (shared infra: Postgres/Caddy, per-env app stack), Caddy TLS, health-gated rollout, rollback to prior `sha-*`.
- **Frontend:** separate `tulivu-web` repo deployed to Amplify; backend CORS/cookies/OAuth redirect configured for split origins.

## Current live state (pre-cutover)
Production currently runs on `tulivu-prod` (Lightsail, us-west-2) as manually managed containers with host env file. Do not cut over until Phase 6 of the split/alignment plan is completed with a verified backup and rollback path.
