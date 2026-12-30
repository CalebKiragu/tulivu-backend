import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../db/client.js";
import { businesses, paidStorefrontPublications, storefronts, workspacePayments } from "../db/schema.js";
import { basicAccess } from "./basic-access.js";
import { recordAudit } from "./audit.js";

export const publicationInput = z.object({ businessId: z.string().uuid(), revision: z.number().int().positive() });

export async function publicationDraftExists(
  db: Pick<Database, "select">, ownerId: string, input: z.infer<typeof publicationInput>,
) {
  const [draft] = await db.select({ id: businesses.id }).from(storefronts)
    .innerJoin(businesses, eq(businesses.id, storefronts.businessId)).where(and(
      eq(businesses.ownerId, ownerId), eq(businesses.id, input.businessId),
      eq(storefronts.revision, input.revision),
    ));
  return Boolean(draft);
}

export async function completePaidPublication(db: Database, reference: string) {
  await db.transaction(async (tx) => {
    const [pending] = await tx.select({
      intent: paidStorefrontPublications, organizationId: workspacePayments.organizationId, ownerId: businesses.ownerId,
    }).from(paidStorefrontPublications)
      .innerJoin(workspacePayments, eq(workspacePayments.reference, paidStorefrontPublications.reference))
      .innerJoin(businesses, eq(businesses.id, paidStorefrontPublications.businessId))
      .where(and(eq(paidStorefrontPublications.reference, reference), eq(paidStorefrontPublications.status, "waiting"),
        eq(workspacePayments.status, "paid")))
      .for("update", { of: paidStorefrontPublications });
    if (!pending || !await basicAccess(tx, pending.organizationId)) return;
    const { intent } = pending;
    const [published] = await tx.update(storefronts).set({
      published: sql`${storefronts.draft}`, publishedAt: new Date(), revision: intent.revision + 1,
    }).where(and(eq(storefronts.businessId, intent.businessId), eq(storefronts.revision, intent.revision))).returning();
    await tx.update(paidStorefrontPublications).set({ status: published ? "published" : "draft_changed" })
      .where(eq(paidStorefrontPublications.reference, reference));
    if (published) await recordAudit(tx, {
      ownerId: pending.ownerId, actorType: "user", actorId: intent.requestedBy, eventType: "storefront.published",
      metadata: { businessId: intent.businessId, revision: published.revision, trigger: "verified_checkout" },
    });
  });
}
