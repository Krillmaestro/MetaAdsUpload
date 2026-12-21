// Profit sync: Shopify orders and Meta spend → Postgres, plus the reads the page needs.
// Costs are never written here; the engine computes them from the settings at read time.

import { db, schema } from "@/db";
import { and, eq, gte, lt, lte, sql } from "drizzle-orm";
import { getAdAccountId, metaApiPaginated, withAdAccount } from "@/lib/meta/client";
import { extractPurchases, extractPurchaseValue } from "@/lib/meta/insights";
import { withLock } from "@/lib/sync-lock";
import { PROFIT_BRAND, normalizeSettings, type ProfitSettings } from "./config";
import { addDays, todayInZone } from "./dates";
import { buildReport, sumRows, type DayRow, type EngineAdRow, type EngineOrder, type ProfitReport } from "./engine";
import { buildForecast, type Forecast, type ForecastSub } from "./forecast";
import type { ProfitSubsMeta } from "@/db/schema";
import { fetchOrdersUpdatedSince, profitShopifyConfigured, type ProfitShopOrder } from "./shopify";

const STALE_AFTER_MS = 10 * 60 * 1000;
// Shopify's updated_at filter and our clock are not the same clock — re-read a little overlap.
const WATERMARK_OVERLAP_MS = 10 * 60 * 1000;

export interface ProfitState {
  settings: ProfitSettings;
  ordersSyncedAt: Date | null;
  ordersWatermark: Date | null;
  adsSyncedAt: Date | null;
  lastError: string | null;
  /** when the Loop subscription snapshot was last replaced, and what Loop reported then */
  subsSyncedAt: Date | null;
  subsMeta: ProfitSubsMeta | null;
}

export async function getProfitState(): Promise<ProfitState> {
  const rows = await db.select().from(schema.profitSettings).where(eq(schema.profitSettings.brand, PROFIT_BRAND)).limit(1);
  const row = rows[0];
  return {
    settings: normalizeSettings(row?.settings),
    ordersSyncedAt: row?.ordersSyncedAt ?? null,
    ordersWatermark: row?.ordersWatermark ?? null,
    adsSyncedAt: row?.adsSyncedAt ?? null,
    lastError: row?.lastError ?? null,
    subsSyncedAt: row?.subsSyncedAt ?? null,
    subsMeta: row?.subsMeta ?? null,
  };
}

async function patchState(patch: Partial<typeof schema.profitSettings.$inferInsert>): Promise<void> {
  await db
    .insert(schema.profitSettings)
    .values({ brand: PROFIT_BRAND, settings: {}, ...patch })
    .onConflictDoUpdate({ target: schema.profitSettings.brand, set: { ...patch, updatedAt: new Date() } });
}

export async function saveProfitSettings(raw: unknown): Promise<ProfitSettings> {
  const settings = normalizeSettings(raw);
  await patchState({ settings: settings as unknown as Record<string, unknown> });
  return settings;
}

async function upsertOrders(orders: ProfitShopOrder[]): Promise<void> {
  if (!orders.length) return;
  await db
    .insert(schema.profitOrders)
    .values(orders.map((o) => ({ ...o, brand: PROFIT_BRAND, syncedAt: new Date() })))
    .onConflictDoUpdate({
      target: schema.profitOrders.id,
      set: {
        name: sql`excluded.name`,
        createdAt: sql`excluded.created_at`,
        cancelledAt: sql`excluded.cancelled_at`,
        fulfilled: sql`excluded.fulfilled`,
        isTest: sql`excluded.is_test`,
        isRenewal: sql`excluded.is_renewal`,
        countryCode: sql`excluded.country_code`,
        presentmentCurrency: sql`excluded.presentment_currency`,
        total: sql`excluded.total`,
        tax: sql`excluded.tax`,
        shipping: sql`excluded.shipping`,
        discounts: sql`excluded.discounts`,
        fees: sql`excluded.fees`,
        lines: sql`excluded.lines`,
        refunds: sql`excluded.refunds`,
        disputes: sql`excluded.disputes`,
        shopUpdatedAt: sql`excluded.shop_updated_at`,
        syncedAt: sql`excluded.synced_at`,
      },
    });
}

/** Pull every order changed since the last run (refunds and disputes change old orders too). */
export async function syncOrders(opts: { full?: boolean; deadline?: number } = {}): Promise<{ fetched: number; complete: boolean }> {
  const state = await getProfitState();
  const since = opts.full || !state.ordersWatermark ? null : new Date(state.ordersWatermark.getTime() - WATERMARK_OVERLAP_MS);
  let newest = state.ordersWatermark?.getTime() ?? 0;
  const startedAt = new Date();

  const res = await fetchOrdersUpdatedSince(
    since,
    async (page) => {
      await upsertOrders(page);
      for (const o of page) newest = Math.max(newest, o.shopUpdatedAt.getTime());
      // Saved oldest-change-first, so the watermark can move with every page.
      if (newest > 0) await patchState({ ordersWatermark: new Date(newest) });
    },
    { deadline: opts.deadline }
  );
  if (res.complete) await patchState({ ordersSyncedAt: startedAt });
  return res;
}

