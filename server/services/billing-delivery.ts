import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../db/client.js";
import { externalOperations, organizations, workspaceSubscriptions } from "../db/schema.js";
import type { createGoogleAdsService } from "../integrations/google-ads.js";
import { basicAccess } from "./basic-access.js";
import type { createMetaConnectionService } from "../integrations/meta-connection.js";

const providerId = z.string().regex(/^\d{5,32}$/);
const googleResources = z.object({
  campaign: z.string().regex(/^customers\/\d{10}\/campaigns\/\d+$/),
});

export async function pauseDelinquentCampaigns(
  db: Database,
  google: ReturnType<typeof createGoogleAdsService>,
  meta: ReturnType<typeof createMetaConnectionService> | null,
) {
  const operations = await db.select({ operation: externalOperations, organizationId: organizations.id })
    .from(externalOperations)
    .innerJoin(organizations, eq(organizations.ownerId, externalOperations.ownerId))
    .innerJoin(workspaceSubscriptions, eq(workspaceSubscriptions.organizationId, organizations.id))
    .where(and(
      inArray(externalOperations.operationType, ["create_paused_sales", "create_paused_search"]),
      sql`(SELECT count(*) FROM organizations AS owned WHERE owned.owner_id = ${externalOperations.ownerId}) = 1`,
      sql`(
        (${externalOperations.responseSummaryJson}->>'billingPausePending' = 'true'
          AND ${externalOperations.updatedAt} < now() - interval '2 minutes')
        OR (${externalOperations.status} != 'delivery_updating'
          AND ${workspaceSubscriptions.status} IN ('payment_failed', 'non-renewing', 'cancelled', 'canceled', 'disabled', 'attention', 'completed')
          AND (coalesce(${externalOperations.responseSummaryJson}->>'delivery', ${externalOperations.responseSummaryJson}->>'status') IN ('ACTIVE', 'UNKNOWN'))
          AND coalesce(${externalOperations.responseSummaryJson}->>'billingPausePending', 'false') = 'false')
      )`,
    )).orderBy(externalOperations.updatedAt).limit(20);

  let failed = 0;
  for (const { operation, organizationId } of operations) {
    if (operation.responseSummaryJson.billingPausePending !== true && await basicAccess(db, organizationId)) continue;
    const provider = operation.provider;
    if ((provider === "meta" && !meta) || (provider === "google" && !google)) continue;
    const [claimed] = await db.update(externalOperations).set({
      status: "delivery_updating", updatedAt: new Date(),
      responseSummaryJson: { ...operation.responseSummaryJson, billingPausePending: true },
    }).where(and(eq(externalOperations.id, operation.id), eq(externalOperations.status, operation.status),
      eq(externalOperations.updatedAt, operation.updatedAt))).returning({ updatedAt: externalOperations.updatedAt });
    if (!claimed) continue;
    let delivery = "UNKNOWN";
    try {
      if (provider === "meta" && meta) {
        const summary = z.object({
          accountId: z.string().regex(/^act_\d+$/),
          resources: z.object({ campaigns: providerId }),
        }).parse(operation.responseSummaryJson);
        await meta.pausePilotCampaign(organizationId, summary.accountId, summary.resources.campaigns);
      } else if (provider === "google" && google) {
        const { campaign } = googleResources.parse(operation.responseSummaryJson);
        await google.changeDelivery(organizationId, {
          campaign, ads: [], active: false, totalBudgetMicros: 0, endDate: "",
          beforeMutation: async () => {},
        });
      } else throw new Error("Unsupported campaign provider");
      delivery = "PAUSED";
    } catch {
      failed += 1;
    }
    await db.update(externalOperations).set({
      status: delivery === "PAUSED" ? "succeeded" : "requires_reconciliation",
      responseSummaryJson: {
        ...operation.responseSummaryJson,
        [provider === "meta" ? "delivery" : "status"]: delivery,
        billingPausePending: delivery !== "PAUSED",
      },
      updatedAt: new Date(),
    }).where(and(eq(externalOperations.id, operation.id), eq(externalOperations.updatedAt, claimed.updatedAt)));
  }
  return failed;
}
