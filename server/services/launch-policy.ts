export const launchPolicy = {
  version: "2026-12-30",
  pilotBudgetKes: 5_000,
  pilotDays: 7,
  providers: {
    meta: "https://secure.facebook.com/business/ads/review-policy-guidelines",
    google: "https://support.google.com/adspolicy/answer/6086450",
  },
} as const;

type LaunchHistory = {
  status: string;
  responseSummaryJson: Record<string, unknown>;
};

export function launchHold(input: {
  hasBasicAccess?: boolean;
  subscription?: { status: string; subscriptionCode: string | null };
  history: LaunchHistory[];
  campaign: { budgetCurrency: string; budgetAmount: string; startDate: string; endDate: string };
}) {
  if (!(input.hasBasicAccess ?? (input.subscription?.status === "active" && Boolean(input.subscription.subscriptionCode)))) {
    return { code: "subscription_required", message: "Restore an active Tulivu subscription before starting ads. You can still pause campaigns." };
  }
  if (input.history.some(({ status, responseSummaryJson }) =>
    status === "delivery_updating" || responseSummaryJson.delivery === "UNKNOWN" ||
    responseSummaryJson.status === "UNKNOWN")) {
    return { code: "delivery_review_required", message: "Confirm the existing campaign delivery in the provider account before starting another campaign." };
  }
  const pilotCompleted = input.history.some(({ responseSummaryJson: result }) =>
    result.everActivated === true && typeof result.pilotEndsAt === "string" &&
    new Date(result.pilotEndsAt) <= new Date());
  if (pilotCompleted) return null;
  if (input.history.some(({ responseSummaryJson: result }) =>
    (result.everActivated === true && typeof result.pilotEndsAt === "string") || result.delivery === "ACTIVE" || result.status === "ACTIVE")) {
    return { code: "pilot_in_progress", message: "Wait until the pilot window ends before starting a different campaign." };
  }
  const { budgetCurrency, budgetAmount, startDate, endDate } = input.campaign;
  const budget = Number(budgetAmount);
  const days = (Date.parse(endDate) - Date.parse(startDate)) / 86_400_000;
  if (budgetCurrency !== "KES" || !(budget > 0 && budget <= launchPolicy.pilotBudgetKes) ||
      !(days > 0 && days <= launchPolicy.pilotDays)) {
    return { code: "pilot_limit", message: "Start with a KES lifetime budget of up to 5,000 and a campaign of up to seven days." };
  }
  return null;
}


export class ProviderReviewHold extends Error {
  readonly code = "provider_review_required";
}
