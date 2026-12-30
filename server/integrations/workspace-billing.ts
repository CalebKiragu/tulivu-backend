import { completePaidPublication, publicationDraftExists, publicationInput } from "../services/paid-storefront-publication.js";
import { basicAccess } from "../services/basic-access.js";
import { randomUUID } from "node:crypto";
import { and, desc, eq, gt, ne } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import type { Database } from "../db/client.js";
import { workspacePayments, workspaceSubscriptions, paidStorefrontPublications } from "../db/schema.js";
import { initializeResult, liveSmokeKey, liveSmokeReference, paystackRequest, paystackSecret } from "./paystack.js";

import { localBillingPrice } from "./billing-fx.js";

const quoteLifetime = 60_000;
const countryInput = z.string().regex(/^[A-Z]{2}$/).optional();
const chargeAmount = () => z.coerce.number().int().min(200).max(100_000_000).safeParse(process.env.BILLING_USD_MINOR || "1000").data;

const planCode = () => z.string().regex(/^PLN_[a-z0-9]+$/i).safeParse(process.env.PAYSTACK_MONTHLY_PLAN_CODE).data;
const subscriptionCode = z.string().regex(/^SUB_[a-z0-9]+$/i);
const monthlyPlan = z.object({
  plan_code: z.string(), amount: z.number().int(), currency: z.literal("USD"), interval: z.literal("monthly"),
});
const recurringReference = z.string().regex(/^[a-z0-9.=-]{1,100}$/i);

const transaction = z.object({ reference: z.string(), status: z.string(), amount: z.number().int(), currency: z.string() });

function billingAccess(request: FastifyRequest) {
  const auth = request.authContext;
  return auth && (auth.role === "owner" || auth.role === "admin") ? auth : null;
}

