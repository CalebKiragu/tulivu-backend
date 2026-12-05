# tulivu-backend

Tulivu API/backend (Fastify + Drizzle + Postgres/PGlite), deployed via GitHub Actions to AWS Lightsail behind Caddy.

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

## Lightsail deployment

The [backend workflow](.github/workflows/deploy.yml) tests both branches and
deploys `dev` to `dev-api.tulivu.app` and `main` to `api.tulivu.app`. It builds
a commit-tagged image on the GitHub runner and sends it to Lightsail over
verified SSH. GitHub environments `dev` and `prod` hold the deploy SSH
credentials and host settings. Runtime secrets stay in the corresponding
protected `/home/ubuntu/tulivu-rds/<environment>/api.env` file on Lightsail.

The deploy script preserves the RDS and writable asset mounts, checks local
and public readiness for the requested revision, and retains one prior
container for rollback. Both APIs use private `datayetu-shared-db` over verified
TLS with separate `tulivu_dev` and `tulivu` databases and roles.

## Support mail

The SES receipt rule for `hello@tulivu.app` stores original messages in
`tulivu-support-inbound-854481201551-us-west-2` and invokes the
[support forwarder](infra/support-mail/forward.py). The forwarder sends an
authenticated copy to the configured Gmail destination. The original message
is attached as an EML file and retained in the private bucket for 30 days.
Replies use the Gmail sending identity unless a separate Send mail as
identity is configured.

## Workflow failure email

Set `SES_ALERT_REGION`, `SES_ALERT_FROM`, `SES_ALERT_TO`,
`SES_SMTP_USERNAME`, and `SES_SMTP_PASSWORD` together to enable workflow
failure and restart-recovery email. Use Region-specific SES SMTP credentials
restricted to `ses:SendRawEmail` from the Tulivu identity. Store the credentials
in the deployment secret store. The backend connects to SES over TLS on port 465.

The sender makes a bounded delivery attempt after the workflow state is
persisted. A delivery failure is logged with the run ID. The service does not
queue email for later replay.

## RDS cutover and runtime secrets

Use separate RDS databases and credentials for production `tulivu` and staging
`tulivu_dev`. Install the AWS RDS CA bundle at
`infra/certs/rds-global-bundle.pem` on the host. Keep RDS private and confirm
Lightsail can reach port 5432 over the existing private network before the
cutover. Use a PostgreSQL 17 or newer client for restores from the source server.

For each environment, configure a libpq service with the verified RDS endpoint,
target database, dedicated user, `sslmode=verify-full`, and RDS CA path. Freeze
writes, then run `infra/scripts/copy-local-postgres-to-rds.sh dev` or
`infra/scripts/copy-local-postgres-to-rds.sh prod` with `PGSERVICE`, `PGPASSFILE`,
and `BACKUP_DIR` set. The helper requires an empty target and retains the custom
archive. Verify app health and data before switching the connection or stopping
the local PostgreSQL container. Copy any existing API assets to the appropriate
persistent volume before replacing a running API container.

Use GitHub environments named `prod` and `dev` for environment-scoped secrets.
The manually triggered Secrets Sync workflow writes Standard SecureStrings to
`/tulivu/prod/` or `/tulivu/dev/`. Use separate AWS OIDC role variables
`AWS_ROLE_ARN_SECRETS` per environment. Application secrets are injected when
the container starts. They never enter the build context. The web build
receives only its public API URL. Configure `DEPLOY_HOST` and the `DEPLOY_SSH_KEY` and
`DEPLOY_KNOWN_HOSTS` secrets in each GitHub environment.

## Operator Google Search campaign

The backend command `pnpm ads:google-search campaign.json --preview` checks
the package locally. It accepts a Google customer ID, optional manager ID,
campaign name, ISO currency, daily budget and max CPC in micros, start and
end dates, geo target IDs, phrase keywords, and up to five responsive search
variants. Each variant includes a final HTTPS URL, three headlines, and two
descriptions.

Use `--validate` with an OAuth access token supplied through the operator's
environment as `GOOGLE_ADS_ACCESS_TOKEN` to validate the package with Google.
`--create-paused` submits a single atomic mutation for the real budget,
campaign, geos, keywords, and ads. The campaign and ads start paused. After
an ambiguous provider response, reconcile in Google Ads before submitting
again. Review billing, budget limits, targeting, and conversion tracking before
enabling anything in Google Ads. Add the numeric `googleCampaignId` to the
input and use `--report` to fetch provider-attributed ad metrics over the
configured campaign dates. Reconcile conversions against confirmed store
orders before reallocating spend. This command is an operator tool. Merchant
account linking and activation through the Tulivu dashboard need separate work.

## Operator Meta website-sales pilot

Use `pnpm ads:meta-sales pilot.json --preview` to inspect the campaign, ad set,
and five ads without contacting Meta. The manifest includes the campaign
`name`, numeric-string `accountId` and `pixelId`, `approvedUsdCents` (up to
10,000), timezone-qualified `startTime` and `endTime` seven days apart,
`metaCityKeys`, and five `creatives` with distinct numeric-string `id` values
and a `name` each. Use Meta creative IDs from the authorized ad account.
Review the account currency, billing and taxes, creative destinations, and
a test Purchase event before activation.

With an authorized `META_ADS_ACCESS_TOKEN` in the operator's environment,
`pnpm ads:meta-sales pilot.json --create-paused pilot.journal.jsonl` creates the
campaign, purchase-optimized lifetime-budget ad set, and ads in paused state.
Retain the journal and reconcile partial or uncertain responses in Ads Manager
before another creation attempt. Activate reviewed ads and the campaign in Ads
Manager. Use `--report campaign-id` for ad-level spend, attention and provider
conversion metrics. Compare purchase counts against paid store orders.
No dashboard account-linking or automated budget changes are wired
to this command.
