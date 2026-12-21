// Profit engine — pure: orders + ad spend + settings in, a P&L per day out.
// No database and no clock in here, so the same numbers can be checked in a script.

import type { ProfitOrderLine, ProfitOrderRefund, ProfitOrderDispute } from "@/db/schema";
import type { CostMarket, ProfitSettings } from "./config";
import { dayInZone, daysInMonthOf, eachDay } from "./dates";

export interface EngineOrder {
  id: string;
  name: string;
  createdAt: Date | string;
  cancelledAt: Date | string | null;
  fulfilled: boolean;
  isTest: boolean;
  isRenewal: boolean;
  countryCode: string | null;
  total: number;
  tax: number;
  fees: number | null;
  lines: ProfitOrderLine[];
  refunds: ProfitOrderRefund[];
  disputes: ProfitOrderDispute[];
}

export interface EngineAdRow {
  campaignId: string;
  campaignName: string;
  day: string;
  spend: number;
  purchases: number;
  purchaseValue: number;
}

export interface DayRow {
  day: string;
  /** today in the reporting zone — the day is still running */
  partial: boolean;
  orders: number;
  newOrders: number;
  renewals: number;
  units: number;
  revenue: number;
  newRevenue: number;
  renewalRevenue: number;
  refunds: number;
  chargebacks: number;
  cogs: number;
  fees: number;
  subscriptionFee: number;
  adSpend: number;
  fixed: number;
  profit: number;
  // cost of the new orders alone — what break-even ROAS is made of
  newCogs: number;
  newFees: number;
  newSubscriptionFee: number;
  metaPurchases: number;
  metaPurchaseValue: number;
}

export interface CampaignRow {
  id: string;
  name: string;
  spend: number;
  included: boolean;
}

export interface UnknownProduct {
  label: string;
  units: number;
  orders: number;
}

export interface ProfitReport {
  from: string;
  to: string;
  today: string;
  timezone: string;
  days: DayRow[];
  totals: DayRow;
  campaigns: CampaignRow[];
  quality: {
    unknownProducts: UnknownProduct[];
    estimatedFeeOrders: number;
    openDisputes: number;
    openDisputeAmount: number;
    lostDisputes: number;
    costsMissing: boolean;
    firstOrderDay: string | null;
  };
}

const OPEN_DISPUTE = new Set(["NEEDS_RESPONSE", "UNDER_REVIEW"]);
// CHARGE_REFUNDED is left out: that money already shows up as a refund.
const LOST_DISPUTE = new Set(["LOST", "ACCEPTED"]);

/** "2 Tubes" → 2, SKU "GW-JI-3" → 3, otherwise 1. */
export function packSize(line: Pick<ProfitOrderLine, "variant" | "sku">): number {
  const v = (line.variant ?? "").match(/(\d+)\s*(?:x\b|tubes?|bottles?|jars?|packs?|pcs|st\b)/i) ?? (line.variant ?? "").match(/^\s*(\d+)\b/);
  if (v) {
    const n = parseInt(v[1], 10);
    if (n >= 1 && n <= 24) return n;
  }
  const s = (line.sku ?? "").match(/-(\d{1,2})$/);
  if (s) {
    const n = parseInt(s[1], 10);
    if (n >= 1 && n <= 24) return n;
  }
  return 1;
}

/**
 * Cheapest way to ship n units when the supplier prices parcels of 1, 2 and 3.
 * 4 = two 2-parcels, 5 = 3 + 2, and so on.
 */
export function parcelCost(units: number, packs: [number, number, number]): number {
  if (units <= 0) return 0;
  const best: number[] = [0];
  for (let n = 1; n <= units; n++) {
    let c = Infinity;
    for (let k = 1; k <= 3 && k <= n; k++) c = Math.min(c, best[n - k] + packs[k - 1]);
    best.push(c);
  }
  return best[units];
}

function marketFor(country: string | null, settings: ProfitSettings): CostMarket {
  const c = (country ?? "").toUpperCase();
  return (
    settings.markets.find((m) => m.countries.includes(c)) ??
    settings.markets.find((m) => m.key === settings.fallbackMarket) ??
    settings.markets[0]
  );
}

