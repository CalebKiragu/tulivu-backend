import { ProviderReviewHold } from "../services/launch-policy.js";
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { and, eq, lte } from "drizzle-orm";
import { z } from "zod";
import type { MetaConfig } from "../config.js";
import type { Database } from "../db/client.js";
import { metaConnections } from "../db/schema.js";

import { metaSubjectKey } from "./meta-privacy.js";

const version = "v27.0";
const refreshWindow = 7 * 86_400_000;
const tokenResponse = z.object({ access_token: z.string().min(1) });
const debugResponse = z.object({
  data: z.object({
    app_id: z.string(),
    is_valid: z.boolean(),
    type: z.string().optional(),
    user_id: z.string().regex(/^\d+$/).optional(),
    expires_at: z.number().optional(),
    data_access_expires_at: z.number().optional(),
    scopes: z.array(z.string()).default([]),
    granular_scopes: z.array(z.object({ scope: z.string() })).default([]),
  }),
});
const account = z.object({
  id: z.string().regex(/^act_\d+$/),
  name: z.string(),
  currency: z.string(),
  timezone_name: z.string(),
  account_status: z.number(),
});
const insights = z.object({
  date_start: z.string(),
  date_stop: z.string(),
  spend: z.string(),
  impressions: z.string(),
  inline_link_clicks: z.string().optional(),
  actions: z.array(z.object({ action_type: z.string(), value: z.string() })).optional(),
});
type Connection = typeof metaConnections.$inferSelect;

export class MetaConnectionError extends Error {
  constructor(message: string, readonly code: string, readonly statusCode: number) {
    super(message);
  }
}

function needsReconnect(row: Connection) {
  const now = Date.now();
  return row.reconnectRequired || Boolean(row.expiresAt && +row.expiresAt <= now)
    || Boolean(row.dataAccessExpiresAt && +row.dataAccessExpiresAt <= now);
}

function graphTimestamp(seconds?: number) {
  return seconds && seconds > 0 ? new Date(seconds * 1000) : null;
}

