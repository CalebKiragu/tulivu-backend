import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

const paystackResponse = z.object({ status: z.literal(true), data: z.unknown() });

export function paystackSecret(isProduction: boolean) {
  const secret = process.env.PAYSTACK_SECRET_KEY;
  // Staging only accepts a test-mode key even when NODE_ENV is production.
  const live = isProduction && process.env.PAYSTACK_ALLOW_LIVE === "true";
  return secret && (secret.startsWith("sk_test_") || (live && secret.startsWith("sk_live_"))) ? secret : null;
}

export async function paystackRequest(secret: string, path: string, body?: unknown) {
  const response = await fetch(`https://api.paystack.co/${path}`, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Paystack request failed (${response.status}).`);
  return paystackResponse.parse(await response.json()).data;
}

export const initializeResult = z.object({
  reference: z.string(),
  authorization_url: z.string().url().refine((value) => {
    const url = new URL(value);
    return url.origin === "https://checkout.paystack.com" && !url.username && !url.password;
  }),
});

export function verifySignature(secret: string, bytes: Buffer, signature: unknown) {
  if (typeof signature !== "string" || !/^[a-f0-9]{128}$/i.test(signature)) return false;
  return timingSafeEqual(Buffer.from(signature, "hex"), createHmac("sha512", secret).update(bytes).digest());
}
