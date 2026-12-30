import { expect, it, vi } from "vitest";
import { localBillingPrice } from "../server/integrations/billing-fx.js";

it("uses a current daily snapshot for local estimates without an API key", async () => {
  vi.stubEnv("OPEN_EXCHANGE_RATES_APP_ID", "");
  const now = Math.floor(Date.now() / 1000);
  const fetchRates = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
    result: "success", base_code: "USD", time_last_update_unix: now - 3600,
    time_next_update_unix: now + 23 * 3600, rates: { KES: 130, NGN: 1500 },
  }));
  try {
    expect(await localBillingPrice("KE", 1000)).toMatchObject({
      currency: "KES", localAmount: 1300, rateSource: "exchange-rate-api",
    });
    expect(await localBillingPrice("NG", 1000, true)).toMatchObject({ currency: "NGN", localAmount: 15000 });
    expect(fetchRates).toHaveBeenCalledTimes(1);
    expect(fetchRates.mock.calls[0]?.[0]).toBe("https://open.er-api.com/v6/latest/USD");
  } finally {
    fetchRates.mockRestore();
    vi.unstubAllEnvs();
  }
});
