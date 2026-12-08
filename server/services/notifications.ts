import { and, count, desc, eq, exists, gte, inArray, isNotNull, notExists, sql } from "drizzle-orm";
import nodemailer from "nodemailer";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import type { Database } from "../db/client.js";
import { adminUpdates, auditEvents, campaigns, notificationDeliveries, notificationPolicy, notificationPreferences, users } from "../db/schema.js";

export const preferenceInput = z.object({ daily: z.boolean(), important: z.boolean(), critical: z.boolean(), updates: z.boolean().optional() });
export const policyInput = preferenceInput.omit({ updates: true }).extend({ hour: z.number().int().min(0).max(23) });
const defaults = { daily: false, important: false, critical: false };

export async function readPreferences(db: Database, userId: string) {
  const [row] = await db.select().from(notificationPreferences).where(eq(notificationPreferences.userId, userId));
  const { daily, important, critical } = row ?? defaults;
  return { daily, important, critical, updates: row?.updates ?? false };
}

export async function savePreferences(db: Database, userId: string, value: z.infer<typeof preferenceInput>) {
  const patch = { ...value, updatedAt: new Date() };
  await db.insert(notificationPreferences).values({ userId, ...patch })
    .onConflictDoUpdate({ target: notificationPreferences.userId, set: patch });
  return value;
}

export async function readPolicy(db: Database) {
  const [row] = await db.select().from(notificationPolicy).where(eq(notificationPolicy.id, "global"));
  const { daily, important, critical, hour } = row ?? { ...defaults, hour: 9 };
  return { daily, important, critical, hour };
}

export async function savePolicy(db: Database, value: z.infer<typeof policyInput>) {
  await db.insert(notificationPolicy).values({ id: "global", ...value })
    .onConflictDoUpdate({ target: notificationPolicy.id, set: value });
  return value;
}

export const announcementInput = z.object({
  id: z.string().uuid(),
  subject: z.string().trim().min(1).max(120).refine((text) => !/[\r\n]/.test(text)),
  body: z.string().trim().min(1).max(4000),
});

export async function readAnnouncements(db: Database) {
  const [audience, recent] = await Promise.all([
    db.select({ total: count() }).from(notificationPreferences).innerJoin(users, eq(users.id, notificationPreferences.userId))
      .where(and(eq(notificationPreferences.updates, true), isNotNull(users.emailVerifiedAt))),
    db.select({ id: adminUpdates.id, subject: adminUpdates.subject, createdAt: adminUpdates.createdAt })
      .from(adminUpdates).orderBy(desc(adminUpdates.createdAt)).limit(10),
  ]);
  const deliveries = recent.length ? await db.select({
    updateId: notificationDeliveries.updateId, status: notificationDeliveries.status, total: count(),
  }).from(notificationDeliveries)
    .where(inArray(notificationDeliveries.updateId, recent.map(({ id }) => id)))
    .groupBy(notificationDeliveries.updateId, notificationDeliveries.status) : [];
  return { eligible: audience[0]?.total ?? 0, recent: recent.map((item) => ({
    ...item, deliveries: deliveries.filter((row) => row.updateId === item.id),
  })) };
}

export async function queueAnnouncement(db: Database, actorId: string, input: z.infer<typeof announcementInput>) {
  await db.transaction(async (tx) => {
    const [created] = await tx.insert(adminUpdates).values({ ...input, actorId })
      .onConflictDoNothing().returning({ id: adminUpdates.id });
    if (!created) return;
    await tx.execute(sql`
      insert into ${notificationDeliveries} (id, user_id, update_id, category, status)
      select 'update:' || ${input.id} || ':' || u.id, u.id, ${input.id}, 'updates', 'queued'
      from ${notificationPreferences} p join ${users} u on p.user_id = u.id
      where p.updates and u.email_verified_at is not null
    `);
  });
  return { id: input.id };
}