export function registerWorkspaceBilling(app: FastifyInstance, db: Database, config: AppConfig) {
  const secretKey = () => paystackSecret(config.isProduction && config.frontendUrl === "https://tulivu.app");
  const canWrite = (request: FastifyRequest) => [config.frontendUrl, ...config.corsOrigins].includes(request.headers.origin ?? "");

  const callback = (frontendUrl: string, reference: string, publication?: z.infer<typeof publicationInput>) =>
    new URL(publication ? `/app/businesses/${publication.businessId}/storefront?billing=return&publication=${reference}` : "/app/settings?billing=return", frontendUrl).href;

  app.get("/billing/storefront-publication/:reference", async (request, reply) => {
    const auth = billingAccess(request);
    if (!auth) return reply.code(403).send();
    const reference = z.string().uuid().safeParse((request.params as { reference: string }).reference);
    if (!reference.success) return reply.code(404).send();
    const [result] = await db.select({
      businessId: paidStorefrontPublications.businessId, status: paidStorefrontPublications.status,
      paymentStatus: workspacePayments.status,
    }).from(paidStorefrontPublications).innerJoin(workspacePayments, eq(workspacePayments.reference, paidStorefrontPublications.reference))
      .where(and(eq(workspacePayments.reference, reference.data), eq(workspacePayments.organizationId, auth.organizationId)));
    if (!result) return reply.code(404).send();
    return reply.header("Cache-Control", "no-store").send(result);
  });

  const smokeEnabled = (email: string, userId: string) =>
    config.isProduction && config.frontendUrl === "https://tulivu.app" &&
    config.platformAdminIds.includes(userId) &&
    email.toLowerCase() === process.env.PAYSTACK_SMOKE_EMAIL?.toLowerCase() &&
    Date.parse(process.env.PAYSTACK_SMOKE_UNTIL ?? "") > Date.now();

  app.post("/billing/live-smoke", { logLevel: "silent", config: { rateLimit: { max: 3, timeWindow: "1 minute" } } }, async (request, reply) => {
    const auth = billingAccess(request);
    if (!auth || !canWrite(request) || !smokeEnabled(auth.user.email, auth.userId)) return reply.code(404).send();
    const secret = liveSmokeKey(true);
    if (!secret) return reply.code(503).send({ error: { message: "Live Paystack is unavailable." } });
    const parsed = z.object({ publication: publicationInput.optional() }).safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: { message: "Save the storefront draft before starting checkout." } });
    const { publication } = parsed.data;
    if (publication && !await publicationDraftExists(db, auth.ownerId, publication)) {
      return reply.code(409).send({ error: { message: "The draft changed. Reload it before starting checkout." } });
    }
    const reference = liveSmokeReference;
    const payment = await db.transaction(async (tx) => {
      const [created] = await tx.insert(workspacePayments).values({
        reference, organizationId: auth.organizationId, amountMinor: 300, currency: "KES", status: "initializing",
      }).onConflictDoNothing().returning();
      if (created && publication) await tx.insert(paidStorefrontPublications).values({
        reference, ...publication, requestedBy: auth.userId,
      });
      return created;
    });
    if (!payment) return reply.code(409).send({ error: { message: "The one-time live checkout has already been initialized." } });
    try {
      const data = initializeResult.parse(await paystackRequest(secret, "transaction/initialize", {
        reference, email: auth.user.email, amount: 300, currency: "KES",
        callback_url: callback(config.frontendUrl!, reference, publication),
      }));
      if (data.reference !== reference) throw new Error("Mismatched reference");
      await db.update(workspacePayments).set({ status: "pending" }).where(and(eq(workspacePayments.reference, reference), eq(workspacePayments.status, "initializing")));
      return reply.header("Cache-Control", "no-store").send({ checkoutUrl: data.authorization_url, reference });
    } catch {
      await db.update(workspacePayments).set({ status: "initialization_unknown" })
        .where(and(eq(workspacePayments.reference, reference), eq(workspacePayments.status, "initializing")));
      return reply.code(502).send({ error: { message: "Paystack did not confirm checkout initialization." } });
    }
  });

  app.get("/billing", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const auth = billingAccess(request);
    if (!auth) return reply.code(403).send({ error: { message: "Workspace owner or admin access is required." } });
    const country = countryInput.safeParse((request.query as { country?: unknown }).country).data ?? auth.user.countryCode;
    const amountMinor = chargeAmount();
    const offer = country && amountMinor ? await localBillingPrice(country, amountMinor) : null;
    const payments = await db.select({
      reference: workspacePayments.reference, amountMinor: workspacePayments.amountMinor,
      currency: workspacePayments.currency, status: workspacePayments.status, paidAt: workspacePayments.paidAt,
    }).from(workspacePayments).where(and(eq(workspacePayments.organizationId, auth.organizationId), ne(workspacePayments.status, "quoted")))
      .orderBy(desc(workspacePayments.createdAt)).limit(10);
    const [subscription] = await db.select({
      amountMinor: workspaceSubscriptions.amountMinor,
      status: workspaceSubscriptions.status,
      providerCode: workspaceSubscriptions.subscriptionCode,
    }).from(workspaceSubscriptions).where(eq(workspaceSubscriptions.organizationId, auth.organizationId));
    const access = await basicAccess(db, auth.organizationId);
    return {
      testBasicExpiresAt: access?.kind === "test" ? access.expiresAt.toISOString() : null,
      liveSmokeAvailable: smokeEnabled(auth.user.email, auth.userId) && !payments.some((payment) => payment.reference === liveSmokeReference),
      offer, checkoutAvailable: Boolean(offer && secretKey() && config.frontendUrl && planCode() && !subscription), payments,
      subscription: subscription ? { amountMinor: subscription.amountMinor, status: subscription.status, canManage: Boolean(subscription.providerCode) } : null,
    };
  });

  app.post("/billing/quote", { logLevel: "silent", config: { rateLimit: { max: 8, timeWindow: "1 minute" } } }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const auth = billingAccess(request);
    if (!auth || !canWrite(request)) return reply.code(403).send({ error: { message: "Open workspace billing to get a quote." } });
    const input = z.object({ country: countryInput }).safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: { message: "Select a valid billing country." } });
    const country = input.data.country ?? auth.user.countryCode;
    const amountMinor = chargeAmount();
    const quote = country && amountMinor && secretKey() && config.frontendUrl && planCode()
      ? await localBillingPrice(country, amountMinor, true) : null;
    if (!quote || !amountMinor) return reply.code(503).send({ error: { message: "A current checkout quote is unavailable." } });
    const reference = randomUUID();
    const expiresAt = new Date(Date.now() + quoteLifetime);
    await db.insert(workspacePayments).values({
      reference, organizationId: auth.organizationId, amountMinor, currency: "USD",
      status: "quoted", quote, quoteExpiresAt: expiresAt,
    });
    return { ...quote, reference, expiresAt: expiresAt.toISOString(), amountMinor, chargeCurrency: "USD" };
  });

  app.post("/billing/checkout", { logLevel: "silent", config: { rateLimit: { max: 8, timeWindow: "1 minute" } } }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const auth = billingAccess(request);
    if (!auth || !canWrite(request)) return reply.code(403).send({ error: { message: "Open workspace billing to start checkout." } });
    const parsed = z.object({ reference: z.string().uuid(), publication: publicationInput.optional() }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { message: "Get a checkout quote first." } });
    const { reference, publication } = parsed.data;
    const secret = secretKey();
    const frontendUrl = config.frontendUrl;
    const plan = planCode();
    if (!secret || !frontendUrl || !plan) return reply.code(503).send({ error: { message: "Monthly checkout is unavailable." } });
    if (publication && !await publicationDraftExists(db, auth.ownerId, publication)) {
      return reply.code(409).send({ error: { message: "The draft changed. Reload it before starting checkout." } });
    }
    try {
      const verified = monthlyPlan.parse(await paystackRequest(secret, `plan/${plan}`));
      if (verified.plan_code !== plan || verified.amount !== chargeAmount()) throw new Error("Plan does not match configured offer");
    } catch {
      return reply.code(503).send({ error: { message: "The Paystack monthly USD plan is unavailable." } });
    }
    const offer = await db.transaction(async (tx) => {
      const [payment] = await tx.select().from(workspacePayments).where(and(
        eq(workspacePayments.reference, reference), eq(workspacePayments.organizationId, auth.organizationId),
        eq(workspacePayments.status, "quoted"), gt(workspacePayments.quoteExpiresAt, new Date(Date.now())),
      )).for("update");
      if (!payment || payment.amountMinor !== chargeAmount()) return null;
      const [enrollment] = await tx.insert(workspaceSubscriptions).values({
        organizationId: auth.organizationId, checkoutReference: reference, planCode: plan,
        email: auth.user.email.toLowerCase(), amountMinor: payment.amountMinor,
      }).onConflictDoNothing().returning();
      if (!enrollment) return null;
      if (publication) await tx.insert(paidStorefrontPublications).values({
        reference, ...publication, requestedBy: auth.userId,
      });
      await tx.update(workspacePayments).set({ status: "initializing" }).where(eq(workspacePayments.reference, reference));
      return payment;
    });
    if (!offer) return reply.code(409).send({ error: { message: "The quote is unavailable or a subscription is already on file." } });
    let status = "pending";
    let checkoutUrl: string | undefined;
    try {
      const data = initializeResult.parse(await paystackRequest(secret, "transaction/initialize", {
        email: auth.user.email, amount: offer.amountMinor, currency: offer.currency, reference, plan, channels: ["card"],
        callback_url: callback(frontendUrl, reference, publication),
      }));
      if (data.reference !== reference) throw new Error("Mismatched reference");
      checkoutUrl = data.authorization_url;
    } catch {
      status = "initialization_unknown";
    }
    await db.update(workspacePayments).set({ status }).where(and(
      eq(workspacePayments.reference, reference), eq(workspacePayments.status, "initializing"),
    ));
    if (!checkoutUrl) return reply.code(502).send({ error: { message: "Paystack could not start checkout." } });
    return { checkoutUrl, reference };
  });

  app.post("/billing/manage", { logLevel: "silent" }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const auth = billingAccess(request);
    if (!auth || !canWrite(request)) return reply.code(403).send();
    const secret = secretKey();
    const [row] = await db.select({ code: workspaceSubscriptions.subscriptionCode }).from(workspaceSubscriptions)
      .where(eq(workspaceSubscriptions.organizationId, auth.organizationId));
    if (!secret || !row?.code) return reply.code(409).send({ error: { message: "No Paystack subscription is linked yet." } });
    try {
      const { link } = z.object({ link: z.string().url() }).parse(await paystackRequest(secret, `subscription/${row.code}/manage/link`));
      const url = new URL(link);
      if (url.origin !== "https://paystack.com" || !url.pathname.startsWith("/manage/subscriptions/") || url.username || url.password) throw new Error("Invalid management link");
      return { url: link };
    } catch {
      return reply.code(502).send({ error: { message: "Paystack could not open subscription management." } });
    }
  });

}

