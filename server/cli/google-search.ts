import { readFile } from "node:fs/promises";
import { z } from "zod";

import { buildSearchOperations, googleSearchCampaign } from "../integrations/google-search-plan.js";

async function main() {
  const [file, mode, ...extra] = process.argv.slice(2);
  if (!file || !["--preview", "--validate", "--create-paused", "--report"].includes(mode ?? "") || extra.length) {
    throw new Error("Usage: pnpm ads:google-search <campaign.json> --preview|--validate|--create-paused|--report");
  }
  const input = googleSearchCampaign.parse(JSON.parse(await readFile(file, "utf8")));
  const mutateOperations = buildSearchOperations(input);
  if (mode === "--preview") {
    console.log(JSON.stringify({ mutateOperations, currency: input.currency }, null, 2));
    return;
  }

  const token = process.env.GOOGLE_ADS_ACCESS_TOKEN?.trim();
  if (!token) throw new Error("Set GOOGLE_ADS_ACCESS_TOKEN to an OAuth access token with the adwords scope.");
  const developerToken = process.env.GOOGLE_ADS_DEVELOPER_TOKEN?.trim();
  if (!developerToken) throw new Error("Set GOOGLE_ADS_DEVELOPER_TOKEN.");
  const headers = {
    authorization: `Bearer ${token}`,
    "developer-token": developerToken,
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
