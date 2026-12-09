import { expect, it } from "vitest";
import { createTestHarness, SessionClient } from "./helpers/app.js";

it("isolates drafts, publishes a snapshot and rejects stale writes", async () => {
  const origin = "https://tulivu.app";
  const { app, close } = await createTestHarness({ authMode: "required", frontendUrl: origin });
  try {
    async function merchant(email: string) {
      const client = new SessionClient(app);
      const response = await client.post("/api/auth/register", {
        email, password: "valid-long-passphrase", displayName: "Test Merchant", organizationName: email,
      });
      expect(response.statusCode).toBe(201);
      return client;
    }
    const owner = await merchant("storefront-owner@example.net");
    const other = await merchant("storefront-other@example.net");
    const business = await owner.post("/api/businesses", {
      name: "Test Atelier", description: "A small shop in Nairobi.", industry: "Retail",
      country: "Kenya", city: "Nairobi", targetCustomers: "Residents of Nairobi", defaultCurrency: "KES",
      websiteUrl: "", socialUrls: [], brandProfile: {},
    });
    expect(business.statusCode, business.body).toBe(201);
    const path = `/api/businesses/${business.json().business.id}/storefront`;
    const draft = { name: "Test Atelier", introduction: "Crafted locally", phone: "", whatsapp: "", blocks: [] };
    const put = (revision: number, content = draft) => owner.request("PUT", path, { revision, draft: content }, { origin });
    const publish = (revision: number, publish = true) =>
      owner.request("POST", `${path}/publication`, { revision, publish }, { origin });
    expect((await other.get(path)).statusCode).toBe(404);
    expect((await other.request("PUT", path, { revision: 0, draft }, { origin })).statusCode).toBe(404);
    expect((await owner.request("PUT", path, { revision: 0, draft }, { origin: "https://outside.example" })).statusCode).toBe(403);
    expect((await put(0, { ...draft, whatsapp: "javascript:alert(1)" })).statusCode).toBe(400);

    const saved = await put(0);
    expect(saved.statusCode, saved.body).toBe(200);
    const url = `/api/storefronts/${saved.json().slug}`;
    expect((await app.inject(url)).statusCode).toBe(404);
    expect((await publish(1)).statusCode).toBe(200);
    const publicResponse = await app.inject(url);
    expect(publicResponse.json()).toMatchObject({ content: draft });
    expect(publicResponse.headers["set-cookie"]).toBeUndefined();
    expect(publicResponse.headers["cache-control"]).toContain("public");
    expect((await put(1)).statusCode).toBe(409);
    expect((await put(2, { ...draft, name: "Unpublished change" })).statusCode).toBe(200);
    expect((await app.inject(url)).json().content.name).toBe("Test Atelier");
    expect((await publish(3, false)).statusCode).toBe(200);
    expect((await app.inject(url)).statusCode).toBe(404);
  } finally {
    await close();
  }
});
