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
          app_id: config.appId, is_valid: true, type: "SYSTEM_USER", scopes: ["ads_read"],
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
      expect((await first.request("POST", "/api/platforms/meta/disconnect", {}, { origin: frontendUrl })).statusCode).toBe(200);
      expect((await first.get("/api/platforms/meta")).json().connected).toBe(false);
    } finally {
      provider.mockRestore();
    }
  });
});