export async function verifyWorkspacePayment(db: Database, secret: string, reference: string) {
  const [payment] = await db.select().from(workspacePayments).where(eq(workspacePayments.reference, reference));
  if (!payment || payment.status === "quoted") return 200;
  try {
    if (payment.status === "paid") {
      await completePaidPublication(db, reference);
      return 200;
    }
    const confirmed = transaction.parse(await paystackRequest(secret, `transaction/verify/${reference}`));
    if (confirmed.status !== "success" || confirmed.reference !== reference ||
        confirmed.amount !== payment.amountMinor || confirmed.currency !== payment.currency) return 400;
    await db.update(workspacePayments).set({ status: "paid", paidAt: new Date() }).where(and(
      eq(workspacePayments.reference, reference), ne(workspacePayments.status, "paid"),
    ));
    await completePaidPublication(db, reference);
    return 200;
  } catch { return 503; }
}

const lifecycleEvent = z.object({
  event: z.enum(["subscription.create", "subscription.not_renew", "subscription.disable", "invoice.update", "invoice.payment_failed"]),
  data: z.object({
    subscription_code: subscriptionCode.optional(),
    subscription: z.object({ subscription_code: subscriptionCode }).optional(),
    transaction: z.object({ reference: recurringReference }).nullish(),
    paid: z.boolean().optional(),
    period_start: z.coerce.date().optional(),
  }),
});
const providerSubscription = z.object({
  subscription_code: subscriptionCode, customer: z.object({ email: z.string().email() }),
  plan: monthlyPlan, status: z.string(), amount: z.number().int(),
  updatedAt: z.coerce.date(),
});

