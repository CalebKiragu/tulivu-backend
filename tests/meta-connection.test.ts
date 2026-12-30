import { createDatabase } from "../server/db/client.js";
import { loadConfig } from "../server/config.js";
import { createMetaConnectionService } from "../server/integrations/meta-connection.js";
import { organizations, users } from "../server/db/schema.js";
import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestHarness, SessionClient, type TestHarness } from "./helpers/app.js";

const frontendUrl = "https://tulivu.app";
const config = {
  appId: "123",
  appSecret: "app-secret",
  configurationId: "456",
  callbackUrl: "https://api.tulivu.app/api/platforms/meta/callback",
  encryptionKey: "01".repeat(32),
};
const adAccount = { id: "act_987", name: "Shop", currency: "KES", timezone_name: "Africa/Nairobi", account_status: 1 };
let harness: TestHarness;

beforeAll(async () => {
  harness = await createTestHarness({ authMode: "required", frontendUrl, meta: config });
});

afterAll(async () => {
  await harness.close();
});

async function register(email: string) {
  const client = new SessionClient(harness.app);
  expect((await client.post("/api/auth/register", {
    email, password: "test-password-long", displayName: "Merchant", organizationName: email,
  })).statusCode).toBe(201);
  return client;
}

function putAccount(client: SessionClient, accountId: string, origin = frontendUrl) {
  return client.request("PUT", "/api/platforms/meta/account", { accountId }, { origin });
}

describe("Meta merchant account linking", () => {
  it("binds OAuth to the merchant, renews an expiring system token and reads its selected account", async () => {
    const first = await register("first-meta@example.com");
    const second = await register("second-meta@example.com");
    const soon = Math.floor(Date.now() / 1000) + 86400;
    const refreshed = vi.fn();
    const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, options) => {
      const url = new URL(String(input));
      expect(url.hostname).toBe("graph.facebook.com");
      if (url.pathname.endsWith("/oauth/access_token")) {
        if (url.searchParams.get("code") === "merchant-code") return Response.json({ access_token: "first-server-token" });
        expect(url.searchParams.get("grant_type")).toBe("fb_exchange_token");
        expect(url.searchParams.get("set_token_expires_in_60_days")).toBe("true");
        expect(url.searchParams.get("fb_exchange_token")).toBe("first-server-token");
        refreshed();
        return Response.json({ access_token: "renewed-server-token" });
      }
      if (url.pathname.endsWith("/debug_token")) {
        return Response.json({ data: {
          app_id: config.appId, is_valid: true, type: "SYSTEM_USER", user_id: "789", scopes: ["ads_read"],
          expires_at: soon + (url.searchParams.get("input_token") === "renewed-server-token" ? 50 * 86400 : 0),
        } });
      }
      expect(new Headers(options?.headers).get("authorization")).toBe("Bearer renewed-server-token");
      expect(url.searchParams.get("appsecret_proof")).toMatch(/^[\da-f]{64}$/);
      if (url.pathname.endsWith("/me/adaccounts")) return Response.json({ data: [adAccount] });
      if (url.pathname.endsWith("/act_987")) return Response.json(adAccount);
      if (url.pathname.endsWith("/act_987/insights")) return Response.json({
        data: [{ date_start: "2026-12-05", date_stop: "2026-12-05", spend: "140.00", impressions: "250" }],
      });
      throw new Error("Unexpected Meta request");
    });

    try {
      const start = await first.get("/api/platforms/meta/connect");
      expect(start.statusCode).toBe(302);
      const authUrl = new URL(start.headers.location!);
      const state = authUrl.searchParams.get("state");
      expect(authUrl.searchParams.get("config_id")).toBe(config.configurationId);
      const callback = `/api/platforms/meta/callback?state=${state}&code=merchant-code`;
      expect((await second.get(callback)).statusCode).toBe(400);
      expect(provider).not.toHaveBeenCalled();
      const connected = await first.get(callback);
      expect(connected.headers.location).toBe(`${frontendUrl}/app/settings?meta=connected`);
      expect((await first.get(callback)).statusCode).toBe(400);
      expect((await second.get("/api/platforms/meta")).json().connected).toBe(false);
      expect((await first.get("/api/platforms/meta/accounts")).json()).toEqual({ accounts: [adAccount] });
      expect(refreshed).toHaveBeenCalledTimes(1);
      expect((await putAccount(first, "act_987", "https://unrelated.invalid")).statusCode).toBe(403);
      expect((await putAccount(first, "act_111")).statusCode).toBe(403);
      expect((await putAccount(first, "act_987")).statusCode).toBe(200);
      const metrics = await first.get("/api/platforms/meta/metrics");
      expect(metrics.statusCode).toBe(200);
      expect(metrics.json()).toMatchObject({ account: adAccount, rows: [{ spend: "140.00" }] });
      expect(metrics.body).not.toContain("server-token");
      expect((await second.get("/api/platforms/meta/metrics")).statusCode).toBe(409);
      const signed = (subject: string, key = config.appSecret) => {
        const payload = Buffer.from(JSON.stringify({
          algorithm: "HMAC-SHA256", user_id: subject, issued_at: Math.floor(Date.now() / 1000),
        })).toString("base64url");
        return createHmac("sha256", key).update(payload).digest("base64url") + "." + payload;
      };
      const postCallback = (action: string, request: string) => harness.app.inject({
        method: "POST",
        url: `/api/platforms/meta/${action}`,
        headers: { "content-type": "application/x-www-form-urlencoded" },
        payload: new URLSearchParams({ signed_request: request }).toString(),
      });
      expect((await postCallback("deauthorize", signed("789", "wrong-secret"))).statusCode).toBe(400);
      expect((await postCallback("deauthorize", signed("123456"))).statusCode).toBe(200);
      expect((await first.get("/api/platforms/meta")).json().connected).toBe(true);
      const request = signed("789");
      const deletion = await postCallback("data-deletion", request);
      expect(deletion.statusCode).toBe(200);
      expect(deletion.json()).toMatchObject({ confirmation_code: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect((await postCallback("data-deletion", request)).json()).toEqual(deletion.json());
      const status = await harness.app.inject(new URL(deletion.json().url).pathname);
      expect(status.body).toContain("removed the matched Meta connection credentials");
      expect((await first.get("/api/platforms/meta")).json().connected).toBe(false);

      const reconnect = await first.get("/api/platforms/meta/connect");
      const reconnectState = new URL(reconnect.headers.location!).searchParams.get("state");
      expect((await first.get(`/api/platforms/meta/callback?state=${reconnectState}&code=merchant-code`)).statusCode).toBe(302);
      expect((await postCallback("deauthorize", signed("789"))).statusCode).toBe(200);
      expect((await first.get("/api/platforms/meta")).json().connected).toBe(false);
    } finally {
      provider.mockRestore();
    }
  });
});

