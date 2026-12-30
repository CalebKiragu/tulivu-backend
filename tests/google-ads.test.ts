import { createDatabase } from "../server/db/client.js";
import { loadConfig } from "../server/config.js";
import { createGoogleAdsService } from "../server/integrations/google-ads.js";
import { organizations, users } from "../server/db/schema.js";
import { expect, it, vi } from "vitest";
import { createTestHarness, SessionClient } from "./helpers/app.js";

it("links a Google Ads account with PKCE and isolates the selected customer", async () => {
  const frontendUrl = "https://dev.tulivu.app";
  const callbackUrl = "https://dev-api.tulivu.app/api/platforms/google-ads/callback";
  vi.stubEnv("GOOGLE_ADS_CLIENT_ID", "client");
  vi.stubEnv("GOOGLE_ADS_CLIENT_SECRET", "secret");
  vi.stubEnv("GOOGLE_ADS_DEVELOPER_TOKEN", "developer");
  vi.stubEnv("GOOGLE_ADS_CALLBACK_URL", callbackUrl);
  vi.stubEnv("GOOGLE_ADS_ENCRYPTION_KEY", "24".repeat(32));
  const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, options) => {
    const url = new URL(String(input));
    if (url.hostname === "oauth2.googleapis.com") {
      const data = new URLSearchParams(String(options?.body));
      if (data.get("grant_type") === "authorization_code") {
        expect(data.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{43}$/);
        return Response.json({ access_token: "access-token", refresh_token: "private-refresh-token" });
      }
      expect(data.get("refresh_token")).toBe("private-refresh-token");
      return Response.json({ access_token: "access-token" });
    }
    expect(new Headers(options?.headers).get("developer-token")).toBe("developer");
    if (url.pathname.endsWith("customers:listAccessibleCustomers")) {
      return Response.json({ resourceNames: ["customers/1112223333"] });
    }
    if (String(options?.body).includes("LAST_7_DAYS")) return Response.json({ results: [{
      customer: { currencyCode: "KES" }, segments: { date: "2026-12-08" },
      metrics: { impressions: "100", clicks: "12", costMicros: "25000000", conversions: 2 },
    }] });
    if (url.pathname.includes("1112223333/googleAds:search")) return Response.json({
      results: [{ customer: { id: "1112223333", currencyCode: "KES", status: "ENABLED" } }],
    });
    throw new Error("Unexpected provider API");
  });
  const harness = await createTestHarness({ authMode: "required", frontendUrl });
  try {
    async function merchant(email: string) {
      const client = new SessionClient(harness.app);
      await client.post("/api/auth/register", { email, password: "valid-long-password", displayName: "Test", organizationName: email });
      return client;
    }
    const first = await merchant("google-first@example.net");
    const second = await merchant("google-second@example.net");
    const route = "/api/platforms/google-ads";
    const start = await first.get(`${route}/connect`);
    const authorization = new URL(start.headers.location!);
    expect(authorization.searchParams.get("code_challenge_method")).toBe("S256");
    const callback = `${route}/callback?state=${authorization.searchParams.get("state")}&code=merchant-code`;
    expect((await second.get(callback)).statusCode).toBe(400);
    expect((await first.get(callback)).statusCode).toBe(302);
    expect((await first.get(callback)).statusCode).toBe(400);
    expect((await second.get(route)).json().connected).toBe(false);
    const accounts = await first.get(`${route}/customers`);
    expect(accounts.json()).toEqual({ customers: ["1112223333"] });
    expect(accounts.body).not.toContain("refresh-token");
    expect((await first.request("PUT", `${route}/customer`, { customerId: "1112223333" }, { origin: "https://other.example" })).statusCode).toBe(403);
    expect((await first.request("PUT", `${route}/customer`, { customerId: "1112223334" }, { origin: frontendUrl })).statusCode).toBe(403);
    expect((await first.request("PUT", `${route}/customer`, { customerId: "1112223333" }, { origin: frontendUrl })).statusCode).toBe(200);
    expect((await first.get(route)).json().customerId).toBe("1112223333");
    expect((await first.get(`${route}/metrics`)).json()).toMatchObject({
      currency: "KES", rows: [{ day: "2026-12-08", impressions: 100, clicks: 12, costMicros: 25000000, conversions: 2 }],
    });

    expect((await first.request("POST", `${route}/disconnect`, {}, { origin: frontendUrl })).statusCode).toBe(204);
    expect((await first.get(route)).json().connected).toBe(false);
  } finally {
    await harness.close();
    provider.mockRestore();
    vi.unstubAllEnvs();
  }
});

