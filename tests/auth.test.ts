import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestHarness, SessionClient, bodyOf, type TestHarness } from "./helpers/app.js";

interface AuthPayload {
  auth: {
    userId: string;
    organizationId: string;
    ownerId: string;
    role: string;
    tourPending: boolean;
    user: { email: string; displayName: string };
    organization: { name: string; slug: string; timezone: string };
  };
}

let harness: TestHarness;
let anonymous: SessionClient;

beforeAll(async () => {
  harness = await createTestHarness({ authMode: "required", frontendUrl: "https://tulivu.app" });
  anonymous = new SessionClient(harness.app);
});

afterAll(async () => {
  await harness.close();
});

describe("authentication acceptance", () => {
  it("clears the cookie on sign-out and accepts repeated sign-outs", async () => {
    const client = new SessionClient(harness.app);
    expect((await client.post("/api/auth/register", {
      email: "signout@example.com", password: "correct-horse-battery",
      displayName: "Sign-out Owner", organizationName: "Sign-out Workspace",
    })).statusCode).toBe(201);
    expect((await client.request("POST", "/api/auth/logout", {}, { origin: "https://outside.example" })).statusCode).toBe(403);
    expect((await client.get("/api/auth/me")).statusCode).toBe(200);
    expect((await client.request("POST", "/api/auth/logout", {}, { origin: "https://tulivu.app" })).statusCode).toBe(200);
    expect((await client.get("/api/auth/me")).statusCode).toBe(401);
    expect((await client.post("/api/auth/logout")).statusCode).toBe(200);
    expect((await anonymous.post("/api/auth/logout")).statusCode).toBe(200);
  });

  it("blocks workspace requests when authentication is required", async () => {
    const response = await anonymous.get("/api/overview");
    expect(response.statusCode).toBe(401);
    expect(bodyOf<{ error: { code: string } }>(response).error.code).toBe("unauthorized");
  });

  it("lets signed-out users reach the Google sign-in entry points", async () => {
    const start = await anonymous.get("/api/auth/google");
    expect(start.statusCode).toBe(503);
    expect(bodyOf<{ error: { code: string } }>(start).error.code).toBe("not_configured");

    const callback = await anonymous.get("/api/auth/google/callback");
    expect(callback.statusCode).toBe(400);
    expect(bodyOf<{ error: { code: string } }>(callback).error.code).toBe("oauth_invalid");
  });

  it("registers an owner, keeps a session and exposes the active organization", async () => {
    const owner = new SessionClient(harness.app);
    const registered = await owner.post("/api/auth/register", {
      email: "owner@example.com",
      password: "correct-horse-battery",
      displayName: "Ada Owner",
      organizationName: "Ada Wellness",
      timezone: "Africa/Nairobi",
    });
    expect(registered.statusCode).toBe(201);
    const registeredBody = bodyOf<AuthPayload>(registered).auth;
    expect(registeredBody.role).toBe("owner");
    expect(registeredBody.tourPending).toBe(true);
    expect(registeredBody.ownerId).toBe(registeredBody.userId);

    const me = await owner.get("/api/auth/me");
    expect(me.statusCode).toBe(200);
    expect(bodyOf<AuthPayload>(me).auth.user.email).toBe("owner@example.com");

    const dismiss = "/api/auth/product-tour/dismiss";
    expect((await anonymous.post(dismiss)).statusCode).toBe(401);
    expect((await owner.post(dismiss)).statusCode).toBe(403);
    expect((await owner.request("POST", dismiss, {}, { origin: "https://tulivu.app" })).statusCode).toBe(204);
    expect((await owner.get("/api/auth/me")).json().auth.tourPending).toBe(false);

    const reset = await owner.post("/api/demo/reset");
    expect(reset.statusCode).toBe(403);
    expect((await owner.get("/api/auth/me")).statusCode).toBe(200);
    expect(bodyOf<AuthPayload>(me).auth.organization.name).toBe("Ada Wellness");
  });

  it("rejects duplicate emails and bad passwords", async () => {
    const duplicate = await anonymous.post("/api/auth/register", {
      email: "owner@example.com",
      password: "another-long-password",
      displayName: "Someone Else",
      organizationName: "Other Workspace",
    });
    expect(duplicate.statusCode).toBe(409);
    const badLogin = await anonymous.post("/api/auth/login", {
      email: "owner@example.com",
      password: "wrong-password",
    });
    expect(badLogin.statusCode).toBe(401);
  });

  it("lets an owner add staff, then enforces role boundaries", async () => {
    const owner = new SessionClient(harness.app);
    await owner.post("/api/auth/login", { email: "owner@example.com", password: "correct-horse-battery" });
    const created = await owner.post("/api/auth/staff", {
      email: "staff@example.com",
      password: "staff-long-password",
      displayName: "Sam Staff",
      role: "staff",
    });
    expect(created.statusCode).toBe(201);

    const staff = new SessionClient(harness.app);
    const login = await staff.post("/api/auth/login", {
      email: "staff@example.com",
      password: "staff-long-password",
    });
    expect(login.statusCode).toBe(200);
    expect(bodyOf<AuthPayload>(login).auth.role).toBe("staff");
    const forbidden = await staff.post("/api/auth/staff", {
      email: "another@example.com",
      password: "another-long-password",
      displayName: "Another",
    });
    expect(forbidden.statusCode).toBe(403);
  });

  it("isolates operation records between registered organizations", async () => {
    const ownerA = new SessionClient(harness.app);
    const ownerB = new SessionClient(harness.app);
    await ownerA.post("/api/auth/register", {
      email: "org-a@example.com",
      password: "org-a-long-password",
      displayName: "Owner A",
      organizationName: "Org A",
    });
    await ownerB.post("/api/auth/register", {
      email: "org-b@example.com",
      password: "org-b-long-password",
      displayName: "Owner B",
      organizationName: "Org B",
    });

    const businessInput = {
      name: "Merchant workspace business",
      description: "An independently configured merchant workspace.",
      industry: "Retail",
      country: "Kenya",
      targetCustomers: "Online retail shoppers",
    };
    for (const client of [ownerA, ownerB]) {
      const list = await client.get("/api/businesses");
      expect(list.statusCode).toBe(200);
      expect(list.json().businesses).toEqual([]);
      expect((await client.post("/api/businesses", businessInput)).statusCode).toBe(201);
    }
    const customerA = bodyOf<{ customer: { id: string } }>(
      await ownerA.post("/api/operations/customers", { name: "Ada Customer" }),
    ).customer;
    const listB = bodyOf<{ customers: Array<{ id: string }> }>(await ownerB.get("/api/operations/customers"));
    expect(listB.customers.map((row) => row.id)).not.toContain(customerA.id);
    const crossTenant = await ownerB.post("/api/operations/bookings", {
      customerId: customerA.id,
      staffId: "00000000-0000-4000-8000-000000000000",
      serviceId: "00000000-0000-4000-8000-000000000000",
      startsAt: "2026-11-23T09:00:00+03:00",
    });
    expect(crossTenant.statusCode).toBe(404);
  });
});

