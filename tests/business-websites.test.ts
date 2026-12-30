import { Resolver } from "node:dns/promises";
import { expect, it, vi } from "vitest";
import { isBusinessDestination } from "../server/services/business-websites.js";
import { createTestHarness, SessionClient } from "./helpers/app.js";

it("connects, verifies and disconnects an external website within its business", async () => {
  const origin = "https://tulivu.app";
  const { app, db, close } = await createTestHarness({ authMode: "required", frontendUrl: origin });
  const dns = vi.spyOn(Resolver.prototype, "resolveTxt").mockResolvedValue([]);
  try {
    async function createOwner(email: string) {
      const client = new SessionClient(app);
      const user = await client.post("/api/auth/register", {
        email, displayName: "Website Tester", organizationName: "Website Tests", password: "test-password-very-long",
      });
      expect(user.statusCode).toBe(201);
      return client;
    }

    const owner = await createOwner("website-owner@example.net");
    const other = await createOwner("website-other@example.net");
    const business = await owner.post("/api/businesses", {
      name: "Store", description: "A small shop in Nairobi.", industry: "Retail", country: "Kenya",
      city: "Nairobi", targetCustomers: "Residents of Nairobi", defaultCurrency: "KES",
      websiteUrl: "", socialUrls: [], brandProfile: {},
    });
    expect(business.statusCode).toBe(201);
    const businessId = business.json().business.id;
    const path = `/api/businesses/${businessId}/website`;
    const write = (url: string) => owner.request("PUT", path, { url }, { origin });
    const verify = () => owner.request("POST", `${path}/verify`, {}, { origin });

    expect((await other.get(path)).statusCode).toBe(404);
    for (const unsafe of ["http://shop.example.net", "https://127.0.0.1/", "https://www.tulivu.app/", "https://user@shop.example.net/"]) {
      expect((await write(unsafe)).statusCode).toBe(400);
    }
    const pending = (await write("https://shop.example.net/collections/new")).json().website;
    expect(pending).toMatchObject({ verifiedAt: null, hostname: "shop.example.net" });
    expect(await isBusinessDestination(db, businessId, pending.url, origin)).toBe(false);
    expect((await verify()).statusCode).toBe(409);
    dns.mockResolvedValue([[pending.record.value.slice(0, 22), pending.record.value.slice(22)]]);
    const confirmed = await verify();
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    expect(await isBusinessDestination(db, businessId, "https://shop.example.net/products/a?utm_source=meta", origin)).toBe(true);
    expect(await isBusinessDestination(db, businessId, "https://shop.example.net.other.net/", origin)).toBe(false);
    expect(dns).toHaveBeenCalledWith("_tulivu-verification.shop.example.net.");
    expect((await write("https://shop.example.net/collections/sale")).json().website).toMatchObject({
      verifiedAt: confirmed.json().website.verifiedAt, record: pending.record,
    });
    const changed = (await write("https://www.example.net/")).json().website;
    expect(changed.verifiedAt).toBeNull();
    expect(changed.record.value).not.toBe(pending.record.value);
    expect((await verify()).statusCode).toBe(409);
    expect((await owner.request("DELETE", path, undefined, { origin })).statusCode).toBe(204);
    expect((await owner.get(path)).json()).toEqual({ website: null });
    expect(await isBusinessDestination(db, businessId, pending.url, origin)).toBe(false);
  } finally {
    dns.mockRestore();
    await close();
  }
});
