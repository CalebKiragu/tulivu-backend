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

For an initial account and metrics check, run the following from the backend
root. This makes only read requests and supports the ad account's native
currency. Use an account with recent delivery to compare the daily rows against
Ads Manager for the same timeframe and account timezone.

```sh
node --env-file=.env --import tsx server/cli/meta-sales.ts --check-account ACCOUNT_ID
```

Set `META_ADS_ACCESS_TOKEN` in the ignored `.env` file. Grant the permitted
operator read access to the target ad account. A successful response with
empty rows confirms access but supplies no reporting data.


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

## Meta merchant account linking

In the Meta App Dashboard, configure **Facebook Login for Business** for
advertising assets. For background access, choose an expiring System User
access token configuration. Request `ads_read` for reporting and
`ads_management` if your approved configuration needs campaign management.
Add the exact production callback
`https://api.tulivu.app/api/platforms/meta/callback` to Valid OAuth Redirect
URIs. Use a separate environment configuration and callback
`https://dev-api.tulivu.app/api/platforms/meta/callback` for staging.

Set `META_APP_ID`, `META_APP_SECRET`, `META_LOGIN_CONFIGURATION_ID`,
`META_OAUTH_CALLBACK_URL` and `META_TOKEN_ENCRYPTION_KEY` in the backend
runtime configuration. Generate the environment's 32-byte hex encryption key
with `openssl rand -hex 32` and keep it stable across deploys. A key change
requires reauthorizing existing connections. Keep the encryption key separate
from database backups. Set `FRONTEND_URL` to the matching Tulivu environment.
Apply the Caddy callback logging exclusion before enabling the integration.

Workspace owners and admins can use **Settings → Meta Ads → Connect Meta**,
grant an ad account and select it to load daily account metrics. The backend
exchanges the authorization code and encrypts the resulting token. Expiring
System User tokens are renewed during the last seven days of validity.
Expired or revoked access requires reconnecting. User tokens may be exchanged
for a longer-lived initial token and require reauthorization at expiration.
Disconnect removes Tulivu's local credential. Revoke the app in Meta Business
Settings to remove the provider-side grant. The Settings report is read-only.

## Platform dashboard and user emails

Set `PLATFORM_ADMIN_USER_IDS` to the comma-separated Tulivu user IDs of
internal operators. Find your ID at `/api/auth/me` as a signed-in user.
Workspace admins do not inherit platform access. The dashboard at
`/app/admin` refreshes its database snapshot every five seconds while open.
Campaign and workflow counts reflect Tulivu records. A running workflow is
not proof that Meta or Google is serving ads.

Configure `SES_ALERT_REGION`, `SES_USER_FROM`, `SES_SMTP_USERNAME`, and
`SES_SMTP_PASSWORD` to enable the email worker. The SMTP identity must allow
sending from the configured address. Keep staging campaign email categories
disabled unless intentionally testing them.

Platform operators enable email categories and choose the daily reminder hour
in Nairobi time. Users opt in separately in Settings. Delivery requires a
verified email, currently established by signing in with Google. Daily
reminders are sent at most once per user and day, and event alerts at most
once per audit event. Failed or uncertain SMTP attempts remain visible in
the delivery counts and are not sent again automatically.

### Meta revocation and data deletion

In **Facebook Login for Business → Settings**, use these production callbacks:

- Deauthorize callback: `https://api.tulivu.app/api/platforms/meta/deauthorize`
- Data deletion request: `https://api.tulivu.app/api/platforms/meta/data-deletion`
- Privacy policy: `https://tulivu.app/privacy`
- Terms of service: `https://tulivu.app/terms`

Tulivu verifies Meta's signed requests and deletes matching stored Meta
connections. The deletion status link reports whether a match was removed.
Connections created before subject mapping and business tokens with an identifier
that differs from the callback subject may require support. When a request
needs manual review, use the confirmation code and verify the merchant's
authority before disconnecting the affected workspace and reviewing any
remaining Meta data. Support requests go to `hello@tulivu.app`.

### Storefront pilot and capacity checks

