import { ProviderReviewHold } from "../services/launch-policy.js";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import type { Database } from "../db/client.js";
import { googleAdsConnections } from "../db/schema.js";
import { buildSearchOperations, type GoogleSearchCampaign } from "./google-search-plan.js";

const scope = "https://www.googleapis.com/auth/adwords";
const tokenSchema = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1).optional() });
const accountSchema = z.object({ id: z.string(), currencyCode: z.string(), descriptiveName: z.string().optional(), manager: z.boolean().optional(), status: z.string(), timeZone: z.string().optional() });
const accountList = z.object({ resourceNames: z.array(z.string().regex(/^customers\/\d{10}$/)).default([]) });

export class GoogleAdsError extends Error {
  constructor(message: string, readonly statusCode = 502) { super(message); }
}

export function createGoogleAdsService(db: Database, config: AppConfig) {
  const clientId = process.env.GOOGLE_ADS_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_ADS_CLIENT_SECRET;
  const callbackUrl = process.env.GOOGLE_ADS_CALLBACK_URL;
  const developerToken = process.env.GOOGLE_ADS_DEVELOPER_TOKEN;
  const encryptionKey = process.env.GOOGLE_ADS_ENCRYPTION_KEY;
  if (!clientId || !clientSecret || !callbackUrl || !developerToken || !encryptionKey ||
    !/^[a-f0-9]{64}$/i.test(encryptionKey) || !config.frontendUrl) return null;
  const redirect = new URL(callbackUrl);
  if (redirect.protocol !== "https:" || redirect.pathname !== "/api/platforms/google-ads/callback" ||
      redirect.search || redirect.hash || redirect.username || redirect.password) return null;
  const key = Buffer.from(encryptionKey, "hex");

  function seal(org: string, token: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(org));
    const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
  }

  function open(org: string, encoded: string) {
    const value = Buffer.from(encoded, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12));
    decipher.setAAD(Buffer.from(org));
    decipher.setAuthTag(value.subarray(12, 28));
    return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString("utf8");
  }

  async function exchange(fields: Record<string, string>) {
    const result = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST", body: new URLSearchParams({ client_id: clientId!, client_secret: clientSecret!, ...fields }),
      signal: AbortSignal.timeout(10000), redirect: "error",
    }).catch(() => { throw new GoogleAdsError("Google Ads authorization is unavailable."); });
    if (!result.ok) throw new GoogleAdsError("Google rejected the authorization. Reconnect your Ads account.", 409);
    return tokenSchema.parse(await result.json());
  }

  async function call(token: string, path: string, body?: unknown) {
    const response = await fetch(`https://googleads.googleapis.com/v26/${path}`, {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${token}`, "developer-token": developerToken!, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error", signal: AbortSignal.timeout(20000),
    }).catch(() => { throw new GoogleAdsError("Google Ads could not be reached."); });
    if (!response.ok) throw new GoogleAdsError("Google Ads rejected the request. Check account access and API permissions.");
    return response.json() as Promise<unknown>;
  }

  async function get(org: string) {
    const [row] = await db.select().from(googleAdsConnections).where(eq(googleAdsConnections.organizationId, org));
    return row;
  }

  async function token(org: string) {
    const row = await get(org);
    if (!row) throw new GoogleAdsError("Connect Google Ads first.", 409);
    const value = await exchange({ grant_type: "refresh_token", refresh_token: open(org, row.refreshToken) });
    return { row, accessToken: value.access_token };
  }

  return {
    authorizationUrl(state: string, verifier: string) {
      const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      url.search = new URLSearchParams({
        client_id: clientId, redirect_uri: redirect.href, response_type: "code", scope,
        access_type: "offline", prompt: "consent", state,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
      }).toString();
      return url.href;
    },
    async connect(org: string, code: string, verifier: string) {
      const value = await exchange({ grant_type: "authorization_code", redirect_uri: redirect.href, code, code_verifier: verifier });
      if (!value.refresh_token) throw new GoogleAdsError("Google did not grant ongoing access. Reconnect and grant consent.", 409);
      // Verify permission against the Ads API before replacing a working connection.
      accountList.parse(await call(value.access_token, "customers:listAccessibleCustomers"));
      const patch = { credentialId: randomUUID(), refreshToken: seal(org, value.refresh_token), customerId: null, updatedAt: new Date() };
      await db.insert(googleAdsConnections).values({ organizationId: org, ...patch })
        .onConflictDoUpdate({ target: googleAdsConnections.organizationId, set: patch });
    },
    async status(org: string) {
      const row = await get(org);
      return { configured: true, connected: Boolean(row), customerId: row?.customerId ?? null };
    },
    async customers(org: string) {
      const { accessToken } = await token(org);
      const list = accountList.parse(await call(accessToken, "customers:listAccessibleCustomers"));
      return list.resourceNames.map((name) => name.slice("customers/".length));
    },
    async selectCustomer(org: string, customerId: string) {
      const { row, accessToken } = await token(org);
      const list = accountList.parse(await call(accessToken, "customers:listAccessibleCustomers"));
      if (!list.resourceNames.includes(`customers/${customerId}`)) throw new GoogleAdsError("This Google Ads account is not accessible.", 403);
      const result = z.object({ results: z.array(z.object({ customer: accountSchema })).default([]) }).parse(
        await call(accessToken, `customers/${customerId}/googleAds:search`, {
          query: "SELECT customer.id, customer.currency_code, customer.descriptive_name, customer.manager, customer.status FROM customer",
        }),
      );
      const account = result.results[0]?.customer;
      if (!account || account.id !== customerId || account.manager || account.status !== "ENABLED") {
        throw new GoogleAdsError("Select an active client account with direct access.", 409);
      }
      const [updated] = await db.update(googleAdsConnections).set({ customerId, updatedAt: new Date() })
        .where(and(eq(googleAdsConnections.organizationId, org), eq(googleAdsConnections.credentialId, row.credentialId)))
        .returning({ customerId: googleAdsConnections.customerId });
      if (!updated) throw new GoogleAdsError("Connection changed. Select the account again.", 409);
      return { customerId };
    },
    async metrics(org: string) {
      const { row, accessToken } = await token(org);
      if (!row.customerId) throw new GoogleAdsError("Select a Google Ads account first.", 409);
      const resource = `customers/${row.customerId}/googleAds:search`;
      const stats = z.object({
        results: z.array(z.object({
          customer: z.object({ currencyCode: z.string() }),
          metrics: z.object({
            impressions: z.string().regex(/^\d+$/).optional(), clicks: z.string().regex(/^\d+$/).optional(),
            costMicros: z.string().regex(/^\d+$/).optional(), conversions: z.number().finite().optional(),
          }),
          segments: z.object({ date: z.string().date() }),
        })).default([]),
      }).parse(await call(accessToken, resource, {
        query: "SELECT customer.currency_code, segments.date, metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions FROM customer WHERE segments.date DURING LAST_7_DAYS ORDER BY segments.date",
      }));
      const current = await get(org);
      if (current?.credentialId !== row.credentialId || current.customerId !== row.customerId) {
        throw new GoogleAdsError("Google Ads account changed. Refresh to view the current report.", 409);
      }
      return {
        customerId: row.customerId, currency: stats.results[0]?.customer.currencyCode ?? null,
        rows: stats.results.map(({ segments, metrics }) => ({
          day: segments.date, impressions: Number(metrics.impressions ?? 0), clicks: Number(metrics.clicks ?? 0),
          costMicros: Number(metrics.costMicros ?? 0), conversions: metrics.conversions ?? 0,
        })),
        asOf: new Date().toISOString(),
      };
    },
    async createPaused(org: string, input: Omit<GoogleSearchCampaign, "customerId" | "managerId" | "locationIds">, beforeMutation: () => Promise<void>) {
      const { row, accessToken } = await token(org);
      const customerId = row.customerId;
      if (!customerId) throw new GoogleAdsError("Select a Google Ads account first.", 409);
      const endpoint = `customers/${customerId}/googleAds`;
      const response = z.object({ results: z.array(z.object({ customer: accountSchema })).default([]) }).parse(
        await call(accessToken, `${endpoint}:search`, {
          query: "SELECT customer.id, customer.currency_code, customer.manager, customer.status, customer.time_zone FROM customer",
        }),
      );
      const account = response.results[0]?.customer;
      if (!account || account.manager || account.status !== "ENABLED" || account.id !== customerId || account.currencyCode !== input.currency || account.timeZone !== "Africa/Nairobi") {
        throw new GoogleAdsError("Use an active account in the approved currency and the Africa/Nairobi time zone.", 409);
      }
      const geo = z.object({
        results: z.array(z.object({ geoTargetConstant: z.object({ id: z.string().regex(/^\d+$/) }) })).length(1),
      }).parse(await call(accessToken, `${endpoint}:search`, {
        query: "SELECT geo_target_constant.id FROM geo_target_constant WHERE geo_target_constant.country_code = 'KE' AND geo_target_constant.target_type = 'Country' AND geo_target_constant.status = 'ENABLED'",
      }));
      const body = { mutateOperations: buildSearchOperations({ customerId, ...input, locationIds: [geo.results[0]!.geoTargetConstant.id] }), partialFailure: false };
      await call(accessToken, `${endpoint}:mutate`, { ...body, validateOnly: true });
      const current = await get(org);
      if (current?.credentialId !== row.credentialId || current.customerId !== customerId) {
        throw new GoogleAdsError("Google Ads connection changed before creation.", 409);
      }
      await beforeMutation();
      const result = z.object({
        mutateOperationResponses: z.array(z.object({
          campaignResult: z.object({ resourceName: z.string().regex(/^customers\/\d{10}\/campaigns\/\d+$/) }).optional(),
          adGroupAdResult: z.object({ resourceName: z.string().regex(/^customers\/\d{10}\/adGroupAds\/\d+~\d+$/) }).optional(),
        })),
      }).parse(await call(accessToken, `${endpoint}:mutate`, body));
      const resource = result.mutateOperationResponses.find((response) => response.campaignResult)?.campaignResult?.resourceName;
      if (!resource?.startsWith(`customers/${customerId}/`)) throw new GoogleAdsError("Google Ads did not confirm the campaign ID.");
      const ads = result.mutateOperationResponses.flatMap(({ adGroupAdResult }) => adGroupAdResult ? [adGroupAdResult.resourceName] : []);
      if (!ads.length) throw new GoogleAdsError("Google Ads did not confirm the search ads.");
      return { campaign: resource, ads, status: "PAUSED" as const };
    },
    async changeDelivery(org: string, input: {
      campaign: string; ads: string[]; active: boolean; totalBudgetMicros: number; endDate: string; destination?: string;
      beforeMutation: () => Promise<void>;
    }) {
      const { row, accessToken } = await token(org);
      if (!row.customerId || ![input.campaign, ...input.ads].every((resource) => resource.startsWith(`customers/${row.customerId}/`))) {
        throw new GoogleAdsError("Select the account that owns this campaign.", 409);
      }
      const customer = `customers/${row.customerId}`;
      if (input.active) {
        const eligibility = z.object({ results: z.array(z.object({
          customer: z.object({ status: z.literal("ENABLED"), currencyCode: z.literal("KES"), manager: z.literal(false).optional() }),
        })).length(1) }).safeParse(await call(accessToken, `${customer}/googleAds:search`, {
          query: "SELECT customer.status, customer.currency_code, customer.manager FROM customer",
        }));
        if (!eligibility.success) {
          throw new GoogleAdsError("Resolve the Google Ads account restriction before starting delivery.", 409);
        }
        const id = input.campaign.split("/").at(-1);
        const confirmed = z.object({ results: z.array(z.object({
          campaign: z.object({ status: z.literal("PAUSED"), endDateTime: z.literal(`${input.endDate} 23:59:59`) }),
          campaignBudget: z.object({ totalAmountMicros: z.string().regex(/^\d+$/), period: z.literal("CUSTOM_PERIOD") }),
        })).length(1) }).safeParse(await call(accessToken, `${customer}/googleAds:search`, {
          query: `SELECT campaign.status, campaign.end_date_time, campaign_budget.total_amount_micros, campaign_budget.period FROM campaign WHERE campaign.id = ${id}`,
        }));
        if (!confirmed.success || Number(confirmed.data.results[0]!.campaignBudget.totalAmountMicros) !== input.totalBudgetMicros) {
          throw new GoogleAdsError("The campaign is no longer paused with the approved lifetime budget and end date.", 409);
        }
        const reviews = z.object({ results: z.array(z.object({ adGroupAd: z.object({
          resourceName: z.string(),
          ad: z.object({ finalUrls: z.array(z.string().url()), finalMobileUrls: z.array(z.string().url()).optional() }),
          policySummary: z.object({ approvalStatus: z.string().optional() }).optional(),
        }) })).default([]) }).safeParse(await call(accessToken, `${customer}/googleAds:search`, {
          query: `SELECT ad_group_ad.resource_name, ad_group_ad.ad.final_urls, ad_group_ad.ad.final_mobile_urls, ad_group_ad.policy_summary.approval_status FROM ad_group_ad WHERE campaign.id = ${id}`,
        }));
        if (!reviews.success || input.ads.some((resourceName) => {
          const review = reviews.data.results.find(({ adGroupAd }) => adGroupAd.resourceName === resourceName);
          return !review || review.adGroupAd.policySummary?.approvalStatus === "DISAPPROVED";
        })) {
          throw new ProviderReviewHold("Review the flagged ads in Google Ads and resolve the issues before starting delivery.");
        }
        const approvedUrl = input.destination ? new URL(input.destination).href : null;
        if (!approvedUrl || input.ads.some((resourceName) => {
          const ad = reviews.data.results.find(({ adGroupAd }) => adGroupAd.resourceName === resourceName)!.adGroupAd.ad;
          return !ad.finalUrls.length || [...ad.finalUrls, ...(ad.finalMobileUrls ?? [])].some((url) => new URL(url).href !== approvedUrl);
        })) {
          throw new ProviderReviewHold("Restore the approved final URL on all Google ads before starting delivery.");
        }

      }
      await input.beforeMutation();
      const mutateOperations = [
        ...(input.active ? input.ads.map((resourceName) => ({ adGroupAdOperation: {
          update: { resourceName, status: "ENABLED" }, updateMask: "status",
        } })) : []),
        { campaignOperation: { update: { resourceName: input.campaign, status: input.active ? "ENABLED" : "PAUSED" }, updateMask: "status" } },
      ];
      const result = z.object({ mutateOperationResponses: z.array(z.unknown()) }).parse(
        await call(accessToken, `${customer}/googleAds:mutate`, { mutateOperations, partialFailure: false }),
      );
      if (result.mutateOperationResponses.length !== mutateOperations.length) throw new GoogleAdsError("Google Ads did not confirm the delivery change.");
      return input.active ? "ACTIVE" : "PAUSED";
    },
    async disconnect(org: string) {
      await db.delete(googleAdsConnections).where(eq(googleAdsConnections.organizationId, org));
    },
  };
}