describe("Google sign-in return location", () => {
  it("returns to the requested workspace path and rejects external destinations", async () => {
    const googleHarness = await createTestHarness({
      authMode: "required",
      frontendUrl: "https://tulivu.app",
      google: { clientId: "test-client", clientSecret: "test-secret", callbackUrl: "https://api.tulivu.app/api/auth/google/callback" },
    });
    const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "test-token" });
      if (String(input) === "https://openidconnect.googleapis.com/v1/userinfo") {
        return Response.json({ sub: "test-sub", email: "google-test@example.com", email_verified: true });
      }
      throw new Error("Unexpected provider request");
    });
    try {
      for (const [returnTo, expected] of [
        ["/app/campaigns/123?tab=creative#assets", "https://tulivu.app/app/campaigns/123?tab=creative#assets"],
        ["//example.com/app", "https://tulivu.app/app/overview"],
        ["/app/%2e%2e/auth", "https://tulivu.app/app/overview"],
      ]) {
        const client = new SessionClient(googleHarness.app);
        const start = await client.get(`/api/auth/google?${new URLSearchParams({ returnTo: returnTo! })}`);
        expect(start.statusCode).toBe(302);
        const state = new URL(start.headers.location!).searchParams.get("state")!;
        const callback = await client.get(`/api/auth/google/callback?code=stub&state=${state}`);
        expect(callback.statusCode).toBe(302);
        expect(callback.headers.location).toBe(expected);
        expect((await client.get("/api/auth/me")).statusCode).toBe(200);
      }
    } finally {
      provider.mockRestore();
      await googleHarness.close();
    }
  });
});