The owner or admin can open **Businesses → Storefront**, save a draft and
publish it to the frontend at `/shop/:slug`. Publication copies the saved
content into a separate snapshot. Updating the draft does not modify the
public snapshot. Unknown storefronts are uncached, and successful public
reads can be cached for 30 seconds. Allow for that cache window on unpublish.

To exercise the public read path on an isolated load environment, create a
published test storefront and use the included k6 scenario:

```sh
BASE_URL=https://api.load.example.com STOREFRONT_SLUG=published-fixture PEAK_VUS=100 k6 run scripts/load/storefront.js
```

Increase the target in stages and record p95 latency, error and throttle
rates, origin CPU/memory, cache hit rate and database pool utilization.
A passing storefront scenario measures that read path. A 10,000-concurrent-user
release also needs authenticated traffic, publication writes and background
workers represented in the workload, with separate provider-quota and
backup/restore validation. Run on isolated infrastructure with database
and traffic characteristics representative of the intended release.

### Staging storefront subdomains

The merchant can claim one stable hostname per storefront. The existing
`/shop/:slug` remains a working public link and redirects to the claimed
address once wildcard hosting is enabled. Only a published snapshot is
served at either address. The database rejects exact and normalized
lookalikes, including variants of reserved service names.

For a staging deployment, point `*.dev.tulivu.app` at the ingress, supply an
automatically renewed DNS-validated certificate for that wildcard, and mount
its private key and certificate at the paths in
`infra/caddy/storefronts.caddy`. Mount the snippet and import it from Caddy's
main config. Validate the configuration before reloading, then check TLS and
the storefront-only API routes before setting the web repo
`STOREFRONT_DEV_DOMAIN` Actions variable to `dev.tulivu.app` and redeploying.
Production needs a separate `*.tulivu.app` certificate and equivalent
production-only ingress rule. Online payments are independent of storefront
publication.

### Staging merchant verification and Paystack

The merchant owner can submit a registered Kenyan sole proprietorship or
company from **Businesses → Storefront → Verify business for payments**.
Set `MERCHANT_VERIFICATION_KEY` to a dedicated, backed-up 32-byte hex
encryption key at runtime. Never send it to the browser. Use synthetic PDFs
in staging. Reviewers use the platform admin dashboard to inspect the
required documents and request changes or approve a verified KES Paystack
subaccount. Subaccount name and status are checked with Paystack at approval.

Set `PAYSTACK_SECRET_KEY` to a Paystack test key for staging. Configure
`https://dev-api.tulivu.app/api/payments/paystack/webhook` as the test webhook.
Staging rejects live keys. Production live credentials also require the
explicit `PAYSTACK_ALLOW_LIVE=true` runtime switch. The checkout uses the
published product price in minor units, a verified merchant subaccount,
and the provider's signed webhook and verification response. The return
page reads the ledger and does not infer success from the browser redirect.

Before accepting actual identity documents, establish the retention and
review procedure and malware screening. The pilot supports manual review and
does not perform automated identity matching.

The staging deploy reads `PAYSTACK_SECRET_KEY` and `MERCHANT_VERIFICATION_KEY`
from the backend repository's GitHub `dev` environment secrets and delivers
them to the staging process at runtime. Rerun the deploy after setting the
test key. The webhook supplies confirmation but a browser redirect alone
does not mark an order paid.

The production deploy reads `MERCHANT_VERIFICATION_KEY` from the backend
repository's GitHub `prod` environment. Use a dedicated production key and
preserve it for previously submitted documents. Run the backend deploy
workflow manually after provisioning the key so the running process reloads
its environment even when the image revision is unchanged.

### Meta paused campaign pilot

Set the `dev` environment variables `META_APP_ID`,
`META_LOGIN_CONFIGURATION_ID`, and `META_ENABLE_PAUSED_EXECUTION=true`.
Set the corresponding environment secrets `META_APP_SECRET` and
`META_TOKEN_ENCRYPTION_KEY`, then redeploy. The login configuration must
grant `ads_management`. Add
`https://dev-api.tulivu.app/api/platforms/meta/callback` to its valid redirects.

On an approved Kenya-wide KES sales campaign, an owner or workspace admin
can submit a purchase pixel and one to five reviewed existing Meta creative
IDs. The pilot creates paused campaign, ad set, and ad resources. It stores
the resource IDs and stops on ambiguous provider responses to avoid duplicate
creation. It does not activate campaigns or upload new creatives.

