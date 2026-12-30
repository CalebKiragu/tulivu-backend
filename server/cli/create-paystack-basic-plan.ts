import { z } from "zod";
import { paystackRequest } from "../integrations/paystack.js";

const key = process.env.PAYSTACK_SECRET_KEY;
if (!key || !/^sk_(test|live)_[a-z0-9]+$/i.test(key)) {
  throw new Error("Set the dedicated Tulivu PAYSTACK_SECRET_KEY before creating a plan.");
}
if (key.startsWith("sk_live_") && !process.argv.includes("--live")) {
  throw new Error("Pass --live to create a plan on the live Tulivu account.");
}
const plan = z.object({
  plan_code: z.string().regex(/^PLN_[a-z0-9]+$/i),
  name: z.literal("Tulivu Basic"),
  amount: z.literal(1000),
  currency: z.literal("USD"),
  interval: z.literal("monthly"),
});
const existing = z.array(z.unknown()).parse(await paystackRequest(key, "plan?perPage=100"));
const matching = existing.map((value) => plan.safeParse(value)).find((value) => value.success);
if (!matching && existing.length === 100) throw new Error("Check the plan catalog before creating another plan.");
const selected = matching?.data ?? plan.parse(await paystackRequest(key, "plan", {
  name: "Tulivu Basic", amount: 1000, currency: "USD", interval: "monthly",
}));
console.log(selected.plan_code);
