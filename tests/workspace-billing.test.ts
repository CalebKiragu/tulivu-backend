import { createHmac } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createTestHarness, SessionClient } from "./helpers/app.js";

it("quotes in local currency, locks checkout to one USD amount, and verifies payment", async () => {
  const origin = "https://tulivu.app";
  const secret = "sk_test_billing";
  vi.stubEnv("PAYSTACK_SECRET_KEY", secret);
  vi.stubEnv("OPEN_EXCHANGE_RATES_APP_ID", "fixture");
  vi.stubEnv("BILLING_USD_MINOR", "2500");
  vi.stubEnv("PAYSTACK_MONTHLY_PLAN_CODE", "PLN_monthly");
  const { app, close } = await createTestHarness({ authMode: "required", frontendUrl: origin });
  let reference = "";
  let businessId = "";
  let verifiedAmount = 1;
  let remoteStatus = "active";
  let rateFetches = 0;
  let rateTimestamp = Math.floor(Date.now() / 1000);
  const fetchStub = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "openexchangerates.org") {
      rateFetches++;
      return Response.json({ base: "USD", timestamp: rateTimestamp, rates: { KES: 130, ZMW: 27, XOF: 610, TZS: 2500 } });
    }
    const plan = { plan_code: "PLN_monthly", amount: 2500, currency: "USD", interval: "monthly" };
    if (url.pathname === "/plan/PLN_monthly") return Response.json({ status: true, data: plan });
    if (url.pathname === "/subscription/SUB_example") return Response.json({ status: true, data: {
      subscription_code: "SUB_example", plan, amount: 2500, status: remoteStatus,
      customer: { email: "ke@example.net" }, updatedAt: new Date().toISOString(),
    } });
    if (url.pathname === "/subscription/SUB_example/manage/link") return Response.json({ status: true, data: {
      link: "https://paystack.com/manage/subscriptions/example",
    } });
    if (url.pathname === "/transaction/initialize") {
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({ amount: 2500, currency: "USD", email: "ke@example.net", plan: "PLN_monthly" });
      expect(body.subaccount).toBeUndefined();
      expect(body.callback_url).toBe(`${origin}/app/businesses/${businessId}/storefront?billing=return&publication=${body.reference}`);
      reference = body.reference;
      return Response.json({ status: true, data: { reference, authorization_url: "https://checkout.paystack.com/billing" } });
    }
    expect([`/transaction/verify/${reference}`, "/transaction/verify/renewal-1"]).toContain(url.pathname);
    return Response.json({ status: true, data: { reference: url.pathname.split("/").at(-1), status: "success", amount: verifiedAmount, currency: "USD", customer: { email: "ke@example.net" } } });
  });
  try {
    async function register(countryCode: string) {
      const client = new SessionClient(app);
      const email = `${countryCode.toLowerCase()}@example.net`;
      expect((await client.post("/api/auth/register", {
        email, password: "long-enough-password", displayName: "Test Merchant", organizationName: email, countryCode,
      })).statusCode).toBe(201);
      return client;
    }
    const owner = await register("KE");
    const other = await register("TZ");
    const business = await owner.post("/api/businesses", {
      name: "Checkout Shop", description: "A test shop in Nairobi.", industry: "Retail", country: "Kenya",
      city: "Nairobi", targetCustomers: "Residents of Nairobi", defaultCurrency: "KES",
      websiteUrl: "", socialUrls: [], brandProfile: {},
    });
    expect(business.statusCode).toBe(201);
    businessId = business.json().business.id;
    const storefrontPath = `/api/businesses/${businessId}/storefront`;
    const draft = { name: "Checkout Shop", introduction: "Saved before payment", phone: "", whatsapp: "", blocks: [] };
    const saved = await owner.request("PUT", storefrontPath, { revision: 0, draft }, { origin });
    expect(saved.statusCode).toBe(200);
    const publication = { businessId, revision: saved.json().revision };
    expect((await owner.get("/api/billing?country=ZM")).json()).toMatchObject({
      offer: { currency: "ZMW", localAmount: 675 }, checkoutAvailable: true,
    });
    expect((await other.get("/api/billing?country=CI")).json().offer.currency).toBe("XOF");
    const getQuote = () => owner.request("POST", "/api/billing/quote", { country: "ZM" }, { origin });
    const quoted = await getQuote();
    expect(quoted.statusCode, quoted.body).toBe(200);
    const quote = quoted.json();
    expect(quote).toMatchObject({ amountMinor: 2500, currency: "ZMW", chargeCurrency: "USD" });
    expect(rateFetches).toBe(2);
    const redeem = (client: SessionClient, ref: string) =>
      client.request("POST", "/api/billing/checkout", { reference: ref, amount: 1, currency: "KES", publication }, { origin });
    expect((await redeem(other, quote.reference)).statusCode).toBe(409);
    const expiryQuote = (await getQuote()).json();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(expiryQuote.expiresAt) + 1);
    try { expect((await redeem(owner, expiryQuote.reference)).statusCode).toBe(409); } finally { clock.mockRestore(); }

    expect((await redeem(owner, quote.reference)).json().checkoutUrl).toBe("https://checkout.paystack.com/billing");
    expect((await redeem(owner, quote.reference)).statusCode).toBe(409);


    const payload = JSON.stringify({ event: "charge.success", data: { reference: quote.reference } });
    reference = quote.reference;
    const webhook = (signature: string) => app.inject({ method: "POST", url: "/api/payments/paystack/webhook", payload,
      headers: { "content-type": "application/json", "x-paystack-signature": signature } });
    const signature = createHmac("sha512", secret).update(payload).digest("hex");
    expect((await webhook("bad")).statusCode).toBe(401);
    expect((await webhook(signature)).statusCode).toBe(400);
    verifiedAmount = 2500;
    expect((await webhook(signature)).statusCode).toBe(200);
    expect((await webhook(signature)).statusCode).toBe(200);
    expect((await owner.get("/api/billing")).json().payments).toEqual(expect.arrayContaining([expect.objectContaining({ reference, status: "paid" })]));
    expect((await other.get("/api/billing")).json().payments).toEqual([]);
    const statusPath = `/api/billing/storefront-publication/${reference}`;
    expect((await owner.get(statusPath)).json()).toMatchObject({ status: "waiting", paymentStatus: "paid" });
    expect((await other.get(statusPath)).statusCode).toBe(404);
    expect((await owner.get(storefrontPath)).json().publishedAt).toBeNull();
    const lifecycle = (event: string, data: unknown) => {
      const payload = JSON.stringify({ event, data });
      return app.inject({ method: "POST", url: "/api/payments/paystack/webhook", payload, headers: {
        "content-type": "application/json", "x-paystack-signature": createHmac("sha512", secret).update(payload).digest("hex"),
      } });
    };
    expect((await lifecycle("subscription.create", { subscription_code: "SUB_example" })).statusCode).toBe(200);
    expect((await owner.get("/api/billing")).json().subscription).toMatchObject({ status: "active" });
    expect((await owner.get(statusPath)).json()).toMatchObject({ status: "published" });
    expect((await owner.get(storefrontPath)).json().published).toMatchObject(draft);
    expect((await webhook(signature)).statusCode).toBe(200);
    expect((await owner.get(storefrontPath)).json().revision).toBe(publication.revision + 1);
    expect((await lifecycle("invoice.update", { subscription: { subscription_code: "SUB_example" }, paid: true, transaction: { reference: "renewal-1" } })).statusCode).toBe(200);
    expect((await lifecycle("invoice.update", { subscription: { subscription_code: "SUB_example" }, paid: true, transaction: { reference: "renewal-1" } })).statusCode).toBe(200);
    expect((await owner.get("/api/billing")).json().payments.filter((item: { reference: string }) => item.reference === "renewal-1")).toHaveLength(1);
    expect((await owner.request("POST", "/api/billing/manage", {}, { origin })).json().url).toBe("https://paystack.com/manage/subscriptions/example");
    remoteStatus = "non-renewing";
    expect((await lifecycle("subscription.not_renew", { subscription_code: "SUB_example" })).statusCode).toBe(200);
    expect((await owner.get("/api/billing")).json().subscription.status).toBe("non-renewing");
    rateTimestamp -= 10_000;
    expect((await getQuote()).statusCode).toBe(503);
  } finally {
    fetchStub.mockRestore();
    vi.unstubAllEnvs();
    await close();
  }
});

