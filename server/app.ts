import { campaignWebsite, hasWebsiteProof, isBusinessDestination, readBusinessWebsite, tulivuHostname, websiteRecord } from "./services/business-websites.js";
import { pauseDelinquentCampaigns } from "./services/billing-delivery.js";
import { registerManagementInvoices } from "./services/management-invoices.js";
import { registerWorkspaceBilling } from "./integrations/workspace-billing.js";
import { registerStorefrontDiscovery, storefrontSearch } from "./services/storefront-discovery.js";
import { maxMediaBytes, mediaExists, sendMedia, storeMedia } from "./services/storefront-media.js";
import { createGoogleAdsService, GoogleAdsError } from "./integrations/google-ads.js";
import { launchHold, launchPolicy, ProviderReviewHold } from "./services/launch-policy.js";
import { basicAccess } from "./services/basic-access.js";
import { organizations, externalOperations, businessWebsites } from "./db/schema.js";
import { activeSubaccount, registerStorefrontCheckout } from "./integrations/storefront-checkout.js";
import { paystackRequest, paystackSecret } from "./integrations/paystack.js";
import { openVerification, sealVerification, verificationDecision, verificationInput, verificationKey } from "./services/merchant-verification.js";
import { merchantVerifications } from "./db/schema.js";
import { changePublication, claimHostname, getEditableStorefrontBusiness, getPublishedStorefront, saveStorefront, storefrontContent, storefrontMedia } from "./services/storefronts.js";
import { storefronts } from "./db/schema.js";
import { readAdminDashboard } from "./services/admin.js";
import { announcementInput, queueAnnouncement, readAnnouncements, createNotificationSweep, policyInput, preferenceInput, readPolicy, readPreferences, savePolicy, savePreferences } from "./services/notifications.js";
import { registerMetaPrivacyRoutes } from "./integrations/meta-privacy.js";
import { createMetaConnectionService, MetaConnectionError } from "./integrations/meta-connection.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import secureSession from "@fastify/secure-session";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import { z, type ZodTypeAny } from "zod";
import {
  ARTIFACT_TYPES,
  CHANNELS,
  CURRENCIES,
  OBJECTIVES,
  STAGE_NAMES,
  WORKFLOW_STAGES,
  addDays,
  artifactContentSchemas,
  artifactPatchSchema,
  approvalRequestSchema,
  brandProfileSchema,
  businessInputSchema,
  businessUpdateSchema,
  campaignCreateSchema,
  campaignUpdateSchema,
  executeRequestSchema,
  resetDemoSchema,
  settingsPreferencesSchema,
  type AdCopyPackage,
  type ArtifactType,
  type CampaignBriefInput,
  type CampaignDraft,
  type ChannelId,
} from "@tulivu/shared";
import { PLATFORM_SPECS, validateCopyAgainstChannels } from "@tulivu/ad-platforms";
import { publicConfig, type AppConfig } from "./config.js";
import { checkDatabase, type Database } from "./db/client.js";
import {
  artifacts,
  businesses,
  campaigns,
  userSettings,
  users,
  workflowEvents,
  workflowRuns,
} from "./db/schema.js";
import { createAppContext, type AppContext } from "./context.js";
import {
  ApprovalError,
  activeApproval,
  computeOperationHash,
  approveCampaign,
  invalidateApprovals,
  qualityStaleness,
  latestArtifactRows,
} from "./services/approval.js";
import {
  businessDto as toBusinessDto,
  getBusiness,
  getCampaignDetail,
  getCampaignRow,
  getOverview,
  listActivity,
  listAssets,
  listCampaigns,
} from "./services/campaigns.js";
import { getAssetContent, getAssetForOwner } from "./services/assets.js";
import { buildExportBundle } from "./services/export.js";
import { executeCampaign, ExecutionError } from "./services/execution.js";
import { ensureDemoWorkspace } from "./services/seed.js";
import { saveArtifact } from "./services/audit.js";
import { recordAudit } from "./services/audit.js";
import { WorkflowError } from "./workflow/engine.js";
import {
  AuthError,
  createStaffAccount,
  loginAccount,
  loginOrCreateGoogleAccount,
  registerAccount,
  resolveAuthContext,
  type AuthContext,
} from "./services/auth.js";
import {
  OperationsError,
  bookingStatusSchema,
  createBooking,
  createBookingSchema,
  createCustomer,
  createCustomerSchema,
  createService,
  createServiceSchema,
  createStaff,
  createStaffSchema,
  getCalendar,
  listBookings,
  listBusinessHours,
  listBookingStatusHistory,
  listCustomers,
  listServices,
  listStaff,
  recordConsent,
  rescheduleBooking,
  rescheduleBookingSchema,
  saveBusinessHours,
  updateBookingStatus,
  hoursSchema,
} from "./services/operations.js";

declare module "fastify" {
  interface FastifyRequest {
    ownerId: string;
    authContext?: AuthContext;
  }
}

declare module "@fastify/secure-session" {
  interface SessionData {
    ownerId: string;
    userId: string;
    organizationId: string;
    oauthState?: string;
    oauthReturnTo?: string;
    oauthCountryCode?: string;
    googleAdsOAuth?: { state: string; verifier: string; organizationId: string; userId: string; expires: number };
    metaOAuth?: { state: string; organizationId: string; userId: string; expires: number };
  }
}

export class ApiError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(message: string, code = "request_error", statusCode = 400, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

function workspaceReturnPath(value: unknown): string {
  if (typeof value !== "string" || value.length > 1200 || !value.startsWith("/") || value.startsWith("//") || /[\\\u0000-\u001f\u007f]/.test(value)) {
    return "/app/overview";
  }
  const url = new URL(value, "https://workspace.invalid");
  if (url.origin !== "https://workspace.invalid" || (url.pathname !== "/admin" && url.pathname !== "/app" && !url.pathname.startsWith("/app/"))) {
    return "/app/overview";
  }
  return url.pathname + url.search + url.hash;
}

export interface BuildAppOptions {
  config: AppConfig;
  db: Database;
}

const clientDir = fileURLToPath(new URL("../dist/client", import.meta.url));

function parse<S extends ZodTypeAny>(schema: S, value: unknown): z.infer<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ApiError("The request could not be validated.", "validation_error", 400, result.error.flatten());
  }
  return result.data;
}

function sessionKey(secret: string): Buffer {
  return createHash("sha256").update(secret).digest();
}

async function ownedCampaign(db: Database, campaignId: string, ownerId: string) {
  const row = await getCampaignRow(db, campaignId, ownerId);
  if (!row) throw new ApiError("Campaign not found for this workspace.", "not_found", 404);
  return row;
}

function activeRunGuard(status: string): void {
  if (status === "running" || status === "executing") {
    throw new ApiError("Wait for the active operation to finish first.", "busy", 409);
  }
}

