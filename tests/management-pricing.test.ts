import { expect, it } from "vitest";
import { calculateAdManagementFee } from "../server/services/management-pricing.js";

it("matches the supplied schedule and rounds half up", () => {
  const cases = [
    [0,1000], [5000,1000], [10000,1000], [20000,2000],
    [50000,5000], [100000,10000], [150000,17500], [200000,25000],
    [500000,70000], [1000000,145000], [2000000,270000], [5000000,645000],
    [10000000,1145000], [25000000,2645000], [50000000,5145000],
    [100000000,10145000], [500000000,50145000], [1000000000,100145000],
    [5_000_100,645_010], [5_010_000,646_000], [10_005,1001],
  ];
  for (const [spend, expected] of cases) expect(calculateAdManagementFee(spend!), String(spend)).toBe(expected);
  for (const invalid of [-1, 1.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => calculateAdManagementFee(invalid)).toThrow(RangeError);
  }
  for (const boundary of [10_000,100_000,1_000_000,5_000_000]) {
    expect(calculateAdManagementFee(boundary)).toBeGreaterThanOrEqual(calculateAdManagementFee(boundary - 1));
    expect(calculateAdManagementFee(boundary + 1)).toBeGreaterThanOrEqual(calculateAdManagementFee(boundary));
  }
});
