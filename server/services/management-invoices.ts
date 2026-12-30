import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import type { Database } from "../db/client.js";
import { managementInvoices, organizations, workspacePayments } from "../db/schema.js";
import { initializeResult, paystackRequest, paystackSecret } from "../integrations/paystack.js";
import { calculateAdManagementFee, managementPricingVersion } from "./management-pricing.js";

const source = z.object({
  provider: z.string().trim().min(1).max(64).toLowerCase(),
  account: z.string().trim().min(1).max(120),
  usdCents: z.number().int().nonnegative().safe(),
  evidence: z.string().trim().min(1).max(500),
  originalCurrency: z.string().regex(/^[A-Z]{3}$/),
  originalAmount: z.string().regex(/^\d{1,20}(\.\d{1,8})?$/),
  fxRateAsOf: z.string().datetime().optional(),
  fxUsdPerUnit: z.string().regex(/^\d{1,12}(\.\d{1,12})?$/).optional(),
}).refine((row) => row.originalCurrency === "USD" || Boolean(row.fxRateAsOf && row.fxUsdPerUnit), {
  message: "Record the exchange rate and timestamp for non-USD spend.",
});
const reconciliation = z.object({
  organizationId: z.string().min(1).max(120),
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  sources: z.array(source).max(500),
  complete: z.literal(true),
});

export function registerManagementInvoices(app: FastifyInstance, db: Database, config: AppConfig) {
  const allowedOrigin = (origin: string | undefined) => origin && [config.frontendUrl, ...config.corsOrigins].includes(origin);
  const billingRole = (role?: string) => role === "owner" || role === "admin";
  app.post("/admin/billing/management-invoices", async (request, reply) => {
    const auth = request.authContext;
    if (!auth || !config.platformAdminIds.includes(auth.userId) || !allowedOrigin(request.headers.origin)) {
      return reply.code(403).send({ error: { message: "Platform billing administrator access is required." } });
    }
    const parsed = reconciliation.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { message: "Provide a completed spend reconciliation for the workspace." } });
    const { organizationId, month, sources } = parsed.data;
    if (month >= new Date().toISOString().slice(0, 7)) return reply.code(400).send({ error: { message: "Only closed UTC billing months can be finalized." } });
    const accounts = new Set(sources.map((item) => JSON.stringify([item.provider, item.account])));
    const total = sources.reduce((sum, item) => sum + BigInt(item.usdCents), 0n);
    if (accounts.size !== sources.length || total > BigInt(Number.MAX_SAFE_INTEGER)) {
      return reply.code(400).send({ error: { message: "Use one spend total per provider account and a valid monthly total." } });
    }
    const [workspace] = await db.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, organizationId));
    if (!workspace) return reply.code(404).send({ error: { message: "Workspace not found." } });
    const spendCents = Number(total);
    const [invoice] = await db.insert(managementInvoices).values({
      reference: randomUUID(), organizationId, month, spendCents, feeCents: calculateAdManagementFee(spendCents),
      pricingVersion: managementPricingVersion, sources, finalizedBy: auth.userId,
    }).onConflictDoNothing().returning();
    if (!invoice) return reply.code(409).send({ error: { message: "A finalized invoice already exists for this workspace and month." } });
    return reply.header("Cache-Control", "no-store").code(201).send(invoice);
  });

  app.get("/billing/management-invoices", async (request, reply) => {
    const auth = request.authContext;
    if (!auth || !billingRole(auth.role)) return reply.code(403).send();
    const invoices = await db.select({
      reference: managementInvoices.reference, month: managementInvoices.month, spendCents: managementInvoices.spendCents,
      feeCents: managementInvoices.feeCents, status: workspacePayments.status,
    }).from(managementInvoices).leftJoin(workspacePayments, eq(workspacePayments.reference, managementInvoices.reference))
      .where(eq(managementInvoices.organizationId, auth.organizationId)).orderBy(desc(managementInvoices.month)).limit(24);
    const checkoutAvailable = Boolean(config.frontendUrl && paystackSecret(config.isProduction && config.frontendUrl === "https://tulivu.app"));
    return reply.header("Cache-Control", "no-store").send({ invoices, checkoutAvailable });
  });

  app.post("/billing/management-invoices/:reference/checkout", {
    logLevel: "silent", config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
  }, async (request, reply) => {
    const auth = request.authContext;
    if (!auth || !billingRole(auth.role) || !allowedOrigin(request.headers.origin)) return reply.code(403).send();
    const reference = z.string().uuid().safeParse((request.params as { reference: unknown }).reference);
    if (!reference.success) return reply.code(404).send();
    const [invoice] = await db.select().from(managementInvoices).where(and(
      eq(managementInvoices.reference, reference.data), eq(managementInvoices.organizationId, auth.organizationId),
    ));
    if (!invoice) return reply.code(404).send();
    const origin = config.frontendUrl;
    const secret = paystackSecret(config.isProduction && origin === "https://tulivu.app");
    if (!secret || !origin || invoice.feeCents > 2_147_483_647) {
      return reply.code(503).send({ error: { message: "Online collection is unavailable for this invoice. Contact Tulivu support." } });
    }
    const [payment] = await db.insert(workspacePayments).values({
      reference: invoice.reference, organizationId: invoice.organizationId, amountMinor: invoice.feeCents,
      currency: "USD", status: "initializing",
    }).onConflictDoNothing().returning();
    if (!payment) return reply.code(409).send({ error: { message: "Checkout has already been started for this invoice." } });
    let checkoutUrl: string | undefined;
    try {
      const data = initializeResult.parse(await paystackRequest(secret, "transaction/initialize", {
        reference: payment.reference, email: auth.user.email, amount: payment.amountMinor, currency: "USD",
        callback_url: new URL("/app/settings?billing=return", origin).href,
      }));
      if (data.reference === payment.reference) checkoutUrl = data.authorization_url;
    } catch { /* Keep the reference for reconciliation if the result is uncertain. */ }
    await db.update(workspacePayments).set({ status: checkoutUrl ? "pending" : "initialization_unknown" })
      .where(and(eq(workspacePayments.reference, payment.reference), eq(workspacePayments.status, "initializing")));
    if (!checkoutUrl) return reply.code(502).send({ error: { message: "Paystack checkout could not be confirmed." } });
    return reply.header("Cache-Control", "no-store").send({ checkoutUrl });
  });
}
