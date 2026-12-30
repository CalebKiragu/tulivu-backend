import { syncWorkspaceSubscription, verifyWorkspacePayment } from "./workspace-billing.js";
import { and, eq, isNotNull, ne, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import type { Database } from "../db/client.js";
import { merchantVerifications, storefrontPayments, storefronts } from "../db/schema.js";
import { storefrontContent } from "../services/storefronts.js";
import { initializeResult, liveSmokeKey, liveSmokeReference, paystackRequest, paystackSecret, verifyPaystackWebhook } from "./paystack.js";

const checkout = z.object({
  email: z.string().email().max(254),
  productIndex: z.number().int().nonnegative().max(29),
  publishedAt: z.string().datetime(),
  reference: z.string().uuid(),
});

const paymentEvent = z.object({ event: z.literal("charge.success"), data: z.object({ reference: z.string().uuid() }) });
const transaction = z.object({ reference: z.string(), status: z.string(), amount: z.number().int(), currency: z.string() });
export const activeSubaccount = z.object({
  active: z.literal(true), is_verified: z.literal(true), currency: z.literal("KES"), subaccount_code: z.string(), account_name: z.string().min(1),
});

export function registerStorefrontCheckout(app: FastifyInstance, db: Database, config: AppConfig) {
  app.post<{ Params: { slug: string } }>("/api/storefronts/:slug/checkout", {
    bodyLimit: 8192, logLevel: "silent", config: { rateLimit: { max: 6, timeWindow: "1 minute" } },
  }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const secret = paystackSecret(config.isProduction && config.frontendUrl === "https://tulivu.app");
    if (!secret || !config.frontendUrl) return reply.code(503).send({ error: "Checkout is unavailable." });
    const parsed = checkout.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Check your email and retry checkout." });
    const { email, productIndex, publishedAt, reference } = parsed.data;
    const { slug } = request.params;

    const order = await db.transaction(async (tx) => {
      const [store] = await tx.select({
        businessId: storefronts.businessId, content: storefronts.published,
        publishedAt: storefronts.publishedAt, subaccount: merchantVerifications.paystackSubaccount,
      }).from(storefronts).innerJoin(merchantVerifications, and(
        eq(merchantVerifications.businessId, storefronts.businessId), eq(merchantVerifications.status, "approved"),
      )).where(and(or(eq(storefronts.slug, slug), eq(storefronts.hostnameSlug, slug)), isNotNull(storefronts.published)))
        .for("share");
      if (!store?.subaccount || store.publishedAt?.toISOString() !== publishedAt) return null;
      const content = storefrontContent.safeParse(store.content);
      const product = content.success ? content.data.blocks[productIndex] : undefined;
      if (product?.type !== "product" || !product.amountMinor) return null;
      const [created] = await tx.insert(storefrontPayments).values({
        reference, businessId: store.businessId, product: product.title, amountMinor: product.amountMinor,
        currency: "KES", subaccount: store.subaccount, status: "initializing",
      }).onConflictDoNothing().returning();
      return created ?? null;
    });
    if (!order) return reply.code(409).send({ error: "Checkout is unavailable or this request was already submitted." });

    try {
      const data = initializeResult.parse(await paystackRequest(secret, "transaction/initialize", {
        email, amount: order.amountMinor, currency: order.currency, subaccount: order.subaccount,
        reference: order.reference, callback_url: new URL("/payment/return", config.frontendUrl).href,
      }));
      if (data.reference !== order.reference) throw new Error("Mismatched reference");
      await db.update(storefrontPayments).set({ status: "pending" }).where(and(
        eq(storefrontPayments.reference, reference), eq(storefrontPayments.status, "initializing"),
      ));
      return { checkoutUrl: data.authorization_url };
    } catch {
      await db.update(storefrontPayments).set({ status: "initialization_unknown" }).where(and(
        eq(storefrontPayments.reference, reference), eq(storefrontPayments.status, "initializing"),
      ));
      return reply.code(502).send({ error: "Paystack could not start checkout." });
    }
  });

  app.get<{ Params: { reference: string } }>("/api/payments/:reference", { logLevel: "silent" }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const reference = z.string().uuid().safeParse(request.params.reference);
    if (!reference.success) return reply.code(404).send({ error: "Payment not found." });
    const [payment] = await db.select({ status: storefrontPayments.status }).from(storefrontPayments)
      .where(eq(storefrontPayments.reference, reference.data));
    if (!payment) return reply.code(404).send({ error: "Payment not found." });
    return payment;
  });

  void app.register(async (scope) => {
    scope.removeContentTypeParser("application/json");
    scope.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
    scope.post("/api/payments/paystack/webhook", { logLevel: "silent", bodyLimit: 256_000 }, async (request, reply) => {
      const production = config.isProduction && config.frontendUrl === "https://tulivu.app";
      const bytes = request.body;
      if (!Buffer.isBuffer(bytes)) return reply.code(401).send();
      let payload: unknown;
      try { payload = JSON.parse(bytes.toString("utf8")); } catch { return reply.code(400).send(); }
      const event = paymentEvent.safeParse(payload);
      const secret = event.success && event.data.data.reference === liveSmokeReference
        ? liveSmokeKey(production) : paystackSecret(production);
      if (!secret) return reply.code(503).send();
      if (!verifyPaystackWebhook(secret, bytes, request.headers["paystack-signature"], request.headers["x-paystack-signature"])) {
        return reply.code(401).send();
      }
      if (!event.success) return reply.code(await syncWorkspaceSubscription(db, secret, payload)).send();
      const { reference } = event.data.data;
      const [payment] = await db.select().from(storefrontPayments).where(eq(storefrontPayments.reference, reference));
      if (!payment) return reply.code(await verifyWorkspacePayment(db, secret, reference)).send();
      if (payment.status === "paid") return reply.code(200).send();
      try {
        const verified = transaction.parse(await paystackRequest(secret, `transaction/verify/${reference}`));
        if (verified.status !== "success" || verified.reference !== reference ||
            verified.amount !== payment.amountMinor || verified.currency !== payment.currency) {
          return reply.code(400).send();
        }
        await db.update(storefrontPayments).set({ status: "paid", paidAt: new Date() })
          .where(and(eq(storefrontPayments.reference, reference), ne(storefrontPayments.status, "paid")));
        return reply.code(200).send();
      } catch { return reply.code(503).send(); }
    });
  });
}
