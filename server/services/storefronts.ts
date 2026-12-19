import { and, eq, isNotNull, or } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../db/client.js";
import { merchantVerifications, storefronts } from "../db/schema.js";

import { storefrontMediaId } from "./storefront-media.js";

const media = z.array(storefrontMediaId).max(8).optional();
const shortText = z.string().trim().min(1).max(120);
const description = z.string().trim().max(2000);
const phone = z.string().trim().regex(/^(\+\d{7,15})?$/);
const blockSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("about"), title: shortText, description, media }),
  z.object({ type: z.literal("product"), title: shortText, description, media, price: z.string().trim().max(60), amountMinor: z.number().int().min(100).max(100_000_000).optional() }),
  z.object({ type: z.literal("location"), title: shortText, description, media }),
]);
export const storefrontContent = z.object({
  name: shortText,
  introduction: description,
  phone,
  whatsapp: phone,
  gallery: media,
  blocks: z.array(blockSchema).max(30),
});
export const saveStorefront = z.object({
  revision: z.number().int().nonnegative(),
  draft: storefrontContent,
});
export const changePublication = z.object({ revision: z.number().int().positive(), publish: z.boolean() });

const reserved = [
  "admin", "api", "app", "auth", "billing", "checkout", "dev", "dev-api", "help",
  "login", "mail", "payments", "secure", "staging", "status", "support", "tulivu", "www",
];
function hostnameKey(value: string) {
  return value.replace(/-/g, "").replace(/rn/g, "m").replace(/0/g, "o")
    .replace(/[1il]/g, "l").replace(/3/g, "e").replace(/5/g, "s").replace(/7/g, "t");
}
const reservedKeys = new Set(reserved.map(hostnameKey));
export const claimHostname = z.object({
  revision: z.number().int().positive(),
  hostname: z.string().trim().toLowerCase().min(3).max(32)
    .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/, "Use ASCII letters, digits and single hyphens.")
    .refine((value) => hostnameKey(value).length >= 3 && !reservedKeys.has(hostnameKey(value)), "This name is reserved."),
}).transform(({ revision, hostname }) => ({ revision, hostname, key: hostnameKey(hostname) }));

export async function getPublishedStorefront(db: Database, slug: string) {
  const [row] = await db.select({ businessId: storefronts.businessId, content: storefronts.published, publishedAt: storefronts.publishedAt, hostnameSlug: storefronts.hostnameSlug, settlementStatus: merchantVerifications.status })
    .from(storefronts).leftJoin(merchantVerifications, eq(merchantVerifications.businessId, storefronts.businessId)).where(and(or(eq(storefronts.slug, slug), eq(storefronts.hostnameSlug, slug)), isNotNull(storefronts.published)));
  return row ?? null;
}