export async function syncWorkspaceSubscription(db: Database, secret: string, payload: unknown) {
  const event = lifecycleEvent.safeParse(payload);
  if (!event.success) return 200;
  const { event: type, data } = event.data;
  const code = data.subscription_code ?? data.subscription?.subscription_code;
  if (!code) return 200;
  try {
    const remote = providerSubscription.parse(await paystackRequest(secret, `subscription/${code}`));
    if (remote.subscription_code !== code) return 400;
    const [row] = await db.select().from(workspaceSubscriptions)
      .where(eq(workspaceSubscriptions.email, remote.customer.email.toLowerCase()));
    if (!row || row.planCode !== remote.plan.plan_code) return 200;
    if (row.amountMinor !== remote.amount || row.amountMinor !== remote.plan.amount ||
        (row.subscriptionCode && row.subscriptionCode !== code)) return 400;

    const reference = type === "invoice.update" && data.paid ? data.transaction?.reference : undefined;
    if (reference) {
      const charge = transaction.extend({ customer: z.object({ email: z.string().email() }) })
        .parse(await paystackRequest(secret, `transaction/verify/${reference}`));
      if (charge.status !== "success" || charge.reference !== reference || charge.currency !== "USD" ||
          charge.amount !== row.amountMinor || charge.customer.email.toLowerCase() !== row.email) return 400;
      await db.insert(workspacePayments).values({
        reference, organizationId: row.organizationId, amountMinor: row.amountMinor,
        currency: "USD", status: "paid", paidAt: new Date(),
      }).onConflictDoNothing();
    }
    const failed = type === "invoice.payment_failed" && remote.status === "active";
    const statusAt = failed && data.period_start && data.period_start > remote.updatedAt ? data.period_start : remote.updatedAt;
    const status = failed ? "payment_failed" : remote.status;
    if (!row.subscriptionCode || statusAt >= row.statusAt) await db.update(workspaceSubscriptions).set({ subscriptionCode: code, status, statusAt })
      .where(and(eq(workspaceSubscriptions.organizationId, row.organizationId), eq(workspaceSubscriptions.statusAt, row.statusAt)));
    await completePaidPublication(db, row.checkoutReference);
    return 200;
  } catch { return 503; }
}
