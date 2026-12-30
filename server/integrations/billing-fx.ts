import { z } from "zod";
import { billingCurrencies } from "./billing-currencies.js";

const snapshotSchema = z.object({
  base: z.literal("USD"), timestamp: z.number().int().positive(), rates: z.record(z.string(), z.number().positive()),
});
type Snapshot = z.infer<typeof snapshotSchema>;
let cache: { key: string; snapshot: Snapshot; fetchedAt: number } | undefined;
let pending: { key: string; request: Promise<Snapshot> } | undefined;

async function latestRates(key: string, fresh: boolean) {
  if (!fresh && cache?.key === key && Date.now() - cache.fetchedAt < 60_000) return cache.snapshot;
  if (pending?.key === key) return pending.request;
  const url = new URL("https://openexchangerates.org/api/latest.json");
  url.searchParams.set("app_id", key);
  const request = (async () => {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: "error" });
    if (!response.ok) throw new Error("Exchange rates unavailable");
    const snapshot = snapshotSchema.parse(await response.json());
    const age = Date.now() - snapshot.timestamp * 1000;
    if (age > 2 * 60 * 60 * 1000 || age < -60_000) throw new Error("Exchange rate timestamp is outside the freshness window");
    cache = { key, snapshot, fetchedAt: Date.now() };
    return snapshot;
  })();
  pending = { key, request };
  try { return await request; } finally { if (pending?.request === request) pending = undefined; }
}

export async function localBillingPrice(country: string, amountMinor: number, fresh = false) {
  const currency = billingCurrencies[country];
  if (!currency) return null;
  if (currency === "USD") return { country, currency, localAmount: amountMinor / 100, rate: 1, rateAsOf: new Date().toISOString() };
  const key = process.env.OPEN_EXCHANGE_RATES_APP_ID;
  if (!key) return null;
  try {
    const snapshot = await latestRates(key, fresh);
    const rate = snapshot.rates[currency];
    if (!rate) return null;
    return { country, currency, localAmount: amountMinor / 100 * rate, rate, rateAsOf: new Date(snapshot.timestamp * 1000).toISOString() };
  } catch {
    return null;
  }
}