export async function buildApp({ config, db }: BuildAppOptions): Promise<{
  app: FastifyInstance;
  context: AppContext;
}> {
  const app = Fastify({
    logger:
      config.nodeEnv === "test"
        ? false
        : { level: config.nodeEnv === "development" ? "info" : "warn" },
    bodyLimit: 1024 * 1024,
    trustProxy: true,
    disableRequestLogging: config.nodeEnv === "test",
  });
  const context = createAppContext(config, db);
  const seededOwners = new Set<string>();
  const googleAds = createGoogleAdsService(db, config);
  const meta = config.meta ? createMetaConnectionService(db, config.meta) : null;
  const sweep = config.nodeEnv === "test" ? null : createNotificationSweep(db, config);
  if (sweep) {
    const stop = new AbortController();
    let running: Promise<void> | undefined;
    const tick = () => {
      running ??= sweep(stop.signal).catch(() => app.log.error("User email sweep failed"))
        .finally(() => { running = undefined; });
    };
    const timer = setInterval(tick, 60_000);
    timer.unref();
    app.addHook("onReady", async () => { tick(); });
    app.addHook("onClose", async () => {
      clearInterval(timer);
      stop.abort();
      await running;
    });
  }
  if ((googleAds || meta) && config.nodeEnv !== "test") {
    let running: Promise<void> | undefined;
    const tick = () => {
      running ??= pauseDelinquentCampaigns(db, googleAds, meta).then((failed) => {
        if (failed) app.log.warn({ failed }, "Campaign billing pauses waiting for provider confirmation");
      }).catch(() => app.log.error("Campaign billing pause sweep failed"))
        .finally(() => { running = undefined; });
    };
    const timer = setInterval(tick, 60_000);
    timer.unref();
    app.addHook("onReady", async () => { tick(); });
    app.addHook("onClose", async () => { clearInterval(timer); await running; });
  }
  if (meta && config.nodeEnv !== "test") {
    let refresh: Promise<void> | undefined;
    const run = () => {
      refresh ??= meta.refreshDue().then((failed) => {
        if (failed) app.log.warn({ failed }, "Some Meta token renewals could not be completed");
      }).catch(() => app.log.error("Meta token renewal sweep failed"))
        .finally(() => { refresh = undefined; });
    };
    const timer = setInterval(run, 15 * 60_000);
    timer.unref();
    app.addHook("onReady", async () => { run(); });
    app.addHook("onClose", async () => {
      clearInterval(timer);
      await refresh;
    });
  }

  if (config.corsOrigins.length > 0) {
    app.addHook("onRequest", async (request, reply) => {
      const origin = request.headers.origin;
      if (typeof origin !== "string" || !config.corsOrigins.includes(origin)) return;
      reply
        .header("Access-Control-Allow-Origin", origin)
        .header("Access-Control-Allow-Credentials", "true")
        .header("Access-Control-Allow-Methods", "GET, POST, PATCH, PUT, DELETE, OPTIONS")
        .header("Access-Control-Allow-Headers", "content-type, accept")
        .header("Vary", "Origin");
      if (request.method === "OPTIONS") await reply.code(204).send();
    });
  }

  await app.register(rateLimit, {
    global: true,
    max: config.rateLimitMax,
    timeWindow: "1 minute",
    allowList: [],
  });
  await app.register(secureSession, {
    key: sessionKey(config.sessionSecret),
    cookieName: "tulivu_session",
    cookie: {
      path: "/",
      httpOnly: true,
      sameSite: config.corsOrigins.length > 0 ? "none" : "lax",
      secure: config.isProduction || config.corsOrigins.length > 0,
      maxAge: 60 * 60 * 24 * 30,
    },
  });

  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "strict-origin-when-cross-origin");
    reply.header("x-frame-options", "DENY");
    reply.header("permissions-policy", "camera=(), microphone=(), geolocation=()");
    return payload;
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof MetaConnectionError) {
      return reply.status(error.statusCode).send({ error: { code: error.code, message: error.message } });
    }
    if (error instanceof ApiError) {
      return reply.status(error.statusCode).send({
        error: {
          code: error.code,
          message: error.message,
          details: error.details,
          requestId: request.id,
        },
      });
    }
    if (
      error instanceof ApprovalError ||
      error instanceof ExecutionError ||
      error instanceof WorkflowError ||
      error instanceof AuthError ||
      error instanceof OperationsError
    ) {
      return reply.status(error.statusCode).send({
        error: { code: error.code, message: error.message, requestId: request.id },
      });
    }
    if ((error as { statusCode?: number }).statusCode === 429) {
      return reply.status(429).send({
        error: {
          code: "rate_limited",
          message: "Too many requests. Wait a moment and try again.",
          requestId: request.id,
        },
      });
    }
    if (error instanceof GoogleAdsError) {
      return reply.code(error.statusCode).send({ error: { code: "google_ads_error", message: error.message } });
    }
    const statusCode = (error as { statusCode?: number }).statusCode;
    if (statusCode && statusCode < 500) {
      return reply.status(statusCode).send({
        error: {
          code: "request_error",
          message: error instanceof Error ? error.message : "The request could not be processed.",
          requestId: request.id,
        },
      });
    }
    request.log.error(error);
    return reply.status(500).send({
      error: {
        code: "internal_error",
        message: "Something went wrong on the Tulivu server. The request was not completed.",
        requestId: request.id,
      },
    });
  });

  if (config.meta) registerMetaPrivacyRoutes(app, db, config.meta);

  app.get<{ Params: { slug: string } }>("/api/storefronts/:slug", async (request, reply) => {
    const { slug } = request.params;
    reply.header("Vary", "Origin");
    const published = /^[a-z0-9-]{1,96}$/.test(slug) ? await getPublishedStorefront(db, slug) : null;
    if (!published) return reply.header("Cache-Control", "no-store").code(404).send({ error: "Storefront not found." });
    const { settlementStatus, businessId: _businessId, ...page } = published;
    return reply.header("Cache-Control", "public, no-cache").send({
      ...page, verified: settlementStatus === "approved",
      checkoutEnabled: settlementStatus === "approved" && Boolean(paystackSecret(config.isProduction && config.frontendUrl === "https://tulivu.app")),
    });
  });

  app.get<{ Params: { slug: string; id: string } }>("/api/storefronts/:slug/media/:id", async (request, reply) => {
    const { slug, id } = request.params;
    if (!/^[a-z0-9-]{1,96}$/.test(slug)) return reply.code(404).send();
    const published = await getPublishedStorefront(db, slug);
    const content = storefrontContent.safeParse(published?.content);
    if (!published || !content.success || !storefrontMedia(content.data).includes(id)) {
      return reply.code(404).send();
    }
    return sendMedia(reply.header("Cache-Control", "public, max-age=30"), config.assetsDir, published.businessId, id, request.headers.range);
  });

  registerStorefrontDiscovery(app, db, config.frontendUrl);
  registerStorefrontCheckout(app, db, config);

  const publicAuthPaths = new Set([
    "/api/health",
    "/api/config",
    "/api/auth/register",
    "/api/auth/login",
    "/api/auth/google",
    "/api/auth/google/callback",
  ]);

  await app.register(async (api) => {
    api.addHook("preHandler", async (request) => {
      const path = request.url.split("?")[0] ?? request.url;
      if (path === "/api/auth/logout" && request.method === "POST") return;
      const isPublicPath = publicAuthPaths.has(path);
      const sessionUserId = request.session.get("userId");
      const sessionOrganizationId = request.session.get("organizationId");

      if (sessionUserId) {
        try {
          const authContext = await resolveAuthContext(db, sessionUserId, sessionOrganizationId);
          request.authContext = authContext;
          request.ownerId = authContext.ownerId;
          if (sessionOrganizationId !== authContext.organizationId) {
            request.session.set("organizationId", authContext.organizationId);
          }
        } catch (error) {
          request.session.delete();
          if (config.authMode === "required" && !isPublicPath) throw error;
        }
      }

      if (!request.ownerId) {
        if (config.authMode === "required" && !isPublicPath) {
          throw new AuthError("Sign in to continue.", "unauthorized", 401);
        }
        let ownerId = request.session.get("ownerId");
        if (typeof ownerId !== "string" || !ownerId) {
          ownerId = randomUUID();
          request.session.set("ownerId", ownerId);
        }
        request.ownerId = ownerId;
      }

      if (!isPublicPath && !request.authContext && !seededOwners.has(request.ownerId)) {
        await ensureDemoWorkspace(db, request.ownerId);
        seededOwners.add(request.ownerId);
      }
    });

    api.get("/health", async (_request, reply) => {
      const ok = await checkDatabase(db);
      return reply.code(ok ? 200 : 503).send({
        ok,
        service: "tulivu",
        mode: config.adapterMode,
        persistence: config.databaseUrl ? "postgres" : "pglite",
        revision: process.env.GIT_SHA ?? "unknown",
        time: new Date().toISOString(),
      });
    });

    api.get("/config", async () => ({
      config: publicConfig(config),
      currencies: CURRENCIES,
      channels: CHANNELS,
      objectives: OBJECTIVES,
      stages: WORKFLOW_STAGES,
      platformSpecs: PLATFORM_SPECS,
    }));

    /* --------------------------------- auth --------------------------------- */
    api.post("/auth/register", async (request, reply) => {
      const body = parse(
        z.object({
          email: z.string().trim().email(),
          password: z.string().min(10).max(200),
          displayName: z.string().trim().min(1).max(120),
          organizationName: z.string().trim().min(1).max(120),
          countryCode: z.string().regex(/^[A-Z]{2}$/).optional(),
          timezone: z.string().trim().min(1).max(80).optional(),
        }),
        request.body,
      );
      const auth = await registerAccount(context.db, body);
      request.session.set("userId", auth.userId);
      request.session.set("organizationId", auth.organizationId);
      request.session.set("ownerId", auth.ownerId);
      reply.status(201);
      return { auth, platformAdmin: config.platformAdminIds.includes(auth.userId) };
    });

    api.post("/auth/login", async (request) => {
      const body = parse(
        z.object({ email: z.string().trim().email(), password: z.string().min(1).max(200) }),
        request.body,
      );
      const auth = await loginAccount(context.db, body);
      request.session.set("userId", auth.userId);
      request.session.set("organizationId", auth.organizationId);
      request.session.set("ownerId", auth.ownerId);
      return { auth, platformAdmin: config.platformAdminIds.includes(auth.userId) };
    });

    api.post("/auth/logout", async (request, reply) => {
      const origin = request.headers.origin;
      if (origin && ![config.frontendUrl, ...config.corsOrigins].includes(origin)) {
        throw new AuthError("Sign out from the Tulivu app.", "invalid_origin", 403);
      }
      request.session.delete();
      return reply.header("Cache-Control", "no-store").send({ ok: true });
    });

    api.get("/auth/google", async (request, reply) => {
      if (!context.config.google.clientId || !context.config.google.clientSecret) {
        throw new AuthError("Google sign-in is not configured.", "not_configured", 503);
      }
      const state = randomBytes(16).toString("hex");
      request.session.set("oauthState", state);
      const query = request.query as { returnTo?: unknown; countryCode?: unknown };
      request.session.set("oauthReturnTo", workspaceReturnPath(query.returnTo));
      request.session.set("oauthCountryCode", z.string().regex(/^[A-Z]{2}$/).safeParse(query.countryCode).data);
      const callbackUrl =
        context.config.google.callbackUrl ??
        `${request.protocol}://${request.host}/api/auth/google/callback`;
      const params = new URLSearchParams({
        client_id: context.config.google.clientId,
        redirect_uri: callbackUrl,
        response_type: "code",
        scope: "openid email profile",
        state,
        prompt: "select_account",
      });
      reply.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
    });

    api.get("/auth/google/callback", async (request, reply) => {
      const query = request.query as { code?: string; state?: string; error?: string };
      if (query.error) throw new AuthError("Google sign-in was cancelled.", "oauth_cancelled", 400);
      if (!query.code || !query.state) throw new AuthError("Missing OAuth parameters.", "oauth_invalid", 400);
      if (!context.config.google.clientId || !context.config.google.clientSecret) {
        throw new AuthError("Google sign-in is not configured.", "not_configured", 503);
      }
      const savedState = request.session.get("oauthState");
      const returnTo = workspaceReturnPath(request.session.get("oauthReturnTo"));
      const countryCode = request.session.get("oauthCountryCode");
      request.session.set("oauthCountryCode", undefined);
      request.session.set("oauthState", "");
      request.session.set("oauthReturnTo", "");
      if (!savedState || savedState !== query.state) {
        throw new AuthError("Invalid OAuth state.", "oauth_state_mismatch", 400);
      }

      const callbackUrl =
        context.config.google.callbackUrl ??
        `${request.protocol}://${request.host}/api/auth/google/callback`;

      const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code: query.code,
          client_id: context.config.google.clientId,
          client_secret: context.config.google.clientSecret,
          redirect_uri: callbackUrl,
          grant_type: "authorization_code",
        }),
      });
      if (!tokenRes.ok) throw new AuthError("Google token exchange failed.", "oauth_token_error", 502);
      const tokenData = (await tokenRes.json()) as { access_token: string };
      const userRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
        headers: { authorization: `Bearer ${tokenData.access_token}` },
      });
      if (!userRes.ok) throw new AuthError("Failed to fetch Google profile.", "oauth_profile_error", 502);
      const profile = z
        .object({ sub: z.string().min(1), email: z.string().email(), email_verified: z.literal(true), name: z.string().optional() })
        .safeParse(await userRes.json());
      if (!profile.success) {
        throw new AuthError("Google sign-in requires a verified email address.", "oauth_unverified_email", 403);
      }
      const { sub, email, name } = profile.data;

      const auth = await loginOrCreateGoogleAccount(context.db, {
        email,
        displayName: name ?? email.split("@")[0] ?? "User",
        googleSubject: sub,
        countryCode,
      });

      request.session.set("userId", auth.userId);
      request.session.set("organizationId", auth.organizationId);
      request.session.set("ownerId", auth.ownerId);

      const target = context.config.frontendUrl
        ? new URL(returnTo, context.config.frontendUrl).href
        : returnTo;
      reply.redirect(target);
    });

    registerWorkspaceBilling(api, db, config);
    registerManagementInvoices(api, db, config);

    api.get("/workspace/journey", async (request, reply) => {
      const auth = request.authContext;
      if (!auth) throw new AuthError("Sign in to continue.", "unauthorized", 401);
      const [business] = await db.select({ id: businesses.id, publishedAt: storefronts.publishedAt })
        .from(businesses).leftJoin(storefronts, eq(storefronts.businessId, businesses.id))
        .where(eq(businesses.ownerId, auth.ownerId))
        .orderBy(sql`${storefronts.publishedAt} desc nulls last`, businesses.id).limit(1);
      const [launched] = business ? await db.select({ id: externalOperations.id }).from(externalOperations)
        .where(and(eq(externalOperations.ownerId, auth.ownerId),
          sql`(${externalOperations.responseSummaryJson}->>'everActivated' = 'true'
            or (${externalOperations.status} = 'succeeded' and
              (${externalOperations.responseSummaryJson}->>'delivery' = 'ACTIVE'
               or ${externalOperations.responseSummaryJson}->>'status' = 'ACTIVE')))`)).limit(1) : [];
      const stage = !business ? 0 : launched ? 3 : business.publishedAt ? 2 : 1;
      return reply.header("Cache-Control", "no-store").send({ stage, businessId: business?.id ?? null });
    });

    api.get("/auth/me", async (request, reply) => {
      if (!request.authContext) throw new AuthError("Sign in to continue.", "unauthorized", 401);
      return reply.header("Cache-Control", "no-store").send({
        auth: request.authContext, platformAdmin: config.platformAdminIds.includes(request.authContext.userId),
      });
    });

    api.post("/auth/staff", async (request, reply) => {
      if (!request.authContext) throw new AuthError("Sign in to continue.", "unauthorized", 401);
      const body = parse(
        z.object({
          email: z.string().trim().email(),
          password: z.string().min(10).max(200),
          displayName: z.string().trim().min(1).max(120),
          role: z.enum(["admin", "staff", "viewer"]).optional(),
        }),
        request.body,
      );
      const member = await createStaffAccount(context.db, request.authContext, body);
      reply.status(201);
      return { member };
    });

    api.get("/overview", async (request) => {
      const overview = await getOverview(db, request.ownerId);
      return {
        ...overview,
        provider: publicConfig(config),
      };
    });

    /* -------------------------------- businesses ------------------------------ */
    api.post("/auth/product-tour/dismiss", async (request, reply) => {
      if (!request.authContext) throw new AuthError("Sign in to continue.", "unauthorized", 401);
      if (!request.headers.origin || ![config.frontendUrl, ...config.corsOrigins].includes(request.headers.origin)) {
        throw new ApiError("Open your workspace to dismiss the tour.", "invalid_origin", 403);
      }
      await db.update(users).set({ tourPending: false }).where(eq(users.id, request.authContext.userId));
      return reply.code(204).send();
    });

    api.get("/businesses", async (request) => {
      const rows = await db
        .select()
        .from(businesses)
        .where(eq(businesses.ownerId, request.ownerId))
        .orderBy(desc(businesses.updatedAt));
      const counts = rows.length
        ? await db
            .select({ businessId: campaigns.businessId, count: sql<number>`count(*)::int` })
            .from(campaigns)
            .where(and(eq(campaigns.ownerId, request.ownerId), inArray(campaigns.businessId, rows.map((row) => row.id))))
            .groupBy(campaigns.businessId)
        : [];
      const countMap = new Map(counts.map((row) => [row.businessId, row.count]));
      return {
        businesses: rows.map((row) => ({
          id: row.id,
          name: row.name,
          description: row.description,
          industry: row.industry,
          country: row.country,
          city: row.city,
          websiteUrl: row.websiteUrl,
          defaultCurrency: row.defaultCurrency,
          brandColors: brandProfileSchema.safeParse(row.brandProfileJson).data?.colors ?? [],
          campaignCount: countMap.get(row.id) ?? 0,
          updatedAt: row.updatedAt.toISOString(),
        })),
      };
    });

    api.post("/businesses", async (request, reply) => {
      const body = parse(businessInputSchema, request.body);
      const id = randomUUID();
      const [row] = await db
        .insert(businesses)
        .values({
          id,
          ownerId: request.ownerId,
          name: body.name,
          description: body.description,
          websiteUrl: body.websiteUrl,
          industry: body.industry,
          country: body.country,
          city: body.city,
          defaultCurrency: body.defaultCurrency,
          targetCustomers: body.targetCustomers,
          socialUrls: body.socialUrls,
          brandProfileJson: body.brandProfile,
        })
        .returning();
      await recordAudit(db, {
        ownerId: request.ownerId,
        eventType: "business.created",
        actorType: "user",
        actorId: request.ownerId,
        metadata: { businessId: id, name: body.name },
      });
      return reply.status(201).send({ business: row ? toBusinessDto(row) : null });
    });

    api.get("/businesses/:businessId", async (request) => {
      const { businessId } = request.params as { businessId: string };
      const row = await getBusiness(db, businessId, request.ownerId);
      if (!row) throw new ApiError("Business not found for this workspace.", "not_found", 404);
      return { business: toBusinessDto(row) };
    });

    async function storefrontBusiness(request: FastifyRequest, write = false) {
      const auth = request.authContext;
      if (!auth) throw new AuthError("Sign in to continue.", "unauthorized", 401);
      if (write && auth.role !== "owner" && auth.role !== "admin") {
        throw new ApiError("Workspace owner or admin access is required.", "forbidden", 403);
      }
      if (write && ![config.frontendUrl, ...config.corsOrigins].includes(request.headers.origin ?? "")) {
        throw new ApiError("Open the storefront editor to make changes.", "invalid_origin", 403);
      }
      const { businessId } = request.params as { businessId: string };
      const business = await getBusiness(db, businessId, auth.ownerId);
      if (!business) throw new ApiError("Business not found for this workspace.", "not_found", 404);
      return { auth, business };
    }

    function websiteDetails(website: Awaited<ReturnType<typeof readBusinessWebsite>>) {
      return website ? {
        url: website.url, hostname: website.hostname, verifiedAt: website.verifiedAt,
        record: websiteRecord(website.hostname, website.token),
      } : null;
    }

    api.get("/businesses/:businessId/website", async (request, reply) => {
      const { business } = await storefrontBusiness(request);
      return reply.header("Cache-Control", "private, no-store").send({
        website: websiteDetails(await readBusinessWebsite(db, business.id)),
      });
    });

    api.put("/businesses/:businessId/website", async (request, reply) => {
      const { business } = await storefrontBusiness(request, true);
      const input = parse(z.object({ url: z.string().trim().max(2048) }), request.body);
      const url = campaignWebsite(input.url);
      if (!url || tulivuHostname(url.hostname)) {
        throw new ApiError("Enter your external website’s HTTPS address.", "invalid_website", 400);
      }
      const [website] = await db.insert(businessWebsites).values({
        businessId: business.id, hostname: url.hostname, url: url.href, token: randomUUID(),
      }).onConflictDoUpdate({
        target: businessWebsites.businessId,
        set: {
          hostname: url.hostname, url: url.href,
          token: sql`case when ${businessWebsites.hostname} = ${url.hostname} then ${businessWebsites.token} else ${randomUUID()} end`,
          verifiedAt: sql`case when ${businessWebsites.hostname} = ${url.hostname} then ${businessWebsites.verifiedAt} else null end`,
        },
      }).returning();
      return reply.header("Cache-Control", "private, no-store").send({ website: websiteDetails(website) });
    });

    api.post("/businesses/:businessId/website/verify", {
      config: { rateLimit: { max: 8, timeWindow: "1 minute" } },
    }, async (request, reply) => {
      const { business } = await storefrontBusiness(request, true);
      const website = await readBusinessWebsite(db, business.id);
      if (!website) throw new ApiError("Connect a website first.", "website_required", 409);
      let matches: boolean;
      try {
        matches = await hasWebsiteProof(website.hostname, website.token);
      } catch {
        throw new ApiError("DNS could not be checked. Try again shortly.", "dns_unavailable", 503);
      }
      if (!matches) throw new ApiError("The TXT record was not found. Check the name and value, then retry after DNS updates.", "website_proof_missing", 409);
      const [verified] = await db.update(businessWebsites).set({ verifiedAt: new Date() }).where(and(
        eq(businessWebsites.businessId, business.id), eq(businessWebsites.token, website.token),
      )).returning();
      if (!verified) throw new ApiError("The website changed. Reload its verification details.", "website_changed", 409);
      return reply.header("Cache-Control", "private, no-store").send({ website: websiteDetails(verified) });
    });

    api.delete("/businesses/:businessId/website", async (request, reply) => {
      const { business } = await storefrontBusiness(request, true);
      await db.delete(businessWebsites).where(eq(businessWebsites.businessId, business.id));
      return reply.code(204).send();
    });

    async function requireCampaignDestination(
      campaign: Awaited<ReturnType<typeof ownedCampaign>>, connection: Pick<Database, "select"> = db,
    ) {
      if (!await isBusinessDestination(connection, campaign.businessId, campaign.briefJson.destinationUrl, config.frontendUrl)) {
        throw new ApiError("Verify this website in Businesses or use the business’s published Tulivu storefront.", "website_verification_required", 409);
      }
    }

    api.addContentTypeParser(["image/jpeg", "image/png", "image/webp", "video/mp4", "video/webm"], { parseAs: "buffer", bodyLimit: maxMediaBytes },
      (_request, body, done) => done(null, body));

    api.post("/businesses/:businessId/storefront/media", { bodyLimit: maxMediaBytes, config: { rateLimit: { max: 12, timeWindow: "1 minute" } } }, async (request, reply) => {
      const { business } = await storefrontBusiness(request, true);
      if (!Buffer.isBuffer(request.body)) throw new ApiError("Choose an image or video.", "invalid_media", 400);
      const id = await storeMedia(config.assetsDir, business.id, request.body, request.headers["content-type"] ?? "");
      if (!id) throw new ApiError("Upload a supported file within the size and storefront limits.", "invalid_media", 400);
      return reply.code(201).send({ id });
    });

    api.get<{ Params: { businessId: string; id: string } }>("/businesses/:businessId/storefront/media/:id", async (request, reply) => {
      const { business } = await storefrontBusiness(request);
      return sendMedia(reply.header("Cache-Control", "private, no-store"), config.assetsDir, business.id, request.params.id, request.headers.range);
    });

    api.get<{ Params: { slug: string } }>("/storefront-editor/:slug", async (request, reply) => {
      const auth = request.authContext;
      const { slug } = request.params;
      const editor = auth && (auth.role === "owner" || auth.role === "admin") && /^[a-z0-9-]{1,96}$/.test(slug)
        ? await getEditableStorefrontBusiness(db, slug, auth.ownerId) : null;
      if (!editor) throw new ApiError("Storefront not found.", "not_found", 404);
      return reply.header("Cache-Control", "no-store").send(editor);
    });

    api.get("/businesses/:businessId/storefront", async (request, reply) => {
      const { business } = await storefrontBusiness(request);
      const [row] = await db.select().from(storefronts).where(eq(storefronts.businessId, business.id));
      const [verification] = await db.select({ status: merchantVerifications.status }).from(merchantVerifications)
        .where(eq(merchantVerifications.businessId, business.id));
      const storefront = row ?? {
        slug: null, hostnameSlug: null, revision: 0, publishedAt: null,
        draft: { name: business.name, introduction: business.description, phone: "", whatsapp: "", blocks: [] },
        published: null,
      };
      return reply.header("Cache-Control", "no-store").send({
        ...storefront, verified: verification?.status === "approved", search: storefrontSearch(storefront.draft, storefront.published),
      });
    });

    async function requireStorefrontAccess(organizationId: string, publish?: boolean) {
      if (publish && config.isProduction && !await basicAccess(db, organizationId)) {
        throw new ApiError("Activate Basic to publish your storefront.", "subscription_required", 403);
      }
    }

    api.put("/businesses/:businessId/storefront", { bodyLimit: 96_000 }, async (request, reply) => {
      const { auth, business } = await storefrontBusiness(request, true);
      const { revision, draft, publish } = parse(saveStorefront, request.body);
      await requireStorefrontAccess(auth.organizationId, publish);
      const media = new Set(storefrontMedia(draft));
      if (media.size > 40 || !(await Promise.all([...media].map((id) => mediaExists(config.assetsDir, business.id, id)))).every(Boolean)) {
        throw new ApiError("Some media no longer belongs to this storefront.", "invalid_media", 400);
      }
      const label = business.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 48).replace(/^-+|-+$/g, "");
      const row = await db.transaction(async (tx) => {
        const publication = publish ? { published: draft, publishedAt: new Date() } : {};
        const [updated] = revision === 0
          ? await tx.insert(storefronts).values({ businessId: business.id, slug: `${label || "shop"}-${business.id}`, draft, ...publication })
            .onConflictDoNothing().returning()
          : await tx.update(storefronts).set({ draft, revision: revision + 1, ...publication })
            .where(and(eq(storefronts.businessId, business.id), eq(storefronts.revision, revision))).returning();
        if (!updated) throw new ApiError("The storefront changed. Reload before saving again.", "storefront_conflict", 409);
        if (publish) await recordAudit(tx, {
          ownerId: auth.ownerId, actorType: "user", actorId: auth.userId, eventType: "storefront.published",
          metadata: { businessId: business.id, revision: updated.revision },
        });
        return updated;
      });
      return reply.header("Cache-Control", "no-store").send({ ...row, search: storefrontSearch(row.draft, row.published) });
    });

    api.get("/businesses/:businessId/verification", async (request, reply) => {
      const { auth, business } = await storefrontBusiness(request);
      if (auth.role !== "owner") throw new ApiError("The workspace owner can manage verification.", "forbidden", 403);
      const [item] = await db.select({
        status: merchantVerifications.status, note: merchantVerifications.reviewNote,
      }).from(merchantVerifications).where(eq(merchantVerifications.businessId, business.id));
      return reply.header("Cache-Control", "no-store").send({ enabled: Boolean(verificationKey()), ...item });
    });

    api.post("/businesses/:businessId/verification", { bodyLimit: 2_110_000, logLevel: "silent" }, async (request, reply) => {
      const { auth, business } = await storefrontBusiness(request, true);
      if (auth.role !== "owner") throw new ApiError("The workspace owner can submit verification.", "forbidden", 403);
      const key = verificationKey();
      if (!key) throw new ApiError("Secure document upload is unavailable.", "verification_unavailable", 503);
      const input = verificationInput.safeParse(request.body);
      if (!input.success) throw new ApiError("Check the legal details and required PDF documents.", "verification_invalid", 400);
      const id = randomUUID();
      const patch = {
        id, status: "pending", businessType: input.data.businessType, legalName: input.data.legalName,
        submittedBy: auth.userId, submittedAt: new Date(), encryptedDetails: sealVerification(key, id, input.data),
        reviewNote: null, reviewedAt: null, reviewedBy: null, paystackSubaccount: null,
      };
      await db.transaction(async (tx) => {
        const [row] = await tx.insert(merchantVerifications).values({ businessId: business.id, ...patch })
          .onConflictDoUpdate({ target: merchantVerifications.businessId, set: patch,
            setWhere: eq(merchantVerifications.status, "changes_requested") }).returning({ id: merchantVerifications.id });
        if (!row) throw new ApiError("A verification is already on file.", "verification_conflict", 409);
        await recordAudit(tx, {
          ownerId: auth.ownerId, actorType: "user", actorId: auth.userId,
          eventType: "merchant.verification_submitted", metadata: { verificationId: id, businessId: business.id },
        });
      });
      return reply.header("Cache-Control", "no-store").code(201).send({ status: "pending" });
    });

    api.post("/businesses/:businessId/storefront/hostname", async (request, reply) => {
      const { auth, business } = await storefrontBusiness(request, true);
      const input = parse(claimHostname, request.body);
      try {
        const row = await db.transaction(async (tx) => {
          const [updated] = await tx.update(storefronts).set({
            hostnameSlug: input.hostname, hostnameKey: input.key, revision: input.revision + 1,
          }).where(and(eq(storefronts.businessId, business.id), eq(storefronts.revision, input.revision),
            sql`${storefronts.hostnameSlug} is null`)).returning();
          if (!updated) throw new ApiError("The draft changed or already has an address. Reload to check it.", "storefront_conflict", 409);
          await recordAudit(tx, {
            ownerId: auth.ownerId, actorType: "user", actorId: auth.userId,
            eventType: "storefront.hostname_claimed", metadata: { businessId: business.id, hostname: input.hostname },
          });
          return updated;
        });
        return reply.header("Cache-Control", "no-store").send(row);
      } catch (error) {
        const failure = error as { code?: string; cause?: { code?: string } };
        if (failure.code === "23505" || failure.cause?.code === "23505") {
          throw new ApiError("That address or a lookalike is already claimed. Choose a more distinct name.", "hostname_taken", 409);
        }
        throw error;
      }
    });

    api.post("/businesses/:businessId/storefront/publication", async (request, reply) => {
      const { auth, business } = await storefrontBusiness(request, true);
      const { revision, publish } = parse(changePublication, request.body);
      await requireStorefrontAccess(auth.organizationId, publish);
      const row = await db.transaction(async (tx) => {
        const [updated] = await tx.update(storefronts).set({
          published: publish ? sql`${storefronts.draft}` : null,
          publishedAt: publish ? new Date() : null,
          revision: revision + 1,
        }).where(and(eq(storefronts.businessId, business.id), eq(storefronts.revision, revision))).returning();
        if (!updated) throw new ApiError("The storefront changed. Reload before publishing again.", "storefront_conflict", 409);
        await recordAudit(tx, {
          ownerId: auth.ownerId, actorType: "user", actorId: auth.userId,
          eventType: publish ? "storefront.published" : "storefront.unpublished",
          metadata: { businessId: business.id, revision: updated.revision },
        });
        return updated;
      });
      return reply.header("Cache-Control", "no-store").send({ ...row, search: storefrontSearch(row.draft, row.published) });
    });

    api.patch("/businesses/:businessId", async (request) => {
      const { businessId } = request.params as { businessId: string };
      const row = await getBusiness(db, businessId, request.ownerId);
      if (!row) throw new ApiError("Business not found for this workspace.", "not_found", 404);
      const body = parse(businessUpdateSchema, request.body);
      const [updated] = await db
        .update(businesses)
        .set({
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.description !== undefined ? { description: body.description } : {}),
          ...(body.websiteUrl !== undefined ? { websiteUrl: body.websiteUrl } : {}),
          ...(body.industry !== undefined ? { industry: body.industry } : {}),
          ...(body.country !== undefined ? { country: body.country } : {}),
          ...(body.city !== undefined ? { city: body.city } : {}),
          ...(body.defaultCurrency !== undefined ? { defaultCurrency: body.defaultCurrency } : {}),
          ...(body.targetCustomers !== undefined ? { targetCustomers: body.targetCustomers } : {}),
          ...(body.socialUrls !== undefined ? { socialUrls: body.socialUrls } : {}),
          ...(body.brandProfile !== undefined ? { brandProfileJson: body.brandProfile } : {}),
          updatedAt: new Date(),
        })
        .where(eq(businesses.id, businessId))
        .returning();
      await recordAudit(db, {
        ownerId: request.ownerId,
        eventType: "business.updated",
        actorType: "user",
        actorId: request.ownerId,
        metadata: { businessId, fields: Object.keys(body) },
      });
      return { business: updated ? toBusinessDto(updated) : null };
    });

    /* -------------------------------- campaigns ------------------------------- */
    api.get("/campaigns", async (request) => ({ campaigns: await listCampaigns(db, request.ownerId) }));

    api.post("/campaigns", async (request, reply) => {
      const body = parse(campaignCreateSchema, request.body);
      const business = await getBusiness(db, body.businessId, request.ownerId);
      if (!business) throw new ApiError("Business not found for this workspace.", "not_found", 404);
      const brief: CampaignBriefInput = body.brief;
      const id = randomUUID();
      await db.insert(campaigns).values({
        id,
        businessId: body.businessId,
        ownerId: request.ownerId,
        name: brief.name,
        objective: brief.objective,
        status: "draft",
        channelsJson: brief.channels,
        budgetAmount: String(brief.budgetAmount),
        budgetCurrency: brief.budgetCurrency,
        startDate: brief.startDate,
        endDate: addDays(brief.startDate, brief.durationDays),
        briefJson: brief,
        currentVersion: 1,
      });
      await recordAudit(db, {
        ownerId: request.ownerId,
        campaignId: id,
        eventType: "campaign.created",
        actorType: "user",
        actorId: request.ownerId,
        metadata: { name: brief.name, channels: brief.channels, budgetCurrency: brief.budgetCurrency },
      });
      const detail = await getCampaignDetail(db, id, request.ownerId);
      return reply.status(201).send({ campaign: detail });
    });

    api.get("/campaigns/:campaignId", async (request) => {
      const { campaignId } = request.params as { campaignId: string };
      const detail = await getCampaignDetail(db, campaignId, request.ownerId);
      if (!detail) throw new ApiError("Campaign not found for this workspace.", "not_found", 404);
      const latest = await latestArtifactRows(db, campaignId);
      return { campaign: detail, qualityStale: qualityStaleness(latest) || detail.qualityStale };
    });

    api.patch("/campaigns/:campaignId", async (request) => {
      const { campaignId } = request.params as { campaignId: string };
      const campaign = await ownedCampaign(db, campaignId, request.ownerId);
      activeRunGuard(campaign.status);
      const body = parse(campaignUpdateSchema, request.body);
      const brief = body.brief;
      const [artifact] = await db
        .select({ id: artifacts.id })
        .from(artifacts)
        .where(eq(artifacts.campaignId, campaignId))
        .limit(1);
      const hasArtifacts = Boolean(artifact?.id);
      const nextVersion = hasArtifacts ? campaign.currentVersion + 1 : campaign.currentVersion;
      await db
        .update(campaigns)
        .set({
          name: brief.name,
          objective: brief.objective,
          channelsJson: brief.channels,
          budgetAmount: String(brief.budgetAmount),
          budgetCurrency: brief.budgetCurrency,
          startDate: brief.startDate,
          endDate: addDays(brief.startDate, brief.durationDays),
          briefJson: brief,
          currentVersion: nextVersion,
          status: hasArtifacts ? "needs_review" : campaign.status,
          updatedAt: new Date(),
        })
        .where(eq(campaigns.id, campaignId));
      if (hasArtifacts) {
        await invalidateApprovals(db, campaignId, request.ownerId, "The campaign brief changed.");
      }
      await recordAudit(db, {
        ownerId: request.ownerId,
        campaignId,
        eventType: "campaign.brief_updated",
        actorType: "user",
        actorId: request.ownerId,
        metadata: {
          campaignVersion: nextVersion,
          changedFields: Object.keys(brief),
          note: hasArtifacts
            ? "Existing artifacts belong to an earlier version. Re-run the workflow or review affected artifacts."
            : "Draft brief updated before the workflow was run.",
        },
      });
      return { campaign: await getCampaignDetail(db, campaignId, request.ownerId) };
    });

    api.post("/campaigns/:campaignId/runs", async (request, reply) => {
      const { campaignId } = request.params as { campaignId: string };
      await ownedCampaign(db, campaignId, request.ownerId);
      const { runId } = await context.workflow.startRun(campaignId, request.ownerId);
      return reply.status(202).send({ runId, status: "running" });
    });

    api.post("/campaigns/:campaignId/quality/revalidate", async (request, reply) => {
      const { campaignId } = request.params as { campaignId: string };
      await ownedCampaign(db, campaignId, request.ownerId);
      const { runId } = await context.workflow.startQualityReview(campaignId, request.ownerId);
      return reply.status(202).send({ runId, status: "running", scope: "quality" });
    });

    api.post("/campaigns/:campaignId/runs/:runId/cancel", async (request) => {
      const { campaignId, runId } = request.params as { campaignId: string; runId: string };
      const [run] = await db
        .select()
        .from(workflowRuns)
        .where(
          and(
            eq(workflowRuns.id, runId),
            eq(workflowRuns.campaignId, campaignId),
            eq(workflowRuns.ownerId, request.ownerId),
          ),
        )
        .limit(1);
      if (!run) throw new ApiError("Workflow run not found for this campaign.", "not_found", 404);
      await context.workflow.cancelRun(runId, request.ownerId);
      return { status: "cancelled" };
    });

    api.post("/campaigns/:campaignId/runs/:runId/resume", async (request, reply) => {
      const { campaignId, runId } = request.params as { campaignId: string; runId: string };
      const [run] = await db
        .select()
        .from(workflowRuns)
        .where(
          and(
            eq(workflowRuns.id, runId),
            eq(workflowRuns.campaignId, campaignId),
            eq(workflowRuns.ownerId, request.ownerId),
          ),
        )
        .limit(1);
      if (!run) throw new ApiError("Workflow run not found for this campaign.", "not_found", 404);
      await context.workflow.resumeRun(runId, request.ownerId);
      return reply.status(202).send({ runId, status: "running" });
    });

    api.patch("/campaigns/:campaignId/artifacts/:artifactType", async (request) => {
      const { campaignId, artifactType } = request.params as { campaignId: string; artifactType: string };
      if (!ARTIFACT_TYPES.includes(artifactType as ArtifactType)) {
        throw new ApiError("Unknown artifact type.", "unknown_artifact", 404);
      }
      if (artifactType === "quality") {
        throw new ApiError(
          "The quality review cannot be edited. Re-run it instead so the verdict stays independent.",
          "quality_read_only",
          403,
        );
      }
      const type = artifactType as ArtifactType;
      const campaign = await ownedCampaign(db, campaignId, request.ownerId);
      activeRunGuard(campaign.status);
      const body = parse(artifactPatchSchema, request.body);
      const parsed = artifactContentSchemas[type].safeParse(body.content);
      if (!parsed.success) {
        throw new ApiError(`The edited ${type} artifact is invalid.`, "invalid_artifact", 400, parsed.error.flatten());
      }
      const latest = await latestArtifactRows(db, campaignId);
      if (!latest.has(type)) {
        throw new ApiError("This artifact does not exist yet. Run the workflow first.", "artifact_not_found", 404);
      }
      const nextVersion = campaign.currentVersion + 1;
      let content: unknown = parsed.data;
      if (type === "copy") {
        const copy = parsed.data as AdCopyPackage;
        content = {
          ...copy,
          validation: validateCopyAgainstChannels(copy, campaign.channelsJson as ChannelId[]),
          generatedAt: new Date().toISOString(),
        };
      }
      if (type === "draft") {
        content = { ...(parsed.data as CampaignDraft), campaignVersion: nextVersion };
      }
      await db
        .update(campaigns)
        .set({ currentVersion: nextVersion, status: "needs_review", updatedAt: new Date() })
        .where(eq(campaigns.id, campaignId));
      const row = await saveArtifact(db, {
        campaignId,
        ownerId: request.ownerId,
        type,
        content,
        metadata: {
          editedBy: request.ownerId,
          source: "manual_edit",
          note: body.note ?? "",
          campaignVersion: nextVersion,
        },
      });
      await invalidateApprovals(db, campaignId, request.ownerId, `The ${type} artifact was edited.`);
      await recordAudit(db, {
        ownerId: request.ownerId,
        campaignId,
        eventType: `artifact.${type}.edited`,
        actorType: "user",
        actorId: request.ownerId,
        metadata: {
          artifactId: row.id,
          artifactVersion: row.version,
          campaignVersion: nextVersion,
          note: body.note ?? "",
          noteToReviewer: "Editing invalidates the previous quality review and approval.",
        },
      });
      return {
        artifact: { id: row.id, version: row.version, content: row.contentJson },
        campaignVersion: nextVersion,
        qualityStale: true,
      };
    });

    api.post("/campaigns/:campaignId/approve", async (request) => {
      const { campaignId } = request.params as { campaignId: string };
      const body = parse(approvalRequestSchema, request.body);
      const result = await approveCampaign(db, {
        campaignId,
        ownerId: request.ownerId,
        campaignVersion: body.campaignVersion,
        acknowledgeWarnings: body.acknowledgeWarnings,
        note: body.note,
      });
      return {
        approval: {
          id: result.approval.id,
          campaignVersion: result.approval.campaignVersion,
          status: result.approval.status,
          approvedAt: result.approval.approvedAt.toISOString(),
          operationHash: result.operationHash.slice(0, 16),
        },
        campaignVersion: result.campaignVersion,
        campaign: await getCampaignDetail(db, campaignId, request.ownerId),
      };
    });

    api.post("/campaigns/:campaignId/execute", async (request) => {
      const { campaignId } = request.params as { campaignId: string };
      const body = parse(executeRequestSchema, request.body);
      const result = await executeCampaign(
        { db, tools: context.tools },
        { campaignId, ownerId: request.ownerId, campaignVersion: body.campaignVersion },
      );
      return {
        execution: result,
        campaign: await getCampaignDetail(db, campaignId, request.ownerId),
      };
    });

    api.get("/campaigns/:campaignId/export", async (request, reply) => {
      const { campaignId } = request.params as { campaignId: string };
      const query = request.query as { format?: string };
      const bundle = await buildExportBundle(db, campaignId, request.ownerId);
      if (!bundle) throw new ApiError("Campaign not found for this workspace.", "not_found", 404);
      const format = query.format === "json" ? "json" : "markdown";
      const extension = format === "json" ? "json" : "md";
      const content = format === "json" ? bundle.json : bundle.markdown;
      reply
        .header("content-type", format === "json" ? "application/json; charset=utf-8" : "text/markdown; charset=utf-8")
        .header("content-disposition", `attachment; filename="${bundle.filename}.${extension}"`);
      return reply.send(content);
    });

    api.get("/campaigns/:campaignId/events", async (request, reply) => {
      const { campaignId } = request.params as { campaignId: string };
      const campaign = await ownedCampaign(db, campaignId, request.ownerId);
      const query = request.query as { since?: string };
      let lastSeq = Number.parseInt(query.since ?? "0", 10);
      if (!Number.isFinite(lastSeq) || lastSeq < 0) lastSeq = 0;

      reply.hijack();
      reply.raw.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      reply.raw.write("retry: 3000\n\n");
      reply.raw.write(
        `data: ${JSON.stringify({
          type: "stream.ready",
          payload: {
            campaignId: campaign.id,
            currentVersion: campaign.currentVersion,
            status: campaign.status,
          },
        })}\n\n`,
      );

      let closed = false;
      let sending = false;
      const sendEvents = async () => {
        if (closed || sending) return;
        sending = true;
        try {
          const rows = await db
            .select()
            .from(workflowEvents)
            .where(
              and(
                eq(workflowEvents.campaignId, campaignId),
                eq(workflowEvents.ownerId, request.ownerId),
                sql`${workflowEvents.seq} > ${lastSeq}`,
              ),
            )
            .orderBy(workflowEvents.seq)
            .limit(100);
          for (const row of rows) {
            if (closed) break;
            lastSeq = row.seq;
            reply.raw.write(
              `id: ${row.seq}\ndata: ${JSON.stringify({ type: row.type, payload: row.payloadJson })}\n\n`,
            );
          }
        } catch (error) {
          request.log.warn({ error }, "SSE poll failed");
        } finally {
          sending = false;
        }
      };

      await sendEvents();
      const poll = setInterval(() => {
        void sendEvents();
      }, 1000);
      const heartbeat = setInterval(() => {
        if (!closed) reply.raw.write(`: heartbeat ${Date.now()}\n\n`);
      }, 15_000);
      const close = () => {
        closed = true;
        clearInterval(poll);
        clearInterval(heartbeat);
        reply.raw.end();
      };
      request.raw.on("close", close);
      request.raw.on("error", close);
      // Keep the handler alive until the client disconnects.
      await new Promise<void>((resolve) => request.raw.on("close", resolve));
    });

    /* --------------------------------- activity -------------------------------- */
    api.get("/activity", async (request) => {
      const query = request.query as { limit?: string; campaignId?: string };
      const limit = Math.min(Math.max(Number.parseInt(query.limit ?? "60", 10) || 60, 1), 200);
      return {
        activity: await listActivity(db, request.ownerId, {
          limit,
          ...(query.campaignId ? { campaignId: query.campaignId } : {}),
        }),
      };
    });

    /* ---------------------------------- assets --------------------------------- */
    api.get("/assets", async (request) => {
      const query = request.query as { campaignId?: string };
      return { assets: await listAssets(db, request.ownerId, query.campaignId) };
    });

    api.get("/assets/*", async (request, reply) => {
      const key = (request.params as Record<string, string>)["*"];
      if (!key) throw new ApiError("Asset key is required.", "invalid_key", 400);
      const row = await getAssetForOwner(db, key, request.ownerId);
      if (!row) throw new ApiError("Asset not found for this workspace.", "not_found", 404);
      const content = await getAssetContent(db, context.storage, row);
      if (!content) throw new ApiError("Asset content is unavailable.", "asset_unavailable", 404);
      reply
        .header("content-type", row.mimeType)
        .header("content-length", content.bytes.byteLength)
        .header("content-disposition", `inline; filename="${key.split("/").pop() ?? "asset"}"`)
        .header("cache-control", "private, max-age=3600")
        .header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:");
      return reply.send(Buffer.from(content.bytes));
    });

    /* --------------------------------- settings -------------------------------- */
    api.get("/settings", async (request) => {
      const [user] = await db.select().from(users).where(eq(users.id, request.ownerId)).limit(1);
      const [settings] = await db.select().from(userSettings).where(eq(userSettings.ownerId, request.ownerId)).limit(1);
      return {
        workspace: {
          name: String((settings?.preferencesJson as { workspaceLabel?: string } | undefined)?.workspaceLabel ?? "Demo workspace"),
          createdAt: user?.createdAt.toISOString() ?? new Date().toISOString(),
        },
        preferences: settings?.preferencesJson ?? {},
        provider: publicConfig(config),
        platformSpecs: PLATFORM_SPECS,
      };
    });

    api.patch("/settings", async (request) => {
      const body = parse(settingsPreferencesSchema, request.body);
      const [existing] = await db.select().from(userSettings).where(eq(userSettings.ownerId, request.ownerId)).limit(1);
      const preferences = {
        ...((existing?.preferencesJson as Record<string, unknown> | undefined) ?? {}),
        ...(body.workspaceLabel !== undefined ? { workspaceLabel: body.workspaceLabel } : {}),
        ...(body.defaultCurrency !== undefined ? { defaultCurrency: body.defaultCurrency } : {}),
      };
      await db
        .insert(userSettings)
        .values({ ownerId: request.ownerId, preferencesJson: preferences })
        .onConflictDoUpdate({
          target: userSettings.ownerId,
          set: { preferencesJson: preferences, updatedAt: new Date() },
        });
      await recordAudit(db, {
        ownerId: request.ownerId,
        eventType: "settings.updated",
        actorType: "user",
        actorId: request.ownerId,
        metadata: { fields: Object.keys(body) },
      });
      return { preferences };
    });

    api.post("/demo/reset", async (request) => {
      if (config.authMode !== "demo" || request.authContext) {
        throw new AuthError("Only anonymous demo workspaces can be reset.", "demo_reset_forbidden", 403);
      }
      parse(resetDemoSchema, request.body);
      await db.delete(users).where(eq(users.id, request.ownerId));
      seededOwners.delete(request.ownerId);
      await ensureDemoWorkspace(db, request.ownerId);
      seededOwners.add(request.ownerId);
      return { ok: true, message: "Demo workspace reset to its seeded state." };
    });

    /* --------------------------------- platform -------------------------------- */
    const signedInUser = (request: FastifyRequest) => {
      if (!request.authContext) throw new AuthError("Sign in to continue.", "unauthorized", 401);
      return request.authContext.userId;
    };
    const platformAdmin = (request: FastifyRequest) => {
      const userId = signedInUser(request);
      if (!config.platformAdminIds.includes(userId)) {
        throw new AuthError("Platform administrator access is required.", "forbidden", 403);
      }
      return userId;
    };
    const notificationOrigin = (request: FastifyRequest) => {
      const origin = request.headers.origin;
      if (!origin || ![config.frontendUrl, ...config.corsOrigins].includes(origin)) {
        throw new ApiError("Use Tulivu settings to update email controls.", "invalid_origin", 403);
      }
    };
    api.get("/admin/dashboard", async (request, reply) => {
      platformAdmin(request);
      reply.header("Cache-Control", "no-store");
      return readAdminDashboard(db);
    });
    api.get("/admin/notifications", async (request, reply) => {
      platformAdmin(request);
      reply.header("Cache-Control", "no-store");
      return { policy: await readPolicy(db), deliveryConfigured: Boolean(config.userMail && config.frontendUrl) };
    });
    api.put("/admin/notifications", async (request) => {
      platformAdmin(request);
      notificationOrigin(request);
      return savePolicy(db, parse(policyInput, request.body));
    });
    api.get("/admin/merchant-verifications", async (request, reply) => {
      platformAdmin(request);
      const rows = await db.select({
        id: merchantVerifications.id, legalName: merchantVerifications.legalName, businessType: merchantVerifications.businessType,
        status: merchantVerifications.status, submittedAt: merchantVerifications.submittedAt,
      }).from(merchantVerifications).orderBy(desc(merchantVerifications.submittedAt)).limit(50);
      return reply.header("Cache-Control", "no-store").send({ rows });
    });

    async function reviewedMerchant(request: FastifyRequest) {
      const actor = platformAdmin(request);
      const { id } = request.params as { id: string };
      const [item] = await db.select().from(merchantVerifications).where(eq(merchantVerifications.id, id));
      if (!item) throw new ApiError("Verification not found.", "not_found", 404);
      return { actor, item };
    }

    api.get("/admin/merchant-verifications/:id", { logLevel: "silent" }, async (request, reply) => {
      const { item } = await reviewedMerchant(request);
      const key = verificationKey();
      if (!key) throw new ApiError("Verification documents are unavailable.", "verification_unavailable", 503);
      const { documents, ...details } = openVerification(key, item.id, item.encryptedDetails);
      return reply.header("Cache-Control", "no-store").send({ details, documents: Object.keys(documents) });
    });

    api.get("/admin/merchant-verifications/:id/documents/:type", { logLevel: "silent" }, async (request, reply) => {
      const { actor, item } = await reviewedMerchant(request);
      const { type } = parse(z.object({ type: z.enum(["identity", "registration", "directors"]) }), request.params);
      const key = verificationKey();
      if (!key) throw new ApiError("Verification documents are unavailable.", "verification_unavailable", 503);
      const document = openVerification(key, item.id, item.encryptedDetails).documents[type];
      if (!document) throw new ApiError("Document not found.", "not_found", 404);
      const business = await db.query.businesses.findFirst({ where: eq(businesses.id, item.businessId) });
      if (business) await recordAudit(db, {
        ownerId: business.ownerId, actorType: "user", actorId: actor,
        eventType: "merchant.verification_document_read", metadata: { verificationId: item.id, type },
      });
      return reply.header("Cache-Control", "no-store").header("Content-Disposition", `attachment; filename="${type}.pdf"`)
        .type("application/octet-stream").send(Buffer.from(document, "base64"));
    });

    api.post("/admin/merchant-verifications/:id", { logLevel: "silent" }, async (request, reply) => {
      const { actor, item } = await reviewedMerchant(request);
      if (!request.headers.origin || ![config.frontendUrl, ...config.corsOrigins].includes(request.headers.origin)) {
        throw new ApiError("Open the platform dashboard to review a merchant.", "invalid_origin", 403);
      }
      const input = parse(verificationDecision, request.body);
      const expected = input.decision === "suspended" ? "approved" : "pending";
      if (item.status !== expected) throw new ApiError("Verification already changed.", "verification_conflict", 409);
      if (input.decision === "approved") {
        const secret = paystackSecret(config.isProduction && config.frontendUrl === "https://tulivu.app");
        if (!secret) throw new ApiError("Paystack must be configured before approving settlement.", "paystack_unavailable", 503);
        let matched = false;
        try {
          const data = activeSubaccount.safeParse(await paystackRequest(secret, `subaccount/${input.subaccount}`));
          const key = verificationKey();
          const details = key ? openVerification(key, item.id, item.encryptedDetails) : null;
          const normalize = (value: string) => value.normalize("NFKC").trim().toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
          const names = details ? [details.legalName, ...(details.businessType === "sole_proprietor" ? [details.representativeName] : [])] : [];
          matched = data.success && data.data.subaccount_code === input.subaccount &&
            names.some((name) => normalize(name) === normalize(data.data.account_name));
        } catch { /* Leave settlement disabled when provider verification fails. */ }
        if (!matched) throw new ApiError("Paystack did not confirm an active, verified KES subaccount.", "paystack_unverified", 409);
      }
      await db.transaction(async (tx) => {
        const [updated] = await tx.update(merchantVerifications).set({
          status: input.decision, reviewedAt: new Date(), reviewedBy: actor,
          reviewNote: input.decision === "approved" ? null : input.note,
          paystackSubaccount: input.decision === "approved" ? input.subaccount : null,
        }).where(and(eq(merchantVerifications.id, item.id), eq(merchantVerifications.status, expected)))
          .returning({ id: merchantVerifications.id });
        if (!updated) throw new ApiError("Verification already changed.", "verification_conflict", 409);
        await recordAudit(tx, {
          ownerId: item.submittedBy, actorType: "user", actorId: actor,
          eventType: "merchant.verification_reviewed", metadata: { verificationId: item.id, status: input.decision },
        });
      });
      return reply.header("Cache-Control", "no-store").send({ status: input.decision });
    });

    api.get("/admin/announcements", async (request, reply) => {
      platformAdmin(request);
      reply.header("Cache-Control", "no-store");
      return { ...await readAnnouncements(db), deliveryConfigured: Boolean(config.userMail && config.frontendUrl) };
    });
    api.post("/admin/announcements", async (request, reply) => {
      const actorId = platformAdmin(request);
      notificationOrigin(request);
      if (!config.userMail || !config.frontendUrl) throw new ApiError("Email delivery is not configured.", "mail_unavailable", 503);
      const input = parse(announcementInput, request.body);
      return reply.code(202).send(await queueAnnouncement(db, actorId, input));
    });
    api.get("/notifications/preferences", async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const userId = signedInUser(request);
      const [user] = await db.select({ emailVerifiedAt: users.emailVerifiedAt }).from(users).where(eq(users.id, userId));
      return { ...await readPreferences(db, userId), emailVerified: Boolean(user?.emailVerifiedAt) };
    });
    api.put("/notifications/preferences", async (request) => {
      const userId = signedInUser(request);
      notificationOrigin(request);
      return savePreferences(db, userId, parse(preferenceInput, request.body));
    });

    const metaAdmin = (request: FastifyRequest) => {
      const auth = request.authContext;
      if (!auth) throw new AuthError("Sign in to continue.", "unauthorized", 401);
      if (auth.role !== "owner" && auth.role !== "admin") {
        throw new AuthError("A workspace owner or admin must manage Meta access.", "forbidden", 403);
      }
      return auth;
    };
    const configuredMeta = () => {
      if (!meta) throw new ApiError("Meta account linking is not configured.", "meta_not_configured", 503);
      return meta;
    };
    const metaWrite = (request: FastifyRequest) => {
      const origin = request.headers.origin;
      if (typeof origin !== "string" || ![config.frontendUrl, ...config.corsOrigins].includes(origin)) {
        throw new ApiError("Use the workspace settings to update Meta access.", "invalid_origin", 403);
      }
      return metaAdmin(request);
    };

    api.get("/platforms/meta", async (request, reply) => {
      const auth = request.authContext;
      if (!auth) throw new AuthError("Sign in to continue.", "unauthorized", 401);
      reply.header("Cache-Control", "no-store");
      if (auth.role !== "owner" && auth.role !== "admin") {
        return { configured: Boolean(meta), connected: false, canManage: false };
      }
      return { ...(meta ? await meta.status(auth.organizationId) : { configured: false, connected: false }), canManage: true };
    });

    api.get("/platforms/meta/connect", async (request, reply) => {
      const auth = metaAdmin(request);
      const service = configuredMeta();
      const state = randomBytes(32).toString("base64url");
      request.session.set("metaOAuth", {
        state, organizationId: auth.organizationId, userId: auth.userId, expires: Date.now() + 600_000,
      });
      return reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer")
        .redirect(service.authorizationUrl(state));
    });

    api.get("/platforms/meta/callback", { logLevel: "silent" }, async (request, reply) => {
      const auth = metaAdmin(request);
      const service = configuredMeta();
      const query = request.query as { state?: unknown; code?: unknown; error?: unknown };
      const pending = request.session.get("metaOAuth");
      if (!pending || pending.state !== query.state || pending.expires <= Date.now()
          || pending.organizationId !== auth.organizationId || pending.userId !== auth.userId) {
        throw new ApiError("Start Meta linking again from settings.", "meta_state_mismatch", 400);
      }
      request.session.set("metaOAuth", undefined);
      const destination = new URL("/app/settings", config.frontendUrl!);
      if (query.error || typeof query.code !== "string" || !query.code || query.code.length > 4096) {
        destination.searchParams.set("meta", "cancelled");
      } else {
        try {
          await service.connect(auth.organizationId, query.code);
          destination.searchParams.set("meta", "connected");
        } catch {
          destination.searchParams.set("meta", "failed");
        }
      }
      return reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer").redirect(destination.href);
    });

    api.get("/platforms/meta/accounts", async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const auth = metaAdmin(request);
      return { accounts: await configuredMeta().accounts(auth.organizationId) };
    });

    api.put("/platforms/meta/account", async (request) => {
      const auth = metaWrite(request);
      const body = parse(z.object({ accountId: z.string().regex(/^act_\d+$/) }), request.body);
      return configuredMeta().selectAccount(auth.organizationId, body.accountId);
    });

    api.get("/platforms/meta/metrics", async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const auth = metaAdmin(request);
      return configuredMeta().metrics(auth.organizationId);
    });

    function googleOwner(request: FastifyRequest, mutation = false) {
      const auth = request.authContext;
      if (!auth) throw new AuthError("Sign in to continue.", "unauthorized", 401);
      if (auth.role !== "owner" && auth.role !== "admin") throw new ApiError("Workspace owner or admin access is required.", "forbidden", 403);
      if (mutation && (!request.headers.origin || ![config.frontendUrl, ...config.corsOrigins].includes(request.headers.origin))) {
        throw new ApiError("Open the workspace to make this change.", "invalid_origin", 403);
      }
      return auth;
    }
    function configuredGoogleAds() {
      if (!googleAds) throw new ApiError("Google Ads linking is not configured.", "google_ads_not_configured", 503);
      return googleAds;
    }
    api.get("/platforms/google-ads", async (request, reply) => {
      const auth = googleOwner(request);
      return reply.header("Cache-Control", "no-store").send(googleAds ? await googleAds.status(auth.organizationId) :
        { configured: false, connected: false, customerId: null });
    });
    api.get("/platforms/google-ads/connect", async (request, reply) => {
      const auth = googleOwner(request);
      const service = configuredGoogleAds();
      const state = randomBytes(32).toString("base64url");
      const verifier = randomBytes(32).toString("base64url");
      request.session.set("googleAdsOAuth", {
        state, verifier, organizationId: auth.organizationId, userId: auth.userId, expires: Date.now() + 600_000,
      });
      return reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer")
        .redirect(service.authorizationUrl(state, verifier));
    });
    api.get("/platforms/google-ads/callback", { logLevel: "silent" }, async (request, reply) => {
      const auth = googleOwner(request);
      const service = configuredGoogleAds();
      const pending = request.session.get("googleAdsOAuth");
      const query = request.query as { state?: unknown; code?: unknown };
      if (!pending || query.state !== pending.state || typeof query.code !== "string" || pending.expires <= Date.now() ||
          pending.organizationId !== auth.organizationId || pending.userId !== auth.userId) {
        throw new ApiError("Google Ads authorization expired or does not match this workspace.", "google_ads_state", 400);
      }
      request.session.set("googleAdsOAuth", undefined);
      await service.connect(auth.organizationId, query.code, pending.verifier);
      return reply.header("Cache-Control", "no-store").redirect(new URL("/app/settings?googleAds=connected", config.frontendUrl!).href);
    });
    api.get("/platforms/google-ads/customers", async (request, reply) => {
      const auth = googleOwner(request);
      return reply.header("Cache-Control", "no-store").send({ customers: await configuredGoogleAds().customers(auth.organizationId) });
    });
    api.get("/platforms/google-ads/metrics", async (request, reply) => {
      const auth = googleOwner(request);
      return reply.header("Cache-Control", "no-store").send(await configuredGoogleAds().metrics(auth.organizationId));
    });
    api.put("/platforms/google-ads/customer", async (request, reply) => {
      const auth = googleOwner(request, true);
      const { customerId } = parse(z.object({ customerId: z.string().regex(/^\d{10}$/) }), request.body);
      return reply.header("Cache-Control", "no-store").send(await configuredGoogleAds().selectCustomer(auth.organizationId, customerId));
    });
    api.post("/platforms/google-ads/disconnect", async (request, reply) => {
      const auth = googleOwner(request, true);
      await configuredGoogleAds().disconnect(auth.organizationId);
      return reply.code(204).send();
    });

    api.get("/campaigns/:campaignId/google-execution", async (request, reply) => {
      const auth = googleOwner(request);
      const { campaignId } = request.params as { campaignId: string };
      await ownedCampaign(db, campaignId, auth.ownerId);
      const [operation] = await db.select({ status: externalOperations.status, result: externalOperations.responseSummaryJson })
        .from(externalOperations).where(eq(externalOperations.idempotencyKey, `live-google:${campaignId}`));
      return reply.header("Cache-Control", "no-store").send({ enabled: Boolean(googleAds && process.env.GOOGLE_ADS_ENABLE_PAUSED_EXECUTION === "true"),
        deliveryEnabled: Boolean(googleAds && process.env.GOOGLE_ADS_ENABLE_DELIVERY === "true"), operation });
    });
    api.post("/campaigns/:campaignId/google-execution", { logLevel: "silent" }, async (request, reply) => {
      const auth = googleOwner(request, true);
      const service = configuredGoogleAds();
      if (process.env.GOOGLE_ADS_ENABLE_PAUSED_EXECUTION !== "true") {
        throw new ApiError("Google Search pilot execution is disabled.", "google_execution_disabled", 503);
      }
      const { campaignId } = request.params as { campaignId: string };
      const input = parse(z.object({
        version: z.number().int().positive(), maxCpcMicros: z.number().int().positive().safe(),
        keywords: z.array(z.string().trim().min(1).max(80)).min(1).max(30),
        headlines: z.array(z.string().trim().min(1).max(30)).length(3),
        descriptions: z.array(z.string().trim().min(1).max(90)).length(2), reviewed: z.literal(true),
      }), request.body);
      const campaign = await ownedCampaign(db, campaignId, auth.ownerId);
      await requireCampaignDestination(campaign);
      const brief = campaign.briefJson;
      const start = Date.parse(`${campaign.startDate}T00:00:00+03:00`);
      const end = Date.parse(`${campaign.endDate}T00:00:00+03:00`);
      const days = (end - start) / 86400000;
      const totalBudgetMicros = Math.round(Number(campaign.budgetAmount) * 1_000_000);
      const destination = z.string().url().refine((value) => value.startsWith("https://")).safeParse(brief.destinationUrl);
      if (!campaign.channelsJson.includes("google") || brief.geography.trim().toLowerCase() !== "kenya" ||
          !["sales", "traffic", "leads"].includes(campaign.objective) || campaign.budgetCurrency !== "KES" ||
          brief.excludedAudiences.trim() || !destination.success || !(start > Date.now() && days >= 1) ||
          !Number.isSafeInteger(totalBudgetMicros) || input.maxCpcMicros > totalBudgetMicros / days) {
        throw new ApiError("Use an approved Kenya-wide KES Search campaign with future dates, an HTTPS destination and a bid within its daily budget.", "google_pilot_unsupported", 409);
      }
      async function currentApproval() {
        const current = await ownedCampaign(db, campaignId, auth.ownerId);
        const approval = await activeApproval(db, current.id, input.version);
        if (current.currentVersion !== input.version || !["approved", "published_demo"].includes(current.status) ||
            !approval || approval.operationHash !== await computeOperationHash(db, current, await latestArtifactRows(db, current.id))) {
          throw new ApiError("Approve the current campaign package before executing.", "approval_required", 409);
        }
        return approval.id;
      }
      const approvalId = await currentApproval();
      const operationId = randomUUID();
      const [claimed] = await db.insert(externalOperations).values({
        id: operationId, campaignId, ownerId: auth.ownerId, provider: "google", operationType: "create_paused_search",
        idempotencyKey: `live-google:${campaignId}`, status: "executing",
        requestSummaryJson: { ...input, approvalId, totalBudgetMicros },
      }).onConflictDoNothing().returning({ id: externalOperations.id });
      if (!claimed) throw new ApiError("This campaign already has a Google Ads execution record.", "execution_exists", 409);
      let attempted = false;
      try {
        const result = await service.createPaused(auth.organizationId, {
          name: campaign.name.slice(0, 100), currency: "KES", totalBudgetMicros, maxCpcMicros: input.maxCpcMicros,
          startDate: campaign.startDate, endDate: new Date(end - 86400000 + 3 * 3600000).toISOString().slice(0, 10),
          keywords: input.keywords, variants: [{ url: destination.data, headlines: input.headlines, descriptions: input.descriptions }],
        }, async () => {
          if (await currentApproval() !== approvalId) throw new ApiError("Approval changed before creation.", "approval_required", 409);
          await recordAudit(db, {
            ownerId: auth.ownerId, campaignId, actorType: "user", actorId: auth.userId,
            eventType: "execution.google_paused_requested", metadata: { operationId, version: input.version },
          });
          attempted = true;
        });
        await db.update(externalOperations).set({
          status: "succeeded", providerResourceId: result.campaign, responseSummaryJson: result, updatedAt: new Date(),
        }).where(eq(externalOperations.id, operationId));
        return reply.header("Cache-Control", "no-store").send(result);
      } catch (error) {
        if (!attempted) {
          await db.delete(externalOperations).where(eq(externalOperations.id, operationId));
          throw error;
        }
        await db.update(externalOperations).set({ status: "requires_reconciliation", updatedAt: new Date() })
          .where(eq(externalOperations.id, operationId));
        throw new ApiError("Google Ads creation could not be confirmed. Reconcile the operation in Google Ads before retrying.", "google_reconcile_required", 502);
      }
    });

    type LaunchDatabase = Pick<Database, "select">;
    async function verifyLaunch(
      connection: LaunchDatabase, organizationId: string, ownerId: string,
      operationId: string, campaign: Awaited<ReturnType<typeof ownedCampaign>>,
      lockSubscription = false,
    ) {
      if (lockSubscription) {
        await connection.select({ id: organizations.id }).from(organizations)
          .where(eq(organizations.id, organizationId)).for("update");
      }
      await requireCampaignDestination(campaign, connection);
      const access = await basicAccess(connection, organizationId, lockSubscription);
      if (access?.kind === "test" && Date.parse(`${campaign.endDate}T00:00:00+03:00`) > access.expiresAt.getTime()) {
        throw new ApiError("Choose a campaign end date within your Basic test access window.", "campaign_ends_after_basic", 409);
      }
      const operations = await connection.select({
        id: externalOperations.id, status: externalOperations.status, responseSummaryJson: externalOperations.responseSummaryJson,
      }).from(externalOperations).where(and(eq(externalOperations.ownerId, ownerId),
        inArray(externalOperations.operationType, ["create_paused_sales", "create_paused_search"])));
      const hold = launchHold({
        hasBasicAccess: Boolean(access), campaign,
        history: operations.filter((operation) => operation.id !== operationId),
      });
      if (hold) throw new ApiError(hold.message, hold.code, 409, { policyVersion: launchPolicy.version });
    }

    api.post("/campaigns/:campaignId/google-delivery", { logLevel: "silent" }, async (request, reply) => {
      const auth = googleOwner(request, true);
      const service = configuredGoogleAds();
      const { campaignId } = request.params as { campaignId: string };
      const input = parse(z.discriminatedUnion("action", [
        z.object({ action: z.literal("activate"), confirmed: z.literal(true) }),
        z.object({ action: z.literal("pause") }),
      ]), request.body);
      const active = input.action === "activate";
      if (active && process.env.GOOGLE_ADS_ENABLE_DELIVERY !== "true") {
        throw new ApiError("Live Google Ads delivery is disabled.", "google_delivery_disabled", 503);
      }
      const campaign = await ownedCampaign(db, campaignId, auth.ownerId);
      const [operation] = await db.select().from(externalOperations).where(and(
        eq(externalOperations.idempotencyKey, `live-google:${campaign.id}`), eq(externalOperations.ownerId, auth.ownerId),
      ));
      if (!operation) throw new ApiError("Create the paused Search campaign first.", "google_resources_missing", 409);
      const assets = z.object({
        campaign: z.string().regex(/^customers\/\d{10}\/campaigns\/\d+$/),
        ads: z.array(z.string().regex(/^customers\/\d{10}\/adGroupAds\/\d+~\d+$/)).min(1),
        status: z.enum(["PAUSED", "ACTIVE", "UNKNOWN"]),
      }).safeParse(operation.responseSummaryJson);
      const expected = z.object({
        version: z.number().int(), approvalId: z.string(), totalBudgetMicros: z.number().int().positive().safe(),
      }).safeParse(operation.requestSummaryJson);
      if (!assets.success || !expected.success || (active && (operation.status !== "succeeded" || assets.data.status !== "PAUSED"))) {
        throw new ApiError("Reconcile the Search campaign before changing delivery.", "google_reconcile_required", 409);
      }
      if (!["succeeded", "requires_reconciliation"].includes(operation.status)) {
        throw new ApiError("Wait for the current Google Ads operation.", "busy", 409);
      }
      const approved = expected.data;
      async function verifyDeliveryApproval() {
        const current = await ownedCampaign(db, campaignId, auth.ownerId);
        const approval = await activeApproval(db, campaignId, approved.version);
        if (current.channelsJson.length !== 1 || current.currentVersion !== approved.version ||
            approval?.id !== approved.approvalId ||
            approval.operationHash !== await computeOperationHash(db, current, await latestArtifactRows(db, campaignId)) ||
            !(new Date(`${current.endDate}T00:00:00+03:00`) > new Date())) {
          throw new ApiError("Approve an unexpired, Google-only campaign before enabling delivery.", "approval_required", 409);
        }
      }
      if (active) await verifyDeliveryApproval();
      const [claimed] = await db.transaction(async (tx) => {
        if (active) await verifyLaunch(tx, auth.organizationId, auth.ownerId, operation.id, campaign, true);
        return tx.update(externalOperations).set({ status: "delivery_updating", updatedAt: new Date() })
          .where(and(eq(externalOperations.id, operation.id), eq(externalOperations.status, operation.status),
            eq(externalOperations.updatedAt, operation.updatedAt))).returning({ id: externalOperations.id });
      });
      if (!claimed) throw new ApiError("The Google Ads operation changed. Refresh its status.", "busy", 409);
      try {
        const status = await service.changeDelivery(auth.organizationId, {
          ...assets.data, active, totalBudgetMicros: approved.totalBudgetMicros, destination: campaign.briefJson.destinationUrl,
          endDate: addDays(campaign.endDate, -1),
          beforeMutation: async () => {
            if (active) {
              await verifyDeliveryApproval();
              await verifyLaunch(db, auth.organizationId, auth.ownerId, operation.id, campaign);
            }
            await recordAudit(db, { ownerId: auth.ownerId, campaignId, actorType: "user", actorId: auth.userId,
              eventType: active ? "execution.google_activation_requested" : "execution.google_pause_requested",
              metadata: { operationId: operation.id, ...(active && { policyVersion: launchPolicy.version }) } });
          },
        });
        await db.update(externalOperations).set({
          status: "succeeded", responseSummaryJson: { ...operation.responseSummaryJson, status, billingPausePending: false, ...(active && { pilotEndsAt: operation.responseSummaryJson.pilotEndsAt ?? `${campaign.endDate}T00:00:00+03:00` }), everActivated: active || assets.data.status === "ACTIVE" || operation.responseSummaryJson.everActivated === true }, updatedAt: new Date(),
        }).where(eq(externalOperations.id, operation.id));
        return reply.header("Cache-Control", "no-store").send({ status });
      } catch (error) {
        const blocked = active && (error instanceof ApiError || error instanceof ProviderReviewHold);
        await db.update(externalOperations).set({
          status: blocked ? "succeeded" : "requires_reconciliation",
          responseSummaryJson: { ...operation.responseSummaryJson, status: blocked ? "PAUSED" : "UNKNOWN" },
          updatedAt: new Date(),
        }).where(eq(externalOperations.id, operation.id));
        if (error instanceof ProviderReviewHold) throw new ApiError(error.message, error.code, 409);
        if (blocked) throw error;
        throw new ApiError("Google Ads delivery could not be confirmed. Check the account or retry Pause.", "google_delivery_unknown", 502);
      }
    });

    api.get("/campaigns/:campaignId/meta-execution", async (request, reply) => {
      const auth = metaAdmin(request);
      const { campaignId } = request.params as { campaignId: string };
      await ownedCampaign(db, campaignId, auth.ownerId);
      const [operation] = await db.select({
        status: externalOperations.status, result: externalOperations.responseSummaryJson,
      }).from(externalOperations).where(eq(externalOperations.idempotencyKey, `live-meta:${campaignId}`));
      return reply.header("Cache-Control", "no-store").send({
        enabled: Boolean(meta && process.env.META_ENABLE_PAUSED_EXECUTION === "true"),
        deliveryEnabled: Boolean(meta && process.env.META_ENABLE_DELIVERY === "true"), operation,
      });
    });

    api.post("/campaigns/:campaignId/meta-execution", { logLevel: "silent" }, async (request, reply) => {
      const auth = metaWrite(request);
      const service = configuredMeta();
      if (process.env.META_ENABLE_PAUSED_EXECUTION !== "true") {
        throw new ApiError("Real Meta pilot execution is disabled.", "meta_execution_disabled", 503);
      }
      const { campaignId } = request.params as { campaignId: string };
      const id = z.string().regex(/^\d{5,32}$/);
      const { version, pixelId, creativeIds } = parse(z.object({
        version: z.number().int().positive(), pixelId: id,
        creativeIds: z.array(id).min(1).max(5).refine((ids) => new Set(ids).size === ids.length),
        reviewedAssets: z.literal(true),
      }), request.body);
      const campaign = await ownedCampaign(db, campaignId, auth.ownerId);
      await requireCampaignDestination(campaign);
      const brief = campaign.briefJson;
      const start = new Date(`${campaign.startDate}T00:00:00+03:00`);
      const end = new Date(`${campaign.endDate}T00:00:00+03:00`);
      const budgetMinor = Math.round(Number(campaign.budgetAmount) * 100);
      if (campaign.currentVersion !== version || !["approved", "published_demo"].includes(campaign.status)) {
        throw new ApiError("Approve this campaign version before sending it to Meta.", "approval_required", 409);
      }
      if (brief.geography.trim().toLowerCase() !== "kenya" || campaign.objective !== "sales" ||
          campaign.budgetCurrency !== "KES" || !campaign.channelsJson.includes("meta") ||
          !Number.isSafeInteger(budgetMinor) || budgetMinor <= 0 || !(start > new Date() && end > start) ||
          brief.excludedAudiences.trim()) {
        throw new ApiError("The pilot supports approved Kenya-wide website sales campaigns with KES lifetime budgets, future dates and no audience exclusions.", "meta_pilot_unsupported", 409);
      }
      const approval = await activeApproval(db, campaign.id, version);
      if (!approval || approval.operationHash !== await computeOperationHash(db, campaign, await latestArtifactRows(db, campaign.id))) {
        throw new ApiError("Approve the current campaign package before executing.", "approval_required", 409);
      }
      const operationId = randomUUID();
      const [claimed] = await db.insert(externalOperations).values({
        id: operationId, campaignId: campaign.id, ownerId: auth.ownerId, provider: "meta",
        operationType: "create_paused_sales", idempotencyKey: `live-meta:${campaign.id}`, status: "executing",
        requestSummaryJson: { version, approvalId: approval.id, creativeIds, pixelId, budgetMinor },
      }).onConflictDoNothing().returning({ id: externalOperations.id });
      if (!claimed) throw new ApiError("This campaign already has a real Meta execution record. Check its status before retrying.", "execution_exists", 409);

      const resources: Record<string, string> = {};
      let pending: string | null = null;
      let accountId: string | null = null;
      const write = (status: string) => db.update(externalOperations).set({
        status, responseSummaryJson: { resources: { ...resources }, pending, accountId, delivery: "PAUSED" },
        providerResourceId: resources.campaigns ?? null, updatedAt: new Date(),
      }).where(eq(externalOperations.id, operationId));
      try {
        const result = await service.createPausedSalesCampaign(auth.organizationId, {
          name: campaign.name, budgetMinor, start, end, creativeIds, pixelId, destination: brief.destinationUrl,
          create: async (edge, callback) => {
            const current = await ownedCampaign(db, campaign.id, auth.ownerId);
            const grant = await activeApproval(db, campaign.id, version);
            if (current.currentVersion !== version || grant?.id !== approval.id ||
                grant.operationHash !== await computeOperationHash(db, current, await latestArtifactRows(db, campaign.id))) {
              throw new ApiError("Approval changed during execution.", "approval_required", 409);
            }
            pending = edge;
            await write("executing");
            const resource = await callback();
            resources[edge] = resource;
            pending = null;
            await write("executing");
            return resource;
          },
        });
        accountId = z.object({ accountId: z.string().regex(/^act_\d+$/) }).parse(result).accountId;
        await write("succeeded");
        await recordAudit(db, {
          ownerId: auth.ownerId, campaignId, actorType: "user", actorId: auth.userId,
          eventType: "execution.meta_paused_created", metadata: { operationId, resources },
        });
        return reply.header("Cache-Control", "no-store").send(result);
      } catch (error) {
        if (!pending && Object.keys(resources).length === 0) {
          await db.delete(externalOperations).where(eq(externalOperations.id, operationId));
          if (error instanceof ProviderReviewHold) throw new ApiError(error.message, error.code, 409);
          throw error;
        }
        await write("requires_reconciliation");
        throw new ApiError("Meta execution may be partial. Check the saved resource IDs and reconcile in Meta before retrying.", "meta_reconcile_required", 502);
      }
    });

    api.post("/campaigns/:campaignId/meta-delivery", { logLevel: "silent" }, async (request, reply) => {
      const auth = metaWrite(request);
      const service = configuredMeta();
      const { campaignId } = request.params as { campaignId: string };
      const input = parse(z.discriminatedUnion("action", [
        z.object({ action: z.literal("activate"), confirmed: z.literal(true) }),
        z.object({ action: z.literal("pause") }),
      ]), request.body);
      const active = input.action === "activate";
      if (active && process.env.META_ENABLE_DELIVERY !== "true") {
        throw new ApiError("Live Meta delivery is disabled in this environment.", "meta_delivery_disabled", 503);
      }
      const campaign = await ownedCampaign(db, campaignId, auth.ownerId);
      const [operation] = await db.select().from(externalOperations).where(and(
        eq(externalOperations.idempotencyKey, `live-meta:${campaign.id}`), eq(externalOperations.ownerId, auth.ownerId),
      ));
      if (!operation) throw new ApiError("Create the paused Meta resources first.", "meta_resources_missing", 409);
      const reference = z.string().regex(/^\d{5,32}$/);
      const summary = z.object({
        accountId: z.string().regex(/^act_\d+$/),
        delivery: z.enum(["PAUSED", "ACTIVE", "UNKNOWN"]).optional(),
        resources: z.record(z.string(), reference).and(z.object({ campaigns: reference, adsets: reference })),
      }).safeParse(operation.responseSummaryJson);
      const expected = z.object({ version: z.number().int(), approvalId: z.string(), budgetMinor: z.number().int().positive().optional() }).parse(operation.requestSummaryJson);
      if (!summary.success || (active && (operation.status !== "succeeded" || summary.data.delivery !== "PAUSED"))) {
        throw new ApiError("Reconcile the Meta resource status before starting delivery.", "meta_reconcile_required", 409);
      }
      const ads = Object.entries(summary.data.resources).filter(([key]) => /^ad-[1-5]$/.test(key)).map(([, value]) => value);
      if (!ads.length) throw new ApiError("No Meta ads are available for delivery.", "meta_resources_missing", 409);
      async function verifyApproval() {
        const current = await ownedCampaign(db, campaignId, auth.ownerId);
        const approval = await activeApproval(db, campaignId, expected.version);
        if (current.currentVersion !== expected.version || approval?.id !== expected.approvalId ||
            approval.operationHash !== await computeOperationHash(db, current, await latestArtifactRows(db, campaignId)) ||
            !(new Date(`${current.endDate}T00:00:00+03:00`) > new Date())) {
          throw new ApiError("The approved campaign changed or expired.", "approval_required", 409);
        }
      }
      if (active && campaign.channelsJson.length !== 1) {
        throw new ApiError("Use a single-provider campaign to activate the approved budget.", "single_provider_required", 409);
      }
      if (active) await verifyApproval();
      if (operation.status === "delivery_updating" || operation.status === "executing") {
        throw new ApiError("A Meta operation is already in progress.", "busy", 409);
      }
      const [claimed] = await db.transaction(async (tx) => {
        if (active) await verifyLaunch(tx, auth.organizationId, auth.ownerId, operation.id, campaign, true);
        return tx.update(externalOperations).set({ status: "delivery_updating", updatedAt: new Date() })
          .where(and(eq(externalOperations.id, operation.id), eq(externalOperations.status, operation.status),
            eq(externalOperations.updatedAt, operation.updatedAt))).returning({ id: externalOperations.id });
      });
      if (!claimed) throw new ApiError("The Meta operation changed. Refresh and try again.", "busy", 409);

      try {
        await recordAudit(db, { ownerId: auth.ownerId, campaignId, actorType: "user", actorId: auth.userId,
          eventType: active ? "execution.meta_activation_requested" : "execution.meta_pause_requested",
          metadata: { operationId: operation.id, ...(active && { policyVersion: launchPolicy.version }) } });
        const result = await service.changePilotDelivery(auth.organizationId, {
          accountId: summary.data.accountId, campaignId: summary.data.resources.campaigns,
          adSetId: summary.data.resources.adsets, ads, active, budgetMinor: expected.budgetMinor, destination: campaign.briefJson.destinationUrl,
          endTime: new Date(`${campaign.endDate}T00:00:00+03:00`).getTime(),
          beforeStart: async () => {
            await verifyApproval();
            await verifyLaunch(db, auth.organizationId, auth.ownerId, operation.id, campaign);
          },
        });
        const delivery = active ? "ACTIVE" : "PAUSED";
        await db.update(externalOperations).set({
          status: "succeeded", responseSummaryJson: { ...operation.responseSummaryJson, delivery, billingPausePending: false, ...(active && { pilotEndsAt: operation.responseSummaryJson.pilotEndsAt ?? `${campaign.endDate}T00:00:00+03:00` }), everActivated: active || summary.data.delivery === "ACTIVE" || operation.responseSummaryJson.everActivated === true }, updatedAt: new Date(),
        }).where(eq(externalOperations.id, operation.id));
        return reply.header("Cache-Control", "no-store").send(result);
      } catch (error) {
        const blocked = active && (error instanceof ApiError || error instanceof ProviderReviewHold);
        await db.update(externalOperations).set({
          status: blocked ? "succeeded" : "requires_reconciliation",
          responseSummaryJson: { ...operation.responseSummaryJson, delivery: blocked ? "PAUSED" : "UNKNOWN" },
          updatedAt: new Date(),
        }).where(eq(externalOperations.id, operation.id));
        if (error instanceof ProviderReviewHold) throw new ApiError(error.message, error.code, 409);
        if (blocked) throw error;
        throw new ApiError("Meta delivery could not be confirmed. Check Ads Manager or use Pause to stop the parent campaign.", "meta_delivery_unknown", 502);
      }
    });

    api.post("/platforms/meta/disconnect", async (request) => {
      const auth = metaWrite(request);
      await configuredMeta().disconnect(auth.organizationId);
      return { ok: true };
    });

    api.get("/platforms", async () => {
      const capabilities = [];
      for (const channel of CHANNELS) {
        capabilities.push(...(await context.platforms.forChannel(channel.id).getCapabilities()));
      }
      return { mode: context.platforms.mode, capabilities };
    });

  /* ----------------------------- Operations ----------------------------- */
  const requestedBusinessId = (request: FastifyRequest): string | undefined => {
    const value = (request.query as Record<string, unknown> | undefined)?.businessId;
    return typeof value === "string" && value ? parse(z.string().uuid(), value) : undefined;
  };

  api.get("/operations/customers", async (request) => ({
    customers: await listCustomers(context.db, request.ownerId, requestedBusinessId(request)),
  }));

  api.post("/operations/customers", async (request, reply) => {
    const body = parse(createCustomerSchema, request.body);
    const customer = await createCustomer(context.db, request.ownerId, body);
    await recordAudit(context.db, {
      ownerId: request.ownerId,
      eventType: "customer.created",
      actorType: "user",
      actorId: request.ownerId,
      metadata: { customerId: customer?.id },
    });
    reply.status(201);
    return { customer };
  });

  api.get("/operations/services", async (request) => ({
    services: await listServices(context.db, request.ownerId, requestedBusinessId(request)),
  }));

  api.post("/operations/services", async (request, reply) => {
    const body = parse(createServiceSchema, request.body);
    const service = await createService(context.db, request.ownerId, body);
    await recordAudit(context.db, {
      ownerId: request.ownerId,
      eventType: "service.created",
      actorType: "user",
      actorId: request.ownerId,
      metadata: { serviceId: service?.id },
    });
    reply.status(201);
    return { service };
  });

  api.get("/operations/staff", async (request) => ({
    staff: await listStaff(context.db, request.ownerId, requestedBusinessId(request)),
  }));

  api.post("/operations/staff", async (request, reply) => {
    const body = parse(createStaffSchema, request.body);
    const staff = await createStaff(context.db, request.ownerId, body);
    await recordAudit(context.db, {
      ownerId: request.ownerId,
      eventType: "staff.created",
      actorType: "user",
      actorId: request.ownerId,
      metadata: { staffId: staff?.id },
    });
    reply.status(201);
    return { staff };
  });

  api.get("/operations/bookings", async (request) => {
    const filters = parse(
      z.object({
        businessId: z.string().uuid().optional(),
        status: z.string().max(40).optional(),
        from: z.string().refine((value) => !Number.isNaN(Date.parse(value))).optional(),
        to: z.string().refine((value) => !Number.isNaN(Date.parse(value))).optional(),
      }),
      request.query ?? {},
    );
    return { bookings: await listBookings(context.db, request.ownerId, filters) };
  });

  api.post("/operations/bookings", async (request, reply) => {
    const body = parse(createBookingSchema, request.body);
    const result = await createBooking(context.db, request.ownerId, body);
    await recordAudit(context.db, {
      ownerId: request.ownerId,
      eventType: result.replayed ? "booking.replay" : "booking.created",
      actorType: "user",
      actorId: request.ownerId,
      metadata: { bookingId: result.booking.id, reference: result.booking.reference },
    });
    reply.status(result.replayed ? 200 : 201);
    return { booking: result.booking, replayed: result.replayed };
  });

  api.get("/operations/bookings/:id/history", async (request) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), request.params);
    return { history: await listBookingStatusHistory(context.db, request.ownerId, id) };
  });

  api.post("/operations/bookings/:id/status", async (request) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), request.params);
    const body = parse(bookingStatusSchema, request.body);
    const result = await updateBookingStatus(context.db, request.ownerId, id, body);
    await recordAudit(context.db, {
      ownerId: request.ownerId,
      eventType: "booking.status_changed",
      actorType: "user",
      actorId: request.ownerId,
      metadata: { bookingId: id, status: body.status },
    });
    return { booking: result.booking };
  });

  api.post("/operations/bookings/:id/cancel", async (request) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), request.params);
    const body = parse(z.object({ reason: z.string().trim().max(500).optional() }), request.body ?? {});
    const result = await updateBookingStatus(context.db, request.ownerId, id, {
      status: "cancelled",
      reason: body.reason,
    });
    await recordAudit(context.db, {
      ownerId: request.ownerId,
      eventType: "booking.cancelled",
      actorType: "user",
      actorId: request.ownerId,
      metadata: { bookingId: id, reason: body.reason ?? null },
    });
    return { booking: result.booking };
  });

  api.post("/operations/bookings/:id/reschedule", async (request) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), request.params);
    const body = parse(rescheduleBookingSchema, request.body);
    const result = await rescheduleBooking(context.db, request.ownerId, id, body);
    await recordAudit(context.db, {
      ownerId: request.ownerId,
      eventType: "booking.rescheduled",
      actorType: "user",
      actorId: request.ownerId,
      metadata: { bookingId: id },
    });
    return { booking: result.booking, replayed: result.replayed };
  });

  api.post("/operations/bookings/:id/consents", async (request, reply) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), request.params);
    const body = parse(
      z.object({
        type: z.string().trim().min(1).max(80),
        granted: z.boolean(),
        source: z.string().trim().max(80).optional(),
      }),
      request.body,
    );
    await recordConsent(context.db, request.ownerId, { customerId: id, ...body });
    reply.status(201);
    return { ok: true };
  });

  api.get("/operations/calendar", async (request) => {
    const query = parse(
      z.object({
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).default(new Date().toISOString().slice(0, 10)),
        businessId: z.string().uuid().optional(),
      }),
      request.query ?? {},
    );
    const items = await getCalendar(context.db, request.ownerId, query.date, query.businessId);
    return { date: query.date, items };
  });

  api.get("/operations/hours", async (request) => ({
    hours: await listBusinessHours(context.db, request.ownerId, requestedBusinessId(request)),
  }));

  api.put("/operations/hours", async (request) => {
    const body = parse(hoursSchema, request.body);
    const hours = await saveBusinessHours(context.db, request.ownerId, body);
    await recordAudit(context.db, {
      ownerId: request.ownerId,
      eventType: "hours.updated",
      actorType: "user",
      actorId: request.ownerId,
      metadata: { businessId: body.businessId },
    });
    return { hours };
  });

  }, { prefix: "/api" });

  if (existsSync(clientDir)) {
    await app.register(fastifyStatic, {
      root: clientDir,
      prefix: "/",
      index: ["index.html"],
      maxAge: config.isProduction ? "1h" : 0,
    });
  }







  app.setNotFoundHandler((request: FastifyRequest, reply: FastifyReply) => {
    if (request.url.startsWith("/api/")) {
      return reply.status(404).send({
        error: { code: "not_found", message: "API route not found.", requestId: request.id },
      });
    }
    const indexFile = `${clientDir}/index.html`;
    if (existsSync(indexFile)) {
      return reply.type("text/html; charset=utf-8").sendFile("index.html");
    }
    return reply.status(404).send({
      error: {
        code: "not_found",
        message: "The frontend has not been built. Run the Vite dev server or `pnpm build`.",
        requestId: request.id,
      },
    });
  });


  return { app, context };
}