export function createNotificationSweep(db: Database, config: AppConfig) {
  if (!config.userMail || !config.frontendUrl) return null;
  const mail = config.userMail;
  const settings = new URL("/app/settings", config.frontendUrl).href;
  const transport = nodemailer.createTransport({
    host: `email-smtp.${mail.region}.amazonaws.com`, port: 465, secure: true,
    auth: { user: mail.username, pass: mail.password },
    connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 7500,
  });
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Nairobi", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
  });
  const deliveryExists = (id: ReturnType<typeof sql>) => exists(db.select({ id: notificationDeliveries.id })
    .from(notificationDeliveries).where(eq(notificationDeliveries.id, id)));

  return async (signal: AbortSignal) => {
    const policy = await readPolicy(db);
    const now = new Date();
    const parts = Object.fromEntries(time.formatToParts(now).map(({ type, value }) => [type, value]));
    const day = `${parts.year}-${parts.month}-${parts.day}`;

    async function deliver(email: string, subject: string, text: string) {
      try {
        await transport.sendMail({ from: mail.from, to: email, subject,
          text: `${text}\n\nEmail preferences: ${settings}`,
          signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]) });
        return "sent";
      } catch { return "failed"; }
    }

    async function send(id: string, userId: string, email: string, category: keyof typeof defaults, subject: string, text: string) {
      if (signal.aborted || !(await readPreferences(db, userId))[category] || !(await readPolicy(db))[category]) return;
      const [claim] = await db.insert(notificationDeliveries).values({ id, userId, category, status: "sending" })
        .onConflictDoNothing().returning({ id: notificationDeliveries.id });
      if (!claim) return;
      const status = await deliver(email, subject, text);
      await db.update(notificationDeliveries).set({ status }).where(eq(notificationDeliveries.id, id));
    }

    if (policy.daily && Number(parts.hour) >= policy.hour) {
      const pending = await db.select({ userId: users.id, email: users.email }).from(notificationPreferences)
        .innerJoin(users, eq(notificationPreferences.userId, users.id))
        .where(and(eq(notificationPreferences.daily, true), isNotNull(users.emailVerifiedAt), sql`NOT ${deliveryExists(sql`'daily:' || ${users.id} || ':' || ${day}`)}`,
          sql`(${notExists(db.select({ id: campaigns.id }).from(campaigns).where(eq(campaigns.ownerId, users.id)))}
            OR ${exists(db.select({ id: campaigns.id }).from(campaigns).where(and(eq(campaigns.ownerId, users.id), inArray(campaigns.status, ["draft", "needs_review", "approved", "running", "failed"]))))})`))
        .limit(20);
      for (const row of pending) {
        await send(`daily:${row.userId}:${day}`, row.userId, row.email, "daily", "Your Tulivu campaign checklist",
          `Open Tulivu to start a campaign or check what needs your attention: ${new URL("/app/campaigns", config.frontendUrl!).href}`);
      }
    }

    const events = [
      { category: "critical", types: ["run.failed", "run.interrupted", "execution.partial_failure"], subject: "A Tulivu campaign needs your attention" },
      { category: "important", types: ["run.completed"], subject: "Your Tulivu campaign review is ready" },
    ] as const;
    for (const event of events) {
      if (!policy[event.category] || signal.aborted) continue;
      const pending = await db.select({ id: auditEvents.id, userId: users.id, email: users.email })
        .from(auditEvents).innerJoin(notificationPreferences, eq(notificationPreferences.userId, auditEvents.ownerId))
        .innerJoin(users, eq(users.id, notificationPreferences.userId))
        .where(and(inArray(auditEvents.eventType, [...event.types]), eq(notificationPreferences[event.category], true), isNotNull(users.emailVerifiedAt),
          gte(auditEvents.createdAt, new Date(+now - 86_400_000)), gte(auditEvents.createdAt, notificationPreferences.updatedAt),
          sql`NOT ${deliveryExists(sql`'event:' || ${auditEvents.id}`)}`)).orderBy(auditEvents.createdAt).limit(20);
      for (const row of pending) {
        await send(`event:${row.id}`, row.userId, row.email, event.category, event.subject,
          `Review your campaigns in Tulivu: ${new URL("/app/campaigns", config.frontendUrl!).href}`);
      }
    }
    if (signal.aborted) return;
    const queued = await db.select({
      id: notificationDeliveries.id, userId: users.id, email: users.email,
      verified: users.emailVerifiedAt, subject: adminUpdates.subject, text: adminUpdates.body,
    }).from(notificationDeliveries).innerJoin(adminUpdates, eq(adminUpdates.id, notificationDeliveries.updateId))
      .innerJoin(users, eq(users.id, notificationDeliveries.userId))
      .where(eq(notificationDeliveries.status, "queued")).orderBy(notificationDeliveries.createdAt).limit(20);
    for (const item of queued) {
      if (signal.aborted) break;
      const [claim] = await db.update(notificationDeliveries).set({ status: "sending" })
        .where(and(eq(notificationDeliveries.id, item.id), eq(notificationDeliveries.status, "queued")))
        .returning({ id: notificationDeliveries.id });
      if (!claim) continue;
      const preference = await readPreferences(db, item.userId);
      const status = item.verified && preference.updates
        ? await deliver(item.email, item.subject, item.text)
        : "skipped";
      await db.update(notificationDeliveries).set({ status }).where(eq(notificationDeliveries.id, item.id));
    }
  };
}
