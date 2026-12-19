import type { FastifyInstance } from "fastify";
import type { Database } from "../db/client.js";
import { getPublishedStorefront, storefrontContent } from "./storefronts.js";

type StoreContent = typeof storefrontContent._output;
const publicCache = "public, no-cache";
const fallbackShell = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><!-- search-head-start --><!-- search-head-end --></head><body><main><!-- root-content-start --><!-- root-content-end --></main></body></html>';

const escape = (text: string) => text.replace(/[&<>"']/g, (character) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character);
const stopWords = new Set("about been best business contact could from good have here into made more only other over page products services shop store than that their them then there these they this those very were what when where which will with would your".split(" "));

export function storefrontKeywords(content: StoreContent) {
  if (content.keywords?.length) {
    return [...new Set(content.keywords.map((value) => value.toLocaleLowerCase("en")))];
  }
  const counts = new Map<string, number>();
  const sources = [content.name, content.introduction, ...content.blocks.flatMap((block) => [block.title, block.description])];
  for (const source of sources) {
    for (const word of source.toLocaleLowerCase("en").match(/[\p{L}\p{M}][\p{L}\p{M}\p{N}-]{2,}/gu) ?? []) {
      if (word.length <= 64 && !stopWords.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
    }
  }
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([word]) => word);
}

export function storefrontSearch(draft: unknown, published?: unknown) {
  const describe = (value: unknown) => {
    const parsed = storefrontContent.safeParse(value);
    if (!parsed.success) return null;
    return { keywords: storefrontKeywords(parsed.data), source: parsed.data.keywords?.length ? "custom" : "automatic" };
  };
  return { draft: describe(draft), published: describe(published) };
}

export function renderStorefrontDocument(shell: string, content: StoreContent, canonical: URL, slug: string, indexable: boolean) {
  const summary = (content.introduction || content.blocks.find((block) => block.description)?.description || content.name)
    .replace(/\s+/g, " ").slice(0, 160).trim();
  const media = (id: string) => new URL(`/api/storefronts/${encodeURIComponent(slug)}/media/${encodeURIComponent(id)}`, canonical).href;
  const imageId = [content.banner, content.logo, ...(content.gallery ?? []), ...content.blocks.flatMap((block) => block.media ?? [])]
    .find((id) => id && /\.(jpg|png|webp)$/.test(id));
  const image = imageId ? media(imageId) : undefined;
  const metadata = {
    type: "website", title: content.name, description: summary, url: canonical.href, image,
  };
  const graph = [
    { "@type": "WebPage", "@id": canonical.href, url: canonical.href, name: content.name, description: summary,
      about: { "@id": canonical.href + "#business" }, keywords: storefrontKeywords(content), ...(image ? { image } : {}) },
    { "@type": "Organization", "@id": canonical.href + "#business", name: content.name, url: canonical.href,
      ...(content.logo ? { logo: media(content.logo) } : {}), ...(content.phone ? { telephone: content.phone } : {}) },
    ...(content.blocks.length ? [{ "@type": "ItemList", itemListElement: content.blocks.map((block, index) => ({
      "@type": "ListItem", position: index + 1, item: { "@type": "Thing", name: block.title, description: block.description },
    })) }] : []),
  ];
  const title = `<title>${escape(content.name)}</title>`;
  const tags = [
    title,
    `<meta name="description" content="${escape(summary)}">`,
    `<meta name="robots" content="${indexable ? "index,follow,max-image-preview:large" : "noindex,nofollow"}">`,
    `<link rel="canonical" href="${escape(canonical.href)}">`,
    ...(content.logo ? [`<link rel="icon" href="${escape(media(content.logo))}">`] : []),
    ...Object.entries(metadata).flatMap(([name, value]) => value
      ? [`<meta property="og:${name}" content="${escape(value)}">`] : []),
    `<meta name="twitter:card" content="${image ? "summary_large_image" : "summary"}">`,
    `<script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@graph": graph }).replaceAll("<", "\\u003c")}</script>`,
  ].join("\n");
  const picture = (id: string) => `<img src="${escape(media(id))}" alt="" width="320" height="320" loading="lazy">`;
  const body = `<article class="mx-auto max-w-4xl px-5 py-8">
    ${content.banner ? picture(content.banner) : ""}
    <h1>${escape(content.name)}</h1>
    <p>${escape(content.introduction)}</p>
    ${content.phone ? `<p><a href="tel:${escape(content.phone)}">Call ${escape(content.phone)}</a></p>` : ""}
    ${content.whatsapp ? `<p><a href="https://wa.me/${escape(content.whatsapp.slice(1))}">Enquire on WhatsApp</a></p>` : ""}
    ${content.blocks.map((block) => `<section><h2>${escape(block.title)}</h2><p>${escape(block.description)}</p>
      ${block.type === "product" && block.price ? `<p>${escape(block.price)}</p>` : ""}
      ${(block.media ?? []).filter((id) => !/\.(mp4|webm)$/.test(id)).map(picture).join("")}</section>`).join("")}
    ${content.gallery?.length ? `<section><h2>Gallery</h2>${content.gallery.filter((id) => !/\.(mp4|webm)$/.test(id)).map(picture).join("")}</section>` : ""}
  </article>`;
  return shell.replace(/<!-- search-head-start -->[\s\S]*?<!-- search-head-end -->/, () => tags)
    .replace(/<!-- root-content-start -->[\s\S]*?<!-- root-content-end -->/, () => body);
}

export function registerStorefrontDiscovery(app: FastifyInstance, db: Database, frontendUrl: string | null) {
  const domain = frontendUrl === "https://dev.tulivu.app" ? "dev.tulivu.app" : "tulivu.app";
  const indexable = frontendUrl === "https://tulivu.app";
  let cachedShell: { html: string; expiresAt: number } | undefined;
  let loadingShell: Promise<string> | undefined;
  function loadShell() {
    if (cachedShell && cachedShell.expiresAt > Date.now()) return Promise.resolve(cachedShell.html);
    if (frontendUrl !== `https://${domain}`) return Promise.resolve(fallbackShell);
    loadingShell ??= fetch(new URL("/index.html", frontendUrl), {
      redirect: "error", signal: AbortSignal.timeout(1800), headers: { accept: "text/html" },
    }).then(async (response) => {
      if (!response.ok) return cachedShell?.html ?? fallbackShell;
      let html = await response.text();
      if (!html.includes("<!-- search-head-start -->")) {
        html = html.replace(/<meta\s+name="description"[^>]*>/i, "")
          .replace(/<title>[\s\S]*?<\/title>/i, "<!-- search-head-start --><!-- search-head-end -->")
          .replace('<div id="root"></div>', '<div id="root"><!-- root-content-start --><!-- root-content-end --></div>');
      }
      if (!html.includes("<!-- search-head-start -->") || !html.includes("<!-- root-content-start -->")) {
        return cachedShell?.html ?? fallbackShell;
      }
      cachedShell = { html, expiresAt: Date.now() + 30_000 };
      return html;
    }).catch(() => cachedShell?.html ?? fallbackShell).finally(() => { loadingShell = undefined; });
    return loadingShell;
  }

  app.get<{ Params: { host: string; "*": string } }>("/api/storefront-discovery/:host/*", async (request, reply) => {
    const host = request.params.host.toLowerCase();
    const path = request.params["*"];
    const slug = host.slice(0, -(domain.length + 1));
    if (!host.endsWith(`.${domain}`) || !/^[a-z][a-z0-9-]{2,31}$/.test(slug)) return reply.code(404).send();
    const record = await getPublishedStorefront(db, slug);
    const content = storefrontContent.safeParse(record?.content);
    if (!record || record.hostnameSlug !== slug || !content.success) {
      return reply.header("X-Robots-Tag", "noindex").header("Cache-Control", "no-store").code(404)
        .type("text/html; charset=utf-8").send("<!doctype html><title>Storefront unavailable</title><h1>Storefront unavailable</h1>");
    }
    const canonical = new URL(`https://${slug}.${domain}/`);
    reply.header("Cache-Control", publicCache);
    if (!indexable) reply.header("X-Robots-Tag", "noindex, nofollow");
    if (path === "robots.txt") {
      return reply.type("text/plain; charset=utf-8").send(indexable
        ? `User-agent: *\nDisallow: /api/\nAllow: /api/storefronts/${slug}$\nAllow: /api/storefronts/${slug}/media/\nSitemap: ${canonical.href}sitemap.xml\n`
        : "User-agent: *\nDisallow: /\n");
    }
    if (path === "sitemap.xml" && indexable) {
      return reply.type("application/xml; charset=utf-8").send(
        `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${canonical.href}</loc><lastmod>${new Date(record.publishedAt!).toISOString()}</lastmod></url></urlset>`);
    }
    if (path !== "" && path !== "shop" && path !== "shop/") return reply.code(404).send();
    return reply.type("text/html; charset=utf-8").send(renderStorefrontDocument(await loadShell(), content.data, canonical, slug, indexable));
  });
}