type LineKind = { kind: "main" } | { kind: "other"; costPerUnit: number } | { kind: "unknown" };

function classify(line: ProfitOrderLine, settings: ProfitSettings): LineKind {
  const hay = `${line.sku ?? ""} ${line.title}`.toLowerCase();
  const other = settings.otherProducts.find((p) => hay.includes(p.match));
  if (other) return { kind: "other", costPerUnit: other.costPerUnit };
  if (settings.mainProductMatch.some((t) => hay.includes(t))) return { kind: "main" };
  return { kind: "unknown" };
}

export function campaignIncluded(name: string, settings: ProfitSettings): boolean {
  const n = name.toLowerCase();
  return settings.campaignTerms.some((t) => n.includes(t));
}

function emptyRow(day: string, partial = false): DayRow {
  return {
    day, partial,
    orders: 0, newOrders: 0, renewals: 0, units: 0,
    revenue: 0, newRevenue: 0, renewalRevenue: 0,
    refunds: 0, chargebacks: 0, cogs: 0, fees: 0, subscriptionFee: 0, adSpend: 0, fixed: 0, profit: 0,
    newCogs: 0, newFees: 0, newSubscriptionFee: 0,
    metaPurchases: 0, metaPurchaseValue: 0,
  };
}

const NUMERIC_KEYS = [
  "orders", "newOrders", "renewals", "units", "revenue", "newRevenue", "renewalRevenue", "refunds", "chargebacks",
  "cogs", "fees", "subscriptionFee", "adSpend", "fixed", "profit", "newCogs", "newFees", "newSubscriptionFee",
  "metaPurchases", "metaPurchaseValue",
] as const;

export interface LinesCost {
  units: number;
  /** goods + shipping for these lines as one parcel to that country */
  cogs: number;
  onPlan: boolean;
  /** lines no cost is known for */
  unknown: { label: string; units: number }[];
}

/** What it costs to send these lines to that country. Shared by the P&L and the forecast. */
export function costOfLines(lines: ProfitOrderLine[], countryCode: string | null, settings: ProfitSettings): LinesCost {
  const market = marketFor(countryCode, settings);
  let mainUnits = 0;
  let otherCost = 0;
  let units = 0;
  let onPlan = false;
  const unknown: { label: string; units: number }[] = [];
  for (const line of lines) {
    const n = packSize(line) * (line.quantity || 0);
    units += n;
    if (line.plan) onPlan = true;
    const kind = classify(line, settings);
    if (kind.kind === "main") mainUnits += n;
    else if (kind.kind === "other") otherCost += kind.costPerUnit * n;
    else unknown.push({ label: line.variant ? `${line.title} – ${line.variant}` : line.title, units: n });
  }
  return { units, cogs: parcelCost(mainUnits, market.packs) + otherCost, onPlan, unknown };
}

/** Add up day rows into one row (used for the fixed windows at the top of the page). */
export function sumRows(rows: DayRow[], label = "total"): DayRow {
  const total = emptyRow(label);
  for (const row of rows) for (const k of NUMERIC_KEYS) total[k] += row[k];
  return total;
}