it("records a KES 3 admin checkout only after the signed Paystack webhook arrives", async () => {
  const origin = "https://tulivu.app";
  const secret = "sk_live_fixture";
  const adminEmail = "paystack-smoke@example.net";
  vi.stubEnv("PAYSTACK_SECRET_KEY", secret);
  vi.stubEnv("PAYSTACK_SMOKE_EMAIL", adminEmail);
  vi.stubEnv("PAYSTACK_SMOKE_UNTIL", new Date(Date.now() + 60_000).toISOString());
  const platformAdminIds: string[] = [];
  const { app, close } = await createTestHarness({
    authMode: "required", frontendUrl: origin, isProduction: true, platformAdminIds,
  });
  let reference = "";
  const fetchStub = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/transaction/initialize") {
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({ amount: 300, currency: "KES", email: adminEmail });
      expect(body.plan).toBeUndefined();
      reference = body.reference;
      return Response.json({ status: true, data: { reference, authorization_url: "https://checkout.paystack.com/smoke" } });
    }
    expect(url.pathname).toBe(`/transaction/verify/${reference}`);
    return Response.json({ status: true, data: { reference, status: "success", amount: 300, currency: "KES" } });
  });
  try {
    const admin = new SessionClient(app);
    const register = await admin.post("/api/auth/register", {
      email: adminEmail, password: "long-enough-password", organizationName: "Smoke test", displayName: "Smoke Tester",
    });
    expect(register.statusCode).toBe(201);
    expect((await admin.request("POST", "/api/billing/live-smoke", {}, { origin })).statusCode).toBe(404);
    platformAdminIds.push((await admin.get("/api/auth/me")).json().auth.userId);
    const business = await admin.post("/api/businesses", {
      name: "Test Atelier", description: "A small shop in Nairobi.", industry: "Retail",
      country: "Kenya", city: "Nairobi", targetCustomers: "Residents of Nairobi", defaultCurrency: "KES",
      websiteUrl: "", socialUrls: [], brandProfile: {},
    });
    expect(business.statusCode, business.body).toBe(201);
    const storefront = `/api/businesses/${business.json().business.id}/storefront`;
    const draft = { name: "Test Atelier", introduction: "Crafted locally", phone: "", whatsapp: "", blocks: [] };
    const publish = () => admin.request("PUT", storefront, { revision: 0, draft, publish: true }, { origin });
    expect((await publish()).statusCode).toBe(403);
    const saved = await admin.request("PUT", storefront, { revision: 0, draft }, { origin });
    expect(saved.statusCode).toBe(200);
    const checkout = await admin.request("POST", "/api/billing/live-smoke", {
      publication: { businessId: business.json().business.id, revision: saved.json().revision },
    }, { origin });
    expect(checkout.statusCode, checkout.body).toBe(200);
    expect((await admin.get("/api/billing")).json().payments[0].status).toBe("pending");

    const payload = JSON.stringify({ event: "charge.success", data: { reference } });
    const webhook = (signature: string) => app.inject({
      method: "POST", url: "/api/payments/paystack/webhook", payload,
      headers: { "content-type": "application/json", "x-paystack-signature": signature },
    });
    expect((await webhook("invalid")).statusCode).toBe(401);
    const signature = createHmac("sha512", secret).update(payload).digest("hex");
    expect((await webhook(signature)).statusCode).toBe(200);
    expect((await webhook(signature)).statusCode).toBe(200);
    expect((await admin.get(storefront)).json().published).toMatchObject(draft);
    expect((await admin.get(`/api/billing/storefront-publication/${reference}`)).json().status).toBe("published");
    expect((await admin.get("/api/billing")).json()).toMatchObject({
      liveSmokeAvailable: false, subscription: null, testBasicExpiresAt: expect.any(String),
      payments: [{ reference, amountMinor: 300, currency: "KES", status: "paid" }],
    });
  } finally {
    fetchStub.mockRestore();
    vi.unstubAllEnvs();
    await close();
  }
});
