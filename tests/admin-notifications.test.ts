import { afterAll, beforeAll, expect, it, vi } from "vitest";
import nodemailer from "nodemailer";
import { loadConfig } from "../server/config.js";
import { createDatabase, type DbHandle } from "../server/db/client.js";
import { loginOrCreateGoogleAccount, registerAccount } from "../server/services/auth.js";
import { createNotificationSweep, queueAnnouncement, savePolicy, savePreferences } from "../server/services/notifications.js";
import { auditEvents, notificationDeliveries } from "../server/db/schema.js";
import { createTestHarness, SessionClient, type TestHarness } from "./helpers/app.js";

const frontendUrl = "https://tulivu.app";
const platformAdminIds: string[] = [];
let harness: TestHarness;
let handle: DbHandle;

beforeAll(async () => {
  harness = await createTestHarness({ authMode: "required", frontendUrl, platformAdminIds });
  handle = await createDatabase(loadConfig({ nodeEnv: "test", databaseUrl: null, pgliteDir: "memory" }));
});

afterAll(async () => {
  await harness.close();
  await handle.close();
});

const signup = (email: string) => ({
  email, displayName: "Merchant", organizationName: "Shop", password: "valid-long-passphrase",
});

it("keeps platform data and notification rules separate from workspace admin and personal preferences", async () => {
  const first = new SessionClient(harness.app);
  const second = new SessionClient(harness.app);
  expect((await first.get("/api/admin/announcements")).statusCode).toBe(401);
  const a = await first.post("/api/auth/register", signup("admin-test@example.com"));
  expect(a.statusCode).toBe(201);
  expect((await second.post("/api/auth/register", signup("owner-test@example.com"))).statusCode).toBe(201);
  expect((await first.get("/api/admin/dashboard")).statusCode).toBe(403);
  platformAdminIds.push(a.json().auth.userId);
  const dashboard = await first.get("/api/admin/dashboard");
  expect(dashboard.statusCode).toBe(200);
  expect(dashboard.json()).toMatchObject({ signups24h: 2, workspaces: 2, metaAccounts: 0 });
  expect(dashboard.json().trends).toHaveLength(14);
  expect(dashboard.json().funnel).toMatchObject({ owners: 2, businesses: 0, campaigns: 0 });
  expect((await second.get("/api/admin/announcements")).statusCode).toBe(403);
  expect((await second.request("POST", "/api/admin/announcements", {}, { origin: frontendUrl })).statusCode).toBe(403);
  expect((await first.get("/api/admin/announcements")).json()).toMatchObject({ eligible: 0, recent: [] });
  const policy = { daily: true, important: false, critical: true, hour: 9 };
  expect((await second.request("PUT", "/api/admin/notifications", policy, { origin: frontendUrl })).statusCode).toBe(403);
  expect((await first.request("PUT", "/api/admin/notifications", policy, { origin: "https://other.invalid" })).statusCode).toBe(403);
  expect((await first.request("PUT", "/api/admin/notifications", policy, { origin: frontendUrl })).statusCode).toBe(200);
  expect((await second.request("PUT", "/api/notifications/preferences", policy, { origin: frontendUrl })).statusCode).toBe(200);
  expect((await second.get("/api/notifications/preferences")).json()).toEqual({ daily: true, important: false, critical: true, updates: false, emailVerified: false });
  expect((await first.get("/api/notifications/preferences")).json()).toEqual({ daily: false, important: false, critical: false, updates: false, emailVerified: false });
});

it("deduplicates each email category and skips unverified accounts", async () => {
  const mail = { region: "us-west-2", from: "hello@example.com", username: "mock", password: "mock" };
  const verified = await loginOrCreateGoogleAccount(handle.db, { email: "verified@example.com", displayName: "Verified", googleSubject: "mock" });
  const unverified = await registerAccount(handle.db, signup("unverified@example.com"));
  const value = { daily: true, important: true, critical: true };
  await savePolicy(handle.db, { ...value, hour: 0 });
  await savePreferences(handle.db, verified.userId, { ...value, updates: true });
  await savePreferences(handle.db, unverified.userId, { ...value, updates: true });
  const update = { id: crypto.randomUUID(), subject: "Campaign reporting update", body: "Campaign reports now include daily trends." };
  await queueAnnouncement(handle.db, verified.userId, update);
  await queueAnnouncement(handle.db, verified.userId, update);
  await handle.db.insert(auditEvents).values([
    { id: "review", ownerId: verified.userId, actorType: "agent", eventType: "run.completed" },
    { id: "failed", ownerId: verified.userId, actorType: "agent", eventType: "run.failed" },
    { id: "unverified-failed", ownerId: unverified.userId, actorType: "agent", eventType: "run.failed" },
  ]);
  const sendMail = vi.fn().mockResolvedValue({});
  // Nodemailer's overloads differ by SMTP transport. The sweep only calls sendMail.
  const stub = vi.spyOn(nodemailer, "createTransport").mockReturnValue({ sendMail } as never);
  try {
    const sweep = createNotificationSweep(handle.db, loadConfig({ nodeEnv: "test", frontendUrl, userMail: mail }))!;
    await sweep(new AbortController().signal);
    await sweep(new AbortController().signal);
    expect(sendMail).toHaveBeenCalledTimes(4);
    expect(sendMail.mock.calls.every(([mail]) => mail.to === "verified@example.com")).toBe(true);
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({ to: "verified@example.com" }));
    const deliveries = await handle.db.select().from(notificationDeliveries);
    expect(deliveries.map(({ category }) => category).sort()).toEqual(["critical", "daily", "important", "updates"]);
    expect(deliveries.every(({ userId, status }) => userId === verified.userId && status === "sent")).toBe(true);
  } finally {
    stub.mockRestore();
  }
});