For the same pilot, `META_ENABLE_DELIVERY=true` separately enables activation.
A workspace owner or admin must confirm activation and the current approved
version must still match. Ad set and ads are activated while their parent is
paused, and the parent is activated last. Pausing the parent remains available
when activation is disabled. Do not enable activation for a shared test
account that could incur unapproved spend.

### Google Ads Search pilot

Add `https://dev-api.tulivu.app/api/platforms/google-ads/callback` to the
Google Ads OAuth client. The client must be authorized for the Ads scope.
Set the backend GitHub dev variable `GOOGLE_ADS_CLIENT_ID` and secrets
`GOOGLE_ADS_CLIENT_SECRET`, `GOOGLE_ADS_DEVELOPER_TOKEN`, and
`GOOGLE_ADS_ENCRYPTION_KEY` (dedicated 32-byte hex key). To allow paused writes,
set `GOOGLE_ADS_ENABLE_PAUSED_EXECUTION=true` and redeploy.

A workspace owner or admin connects Google Ads in Settings and picks an
active client account they access directly. On an approved Kenya-wide KES
campaign, the pilot validates and atomically creates a paused Search campaign
with the approved destination and budget. It supports directly accessible
client accounts. Manager-account access is outside this pilot. To allow active
delivery, also set `GOOGLE_ADS_ENABLE_DELIVERY=true`. Activation requires an
approved Google-only campaign and checks the provider-side total budget.
The owner or admin can pause the campaign independently of the activation flag.

### Workspace billing with Paystack

Workspace owners and admins can open **Settings → Workspace billing**. The
dashboard estimates the local price using the detected device country, with a
country selector and a saved-profile fallback. The charge always uses the
configured USD price. The local equivalent is indicative and the payer's
payment provider sets the final local debit.

- Set `BILLING_USD_MINOR` in the backend GitHub environment as integer USD cents. The initial working price is 1000 ($10/month).
- Set `PAYSTACK_MONTHLY_PLAN_CODE` to the matching monthly USD plan code in that environment.
- Set `OPEN_EXCHANGE_RATES_APP_ID` and `PAYSTACK_SECRET_KEY` as environment secrets.
- Use a Tulivu Paystack merchant account approved to accept USD. Set
  `PAYSTACK_ALLOW_LIVE=true` in production when ready for live charges.
- Set the Paystack webhook to
  `https://api.tulivu.app/api/payments/paystack/webhook` in production or
  `https://dev-api.tulivu.app/api/payments/paystack/webhook` in staging.

A quote must be redeemed within 60 seconds and can initialize only one checkout.
After checkout opens, Paystack controls the payment session. Tulivu verifies
the signed webhook and checks the reference, USD amount and currency before
recording a payment. Ad spend and merchant storefront payments are separate.


### Ad management invoicing

The subscription is separate from the management fee and provider ad spend.
Finalize an invoice for a closed UTC month with
`POST /api/admin/billing/management-invoices` as a platform billing admin.
Supply `organizationId`, `month` (YYYY-MM), `complete: true`, and `sources`
with one monthly actual-spend total per provider account. Each source records
`provider`, `account`, `usdCents`, `originalAmount`, `originalCurrency`,
and an `evidence` reference. For non-USD amounts, also retain `fxUsdPerUnit`
and `fxRateAsOf`. Use one accounting FX policy across the month's sources.
A reconciled zero-spend month may use an empty source array.

Finalized invoices retain the inputs and schedule version and cannot be
replaced by a second finalization. Merchants can make a separate Paystack
payment for the management fee in workspace billing. Ad platforms collect ad
spend directly. Provider-wide monthly aggregation and scheduled collection
are currently operational reconciliation steps.

To provision the Basic plan on the dedicated Tulivu Paystack account, load
`PAYSTACK_SECRET_KEY` into the process environment and run
`pnpm exec tsx server/cli/create-paystack-basic-plan.ts` for test mode or add
`--live` for production. The command prints the code to set as
`PAYSTACK_MONTHLY_PLAN_CODE`. A matching existing Basic plan is reused.
