import { readFile, writeFile, appendFile } from "node:fs/promises";
import { z } from "zod";

const id = z.string().regex(/^\d+$/);
const inputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  accountId: id,
  pixelId: id,
  approvedUsdCents: z.number().int().positive().max(10_000),
  startTime: z.string().datetime({ offset: true }),
  endTime: z.string().datetime({ offset: true }),
  metaCityKeys: z.array(id).min(1).max(5),
  creatives: z.array(z.object({ name: z.string().trim().min(1).max(100), id })).length(5),
}).superRefine((input, ctx) => {
  const days = (Date.parse(input.endTime) - Date.parse(input.startTime)) / 86_400_000;
  if (days !== 7) ctx.addIssue({ code: "custom", message: "The pilot must run seven days." });
  if (new Set(input.creatives.map((creative) => creative.id)).size !== 5) {
    ctx.addIssue({ code: "custom", message: "Provide five distinct Meta creative IDs." });
  }
});

async function connectAccount(accountId: string) {
  const token = process.env.META_ADS_ACCESS_TOKEN?.trim();
  if (!token) throw new Error("Set META_ADS_ACCESS_TOKEN using the authorized Meta operator credentials.");

  const base = `https://graph.facebook.com/v27.0/act_${accountId}`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const accountResponse = await fetch(`${base}?fields=currency,account_status,timezone_name`, { headers, signal: AbortSignal.timeout(15_000) });
  if (!accountResponse.ok) throw new Error(`Meta rejected account validation (HTTP ${accountResponse.status}).`);
  const metadata = z.object({ currency: z.string(), account_status: z.number(), timezone_name: z.string().optional() }).parse(await accountResponse.json());
  return { base, headers, metadata };
}

async function readInsights(base: string, headers: Record<string, string>, query: URLSearchParams) {
  const rows: unknown[] = [];
  while (true) {
    const response = await fetch(`${base}/insights?${query}`, { headers, signal: AbortSignal.timeout(25_000) });
    if (!response.ok) throw new Error(`Meta insights failed (HTTP ${response.status}).`);
    const page = z.object({
      data: z.array(z.unknown()),
      paging: z.object({
        next: z.string().optional(),
        cursors: z.object({ after: z.string().optional() }).optional(),
      }).optional(),
    }).parse(await response.json());
    rows.push(...page.data);
    if (!page.paging?.next) break;
    const nextCursor = page.paging.cursors?.after;
    if (!nextCursor || nextCursor === query.get("after")) throw new Error("Meta returned an invalid pagination cursor.");
    query.set("after", nextCursor);
  }
  return rows;
}

async function checkAccount(accountId: string) {
  const { base, headers, metadata } = await connectAccount(accountId);
  const query = new URLSearchParams({
    level: "account",
    date_preset: "last_7d",
    time_increment: "1",
    fields: "date_start,date_stop,spend,impressions,reach,inline_link_clicks,actions,action_values",
  });
  const rows = await readInsights(base, headers, query);
  console.log(JSON.stringify({ accountId, ...metadata, datePreset: "last_7d", rows }, null, 2));
}

async function main() {
  const [filename, mode, output, ...extra] = process.argv.slice(2);
  if (filename === "--check-account" && mode && !output && !extra.length) {
    await checkAccount(id.parse(mode.replace(/^act_/, "")));
    return;
  }
  if (!filename || extra.length || !(mode === "--preview" && !output || mode === "--create-paused" && output || mode === "--report" && id.safeParse(output).success)) {
    throw new Error("Usage: pnpm ads:meta-sales pilot.json --preview | --create-paused journal.jsonl | --report campaign-id; or pnpm ads:meta-sales --check-account account-id");
  }
  const input = inputSchema.parse(JSON.parse(await readFile(filename, "utf8")));
  const account = `act_${input.accountId}`;
  const campaign = {
    name: input.name,
    objective: "OUTCOME_SALES",
    buying_type: "AUCTION",
    is_adset_budget_sharing_enabled: false,
    special_ad_categories: [],
    status: "PAUSED",
  };
  const adSet = {
    name: `${input.name} | Website purchases`,
    lifetime_budget: input.approvedUsdCents,
    billing_event: "IMPRESSIONS",
    optimization_goal: "OFFSITE_CONVERSIONS",
    bid_strategy: "LOWEST_COST_WITHOUT_CAP",
    destination_type: "WEBSITE",
    start_time: input.startTime,
    end_time: input.endTime,
    promoted_object: { pixel_id: input.pixelId, custom_event_type: "PURCHASE" },
    targeting: { geo_locations: { cities: input.metaCityKeys.map((key) => ({ key })) } },
    status: "PAUSED",
  };
  const ads = input.creatives.map((creative) => ({
    name: creative.name,
    creative: { creative_id: creative.id },
    status: "PAUSED",
  }));
  if (mode === "--preview") {
    console.log(JSON.stringify({ account, currency: "USD", campaign, adSet, ads }, null, 2));
    return;
  }

  const { base, headers, metadata } = await connectAccount(input.accountId);
  if (metadata.currency !== "USD" || metadata.account_status !== 1) {
    throw new Error("The pilot requires an active USD-denominated Meta ad account.");
  }

  if (mode === "--report") {
    const campaignId = id.parse(output);
    const query = new URLSearchParams({
      level: "ad",
      filtering: JSON.stringify([{ field: "campaign.id", operator: "IN", value: [campaignId] }]),
      fields: "ad_id,ad_name,spend,impressions,reach,inline_link_clicks,actions,action_values,video_p25_watched_actions",
      date_preset: "maximum",
    });
    const rows = await readInsights(base, headers, query);
    console.log(JSON.stringify({ campaignId, currency: "USD", rows }, null, 2));
    return;
  }

  if (Date.parse(input.startTime) <= Date.now()) throw new Error("Choose a campaign start in the future.");
  const journal = z.string().min(1).parse(output);
  await writeFile(journal, JSON.stringify({ account, name: input.name, startedAt: new Date().toISOString() }) + "\n", {
    flag: "wx", mode: 0o600,
  });
  const create = async (edge: string, body: unknown) => {
    await appendFile(journal, JSON.stringify({ edge, state: "pending" }) + "\n");
    const response = await fetch(`${base}/${edge}`, {
      method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(25_000),
    });
    if (!response.ok) throw new Error(`Meta rejected ${edge} (HTTP ${response.status}). Reconcile the pending entry in ${journal} before attempting another creation.`);
    const result = z.object({ id }).parse(await response.json());
    await appendFile(journal, JSON.stringify({ edge, state: "created", id: result.id }) + "\n");
    return result.id;
  };

  const campaignId = await create("campaigns", campaign);
  const adSetId = await create("adsets", { ...adSet, campaign_id: campaignId });
  const adIds: string[] = [];
  for (const ad of ads) adIds.push(await create("ads", { ...ad, adset_id: adSetId }));
  console.log(JSON.stringify({ campaignId, adSetId, adIds, status: "PAUSED", journal }, null, 2));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Meta Ads command failed.");
  process.exitCode = 1;
});
