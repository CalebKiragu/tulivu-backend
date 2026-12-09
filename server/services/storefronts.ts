import { and, eq, isNotNull } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../db/client.js";
import { storefronts } from "../db/schema.js";

const shortText = z.string().trim().min(1).max(120);
const description = z.string().trim().max(2000);
const phone = z.string().trim().regex(/^(\+\d{7,15})?$/);
const blockSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("about"), title: shortText, description }),
  z.object({ type: z.literal("product"), title: shortText, description, price: z.string().trim().max(60) }),
  z.object({ type: z.literal("location"), title: shortText, description }),
]);
export const storefrontContent = z.object({
  name: shortText,
  introduction: description,
  phone,
  whatsapp: phone,
  blocks: z.array(blockSchema).max(30),
});
export const saveStorefront = z.object({
  revision: z.number().int().nonnegative(),
  draft: storefrontContent,
});
export const changePublication = z.object({ revision: z.number().int().positive(), publish: z.boolean() });

export async function getPublishedStorefront(db: Database, slug: string) {
  const [row] = await db.select({ content: storefronts.published, publishedAt: storefronts.publishedAt })
    .from(storefronts).where(and(eq(storefronts.slug, slug), isNotNull(storefronts.published)));
  return row ?? null;
}
