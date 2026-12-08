import { and, count, desc, eq, exists, gte, sql } from "drizzle-orm";
import type { Database } from "../db/client.js";
import {
  auditEvents, businesses, campaigns, metaConnections, notificationDeliveries, organizationMembers, organizations, users, workflowRuns,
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
  const cutoff = new Date(Date.now() - 14 * 86_400_000);
  const day = (column: typeof users.createdAt | typeof campaigns.createdAt | typeof workflowRuns.startedAt | typeof workflowRuns.completedAt) =>
    sql<string>`to_char(timezone('Africa/Nairobi', ${column}), 'YYYY-MM-DD')`;
  const cohorts = new Date(Date.now() - 30 * 86_400_000);
  const cohort = db.selectDistinct({ id: organizations.ownerId }).from(organizations)
    .where(gte(organizations.createdAt, cohorts)).as("cohort");
  const hasBusiness = exists(db.select({ id: businesses.id }).from(businesses).where(eq(businesses.ownerId, cohort.id)));
  const hasCampaign = exists(db.select({ id: campaigns.id }).from(campaigns)
    .innerJoin(businesses, eq(campaigns.businessId, businesses.id))
    .where(and(eq(campaigns.ownerId, cohort.id), eq(businesses.ownerId, cohort.id))));
  const ranWorkflow = (status?: "completed") => exists(db.select({ id: workflowRuns.id }).from(workflowRuns)
    .innerJoin(campaigns, eq(workflowRuns.campaignId, campaigns.id))
    .innerJoin(businesses, eq(businesses.id, campaigns.businessId))
    .where(and(eq(businesses.ownerId, cohort.id), eq(campaigns.ownerId, cohort.id),
      eq(workflowRuns.ownerId, cohort.id), status ? eq(workflowRuns.status, status) : undefined)));
  const [signupsTrend, campaignTrend, runsTrend, completedTrend, [funnel]] = await Promise.all([
    db.select({ day: day(users.createdAt), total: count() }).from(users)
      .where(and(membership, gte(users.createdAt, cutoff))).groupBy(day(users.createdAt)),
    db.select({ day: day(campaigns.createdAt), total: count() }).from(campaigns)
      .where(gte(campaigns.createdAt, cutoff)).groupBy(day(campaigns.createdAt)),
    db.select({ day: day(workflowRuns.startedAt), total: count() }).from(workflowRuns)
      .where(gte(workflowRuns.startedAt, cutoff)).groupBy(day(workflowRuns.startedAt)),
    db.select({ day: day(workflowRuns.completedAt), total: count() }).from(workflowRuns)
      .where(and(gte(workflowRuns.completedAt, cutoff), eq(workflowRuns.status, "completed"))).groupBy(day(workflowRuns.completedAt)),
    db.select({
      owners: count(),
      businesses: sql<number>`count(*) filter (where ${hasBusiness})`.mapWith(Number),
      campaigns: sql<number>`count(*) filter (where ${hasCampaign})`.mapWith(Number),
      started: sql<number>`count(*) filter (where ${ranWorkflow()})`.mapWith(Number),
      completed: sql<number>`count(*) filter (where ${ranWorkflow("completed")})`.mapWith(Number),
    }).from(cohort),
  ]);
  const timezone = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Nairobi", year: "numeric", month: "2-digit", day: "2-digit" });
  const series = [signupsTrend, campaignTrend, runsTrend, completedTrend].map((points) =>
    new Map(points.map(({ day, total }) => [day, total])));
  const trends = Array.from({ length: 14 }, (_, index) => {
    const day = timezone.format(new Date(Date.now() - (13 - index) * 86_400_000));
    return { day, signups: series[0]?.get(day) ?? 0, campaigns: series[1]?.get(day) ?? 0,
      workflowStarts: series[2]?.get(day) ?? 0, workflowCompletions: series[3]?.get(day) ?? 0 };
  });
  return {
    asOf: new Date(), users: signups[0]?.total ?? 0, signups24h: signups[0]?.today ?? 0, workspaces: workspaces[0]?.total ?? 0,
    metaAccounts: connected[0]?.total ?? 0, failures24h: failures[0]?.total ?? 0,
    funnel, trends, campaignCounts, workflowCounts, deliveries, recentUsers, recentCampaigns, recentRuns, activity,
  };
}