type MetaCampaignDay = {
  campaign_id: string;
  campaign_name: string;
  date_start: string;
  spend?: string;
  impressions?: string;
  inline_link_clicks?: string;
  actions?: Array<{ action_type: string; value: string }>;
  action_values?: Array<{ action_type: string; value: string }>;
};

/** Spend per campaign and day for the last `days` days (today included), every campaign in the account. */
export async function syncAdSpend(days: number): Promise<{ rows: number; since: string; until: string }> {
  const { settings } = await getProfitState();
  const until = todayInZone(settings.timezone);
  const since = addDays(until, -(Math.min(Math.max(Math.round(days), 1), 400) - 1));

  const data = await withAdAccount(settings.adAccountId, async () => {
    const act = await getAdAccountId();
    return metaApiPaginated<MetaCampaignDay>(`/${act}/insights`, {
      params: {
        level: "campaign",
        time_increment: 1,
        time_range: JSON.stringify({ since, until }),
        fields: "campaign_id,campaign_name,spend,impressions,inline_link_clicks,actions,action_values",
        limit: 500,
      },
      strict: true,
    });
  });

  const startedAt = new Date();
  const values = data
    .filter((r) => r.campaign_id && r.date_start)
    .map((r) => ({
      adAccountId: settings.adAccountId,
      campaignId: r.campaign_id,
      campaignName: r.campaign_name ?? r.campaign_id,
      day: r.date_start,
      spend: parseFloat(r.spend ?? "0") || 0,
      impressions: parseInt(r.impressions ?? "0", 10) || 0,
      linkClicks: parseInt(r.inline_link_clicks ?? "0", 10) || 0,
      purchases: extractPurchases(r.actions),
      purchaseValue: extractPurchaseValue(r.action_values),
      syncedAt: startedAt,
    }));

  for (let i = 0; i < values.length; i += 400) {
    await db
      .insert(schema.profitAdSpend)
      .values(values.slice(i, i + 400))
      .onConflictDoUpdate({
        target: [schema.profitAdSpend.adAccountId, schema.profitAdSpend.campaignId, schema.profitAdSpend.day],
        set: {
          campaignName: sql`excluded.campaign_name`,
          spend: sql`excluded.spend`,
          impressions: sql`excluded.impressions`,
          linkClicks: sql`excluded.link_clicks`,
          purchases: sql`excluded.purchases`,
          purchaseValue: sql`excluded.purchase_value`,
          syncedAt: sql`excluded.synced_at`,
        },
      });
  }
  // Meta returns no row for a campaign-day without delivery. A row we stored earlier
  // for such a day (inside the window just read) is stale — remove it.
  await db
    .delete(schema.profitAdSpend)
    .where(and(
      eq(schema.profitAdSpend.adAccountId, settings.adAccountId),
      gte(schema.profitAdSpend.day, since),
      lte(schema.profitAdSpend.day, until),
      lt(schema.profitAdSpend.syncedAt, startedAt)
    ));

  await patchState({ adsSyncedAt: startedAt });
  return { rows: values.length, since, until };
}

export interface ProfitSyncResult {
  orders: { fetched: number; complete: boolean } | null;
  ads: { rows: number; since: string; until: string } | null;
  errors: string[];
}

/**
 * One sync run under a lock. Each half fails on its own: a Meta hiccup must not
 * stop the orders, and the other way round. Returns null when another run holds
 * the lock or (with ifStale) the data is fresh enough.
 */
export async function syncProfit(opts: { ifStale?: boolean; adDays?: number; full?: boolean; budgetMs?: number } = {}): Promise<ProfitSyncResult | null> {
  if (opts.ifStale) {
    const state = await getProfitState();
    const fresh = (d: Date | null) => !!d && Date.now() - d.getTime() < STALE_AFTER_MS;
    if (fresh(state.ordersSyncedAt) && fresh(state.adsSyncedAt)) return null;
  }
  const deadline = Date.now() + (opts.budgetMs ?? 240_000);
  return withLock("profit-sync", 300, async () => {
    const errors: string[] = [];
    let orders: ProfitSyncResult["orders"] = null;
    let ads: ProfitSyncResult["ads"] = null;

    if (await profitShopifyConfigured()) {
      try {
        orders = await syncOrders({ full: opts.full, deadline });
      } catch (e) {
        errors.push(`Ordrar: ${e instanceof Error ? e.message : "okänt fel"}`);
      }
    } else {
      errors.push("Ordrar: Shopify-kopplingen för Groundwork är inte inlagd på servern.");
    }
    try {
      ads = await syncAdSpend(opts.adDays ?? 4);
    } catch (e) {
      errors.push(`Annonser: ${e instanceof Error ? e.message : "okänt fel"}`);
    }

    await patchState({ lastError: errors.length ? errors.join(" · ").slice(0, 500) : null });
    return { orders, ads, errors };
  });
}

