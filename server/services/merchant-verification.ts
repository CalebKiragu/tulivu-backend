import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { z } from "zod";

const text = (max: number) => z.string().trim().min(1).max(max);
const pdf = z.string().max(700_000).regex(/^[A-Za-z0-9+/]+=*$/).refine((value) => {
  const bytes = Buffer.from(value, "base64");
  return bytes.length <= 512 * 1024 && bytes.subarray(0, 5).toString() === "%PDF-";
}, "Upload a PDF of up to 512 KB.");

export const verificationInput = z.object({
  businessType: z.enum(["sole_proprietor", "company"]),
  legalName: text(180),
  registrationNumber: text(100),
  taxNumber: text(100),
  registeredAddress: text(500),
  representativeName: text(180),
  documents: z.object({ registration: pdf, identity: pdf, directors: pdf.optional() }),
  authorized: z.literal(true),
}).superRefine((value, ctx) => {
  if (value.businessType === "company" && !value.documents.directors) {
    ctx.addIssue({ code: "custom", path: ["documents", "directors"], message: "Upload the CR-12 for this company." });
  }
});

export const verificationDecision = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("approved"), subaccount: z.string().regex(/^ACCT_[A-Za-z0-9]{4,80}$/) }),
  z.object({ decision: z.literal("changes_requested"), note: text(500) }),
  z.object({ decision: z.literal("suspended"), note: text(500) }),
]);

export type VerificationInput = z.infer<typeof verificationInput>;

export function verificationKey() {
  const value = process.env.MERCHANT_VERIFICATION_KEY;
  return value && /^[a-f0-9]{64}$/i.test(value) ? Buffer.from(value, "hex") : null;
}

export function sealVerification(key: Buffer, id: string, input: VerificationInput) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(id));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(input), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
}

export function openVerification(key: Buffer, id: string, value: string): VerificationInput {
  const sealed = Buffer.from(value, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
  decipher.setAAD(Buffer.from(id));
  decipher.setAuthTag(sealed.subarray(12, 28));
  return verificationInput.parse(JSON.parse(Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString("utf8")));
}
