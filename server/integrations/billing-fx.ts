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

const openSnapshotSchema = z.object({
  result: z.literal("success"), base_code: z.literal("USD"),
  time_last_update_unix: z.number().int().positive(), time_next_update_unix: z.number().int().positive(),
  rates: snapshotSchema.shape.rates,
});
let openCache: z.infer<typeof openSnapshotSchema> | undefined;
let openPending: Promise<z.infer<typeof openSnapshotSchema>> | undefined;
let openRetryAt = 0;

async function openRates() {
  const now = Date.now();
  if (openCache && now < openCache.time_next_update_unix * 1000 &&
      now - openCache.time_last_update_unix * 1000 <= 26 * 60 * 60_000) return openCache;
  if (openPending) return openPending;
  if (now < openRetryAt) throw new Error("Exchange rates temporarily unavailable");
  openRetryAt = now + 60_000;
  openPending = (async () => {
    const response = await fetch("https://open.er-api.com/v6/latest/USD", { signal: AbortSignal.timeout(5000), redirect: "error" });
    if (!response.ok) throw new Error("Exchange rates unavailable");
    const snapshot = openSnapshotSchema.parse(await response.json());
    const age = Date.now() - snapshot.time_last_update_unix * 1000;
    if (age < -60_000 || age > 26 * 60 * 60_000 || snapshot.time_next_update_unix <= snapshot.time_last_update_unix) {
      throw new Error("Exchange rate timestamp is outside the daily freshness window");
    }
    if (snapshot.time_next_update_unix * 1000 <= Date.now()) {
      // A published snapshot can be served briefly while the source rolls over.
      openCache = { ...snapshot, time_next_update_unix: Math.floor(Date.now() / 1000) + 300 };
    } else {
      openCache = snapshot;
    }
    return openCache;
  })();
  try { return await openPending; } finally { openPending = undefined; }
}

export async function localBillingPrice(country: string, amountMinor: number, fresh = false) {
  const currency = billingCurrencies[country];
  if (!currency) return null;
  if (currency === "USD") return { country, currency, localAmount: amountMinor / 100, rate: 1, rateAsOf: new Date().toISOString() };
  const key = process.env.OPEN_EXCHANGE_RATES_APP_ID;
  try {
    if (key) {
      const snapshot = await latestRates(key, fresh);
      const rate = snapshot.rates[currency];
      return rate ? { country, currency, localAmount: amountMinor / 100 * rate, rate, rateAsOf: new Date(snapshot.timestamp * 1000).toISOString() } : null;
    }
    const snapshot = await openRates();
    const rate = snapshot.rates[currency];
    return rate ? {
      country, currency, localAmount: amountMinor / 100 * rate, rate,
      rateAsOf: new Date(snapshot.time_last_update_unix * 1000).toISOString(), rateSource: "exchange-rate-api" as const,
    } : null;
  } catch {
    return null;
  }
}
