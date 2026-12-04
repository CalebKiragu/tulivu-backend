import { readFile } from "node:fs/promises";
import { z } from "zod";

const ad = z.object({
  url: z.string().url().refine((url) => new URL(url).protocol === "https:"),
  headlines: z.array(z.string().trim().min(1).max(30)).length(3),
  descriptions: z.array(z.string().trim().min(1).max(90)).length(2),
});
const campaign = z.object({
  customerId: z.string().regex(/^\d{10}$/),
  managerId: z.string().regex(/^\d{10}$/).optional(),
  googleCampaignId: z.string().regex(/^\d+$/).optional(),
  name: z.string().trim().min(1).max(100),
  currency: z.string().regex(/^[A-Z]{3}$/),
  dailyBudgetMicros: z.number().int().safe().positive(),
  maxCpcMicros: z.number().int().safe().positive(),
  startDate: z.string().date(),
  endDate: z.string().date(),
  locationIds: z.array(z.string().regex(/^\d+$/)).min(1),
  keywords: z.array(z.string().trim().min(1).max(80)).min(1).max(30),
  variants: z.array(ad).min(1).max(5),
}).refine(({ startDate, endDate }) => startDate <= endDate, "Campaign end precedes start.");

type Campaign = z.infer<typeof campaign>;

export function buildSearchOperations(input: Campaign) {
  const customer = `customers/${input.customerId}`;
  const budget = `${customer}/campaignBudgets/-1`;
  const search = `${customer}/campaigns/-2`;
  const group = `${customer}/adGroups/-3`;

  return [
    { campaignBudgetOperation: { create: {
      resourceName: budget,
      name: `${input.name} budget`,
      deliveryMethod: "STANDARD",
      amountMicros: String(input.dailyBudgetMicros),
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

async function main() {
  const [file, mode, ...extra] = process.argv.slice(2);
  if (!file || !["--preview", "--validate", "--create-paused", "--report"].includes(mode ?? "") || extra.length) {
    throw new Error("Usage: pnpm ads:google-search <campaign.json> --preview|--validate|--create-paused|--report");
  }
  const input = campaign.parse(JSON.parse(await readFile(file, "utf8")));
  const mutateOperations = buildSearchOperations(input);
  if (mode === "--preview") {
    console.log(JSON.stringify({ mutateOperations, currency: input.currency }, null, 2));
    return;
  }

  const token = process.env.GOOGLE_ADS_ACCESS_TOKEN?.trim();
  if (!token) throw new Error("Set GOOGLE_ADS_ACCESS_TOKEN to an OAuth access token with the adwords scope.");
  const headers = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    ...(input.managerId ? { "login-customer-id": input.managerId } : {}),
  };
  const endpoint = `https://googleads.googleapis.com/v26/customers/${input.customerId}`;
  const post = async (method: string, body: unknown) => {
    const response = await fetch(`${endpoint}/googleAds:${method}`, {
      method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(25_000),
    });
    if (!response.ok) {
      const requestId = response.headers.get("request-id") ?? "unavailable";
      const details = await response.json().catch(() => null) as { error?: { message?: string } } | null;
      throw new Error(`Google Ads ${method} failed (HTTP ${response.status}, request ${requestId}). ${details?.error?.message ?? ""}`);
    }
    return response.json();
  };
  const account = z.object({
    results: z.array(z.object({ customer: z.object({ currencyCode: z.string(), testAccount: z.boolean().optional() }) })),
  }).parse(await post("search", { query: "SELECT customer.currency_code, customer.test_account FROM customer" }));
  if (account.results[0]?.customer.currencyCode !== input.currency) {
    throw new Error("The approved budget currency does not match the Google Ads account.");
  }

  if (mode === "--report") {
    if (!input.googleCampaignId) throw new Error("Set googleCampaignId to the created campaign's numeric ID.");
    const query = [
      "SELECT ad_group_ad.ad.id, ad_group_ad.ad.final_urls, metrics.impressions, metrics.clicks,",
      "metrics.cost_micros, metrics.conversions, metrics.conversions_value",
      "FROM ad_group_ad",
      `WHERE campaign.id = ${input.googleCampaignId}`,
      `AND segments.date BETWEEN '${input.startDate}' AND '${input.endDate}'`,
    ].join(" ");
    const rows: unknown[] = [];
    let pageToken: string | undefined;
    do {
      const page = z.object({
        results: z.array(z.unknown()).default([]),
        nextPageToken: z.string().optional(),
      }).parse(await post("search", { query, pageToken }));
      rows.push(...page.results);
      pageToken = page.nextPageToken;
    } while (pageToken);
    console.log(JSON.stringify({ currency: input.currency, rows }, null, 2));
    return;
  }

  const response = await post("mutate", {
    mutateOperations, partialFailure: false, validateOnly: mode === "--validate",
  });
  console.log(JSON.stringify({ mode, customerId: input.customerId, response }, null, 2));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Google Ads command failed.");
  process.exitCode = 1;
});
