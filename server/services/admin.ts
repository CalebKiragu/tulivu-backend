import { and, count, desc, eq, exists, gte, sql } from "drizzle-orm";
import type { Database } from "../db/client.js";
import {
  auditEvents, campaigns, metaConnections, notificationDeliveries, organizationMembers, organizations, users, workflowRuns,
} from "../db/schema.js";

export async function readAdminDashboard(db: Database) {
  const since = new Date(Date.now() - 86_400_000);
  const membership = exists(db.select({ id: organizationMembers.id }).from(organizationMembers)
    .where(eq(organizationMembers.userId, users.id)));
  const [signups, workspaces, campaignCounts, workflowCounts, failures, connected, deliveries, recentUsers, recentCampaigns, recentRuns, activity] = await Promise.all([
    db.select({ total: count(), today: sql<number>`count(*) filter (where ${gte(users.createdAt, since)})`.mapWith(Number) }).from(users).where(membership),
    db.select({ total: count() }).from(organizations),
    db.select({ status: campaigns.status, total: count() }).from(campaigns).groupBy(campaigns.status),
    db.select({ status: workflowRuns.status, total: count() }).from(workflowRuns).groupBy(workflowRuns.status),
    db.select({ total: count() }).from(workflowRuns).where(and(eq(workflowRuns.status, "failed"), gte(workflowRuns.completedAt, since))),
    db.select({ total: count() }).from(metaConnections).where(sql`${metaConnections.accountId} IS NOT NULL
      AND NOT ${metaConnections.reconnectRequired} AND (${metaConnections.expiresAt} IS NULL OR ${metaConnections.expiresAt} > now())
      AND (${metaConnections.dataAccessExpiresAt} IS NULL OR ${metaConnections.dataAccessExpiresAt} > now())`),
    db.select({ status: notificationDeliveries.status, total: count() }).from(notificationDeliveries)
      .where(gte(notificationDeliveries.createdAt, since)).groupBy(notificationDeliveries.status),
    db.select({ id: users.id, email: users.email, displayName: users.displayName, createdAt: users.createdAt })
      .from(users).where(membership).orderBy(desc(users.createdAt)).limit(12),
    db.select({ id: campaigns.id, name: campaigns.name, status: campaigns.status, updatedAt: campaigns.updatedAt })
      .from(campaigns).orderBy(desc(campaigns.updatedAt)).limit(12),
    db.select({ id: workflowRuns.id, campaign: campaigns.name, status: workflowRuns.status, stage: workflowRuns.currentStage, startedAt: workflowRuns.startedAt })
      .from(workflowRuns).innerJoin(campaigns, eq(campaigns.id, workflowRuns.campaignId))
      .orderBy(sql`case when ${workflowRuns.status} = 'running' then 0 else 1 end`, desc(workflowRuns.startedAt)).limit(12),
    db.select({ id: auditEvents.id, type: auditEvents.eventType, actor: auditEvents.actorType, createdAt: auditEvents.createdAt })
      .from(auditEvents).orderBy(desc(auditEvents.createdAt)).limit(20),
  ]);
  return {
    asOf: new Date(), users: signups[0]?.total ?? 0, signups24h: signups[0]?.today ?? 0, workspaces: workspaces[0]?.total ?? 0,
    metaAccounts: connected[0]?.total ?? 0, failures24h: failures[0]?.total ?? 0,
    campaignCounts, workflowCounts, deliveries, recentUsers, recentCampaigns, recentRuns, activity,
  };
}
