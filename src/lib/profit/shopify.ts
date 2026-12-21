// Read-only Shopify client for the profit tab's store. Separate from
// src/lib/shopify/client.ts on purpose: that one is ApotekHunden's store,
// this one is Groundwork's store.
//
// Auth = client credentials of an app installed in that store (token lives
// 24 h, cached in memory). The credentials come from env vars or, failing that,
// from the database. Vercel env values can carry stray whitespace, so every read is trimmed.

import { eq } from "drizzle-orm";
import { db, schema } from "@/db";
import type { ProfitOrderDispute, ProfitOrderLine, ProfitOrderRefund } from "@/db/schema";
import { PROFIT_BRAND } from "./config";

const API_VERSION = "2025-10";
const env = (k: string) => (process.env[k] ?? "").trim();

interface ShopConnection {
  store: string;
  clientId: string;
  clientSecret: string;
}

let cachedConnection: { value: ShopConnection | null; at: number } | null = null;

/**
 * Where the store's app credentials come from: the GW_SHOPIFY_* env vars when all
 * three are set, otherwise the connection saved in the database (profit_settings.shop_credentials,
 * the same way the Meta connection lives in meta_connections). Never returned to a client.
 */
async function connection(): Promise<ShopConnection | null> {
  const fromEnv = { store: env("GW_SHOPIFY_STORE"), clientId: env("GW_SHOPIFY_CLIENT_ID"), clientSecret: env("GW_SHOPIFY_CLIENT_SECRET") };
  if (fromEnv.store && fromEnv.clientId && fromEnv.clientSecret) return fromEnv;
  if (cachedConnection && Date.now() - cachedConnection.at < 5 * 60_000) return cachedConnection.value;
  const rows = await db
    .select({ creds: schema.profitSettings.shopCredentials })
    .from(schema.profitSettings)
    .where(eq(schema.profitSettings.brand, PROFIT_BRAND))
    .limit(1);
  const c = rows[0]?.creds;
  const clean = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const store = clean(c?.store).replace(/^https?:\/\//, "").replace(/\/$/, "");
  const value = store && clean(c?.clientId) && clean(c?.clientSecret) ? { store, clientId: clean(c?.clientId), clientSecret: clean(c?.clientSecret) } : null;
  cachedConnection = { value, at: Date.now() };
  return value;
}

export async function profitShopifyConfigured(): Promise<boolean> {
  return (await connection()) !== null;
}

let cachedToken: { token: string; expiresAt: number } | null = null;

async function getToken(): Promise<{ token: string; store: string }> {
  const conn = await connection();
  if (!conn) throw new Error("Shopify-kopplingen för Groundwork saknas på servern.");
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return { token: cachedToken.token, store: conn.store };
  const res = await fetch(`https://${conn.store}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: conn.clientId, client_secret: conn.clientSecret }).toString(),
    cache: "no-store",
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    throw new Error(`Shopify gav ingen åtkomst (${res.status}). Kontrollera att appen är installerad i butiken.`);
  }
  const data = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) throw new Error("Shopify svarade utan åtkomstnyckel.");
  cachedToken = { token: data.access_token, expiresAt: Date.now() + Math.max(60, data.expires_in ?? 3600) * 1000 };
  return { token: cachedToken.token, store: conn.store };
}

type GqlResponse<T> = {
  data?: T;
  errors?: Array<{ message: string; extensions?: { code?: string } }>;
};

async function gql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const { token, store } = await getToken();
    const res = await fetch(`https://${store}/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST",
      headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
      cache: "no-store",
      signal: AbortSignal.timeout(45_000),
    });
    if (res.status === 401 && attempt < 1) {
      cachedToken = null; // token revoked or rotated — fetch a new one once
      continue;
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      continue;
    }
    if (!res.ok) throw new Error(`Shopify svarade ${res.status}.`);
    const body = (await res.json()) as GqlResponse<T>;
    if (body.errors?.length) {
      const throttled = body.errors.some((e) => e.extensions?.code === "THROTTLED");
      if (throttled && attempt < 6) {
        await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
        continue;
      }
      throw new Error(`Shopify: ${body.errors.map((e) => e.message).join("; ").slice(0, 300)}`);
    }
    if (!body.data) throw new Error("Shopify svarade utan data.");
    return body.data;
  }
}

type Money = { amount: string; currencyCode?: string };
type OrderNode = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  cancelledAt: string | null;
  test: boolean;
  displayFulfillmentStatus: string | null;
  sourceName: string | null;
  app: { name: string | null } | null;
  currencyCode: string;
  presentmentCurrencyCode: string | null;
  shippingAddress: { countryCodeV2: string | null } | null;
  billingAddress: { countryCodeV2: string | null } | null;
  totalPriceSet: { shopMoney: Money; presentmentMoney: Money };
  totalTaxSet: { shopMoney: Money } | null;
  totalShippingPriceSet: { shopMoney: Money } | null;
  totalDiscountsSet: { shopMoney: Money } | null;
  refunds: Array<{ createdAt: string; totalRefundedSet: { shopMoney: Money } }>;
  disputes: Array<{ status: string; initiatedAs: string }>;
  transactions: Array<{ kind: string; status: string; fees: Array<{ amount: Money }> }>;
  lineItems: { nodes: Array<{ title: string; variantTitle: string | null; sku: string | null; quantity: number; product: { handle: string | null } | null; sellingPlan: { name: string | null } | null }> };
};