export function buildReport(input: {
  orders: EngineOrder[];
  adRows: EngineAdRow[];
  settings: ProfitSettings;
  from: string;
  to: string;
  today: string;
}): ProfitReport {
  const { orders, adRows, settings, from, to, today } = input;
  const tz = settings.timezone;
  const rows = new Map<string, DayRow>();
  for (const day of eachDay(from, to)) rows.set(day, emptyRow(day, day === today));

  const unknown = new Map<string, UnknownProduct>();
  let estimatedFeeOrders = 0;
  let openDisputes = 0;
  let openDisputeAmount = 0;
  let lostDisputes = 0;
  let firstOrderDay: string | null = null;

  for (const o of orders) {
    if (o.isTest) continue;
    const day = dayInZone(o.createdAt, tz);
    if (firstOrderDay === null || day < firstOrderDay) firstOrderDay = day;

    // Refunds land on the day the money went back, whatever day the order was placed.
    for (const r of o.refunds ?? []) {
      const row = rows.get(dayInZone(r.at, tz));
      if (row) row.refunds += r.amount;
    }

    const row = rows.get(day);
    if (!row) continue;

    const revenue = o.total - o.tax;
    // An order cancelled before it shipped never left the warehouse.
    const shipped = !(o.cancelledAt && !o.fulfilled);

    const cost = costOfLines(o.lines ?? [], o.countryCode, settings);
    const { units, onPlan } = cost;
    for (const miss of cost.unknown) {
      const u = unknown.get(miss.label) ?? { label: miss.label, units: 0, orders: 0 };
      u.units += miss.units;
      u.orders += 1;
      unknown.set(miss.label, u);
    }
    const cogs = shipped ? cost.cogs : 0;

    let fees = o.fees;
    if (fees === null || fees === undefined) {
      fees = o.total > 0 ? o.total * (settings.feePct / 100) + settings.feeFixed : 0;
      if (o.total > 0) estimatedFeeOrders += 1;
    }
    const subscription = o.isRenewal || onPlan;
    const subscriptionFee = subscription ? revenue * (settings.subscriptionFeePct / 100) : 0;

    let chargebacks = 0;
    for (const d of o.disputes ?? []) {
      if (d.type !== "CHARGEBACK") continue;
      if (OPEN_DISPUTE.has(d.status)) {
        openDisputes += 1;
        openDisputeAmount += o.total;
      } else if (LOST_DISPUTE.has(d.status)) {
        lostDisputes += 1;
        chargebacks += o.total + settings.chargebackFee;
      }
    }

    row.orders += 1;
    row.units += shipped ? units : 0;
    row.revenue += revenue;
    row.cogs += cogs;
    row.fees += fees;
    row.subscriptionFee += subscriptionFee;
    row.chargebacks += chargebacks;
    if (o.isRenewal) {
      row.renewals += 1;
      row.renewalRevenue += revenue;
    } else {
      row.newOrders += 1;
      row.newRevenue += revenue;
      row.newCogs += cogs;
      row.newFees += fees;
      row.newSubscriptionFee += subscriptionFee;
    }
  }

  const campaigns = new Map<string, CampaignRow>();
  for (const a of adRows) {
    if (a.day < from || a.day > to) continue;
    const included = campaignIncluded(a.campaignName, settings);
    const c = campaigns.get(a.campaignId) ?? { id: a.campaignId, name: a.campaignName, spend: 0, included };
    c.spend += a.spend;
    c.name = a.campaignName;
    c.included = included;
    campaigns.set(a.campaignId, c);
    if (!included) continue;
    const row = rows.get(a.day);
    if (!row) continue;
    row.adSpend += a.spend;
    row.metaPurchases += a.purchases;
    row.metaPurchaseValue += a.purchaseValue;
  }

  const monthlyFixed = settings.fixedCosts.reduce((s, c) => s + (c.monthly || 0), 0);
  const totals = emptyRow("total");
  const days = [...rows.values()].sort((a, b) => (a.day < b.day ? 1 : -1));
  for (const row of days) {
    // Fixed costs run every day that has happened, sales or not; never on days still ahead.
    row.fixed = row.day <= today ? monthlyFixed / daysInMonthOf(row.day) : 0;
    row.profit = row.revenue - row.refunds - row.chargebacks - row.cogs - row.fees - row.subscriptionFee - row.adSpend - row.fixed;
    for (const k of NUMERIC_KEYS) totals[k] += row[k];
  }

  const costsMissing = settings.markets.every((m) => m.packs.every((p) => !p));

  return {
    from, to, today, timezone: tz,
    days,
    totals,
    campaigns: [...campaigns.values()].sort((a, b) => b.spend - a.spend),
    quality: {
      unknownProducts: [...unknown.values()].sort((a, b) => b.units - a.units),
      estimatedFeeOrders,
      openDisputes,
      openDisputeAmount,
      lostDisputes,
      costsMissing,
      firstOrderDay,
    },
  };
}
