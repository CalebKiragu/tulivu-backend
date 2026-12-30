import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";
import { and, eq, isNotNull } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { businessWebsites, storefronts } from "../db/schema.js";

export function campaignWebsite(value: string) {
  try {
    const url = new URL(value);
    const host = url.hostname;
    if (url.protocol !== "https:" || url.port || url.username || url.password || isIP(host) ||
        host.length > 230 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/i.test(host) ||
        /\.(?:localhost|local|internal|test|example|invalid|onion|lan|home|arpa)$/.test(host)) return null;
    return url;
  } catch {
    return null;
  }
}

export function tulivuHostname(host: string) {
  return host === "tulivu.app" || host.endsWith(".tulivu.app");
}

export function websiteRecord(hostname: string, token: string) {
  return { name: `_tulivu-verification.${hostname}`, value: `tulivu-site-verification=${token}` };
}

export async function hasWebsiteProof(hostname: string, token: string) {
  const record = websiteRecord(hostname, token);
  const resolver = new Resolver({ timeout: 2000, tries: 1 });
  try {
    const records = await resolver.resolveTxt(`${record.name}.`);
    return records.some((chunks) => chunks.join("") === record.value);
  } catch (error) {
    if (["ENOTFOUND", "ENODATA"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

export async function readBusinessWebsite(db: Pick<Database, "select">, businessId: string) {
  const [website] = await db.select().from(businessWebsites).where(eq(businessWebsites.businessId, businessId));
  return website;
}

export async function isBusinessDestination(
  db: Pick<Database, "select">, businessId: string, destination: string, frontendUrl?: string | null,
) {
  const url = campaignWebsite(destination);
  if (!url) return false;
  if (tulivuHostname(url.hostname)) {
    const [storefront] = await db.select({
      slug: storefronts.slug, hostnameSlug: storefronts.hostnameSlug,
    }).from(storefronts).where(and(eq(storefronts.businessId, businessId), isNotNull(storefronts.publishedAt)));
    if (!storefront) return false;
    const domain = frontendUrl === "https://dev.tulivu.app" ? "dev.tulivu.app" : "tulivu.app";
    if (url.hostname === domain) {
      return [storefront.slug, storefront.hostnameSlug].some((slug) =>
        slug && (url.pathname === `/shop/${slug}` || url.pathname === `/shop/${slug}/`));
    }
    return Boolean(storefront.hostnameSlug && url.hostname === `${storefront.hostnameSlug}.${domain}`);
  }
  const website = await readBusinessWebsite(db, businessId);
  return Boolean(website?.verifiedAt && website.hostname === url.hostname);
}