export function createMetaConnectionService(db: Database, config: MetaConfig) {
  const key = Buffer.from(config.encryptionKey, "hex");
  const inflight = new Map<string, Promise<Connection>>();

  function seal(organizationId: string, token: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(organizationId));
    const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
    return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString("base64url")).join(".");
  }

  function open(row: Connection) {
    const [iv, tag, ciphertext] = row.token.split(".").map((part) => Buffer.from(part, "base64url"));
    if (!iv || !tag || !ciphertext) throw new Error("Invalid stored Meta credential");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(row.organizationId));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  }

  async function graph(path: string, params: Record<string, string>, token?: string, body?: Record<string, unknown>): Promise<unknown> {
    const url = new URL(`https://graph.facebook.com/${version}/${path}`);
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
    if (token) url.searchParams.set("appsecret_proof", createHmac("sha256", config.appSecret).update(token).digest("hex"));
    let response: Response;
    try {
      response = await fetch(url, {
        method: body ? "POST" : "GET",
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(12_000),
        redirect: "error",
      });
    } catch {
      throw new MetaConnectionError("Meta could not be reached. Try again.", "meta_unavailable", 502);
    }
    const payload = await response.json().catch(() => null) as { error?: { code?: number } } | null;
    if (payload?.error?.code === 190) {
      throw new MetaConnectionError("Reconnect your Meta account to restore access.", "meta_reconnect", 409);
    }
    if (!response.ok || !payload || payload.error) {
      throw new MetaConnectionError("Meta rejected the request. Check account access and app permissions.", "meta_request_failed", 502);
    }
    return payload;
  }

  async function exchange(parameters: Record<string, string>) {
    return tokenResponse.parse(await graph("oauth/access_token", {
      client_id: config.appId, client_secret: config.appSecret, ...parameters,
    })).access_token;
  }

  async function validate(token: string) {
    const { data } = debugResponse.parse(await graph("debug_token", { input_token: token }, `${config.appId}|${config.appSecret}`));
    const scopes = new Set([...data.scopes, ...data.granular_scopes.map(({ scope }) => scope)]);
    if (!data.is_valid || data.app_id !== config.appId || (!scopes.has("ads_read") && !scopes.has("ads_management"))) {
      throw new MetaConnectionError("Meta did not grant advertising access to this app.", "meta_permission_required", 403);
    }
    return {
      subjectKey: data.user_id ? metaSubjectKey(config, data.user_id) : undefined,
      expiresAt: graphTimestamp(data.expires_at),
      dataAccessExpiresAt: graphTimestamp(data.data_access_expires_at),
      systemUser: data.type?.toUpperCase() === "SYSTEM_USER",
    };
  }

  async function lookup(organizationId: string) {
    const [row] = await db.select().from(metaConnections).where(eq(metaConnections.organizationId, organizationId));
    return row;
  }

  function guard(row: Connection) {
    return and(eq(metaConnections.organizationId, row.organizationId), eq(metaConnections.token, row.token));
  }

  async function flag(row: Connection) {
    await db.update(metaConnections).set({ reconnectRequired: true }).where(guard(row));
  }

  async function rotate(row: Connection): Promise<Connection> {
    const token = await exchange({
      grant_type: "fb_exchange_token",
      fb_exchange_token: open(row),
      set_token_expires_in_60_days: "true",
    });
    const metadata = await validate(token);
    const [updated] = await db.update(metaConnections)
      .set({ ...metadata, token: seal(row.organizationId, token), updatedAt: new Date() })
      .where(guard(row)).returning();
    if (updated) return updated;
    const current = await lookup(row.organizationId);
    if (!current) throw new MetaConnectionError("Connect Meta to continue.", "meta_not_connected", 409);
    return current;
  }

  async function usable(row: Connection) {
    if (needsReconnect(row)) {
      throw new MetaConnectionError("Reconnect your Meta account to restore access.", "meta_reconnect", 409);
    }
    if (!row.systemUser || !row.expiresAt || +row.expiresAt - Date.now() > refreshWindow) return row;
    const existing = inflight.get(row.organizationId);
    if (existing) return existing;
    const rotation = rotate(row).catch(async (error: unknown) => {
      if (error instanceof MetaConnectionError && error.code === "meta_reconnect") await flag(row);
      throw error;
    }).finally(() => inflight.delete(row.organizationId));
    inflight.set(row.organizationId, rotation);
    return rotation;
  }

  async function request(organizationId: string, action: (token: string, row: Connection) => Promise<unknown>) {
    const current = await lookup(organizationId);
    if (!current) throw new MetaConnectionError("Connect Meta to continue.", "meta_not_connected", 409);
    const row = await usable(current).catch((error: unknown) => {
      if (error instanceof MetaConnectionError && error.statusCode >= 500 && !needsReconnect(current)) return current;
      throw error;
    });
    try {
      return await action(open(row), row);
    } catch (error) {
      if (error instanceof MetaConnectionError && error.code === "meta_reconnect") await flag(row);
      throw error;
    }
  }

  async function paginate<T>(path: string, params: Record<string, string>, token: string, schema: z.ZodType<T>) {
    const rows: T[] = [];
    const cursors = new Set<string>();
    for (;;) {
      const page = z.object({
        data: z.array(schema),
        paging: z.object({ next: z.string().optional(), cursors: z.object({ after: z.string().optional() }).optional() }).optional(),
      }).parse(await graph(path, params, token));
      rows.push(...page.data);
      if (!page.paging?.next) return rows;
      const cursor = page.paging.cursors?.after;
      if (!cursor || cursors.has(cursor) || cursors.size >= 100) {
        throw new MetaConnectionError("Meta returned an incomplete report. Try again.", "meta_pagination_failed", 502);
      }
      cursors.add(cursor);
      params = { ...params, after: cursor };
    }
  }

  const listAccounts = (token: string) => paginate("me/adaccounts", {
    fields: "id,name,currency,timezone_name,account_status", limit: "100",
  }, token, account);

  async function verifyCreativeDestination(token: string, creativeId: string, destination: string) {
    const link = z.string().url();
    const action = z.object({ value: z.object({ link: link.optional() }).optional() });
    const creative = z.object({
      asset_feed_spec: z.unknown().optional(),
      object_story_spec: z.object({
        link_data: z.object({
          link,
          child_attachments: z.array(z.unknown()).max(0).optional(),
          call_to_action: action.optional(),
        }).optional(),
        video_data: z.object({ call_to_action: z.object({ value: z.object({ link }) }) }).optional(),
      }),
    }).safeParse(await graph(creativeId, { fields: "object_story_spec,asset_feed_spec" }, token));
    const story = creative.data?.object_story_spec;
    const links = [
      story?.link_data?.link,
      story?.link_data?.call_to_action?.value?.link,
      story?.video_data?.call_to_action.value.link,
    ].filter((url): url is string => Boolean(url));
    if (!story || creative.data?.asset_feed_spec || !links.length ||
        links.some((url) => new URL(url).href !== new URL(destination).href)) {
      throw new ProviderReviewHold("Use a Meta image or video creative with a direct link to the approved campaign URL.");
    }
  }

  return {
    authorizationUrl(state: string) {
      const params = new URLSearchParams({
        client_id: config.appId, redirect_uri: config.callbackUrl,
        config_id: config.configurationId, display: "page", response_type: "code",
        override_default_response_type: "true", state,
      });
      return `https://www.facebook.com/${version}/dialog/oauth?${params}`;
    },
    async connect(organizationId: string, code: string) {
      let token = await exchange({ code, redirect_uri: config.callbackUrl });
      let metadata = await validate(token);
      if (!metadata.systemUser && metadata.expiresAt && +metadata.expiresAt - Date.now() < 86_400_000) {
        token = await exchange({ grant_type: "fb_exchange_token", fb_exchange_token: token });
        metadata = await validate(token);
      }
      const patch = { ...metadata, subjectKey: metadata.subjectKey ?? null, connectedAt: new Date(), token: seal(organizationId, token), accountId: null, reconnectRequired: false, updatedAt: new Date() };
      await db.insert(metaConnections).values({ organizationId, ...patch })
        .onConflictDoUpdate({ target: metaConnections.organizationId, set: patch });
    },
    async status(organizationId: string) {
      const row = await lookup(organizationId);
      return row ? {
        configured: true,
        connected: true,
        reconnectRequired: needsReconnect(row),
        accountId: row.accountId,
        expiresAt: row.expiresAt,
        dataAccessExpiresAt: row.dataAccessExpiresAt,
      } : { configured: true, connected: false };
    },
    accounts: (organizationId: string) => request(organizationId, listAccounts),
    selectAccount: (organizationId: string, accountId: string) => request(organizationId, async (token, row) => {
      if (!(await listAccounts(token)).some((item) => item.id === accountId)) {
        throw new MetaConnectionError("This ad account was not shared with Tulivu.", "meta_account_not_granted", 403);
      }
      const [updated] = await db.update(metaConnections).set({ accountId, updatedAt: new Date() }).where(guard(row)).returning();
      if (!updated) throw new MetaConnectionError("The connection changed. Try selecting the account again.", "meta_connection_changed", 409);
      return { accountId };
    }),
    metrics: (organizationId: string) => request(organizationId, async (token, row) => {
      if (!row.accountId || !/^act_\d+$/.test(row.accountId)) {
        throw new MetaConnectionError("Select an ad account first.", "meta_account_required", 409);
      }
      const metaAccount = account.parse(await graph(row.accountId, { fields: "id,name,currency,timezone_name,account_status" }, token));
      const rows = await paginate(`${row.accountId}/insights`, {
        level: "account", date_preset: "last_7d", time_increment: "1",
        fields: "date_start,date_stop,spend,impressions,inline_link_clicks,actions",
      }, token, insights);
      return { account: metaAccount, rows };
    }),
    createPausedSalesCampaign: (organizationId: string, input: {
      name: string; budgetMinor: number; start: Date; end: Date; pixelId: string; creativeIds: string[]; destination: string;
      create: (edge: string, callback: () => Promise<string>) => Promise<string>;
    }) => request(organizationId, async (token, row) => {
      if (!row.accountId || !/^act_\d+$/.test(row.accountId)) {
        throw new MetaConnectionError("Select a Meta ad account first.", "meta_account_required", 409);
      }
      const { data } = debugResponse.parse(await graph("debug_token", { input_token: token }, `${config.appId}|${config.appSecret}`));
      if (!data.is_valid || data.app_id !== config.appId ||
          ![...data.scopes, ...data.granular_scopes.map(({ scope }) => scope)].includes("ads_management")) {
        throw new MetaConnectionError("Reconnect Meta with permission to manage ads.", "meta_permission_required", 403);
      }
      const selected = account.parse(await graph(row.accountId, { fields: "id,name,currency,timezone_name,account_status" }, token));
      if (selected.currency !== "KES" || selected.account_status !== 1) {
        throw new MetaConnectionError("Select an active KES Meta ad account.", "meta_account_currency", 409);
      }
      for (const creativeId of input.creativeIds) await verifyCreativeDestination(token, creativeId, input.destination);
      const create = (edge: string, payload: Record<string, unknown>, label = edge) => input.create(label, async () =>
        z.object({ id: z.string().regex(/^\d+$/) }).parse(await graph(`${row.accountId}/${edge}`, {}, token, payload)).id,
      );
      const campaignId = await create("campaigns", {
        name: input.name, objective: "OUTCOME_SALES", special_ad_categories: [], status: "PAUSED",
      });
      const adSetId = await create("adsets", {
        name: `${input.name} · Kenya`, campaign_id: campaignId, lifetime_budget: input.budgetMinor,
        billing_event: "IMPRESSIONS", optimization_goal: "OFFSITE_CONVERSIONS", bid_strategy: "LOWEST_COST_WITHOUT_CAP",
        destination_type: "WEBSITE", targeting: { geo_locations: { countries: ["KE"] } },
        promoted_object: { pixel_id: input.pixelId, custom_event_type: "PURCHASE" },
        start_time: input.start.toISOString(), end_time: input.end.toISOString(), status: "PAUSED",
      });
      const ads: string[] = [];
      for (const [index, creativeId] of input.creativeIds.entries()) {
        ads.push(await create("ads", {
          name: `${input.name} · creative ${index + 1}`, adset_id: adSetId,
          creative: { creative_id: creativeId }, status: "PAUSED",
        }, `ad-${index + 1}`));
      }
      return { accountId: row.accountId, campaignId, adSetId, ads, status: "PAUSED" };
    }),
    changePilotDelivery: (organizationId: string, input: {
      accountId: string; campaignId: string; adSetId: string; ads: string[]; active: boolean;
      budgetMinor?: number; endTime: number; destination?: string;
      beforeStart: () => Promise<void>;
    }) => request(organizationId, async (token, row) => {
      if (input.accountId !== row.accountId) {
        throw new MetaConnectionError("Select the account that owns this campaign.", "meta_account_changed", 409);
      }
      const result = z.object({ success: z.literal(true) });
      const update = async (id: string, status: "ACTIVE" | "PAUSED") =>
        result.parse(await graph(id, {}, token, { status }));
      if (input.active) {
        const selected = account.parse(await graph(row.accountId, { fields: "id,name,currency,timezone_name,account_status" }, token));
        if (selected.account_status !== 1 || selected.currency !== "KES") {
          throw new MetaConnectionError("Resolve the Meta account restriction before starting delivery.", "meta_account_restricted", 409);
        }
        const current = z.object({
          status: z.literal("PAUSED"), special_ad_categories: z.array(z.string()).length(0),
        }).safeParse(await graph(input.campaignId, { fields: "status,special_ad_categories" }, token));
        if (!current.success) throw new MetaConnectionError("Confirm the parent campaign is paused in Meta before starting delivery.", "meta_parent_not_paused", 409);
        const adSet = z.object({
          campaign_id: z.literal(input.campaignId), lifetime_budget: z.coerce.number().int().positive(),
          end_time: z.string(),
        }).safeParse(await graph(input.adSetId, { fields: "campaign_id,lifetime_budget,end_time" }, token));
        if (!adSet.success || adSet.data.lifetime_budget !== input.budgetMinor ||
            Date.parse(adSet.data.end_time) !== input.endTime) {
          throw new MetaConnectionError("Restore the approved Meta lifetime budget and end date before starting delivery.", "meta_budget_changed", 409);
        }
        for (const id of input.ads) {
          const ad = z.object({ adset_id: z.literal(input.adSetId), effective_status: z.string(), creative: z.object({ id: z.string().regex(/^\d+$/) }) })
            .safeParse(await graph(id, { fields: "adset_id,effective_status,creative{id}" }, token));
          if (!ad.success || ["DISAPPROVED", "WITH_ISSUES"].includes(ad.data.effective_status)) {
            throw new ProviderReviewHold("Review the flagged ads in Meta Ads Manager and resolve the issues before starting delivery.");
          }
          if (!input.destination) throw new ProviderReviewHold("Set the approved campaign URL before enabling delivery.");
          await verifyCreativeDestination(token, ad.data.creative.id, input.destination);
        }
        // Children may be changed safely while their parent remains paused.
        for (const id of [input.adSetId, ...input.ads]) await update(id, "ACTIVE");
        await input.beforeStart();
        await update(input.campaignId, "ACTIVE");
      } else {
        await update(input.campaignId, "PAUSED");
      }
      return { status: input.active ? "ACTIVE" : "PAUSED" };
    }),
    pausePilotCampaign: (organizationId: string, accountId: string, campaignId: string) =>
      request(organizationId, async (token, row) => {
        if (accountId !== row.accountId) {
          throw new MetaConnectionError("Select the account that owns this campaign.", "meta_account_changed", 409);
        }
        return z.object({ success: z.literal(true) }).parse(await graph(campaignId, {}, token, { status: "PAUSED" }));
      }),
    async disconnect(organizationId: string) {
      await db.delete(metaConnections).where(eq(metaConnections.organizationId, organizationId));
    },
    async refreshDue() {
      const due = await db.select().from(metaConnections)
        .where(and(eq(metaConnections.systemUser, true), eq(metaConnections.reconnectRequired, false),
          lte(metaConnections.expiresAt, new Date(Date.now() + refreshWindow))))
        .orderBy(metaConnections.expiresAt).limit(50);
      let failed = 0;
      for (const row of due) {
        if (needsReconnect(row)) {
          await flag(row);
          continue;
        }
        try { await usable(row); } catch { failed += 1; }
      }
      return failed;
    },
  };
}