// 25 orders a page keeps one request under the 1 000-point limit of a standard plan.
const ORDERS_QUERY = `query ProfitOrders($cursor: String, $q: String) {
  orders(first: 25, after: $cursor, sortKey: UPDATED_AT, query: $q) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id name createdAt updatedAt cancelledAt test displayFulfillmentStatus sourceName
      app { name }
      currencyCode presentmentCurrencyCode
      shippingAddress { countryCodeV2 }
      billingAddress { countryCodeV2 }
      totalPriceSet { shopMoney { amount } presentmentMoney { amount currencyCode } }
      totalTaxSet { shopMoney { amount } }
      totalShippingPriceSet { shopMoney { amount } }
      totalDiscountsSet { shopMoney { amount } }
      refunds { createdAt totalRefundedSet { shopMoney { amount } } }
      disputes { status initiatedAs }
      transactions(first: 10) { kind status fees { amount { amount currencyCode } } }
      lineItems(first: 10) { nodes { title variantTitle sku quantity product { handle } sellingPlan { name } } }
    }
  }
}`;

export interface ProfitShopOrder {
  id: string;
  name: string;
  createdAt: Date;
  cancelledAt: Date | null;
  fulfilled: boolean;
  isTest: boolean;
  isRenewal: boolean;
  countryCode: string | null;
  presentmentCurrency: string | null;
  total: number;
  tax: number;
  shipping: number;
  discounts: number;
  fees: number | null;
  lines: ProfitOrderLine[];
  refunds: ProfitOrderRefund[];
  disputes: ProfitOrderDispute[];
  shopUpdatedAt: Date;
}

const f = (m: Money | null | undefined) => {
  const n = m ? parseFloat(m.amount) : 0;
  return Number.isFinite(n) ? n : 0;
};

/**
 * Payment fees in the shop's currency. Shopify reports a fee in the currency
 * the customer was charged in (GBP, AUD …), so it is converted with the
 * order's own rate: shop total ÷ charged total.
 */
function feesInShopCurrency(o: OrderNode): number | null {
  const shopTotal = f(o.totalPriceSet.shopMoney);
  const presTotal = f(o.totalPriceSet.presentmentMoney);
  const presCur = o.totalPriceSet.presentmentMoney.currencyCode ?? o.presentmentCurrencyCode;
  let sum = 0;
  let seen = false;
  for (const t of o.transactions ?? []) {
    if (t.status !== "SUCCESS" || (t.kind !== "SALE" && t.kind !== "CAPTURE")) continue;
    for (const fee of t.fees ?? []) {
      const amount = f(fee.amount);
      const cur = fee.amount.currencyCode;
      if (!cur || cur === o.currencyCode) sum += amount;
      else if (cur === presCur && presTotal > 0) sum += amount * (shopTotal / presTotal);
      else continue; // a currency we cannot place — leave it out rather than guess
      seen = true;
    }
  }
  return seen ? Math.round(sum * 10000) / 10000 : null;
}

function toOrder(o: OrderNode): ProfitShopOrder {
  const source = o.sourceName ?? "";
  const app = o.app?.name ?? "";
  return {
    id: o.id.split("/").pop() ?? o.id,
    name: o.name,
    createdAt: new Date(o.createdAt),
    cancelledAt: o.cancelledAt ? new Date(o.cancelledAt) : null,
    fulfilled: o.displayFulfillmentStatus === "FULFILLED" || o.displayFulfillmentStatus === "PARTIALLY_FULFILLED",
    isTest: !!o.test,
    // Renewals are created by the subscription app, not by a shopper in the store.
    isRenewal: /subscription_contract/i.test(source) || /subscription|recharge|skio|appstle/i.test(app),
    countryCode: o.shippingAddress?.countryCodeV2 ?? o.billingAddress?.countryCodeV2 ?? null,
    presentmentCurrency: o.presentmentCurrencyCode,
    total: f(o.totalPriceSet.shopMoney),
    tax: f(o.totalTaxSet?.shopMoney),
    shipping: f(o.totalShippingPriceSet?.shopMoney),
    discounts: f(o.totalDiscountsSet?.shopMoney),
    fees: feesInShopCurrency(o),
    lines: (o.lineItems?.nodes ?? []).map((l) => ({
      sku: l.sku,
      title: l.title,
      variant: l.variantTitle,
      handle: l.product?.handle ?? null,
      quantity: l.quantity,
      plan: !!l.sellingPlan,
    })),
    refunds: (o.refunds ?? [])
      .map((r) => ({ at: r.createdAt, amount: f(r.totalRefundedSet?.shopMoney) }))
      .filter((r) => r.amount > 0),
    disputes: (o.disputes ?? []).map((d) => ({ status: d.status, type: d.initiatedAs })),
    shopUpdatedAt: new Date(o.updatedAt),
  };
}

/**
 * Orders changed since a moment (all the store lets the app see when omitted),
 * oldest change first. Calls onPage after every page so the caller can save as it goes.
 */
export async function fetchOrdersUpdatedSince(
  since: Date | null,
  onPage: (orders: ProfitShopOrder[]) => Promise<void>,
  opts: { deadline?: number } = {}
): Promise<{ fetched: number; complete: boolean }> {
  const q = since ? `updated_at:>='${since.toISOString()}'` : null;
  let cursor: string | null = null;
  let fetched = 0;
  for (let page = 0; page < 2000; page++) {
    const data: { orders: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: OrderNode[] } } = await gql(ORDERS_QUERY, { cursor, q });
    const orders = data.orders.nodes.map(toOrder);
    if (orders.length) await onPage(orders);
    fetched += orders.length;
    if (!data.orders.pageInfo.hasNextPage) return { fetched, complete: true };
    cursor = data.orders.pageInfo.endCursor;
    // Out of time: stop cleanly. Pages are saved oldest-change-first, so the next run resumes from the watermark.
    if (opts.deadline && Date.now() > opts.deadline) return { fetched, complete: false };
  }
  return { fetched, complete: false };
}
