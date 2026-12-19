import { and, eq, isNotNull, or } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../db/client.js";
import { businesses, merchantVerifications, storefronts } from "../db/schema.js";

import { storefrontMediaId } from "./storefront-media.js";

const media = z.array(storefrontMediaId).max(8).optional();
const shortText = z.string().trim().min(1).max(120);
const description = z.string().trim().max(2000);
const phone = z.string().trim().regex(/^(\+\d{7,15})?$/);
const image = storefrontMediaId.refine((id) => /\.(jpg|png|webp)$/.test(id)).optional();
const color = z.string().regex(/^#[\da-f]{6}$/i);
const layout = z.enum(["below", "above", "side"]).optional();
const blockSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("about"), title: shortText, description, media, layout }),
  z.object({ type: z.literal("product"), title: shortText, description, media, layout, price: z.string().trim().max(60), amountMinor: z.number().int().min(100).max(100_000_000).optional() }),
  z.object({ type: z.literal("location"), title: shortText, description, media, layout }),
]);
export const storefrontContent = z.object({
  name: shortText,
  introduction: description,
  phone,
  whatsapp: phone,
  gallery: media,
  logo: image,
  banner: image,
  keywords: z.array(z.string().trim().min(2).max(64)).max(8).optional(),
  theme: z.object({
    accent: color,
    surface: color,
    font: z.enum(["classic", "sans", "serif"]),
    scale: z.enum(["compact", "standard", "large"]),
    alignment: z.enum(["start", "center", "end"]),
    galleryPosition: z.enum(["before", "after"]),
    bannerPosition: z.enum(["top", "center", "bottom"]),
  }).optional(),
  blocks: z.array(blockSchema).max(30),
});

export function storefrontMedia(content: z.infer<typeof storefrontContent>) {
  return [content.logo, content.banner, ...(content.gallery ?? []), ...content.blocks.flatMap((block) => block.media ?? [])]
    .filter((id): id is string => id !== undefined);
}
export const saveStorefront = z.object({
  revision: z.number().int().nonnegative(),
  draft: storefrontContent,
  publish: z.boolean().optional(),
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

export async function getEditableStorefrontBusiness(db: Database, slug: string, ownerId: string) {
  const [row] = await db.select({ businessId: storefronts.businessId }).from(storefronts)
    .innerJoin(businesses, eq(businesses.id, storefronts.businessId))
    .where(and(eq(businesses.ownerId, ownerId), or(eq(storefronts.hostnameSlug, slug), eq(storefronts.slug, slug))));
  return row ?? null;
}