it("validates and creates a paused Search campaign before enabling the approved total budget", async () => {
  const frontendUrl = "https://dev.tulivu.app";
  vi.stubEnv("GOOGLE_ADS_CLIENT_ID", "client");
  vi.stubEnv("GOOGLE_ADS_CLIENT_SECRET", "secret");
  vi.stubEnv("GOOGLE_ADS_DEVELOPER_TOKEN", "developer");
  vi.stubEnv("GOOGLE_ADS_CALLBACK_URL", "https://dev-api.tulivu.app/api/platforms/google-ads/callback");
  vi.stubEnv("GOOGLE_ADS_ENCRYPTION_KEY", "24".repeat(32));
  const config = loadConfig({ nodeEnv: "test", databaseUrl: null, pgliteDir: "memory", frontendUrl });
  const handle = await createDatabase(config);
  const writes: Record<string, unknown>[] = [];
  let approvedMicros = "250000000";
  const resourceName = "customers/1112223333/campaigns/120";
  const ad = "customers/1112223333/adGroupAds/121~122";
  const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, options) => {
    const url = new URL(String(input));
    if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "access", refresh_token: "refresh" });
    if (url.pathname.endsWith("customers:listAccessibleCustomers")) return Response.json({ resourceNames: ["customers/1112223333"] });
    const payload = JSON.parse(String(options?.body));
    if (url.pathname.endsWith(":search")) {
      if (payload.query.includes("FROM ad_group_ad WHERE")) return Response.json({ results: [{ adGroupAd: { resourceName: ad, ad: { finalUrls: ["https://example.net/shop"] }, policySummary: { approvalStatus: "APPROVED" } } }] });
      if (payload.query.includes("FROM campaign WHERE")) return Response.json({ results: [{
        campaign: { status: "PAUSED", endDateTime: "2030-01-07 23:59:59" }, campaignBudget: { period: "CUSTOM_PERIOD", totalAmountMicros: approvedMicros },
      }] });
      if (payload.query.includes("geo_target_constant")) return Response.json({ results: [{ geoTargetConstant: { id: "2404" } }] });
      return Response.json({ results: [{ customer: { id: "1112223333", currencyCode: "KES", status: "ENABLED", timeZone: "Africa/Nairobi" } }] });
    }
    writes.push(payload);
    if (payload.validateOnly) return Response.json({});
    if (payload.mutateOperations.length > 2) return Response.json({ mutateOperationResponses: [
      { campaignResult: { resourceName } }, { adGroupAdResult: { resourceName: ad } },
    ] });
    return Response.json({ mutateOperationResponses: payload.mutateOperations.map(() => ({})) });
  });
  try {
    await handle.db.insert(users).values({ id: "owner", email: "google-pilot@example.net", displayName: "Pilot" });
    await handle.db.insert(organizations).values({ id: "org", ownerId: "owner", name: "Pilot", slug: "pilot" });
    const google = createGoogleAdsService(handle.db, config)!;
    await google.connect("org", "code", "verifier");
    await google.selectCustomer("org", "1112223333");
    const guard = vi.fn(async () => { expect(writes).toHaveLength(1); });
    const result = await google.createPaused("org", {
      name: "Test", currency: "KES", totalBudgetMicros: 250000000, maxCpcMicros: 5000000,
      startDate: "2030-01-01", endDate: "2030-01-07", keywords: ["test product"],
      variants: [{ url: "https://example.net/shop", headlines: ["Example product", "Browse products", "Order online"], descriptions: ["Example description.", "Browse the storefront."] }],
    }, guard);
    expect(result).toEqual({ campaign: resourceName, ads: [ad], status: "PAUSED" });
    expect(writes[0]).toMatchObject({ validateOnly: true, partialFailure: false });
    expect(writes[1]?.mutateOperations).toEqual(expect.arrayContaining([
      { campaignBudgetOperation: { create: expect.objectContaining({ period: "CUSTOM_PERIOD", totalAmountMicros: "250000000" }) } },
      { campaignOperation: { create: expect.objectContaining({ status: "PAUSED" }) } },
    ]));
    approvedMicros = "250000001";
    const delivery = { campaign: resourceName, ads: [ad], totalBudgetMicros: 250000000, endDate: "2030-01-07", destination: "https://example.net/shop",
      active: true, beforeMutation: vi.fn(async () => {}) };
    await expect(google.changeDelivery("org", delivery)).rejects.toThrow("approved lifetime budget");
    expect(writes).toHaveLength(2);
    approvedMicros = "250000000";
    await expect(google.changeDelivery("org", { ...delivery, destination: "https://example.net/other" })).rejects.toThrow("approved final URL");
    expect(writes).toHaveLength(2);
    expect(await google.changeDelivery("org", delivery)).toBe("ACTIVE");
    expect(await google.changeDelivery("org", { ...delivery, active: false })).toBe("PAUSED");
    expect(writes[3]).toMatchObject({ mutateOperations: [{ campaignOperation: { update: { status: "PAUSED" } } }] });
  } finally {
    await handle.close();
    provider.mockRestore();
    vi.unstubAllEnvs();
  }
});