it("writes real Meta resources in order and always requests paused status", async () => {
  const handle = await createDatabase(loadConfig({ nodeEnv: "test", databaseUrl: null, pgliteDir: "memory" }));
  const userId = "test-pilot-owner";
  const organizationId = "test-pilot-organization";
  const api = createMetaConnectionService(handle.db, config);
  const writes: { path: string; body: Record<string, unknown> }[] = [];
  const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, options) => {
    const url = new URL(String(input));
    if (options?.method === "POST") {
      writes.push({ path: url.pathname, body: JSON.parse(String(options.body)) });
      if (/\/1000[123]$/.test(url.pathname)) return Response.json({ success: true });
      return Response.json({ id: String(10001 + writes.length - 1) });
    }
    if (url.pathname.endsWith("/oauth/access_token")) return Response.json({ access_token: "mock-token" });
    if (url.pathname.endsWith("/debug_token")) return Response.json({ data: {
      app_id: config.appId, is_valid: true, type: "USER", user_id: "789", scopes: ["ads_management"],
    } });
    if (url.pathname.endsWith("/me/adaccounts")) return Response.json({ data: [adAccount] });
    if (url.pathname.endsWith("/act_987")) return Response.json(adAccount);
    if (url.pathname.endsWith("/10001")) return Response.json({ status: "PAUSED", special_ad_categories: [] });
    if (url.pathname.endsWith("/10002")) return Response.json({ campaign_id: "10001", lifetime_budget: "250000", end_time: "2030-01-08T00:00:00Z" });
    if (url.pathname.endsWith("/10003")) return Response.json({ adset_id: "10002", effective_status: "PAUSED", creative: { id: "987654" } });
    if (url.pathname.endsWith("/987654")) return Response.json({ object_story_spec: { link_data: { link: "https://example.net/products" } } });
    throw new Error("Unexpected Meta request");
  });
  try {
    await handle.db.insert(users).values({ id: userId, email: "pilot@example.com", displayName: "Pilot" });
    await handle.db.insert(organizations).values({ id: organizationId, ownerId: userId, name: "Pilot", slug: "pilot" });
    await api.connect(organizationId, "code");
    await api.selectAccount(organizationId, "act_987");
    const recorded: string[] = [];
    const result = await api.createPausedSalesCampaign(organizationId, {
      name: "Pilot sales", budgetMinor: 250000, start: new Date("2030-01-01T00:00:00Z"),
      end: new Date("2030-01-08T00:00:00Z"), pixelId: "123456", creativeIds: ["987654"], destination: "https://example.net/products",
      create: (edge, callback) => { recorded.push(edge); return callback(); },
    });
    expect(recorded).toEqual(["campaigns", "adsets", "ad-1"]);
    expect(writes.every(({ body }) => body.status === "PAUSED")).toBe(true);
    expect(writes[1]?.body).toMatchObject({ campaign_id: "10001", lifetime_budget: 250000, targeting: { geo_locations: { countries: ["KE"] } } });
    expect(writes[2]?.body).toMatchObject({ adset_id: "10002", creative: { creative_id: "987654" } });
    expect(result).toMatchObject({ campaignId: "10001", adSetId: "10002", ads: ["10003"], status: "PAUSED" });
    const target = { destination: "https://example.net/products", budgetMinor: 250000, endTime: Date.parse("2030-01-08T00:00:00Z"), accountId: "act_987", campaignId: "10001", adSetId: "10002", ads: ["10003"] };
    const beforeStart = vi.fn(async () => {
      expect(writes.slice(3).map(({ path }) => path.split("/").at(-1))).toEqual(["10002", "10003"]);
    });
    await expect(api.changePilotDelivery(organizationId, {
      ...target, destination: "https://example.net/other", active: true, beforeStart,
    })).rejects.toThrow("approved campaign URL");
    expect(writes).toHaveLength(3);
    await api.changePilotDelivery(organizationId, { ...target, active: true, beforeStart });
    expect(beforeStart).toHaveBeenCalledOnce();
    expect(writes.at(-1)).toMatchObject({ path: "/v27.0/10001", body: { status: "ACTIVE" } });
    await api.changePilotDelivery(organizationId, { ...target, active: false, beforeStart });
    expect(writes.at(-1)).toMatchObject({ path: "/v27.0/10001", body: { status: "PAUSED" } });

  } finally {
    provider.mockRestore();
    await handle.close();
  }
});
