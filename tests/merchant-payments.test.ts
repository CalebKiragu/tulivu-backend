import { createHmac, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createTestHarness, SessionClient } from "./helpers/app.js";

it("protects encrypted verification and accepts payment only after provider confirmation", async () => {
  const origin = "https://tulivu.app";
  const secret = "sk_test_fake";
  vi.stubEnv("MERCHANT_VERIFICATION_KEY", "ab".repeat(32));
  vi.stubEnv("PAYSTACK_SECRET_KEY", secret);
  const adminIds: string[] = [];
  const { app, close } = await createTestHarness({ authMode: "required", frontendUrl: origin, platformAdminIds: adminIds });
  const reference = randomUUID();
  let verifiedAmount = 1;
  const fetchStub = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === "/subaccount/ACCT_testmerch") return Response.json({ status: true, data: {
      active: true, is_verified: true, currency: "KES", subaccount_code: "ACCT_testmerch", account_name: "Test Merchant",
    } });
    if (path === "/transaction/initialize") {
      expect(JSON.parse(String(init?.body))).toMatchObject({ amount: 25000, currency: "KES", subaccount: "ACCT_testmerch", reference });
      return Response.json({ status: true, data: { reference, authorization_url: "https://checkout.paystack.com/test" } });
    }
    expect(path).toBe(`/transaction/verify/${reference}`);
    return Response.json({ status: true, data: { reference, status: "success", amount: verifiedAmount, currency: "KES" } });
  });
  try {
    async function register(email: string) {
      const client = new SessionClient(app);
      const result = await client.post("/api/auth/register", {
        email, password: "long-enough-password", displayName: "Test Merchant", organizationName: email,
      });
      expect(result.statusCode).toBe(201);
      return { client, id: result.json().auth.userId };
    }
    const owner = (await register("merchant@example.net")).client;
    const reviewer = await register("reviewer@example.net");
    adminIds.push(reviewer.id);
    const created = await owner.post("/api/businesses", {
      name: "Test Merchant", description: "Retail storefront used for tests", industry: "Retail", country: "Kenya", city: "Nairobi",
      targetCustomers: "Buyers in Nairobi", defaultCurrency: "KES", websiteUrl: "", socialUrls: [], brandProfile: {},
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().business.id;
    const store = `/api/businesses/${id}/storefront`;
    const verification = `/api/businesses/${id}/verification`;
    const draft = { name: "Test Merchant", introduction: "", phone: "", whatsapp: "",
      blocks: [{ type: "product", title: "Test product", description: "", price: "KES 250", amountMinor: 25000 }] };
    const write = (client: SessionClient, method: "PUT" | "POST", path: string, body: Record<string, unknown>) =>
      client.request(method, path, body, { origin });
    const saved = await write(owner, "PUT", store, { revision: 0, draft });
    const live = await write(owner, "POST", `${store}/publication`, { revision: 1, publish: true });
    const publicStore = `/api/storefronts/${saved.json().slug}`;
    const checkout = `${publicStore}/checkout`;
    expect((await app.inject(publicStore)).json().verified).toBe(false);
    const order = { reference, email: "buyer@example.net", productIndex: 0, publishedAt: live.json().publishedAt, amount: 1 };
    expect((await owner.post(checkout, order)).statusCode).toBe(409);

    const pdf = Buffer.from("%PDF-1.7\nsynthetic fixture\n%%EOF").toString("base64");
    const submission = {
      businessType: "sole_proprietor", legalName: "Test Merchant", representativeName: "Test Merchant",
      registrationNumber: "TEST-123", taxNumber: "TEST-456", registeredAddress: "Nairobi",
      authorized: true, documents: { identity: pdf, registration: pdf },
    };
    expect((await write(reviewer.client, "POST", verification, submission)).statusCode).toBe(404);
    expect((await write(owner, "POST", verification, submission)).statusCode).toBe(201);
    const queue = "/api/admin/merchant-verifications";
    expect((await owner.get(queue)).statusCode).toBe(403);
    const rows = (await reviewer.client.get(queue)).json().rows;
    const review = `${queue}/${rows[0].id}`;
    expect((await owner.get(`${review}/documents/identity`)).statusCode).toBe(403);
    expect((await reviewer.client.get(`${review}/documents/identity`)).headers["content-disposition"]).toContain("attachment");
    const approved = await write(reviewer.client, "POST", review, { decision: "approved", subaccount: "ACCT_testmerch" });
    expect(approved.statusCode, approved.body).toBe(200);
    expect((await app.inject(publicStore)).json().verified).toBe(true);
    expect((await owner.get(store)).json().verified).toBe(true);
    expect((await owner.post(checkout, order)).json().checkoutUrl).toBe("https://checkout.paystack.com/test");
    expect((await owner.post(checkout, order)).statusCode).toBe(409);
    const payment = `/api/payments/${reference}`;
    expect((await owner.get(payment)).json().status).toBe("pending");
    const event = JSON.stringify({ event: "charge.success", data: { reference } });
    const sendEvent = (signature: string) => app.inject({ method: "POST", url: "/api/payments/paystack/webhook", payload: event,
      headers: { "content-type": "application/json", "x-paystack-signature": signature } });
    const signature = createHmac("sha512", secret).update(event).digest("hex");
    expect((await sendEvent("wrong")).statusCode).toBe(401);
    expect((await sendEvent(signature)).statusCode).toBe(400);
    verifiedAmount = 25000;
    expect((await sendEvent(signature)).statusCode).toBe(200);
    expect((await sendEvent(signature)).statusCode).toBe(200);
    expect((await owner.get(payment)).json().status).toBe("paid");
  } finally {
    fetchStub.mockRestore();
    vi.unstubAllEnvs();
    await close();
  }
});