/** The P&L for a period, straight from what is stored. */
export async function loadReport(from: string, to: string): Promise<{ report: ProfitReport; state: ProfitState; orders: EngineOrder[] }> {
  const state = await getProfitState();
  const { settings } = state;
  // Day boundaries depend on the zone, so read a day of margin on each side and let the engine cut.
  const fromTs = new Date(`${addDays(from, -1)}T00:00:00Z`);
  const toTs = new Date(`${addDays(to, 2)}T00:00:00Z`);

  const [orders, refunded, adRows] = await Promise.all([
    db.select().from(schema.profitOrders).where(and(
      eq(schema.profitOrders.brand, PROFIT_BRAND),
      gte(schema.profitOrders.createdAt, fromTs),
      lte(schema.profitOrders.createdAt, toTs)
    )),
    // Older orders refunded inside the period: the refund belongs to the refund's day.
    db.select().from(schema.profitOrders).where(and(
      eq(schema.profitOrders.brand, PROFIT_BRAND),
      lt(schema.profitOrders.createdAt, fromTs),
      sql`jsonb_array_length(${schema.profitOrders.refunds}) > 0`
    )),
    db.select().from(schema.profitAdSpend).where(and(
      eq(schema.profitAdSpend.adAccountId, settings.adAccountId),
      gte(schema.profitAdSpend.day, from),
      lte(schema.profitAdSpend.day, to)
    )),
  ]);

  const first = await db
    .select({ first: sql<Date | null>`min(${schema.profitOrders.createdAt})` })
    .from(schema.profitOrders)
    .where(eq(schema.profitOrders.brand, PROFIT_BRAND));

  const report = buildReport({
    orders: [...orders, ...refunded] as EngineOrder[],
    adRows: adRows as EngineAdRow[],
    settings,
    from,
    to,
    today: todayInZone(settings.timezone),
  });
  // The engine only saw the period; the true first order day comes from the whole table.
  const firstTs = first[0]?.first ? new Date(first[0].first) : null;
  report.quality.firstOrderDay = firstTs
    ? new Intl.DateTimeFormat("en-CA", { timeZone: settings.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(firstTs)
    : null;
  return { report, state, orders: orders as EngineOrder[] };
}

export interface ProfitOverview {
  today: DayRow;
  yesterday: DayRow;
  /** the seven full days up to and including yesterday */
  last7: DayRow;
  /** this month so far, today included */
  month: DayRow;
  monthDays: number;
}

/** The four fixed windows shown above the period: today, yesterday, last 7 full days, month to date. */
export async function loadOverview(): Promise<ProfitOverview> {
  const { settings } = await getProfitState();
  const today = todayInZone(settings.timezone);
  const yesterday = addDays(today, -1);
  const monthStart = `${today.slice(0, 8)}01`;
  const weekStart = addDays(today, -7);
  const from = monthStart < weekStart ? monthStart : weekStart;
  const { report } = await loadReport(from, today);
  const pick = (a: string, b: string) => report.days.filter((d) => d.day >= a && d.day <= b);
  const month = pick(monthStart, today);
  return {
    today: sumRows(pick(today, today), today),
    yesterday: sumRows(pick(yesterday, yesterday), yesterday),
    last7: sumRows(pick(weekStart, yesterday), "last7"),
    month: sumRows(month, "month"),
    monthDays: month.length,
  };
}

/**
 * The expected result per day ahead: renewals on Loop's calendar weighted by how often
 * they are really paid, plus new orders and ad spend at the average of the last `basisDays` days.
 */
export async function loadForecast(basisDays: number): Promise<Forecast> {
  const { settings } = await getProfitState();
  const now = new Date();
  const today = todayInZone(settings.timezone, now);
  const monthStart = `${today.slice(0, 8)}01`;
  const basisFrom = addDays(today, -basisDays);
  const from = monthStart < basisFrom ? monthStart : basisFrom;
  const [{ report, state, orders }, subs] = await Promise.all([
    loadReport(from, today),
    db.select().from(schema.profitSubscriptions).where(eq(schema.profitSubscriptions.brand, PROFIT_BRAND)),
  ]);
  return buildForecast({
    subs: subs as ForecastSub[],
    subsSyncedAt: state.subsSyncedAt,
    meta: state.subsMeta,
    orders,
    rows: report.days,
    settings,
    now,
    basisDays,
  });
}
