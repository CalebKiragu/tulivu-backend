import { describe, expect, it } from "vitest";
import { launchHold } from "../server/services/launch-policy.js";

const subscription = { status: "active", subscriptionCode: "SUB_live" };
const campaign = { budgetCurrency: "KES", budgetAmount: "5000", startDate: "2030-01-01", endDate: "2030-01-08" };

describe("live delivery policy", () => {
  it.each(["pending", "payment_failed", "non-renewing", "cancelled"])("blocks %s subscriptions", (status) => {
    expect(launchHold({ subscription: { ...subscription, status }, campaign, history: [] })?.code)
      .toBe("subscription_required");
  });

  it("requires a recurring subscription and limits the first campaign", () => {
    expect(launchHold({ subscription: { ...subscription, subscriptionCode: null }, campaign, history: [] })?.code)
      .toBe("subscription_required");
    expect(launchHold({ subscription, campaign, history: [] })).toBeNull();
    expect(launchHold({ subscription, campaign: { ...campaign, budgetAmount: "5000.01" }, history: [] })?.code)
      .toBe("pilot_limit");
    expect(launchHold({ subscription, campaign: { ...campaign, endDate: "2030-01-09" }, history: [] })?.code)
      .toBe("pilot_limit");
  });

  it("holds concurrent or uncertain delivery and prevents switching pilots during the window", () => {
    for (const [status, responseSummaryJson] of [
      ["delivery_updating", {}],
      ["requires_reconciliation", { delivery: "UNKNOWN" }],
    ] as const) {
      expect(launchHold({ subscription, campaign, history: [{ status, responseSummaryJson }] })?.code)
        .toBe("delivery_review_required");
    }
    expect(launchHold({ subscription, campaign, history: [{
      status: "succeeded", responseSummaryJson: { delivery: "PAUSED", everActivated: true, pilotEndsAt: "2031-01-01" },
    }] })?.code).toBe("pilot_in_progress");
  });

  it("allows a larger approved budget after the pilot window ends", () => {
    expect(launchHold({ subscription, campaign: { ...campaign, budgetAmount: "5500" }, history: [{
      status: "succeeded", responseSummaryJson: { everActivated: true, pilotEndsAt: "2025-01-01" },
    }] })).toBeNull();
  });
});
