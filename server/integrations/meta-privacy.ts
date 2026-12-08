import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, lte } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { MetaConfig } from "../config.js";
import type { Database } from "../db/client.js";
import { metaConnections, metaDeletionReceipts } from "../db/schema.js";

const payloadSchema = z.object({
  algorithm: z.literal("HMAC-SHA256"),
  user_id: z.string().regex(/^\d{1,32}$/),
  issued_at: z.number().int().positive(),
});

export function metaSubjectKey(config: MetaConfig, subject: string) {
  return createHmac("sha256", config.encryptionKey).update(`meta-subject:${config.appId}:${subject}`).digest("hex");
}

function verifySignedRequest(secret: string, input: unknown) {
  if (typeof input !== "string" || !/^[\w-]{43}\.[\w-]+$/.test(input) || input.length > 8192) return null;
  const [signature, payload] = input.split(".") as [string, string];
  const actual = Buffer.from(signature, "base64url");
  const expected = createHmac("sha256", secret).update(payload).digest();
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const data = payloadSchema.parse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
    return data.issued_at <= Math.floor(Date.now() / 1000) + 300 ? data : null;
  } catch {
    return null;
  }
}

export function registerMetaPrivacyRoutes(app: FastifyInstance, db: Database, config: MetaConfig) {
  // This scope accepts Meta form posts without changing parsers or auth on merchant routes.
  void app.register(async (routes) => {
    routes.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, body, done) => {
      const params = new URLSearchParams(String(body));
      const values = params.getAll("signed_request");
      done(null, { signed_request: values.length === 1 ? values[0] : undefined });
    });
    for (const action of ["deauthorize", "data-deletion"] as const) {
      routes.post(`/api/platforms/meta/${action}`, { bodyLimit: 12_288, logLevel: "silent" }, async (request, reply) => {
        reply.header("Cache-Control", "no-store");
        const signed = verifySignedRequest(config.appSecret, (request.body as { signed_request?: unknown } | null)?.signed_request);
        if (!signed) return reply.code(400).send({ error: "Invalid Meta signed request." });

        const subject = metaSubjectKey(config, signed.user_id);
        const issuedAt = new Date(signed.issued_at * 1000 + 999);
        const match = and(eq(metaConnections.subjectKey, subject), lte(metaConnections.connectedAt, issuedAt));
        if (action === "deauthorize") {
          await db.delete(metaConnections).where(match);
          return { ok: true };
        }

        const code = createHmac("sha256", config.encryptionKey)
          .update(`meta-deletion:${subject}:${signed.issued_at}`).digest("hex");
        await db.transaction(async (tx) => {
          const [receipt] = await tx.insert(metaDeletionReceipts)
            .values({ code, status: "review_required" }).onConflictDoNothing().returning();
          if (!receipt) return;
          const removed = await tx.delete(metaConnections).where(match).returning({ id: metaConnections.organizationId });
          if (removed.length) {
            await tx.update(metaDeletionReceipts).set({ status: "connection_removed" }).where(eq(metaDeletionReceipts.code, code));
          }
        });
        const url = new URL(`/api/platforms/meta/data-deletion/status/${code}`, config.callbackUrl);
        return { url: url.href, confirmation_code: code };
      });
    }

    routes.get<{ Params: { code: string } }>("/api/platforms/meta/data-deletion/status/:code", { logLevel: "silent" }, async (request, reply) => {
      reply.header("Cache-Control", "no-store").header("X-Robots-Tag", "noindex").header("Referrer-Policy", "no-referrer");
      if (!/^[a-f0-9]{64}$/.test(request.params.code)) return reply.code(404).send({ error: "Request not found." });
      const [receipt] = await db.select({ status: metaDeletionReceipts.status }).from(metaDeletionReceipts)
        .where(eq(metaDeletionReceipts.code, request.params.code));
      if (!receipt) return reply.code(404).send({ error: "Request not found." });

      const message = receipt.status === "connection_removed"
        ? "Tulivu removed the matched Meta connection credentials. Contact hello@tulivu.app with your confirmation code for help with any remaining Meta data."
        : "Tulivu received the request. We could not match it automatically. Contact hello@tulivu.app with your confirmation code so support can verify and process it.";
      return reply.type("text/plain; charset=utf-8").send(`Meta data deletion request\n\n${message}\n\nConfirmation code: ${request.params.code}\n`);
    });
  });
}
