import { expect, it } from "vitest";
import { createTestHarness, SessionClient } from "./helpers/app.js";
import { renderStorefrontDocument, storefrontKeywords } from "../server/services/storefront-discovery.js";

it("isolates drafts, publishes a snapshot and rejects stale writes", async () => {
  const origin = "https://tulivu.app";
  const { app, close } = await createTestHarness({ authMode: "required", frontendUrl: origin });
  try {
    async function merchant(email: string) {
      const client = new SessionClient(app);
      const response = await client.post("/api/auth/register", {
        email, password: "valid-long-passphrase", displayName: "Test Merchant", organizationName: email, countryCode: "KE",
      });
      expect(response.statusCode).toBe(201);
      expect((await client.get("/api/auth/me")).json().auth.user.countryCode).toBe("KE");
      return client;
    }
    const owner = await merchant("storefront-owner@example.net");
    const other = await merchant("storefront-other@example.net");
    expect((await owner.get("/api/workspace/journey")).json()).toEqual({ stage: 0, businessId: null });
    expect((await app.inject("/api/workspace/journey")).statusCode).toBe(401);
    const business = await owner.post("/api/businesses", {
      name: "Test Atelier", description: "A small shop in Nairobi.", industry: "Retail",
      country: "Kenya", city: "Nairobi", targetCustomers: "Residents of Nairobi", defaultCurrency: "KES",
      websiteUrl: "", socialUrls: [], brandProfile: {},
    });
    expect(business.statusCode, business.body).toBe(201);
    expect((await owner.get("/api/workspace/journey")).json()).toEqual({ stage: 1, businessId: business.json().business.id });
    const path = `/api/businesses/${business.json().business.id}/storefront`;
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXw0AAAAASUVORK5CYII=", "base64");
    const upload = (client: SessionClient) => client.request("POST", `${path}/media`, png, { origin, "content-type": "image/png" });
    expect((await upload(other)).statusCode).toBe(404);
    const uploaded = await upload(owner);
    expect(uploaded.statusCode, uploaded.body).toBe(201);
    const id = uploaded.json().id;
    expect((await other.get(`${path}/media/${id}`)).statusCode).toBe(404);
    expect((await owner.get(`${path}/media/${id}`)).rawPayload.equals(png)).toBe(true);
    const theme = { accent: "#81253e", surface: "#fffdf6", font: "serif", scale: "large", alignment: "center", galleryPosition: "before", bannerPosition: "bottom" };
    const draft = { name: "Test Atelier", introduction: "Crafted locally", phone: "", whatsapp: "",
      blocks: [{ type: "about", title: "Our story", description: "", layout: "side" }], logo: id, banner: id, gallery: [id], theme };
    const put = (revision: number, content = draft) => owner.request("PUT", path, { revision, draft: content }, { origin });
    const publish = (revision: number, publish = true) =>
      owner.request("POST", `${path}/publication`, { revision, publish }, { origin });
    expect((await other.get(path)).statusCode).toBe(404);
    expect((await other.request("PUT", path, { revision: 0, draft }, { origin })).statusCode).toBe(404);
    expect((await owner.request("PUT", path, { revision: 0, draft }, { origin: "https://outside.example" })).statusCode).toBe(403);
    expect((await put(0, { ...draft, whatsapp: "javascript:alert(1)" })).statusCode).toBe(400);
    expect((await put(0, { ...draft, theme: { ...theme, accent: "url(https://outside.example)" } })).statusCode).toBe(400);
    expect((await put(0, { ...draft, logo: id.replace(/\.png$/, ".mp4") })).statusCode).toBe(400);

    const saved = await put(0);
    expect(saved.statusCode, saved.body).toBe(200);
    const url = `/api/storefronts/${saved.json().slug}`;
    expect((await app.inject(url)).statusCode).toBe(404);
    expect((await app.inject(`${url}/media/${id}`)).statusCode).toBe(404);
    expect((await publish(1)).statusCode).toBe(200);
    expect((await owner.get("/api/workspace/journey")).json()).toEqual({ stage: 2, businessId: business.json().business.id });
    expect((await other.get("/api/workspace/journey")).json()).toEqual({ stage: 0, businessId: null });
    const partial = await app.inject({ url: `${url}/media/${id}`, headers: { range: "bytes=0-7" } });
    expect(partial.statusCode).toBe(206);
    expect(partial.rawPayload.equals(png.subarray(0, 8))).toBe(true);
    const publicResponse = await app.inject(url);
    expect(publicResponse.json()).toMatchObject({ content: draft });
    expect(publicResponse.headers["set-cookie"]).toBeUndefined();
    expect(publicResponse.headers["cache-control"]).toContain("public");
    expect((await put(1)).statusCode).toBe(409);
    expect((await put(2, { ...draft, name: "Unpublished change" })).statusCode).toBe(200);
    expect((await app.inject(url)).json().content.name).toBe("Test Atelier");
    const claim = (client: SessionClient, target: string, revision: number, hostname: string) =>
      client.request("POST", `${target}/hostname`, { revision, hostname }, { origin });
    expect((await claim(owner, path, 3, "a-p-i")).statusCode).toBe(400);
    expect((await claim(other, path, 3, "atelier")).statusCode).toBe(404);
    expect((await claim(owner, path, 3, "atelier")).json().hostnameSlug).toBe("atelier");
    expect((await app.inject("/api/storefronts/atelier")).json().content.name).toBe("Test Atelier");
    expect((await owner.get("/api/storefront-editor/atelier")).json()).toEqual({ businessId: business.json().business.id });
    expect((await other.get("/api/storefront-editor/atelier")).statusCode).toBe(404);
    expect((await app.inject("/api/storefront-editor/atelier")).statusCode).toBe(401);
    const beforePivot = (await owner.get(path)).json().search;
    expect(beforePivot.published).toMatchObject({ source: "automatic", keywords: expect.arrayContaining(["atelier"]) });
    const pivot = { ...draft, name: "New Atelier", keywords: ["Nairobi artisan gifts", "Handmade homewares"] };
    const publishPivot = (revision: number, content: typeof pivot) =>
      owner.request("PUT", path, { revision, draft: content, publish: true }, { origin });
    expect((await publishPivot(4, { ...pivot, keywords: Array.from({ length: 9 }, (_, index) => `Phrase ${index}`) })).statusCode).toBe(400);
    const pivoted = await publishPivot(4, pivot);
    expect(pivoted.statusCode, pivoted.body).toBe(200);
    expect(pivoted.json().search.published).toEqual({ source: "custom", keywords: ["nairobi artisan gifts", "handmade homewares"] });
    expect((await app.inject("/api/storefronts/atelier")).json().content.name).toBe("New Atelier");
    expect((await publishPivot(4, pivot)).statusCode).toBe(409);
    const discovery = "/api/storefront-discovery/atelier.tulivu.app";
    const sitemap = await app.inject(`${discovery}/sitemap.xml`);
    expect(sitemap.statusCode).toBe(200);
    expect(sitemap.body).toContain("<loc>https://atelier.tulivu.app/</loc>");
    expect((await app.inject(`${discovery}/robots.txt`)).body).toContain("Sitemap: https://atelier.tulivu.app/sitemap.xml");

    const second = await other.post("/api/businesses", {
      name: "Another shop", description: "A small shop in Nairobi.", industry: "Retail", country: "Kenya",
      city: "Nairobi", targetCustomers: "Residents of Nairobi", defaultCurrency: "KES", websiteUrl: "",
      socialUrls: [], brandProfile: {},
    });
    const secondPath = `/api/businesses/${second.json().business.id}/storefront`;
    expect((await other.request("PUT", secondPath, { revision: 0, draft }, { origin })).statusCode).toBe(400);
    expect((await other.request("PUT", secondPath, { revision: 0, draft: { ...draft, logo: undefined, banner: undefined, gallery: [] } }, { origin })).statusCode).toBe(200);
    expect((await claim(other, secondPath, 1, "atelier")).statusCode).toBe(409);
    expect((await claim(other, secondPath, 1, "ate-l1er")).statusCode).toBe(409);
    expect((await publish(5, false)).statusCode).toBe(200);
    expect((await app.inject(url)).statusCode).toBe(404);
    expect((await app.inject(`${url}/media/${id}`)).statusCode).toBe(404);
    expect((await app.inject("/api/storefronts/atelier")).statusCode).toBe(404);
    expect((await app.inject(`${discovery}/`)).statusCode).toBe(404);
  } finally {
    await close();
  }
});

it("renders published HTML and metadata for crawlers without executable merchant markup", () => {
  const shell = '<head><!-- search-head-start --><!-- search-head-end --></head><body><!-- root-content-start --><!-- root-content-end --></body>';
  const content = { name: '<script>alert("test")</script>', introduction: "Handmade cookies in Mombasa", phone: "", whatsapp: "", blocks: [] };
  const url = new URL("https://cookies.tulivu.app/");
  expect(storefrontKeywords(content)).toContain("cookies");
  expect(storefrontKeywords({ ...content, keywords: ["Chocolate cookies", "chocolate cookies"] })).toEqual(["chocolate cookies"]);
  const rendered = renderStorefrontDocument(shell, content, url, "cookies", true);
  expect(rendered).toContain('<link rel="canonical" href="https://cookies.tulivu.app/">');
  expect(rendered).toContain("<p>Handmade cookies in Mombasa</p>");
  expect(rendered).toContain('<script type="application/ld+json">');
  expect(rendered).not.toContain('<script>alert("test")</script>');
});
