import { z } from "zod";

const ad = z.object({
  url: z.string().url().refine((url) => new URL(url).protocol === "https:"),
  headlines: z.array(z.string().trim().min(1).max(30)).length(3),
  descriptions: z.array(z.string().trim().min(1).max(90)).length(2),
});
export const googleSearchCampaign = z.object({
  customerId: z.string().regex(/^\d{10}$/),
  managerId: z.string().regex(/^\d{10}$/).optional(),
  googleCampaignId: z.string().regex(/^\d+$/).optional(),
  name: z.string().trim().min(1).max(100),
  currency: z.string().regex(/^[A-Z]{3}$/),
  dailyBudgetMicros: z.number().int().safe().positive().optional(),
  totalBudgetMicros: z.number().int().safe().positive().optional(),
  maxCpcMicros: z.number().int().safe().positive(),
  startDate: z.string().date(),
  endDate: z.string().date(),
  locationIds: z.array(z.string().regex(/^\d+$/)).min(1),
  keywords: z.array(z.string().trim().min(1).max(80)).min(1).max(30),
  variants: z.array(ad).min(1).max(5),
}).refine((value) => Boolean(value.dailyBudgetMicros) !== Boolean(value.totalBudgetMicros), "Set exactly one budget.")
.refine(({ startDate, endDate }) => startDate <= endDate, "Campaign end precedes start.");

export type GoogleSearchCampaign = z.infer<typeof googleSearchCampaign>;

export function buildSearchOperations(input: GoogleSearchCampaign) {
  const customer = `customers/${input.customerId}`;
  const budget = `${customer}/campaignBudgets/-1`;
  const search = `${customer}/campaigns/-2`;
  const group = `${customer}/adGroups/-3`;

  return [
    { campaignBudgetOperation: { create: {
      resourceName: budget,
      name: `${input.name} budget`,
      deliveryMethod: "STANDARD",
      ...(input.totalBudgetMicros
        ? { period: "CUSTOM_PERIOD", totalAmountMicros: String(input.totalBudgetMicros) }
        : { amountMicros: String(input.dailyBudgetMicros) }),
      explicitlyShared: false,
    } } },
    { campaignOperation: { create: {
      resourceName: search,
      name: input.name,
      status: "PAUSED",
      advertisingChannelType: "SEARCH",
      campaignBudget: budget,
      manualCpc: {},
      startDateTime: `${input.startDate} 00:00:00`,
      endDateTime: `${input.endDate} 23:59:59`,
      networkSettings: {
        targetGoogleSearch: true,
        targetSearchNetwork: false,
        targetContentNetwork: false,
        targetPartnerSearchNetwork: false,
      },
      geoTargetTypeSetting: { positiveGeoTargetType: "PRESENCE" },
      containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
    } } },
    { adGroupOperation: { create: {
      resourceName: group,
      campaign: search,
      name: "Search variants",
      status: "ENABLED",
      type: "SEARCH_STANDARD",
      cpcBidMicros: String(input.maxCpcMicros),
    } } },
    ...input.locationIds.map((id) => ({ campaignCriterionOperation: { create: {
      campaign: search,
      location: { geoTargetConstant: `geoTargetConstants/${id}` },
    } } })),
    ...input.keywords.map((text) => ({ adGroupCriterionOperation: { create: {
      adGroup: group,
      status: "ENABLED",
      keyword: { text, matchType: "PHRASE" },
    } } })),
    ...input.variants.map((variant) => ({ adGroupAdOperation: { create: {
      adGroup: group,
      status: "PAUSED",
      ad: {
        finalUrls: [variant.url],
        responsiveSearchAd: {
          headlines: variant.headlines.map((text) => ({ text })),
          descriptions: variant.descriptions.map((text) => ({ text })),
        },
      },
    } } })),
  ];
}

