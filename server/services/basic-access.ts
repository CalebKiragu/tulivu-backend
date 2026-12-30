import { and, eq } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { workspacePayments, workspaceSubscriptions } from "../db/schema.js";
import { liveSmokeReference } from "../integrations/paystack.js";

export async function basicAccess(db: Pick<Database, "select">, organizationId: string, lock = false) {
  const lookup = db.select().from(workspaceSubscriptions)
    .where(eq(workspaceSubscriptions.organizationId, organizationId));
  const [subscription] = await (lock ? lookup.for("update") : lookup);
  if (subscription?.subscriptionCode && subscription.status === "active") {
    return { kind: "recurring", subscription } as const;
  }
  const [payment] = await db.select({ paidAt: workspacePayments.paidAt }).from(workspacePayments).where(and(
    eq(workspacePayments.organizationId, organizationId),
    eq(workspacePayments.reference, liveSmokeReference),
    eq(workspacePayments.status, "paid"),
    eq(workspacePayments.amountMinor, 300),
    eq(workspacePayments.currency, "KES"),
  ));
  if (payment?.paidAt) {
    const expiresAt = new Date(payment.paidAt.getTime() + 30 * 86_400_000);
    if (expiresAt.getTime() > Date.now()) return { kind: "test", expiresAt } as const;
  }
  return null;
}
