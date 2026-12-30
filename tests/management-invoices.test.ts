import { expect, it, vi } from "vitest";
import { createTestHarness, SessionClient } from "./helpers/app.js";

it("finalizes one workspace invoice and initializes only the management fee", async () => {
  const origin = "https://tulivu.app";
  const platformAdminIds: string[] = [];
  const { app, close } = await createTestHarness({ authMode: "required", frontendUrl: origin, platformAdminIds });
  vi.stubEnv("PAYSTACK_SECRET_KEY", "sk_test_management");
  const fetchStub = vi.spyOn(globalThis, "fetch");
  try {
    async function register(email: string) {
      const client = new SessionClient(app);
      const response = await client.post("/api/auth/register", {
        email, password: "long-enough-password", displayName: "Billing fixture", organizationName: email,
      });
      expect(response.statusCode).toBe(201);
      return { client, auth: response.json().auth };
    }
    const owner = await register("management@example.net");
    const operator = await register("operator@example.net");
    platformAdminIds.push(operator.auth.userId);
    const invoiceInput = {
      organizationId: owner.auth.organizationId, month: "2025-01", complete: true,
      sources: [
        { provider: "Meta", account: "act_1", usdCents: 75_000, originalCurrency: "USD", originalAmount: "750", evidence: "Meta statement" },
        { provider: "Google", account: "2", usdCents: 75_000, originalCurrency: "USD", originalAmount: "750", evidence: "Google statement" },
      ],
    };
    const finalize = (client: SessionClient) => client.request("POST", "/api/admin/billing/management-invoices", invoiceInput, { origin });
    expect((await finalize(owner.client)).statusCode).toBe(403);
    const invoice = await finalize(operator.client);
    expect(invoice.statusCode, invoice.body).toBe(201);
    expect(invoice.json()).toMatchObject({ spendCents: 150000, feeCents: 17500, pricingVersion: "usd-marginal-v1" });
    expect((await finalize(operator.client)).statusCode).toBe(409);
    expect((await operator.client.get("/api/billing/management-invoices")).json().invoices).toEqual([]);
    const reference = invoice.json().reference;
    fetchStub.mockImplementation(async (_url, args) => {
      const body = JSON.parse(String(args?.body));
      expect(body).toMatchObject({ reference, amount: 17500, currency: "USD" });
      expect(body.plan).toBeUndefined();
      return Response.json({ status: true, data: { reference, authorization_url: "https://checkout.paystack.com/invoice" } });
    });
    const checkout = () => owner.client.request("POST", `/api/billing/management-invoices/${reference}/checkout`, {}, { origin });
    expect((await checkout()).json().checkoutUrl).toBe("https://checkout.paystack.com/invoice");
    expect((await checkout()).statusCode).toBe(409);
  } finally {
    fetchStub.mockRestore();
    vi.unstubAllEnvs();
    await close();
  }
});
