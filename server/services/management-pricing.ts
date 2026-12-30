export const managementPricingVersion = "usd-marginal-v1";

export function calculateAdManagementFee(spendCents: number): number {
  if (!Number.isSafeInteger(spendCents) || spendCents < 0) throw new RangeError("Invalid USD cents");
  const spend = BigInt(spendCents);
  if (spend <= 10_000n) return 1000;
  if (spend <= 100_000n) return Number((spend + 5n) / 10n);
  if (spend <= 1_000_000n) return Number(10_000n + ((spend - 100_000n) * 15n + 50n) / 100n);
  if (spend <= 5_000_000n) return Number(145_000n + (spend - 1_000_000n + 4n) / 8n);
  return Number(645_000n + (spend - 5_000_000n + 5n) / 10n);
}
