// Profit forecast — pure: the subscription snapshot from Loop, recent day rows and settings in,
// an expected result per day out. No database and no clock in here.
//
// A day ahead is made of three things:
//   1. renewals on Loop's calendar for that day, each weighted by the chance it is actually paid
//   2. new orders, at the daily average of the basis window (30 days unless asked otherwise)
//   3. ad spend at the same daily average, plus fixed costs
// The chance in (1) is measured on this shop's own subscriptions, never assumed.

import type { ProfitOrderLine, ProfitSubsMeta } from "@/db/schema";
import type { ProfitSettings } from "./config";
import { addDays, dayInZone, daysInMonthOf } from "./dates";
import { costOfLines, type DayRow, type EngineOrder } from "./engine";

const DAY_MS = 86_400_000;
/** A renewal still unpaid this long after its date counts as not paid (Loop's retries rescue few). */
const GRACE_DAYS = 5;
/** Below this many observed cycles a rate is borrowed instead of measured. */
const MIN_OBSERVED = 30;
const HORIZON_DAYS = 28;

type Instant = Date | string | null | undefined;
const ms = (v: Instant): number | null => {
  if (v === null || v === undefined) return null;
  const n = typeof v === "string" ? Date.parse(v) : v.getTime();
  return Number.isFinite(n) ? n : null;
};

export interface ForecastSub {
  id: string;
  status: string;
  createdAt: Date | string;
  nextBillingAt: Date | string | null;
  cancelledAt: Date | string | null;
  pausedAt: Date | string | null;
  price: number;
  lines: ProfitOrderLine[];
  intervalDays: number;
  billingError: string | null;
  paidRenewals: number;
  lastPaidAt: Date | string | null;
  countryCode: string | null;
}

// ─── How often a scheduled renewal is paid ───────────────────────────────────

interface Cycle {
  /** false = the wait for the first renewal, true = any renewal after that */
  later: boolean;
  paid: boolean;
  /** share of the cycle after which the customer cancelled or paused; null = stayed to the renewal date */
  leftAt: number | null;
  /** share of the cycle we have seen so far (1 = all of it) */
  seen: number;
  /** renewal date + grace has passed, so the outcome is final */
  settled: boolean;
}

function cyclesOf(sub: ForecastSub, now: number): Cycle[] {
  const created = ms(sub.createdAt);
  if (created === null || created > now) return [];
  const len = Math.max(1, sub.intervalDays) * DAY_MS;
  const grace = GRACE_DAYS * DAY_MS;
  const n = Math.max(0, Math.floor(sub.paidRenewals || 0));
  const lastPaid = n > 0 ? ms(sub.lastPaidAt) ?? created + n * len : created;
  const out: Cycle[] = [];
  for (let m = 1; m <= n; m++) {
    const paidAt = m === n ? lastPaid : created + m * len;
    out.push({ later: m > 1, paid: true, leftAt: null, seen: 1, settled: paidAt + grace <= now });
  }
  // The cycle still open: paid for up to lastPaid, the next renewal not (yet) paid.
  const exits = [ms(sub.cancelledAt), ms(sub.pausedAt)].filter((x): x is number => x !== null && x >= lastPaid - DAY_MS && x <= now);
  const left = exits.length ? Math.max(0, (Math.min(...exits) - lastPaid) / len) : null;
  out.push({
    later: n > 0,
    paid: false,
    leftAt: left !== null && left < 1 ? left : null,
    seen: Math.min(1, Math.max(0, (now - lastPaid) / len)),
    settled: lastPaid + len + grace <= now,
  });
  return out;
}

/** Kaplan–Meier: share still subscribed after a given share of the cycle. Open cycles count for as long as they have run. */
function survival(cycles: Cycle[]): (at: number) => number {
  const points = cycles
    .map((c) => ({ t: c.leftAt ?? c.seen, left: c.leftAt !== null }))
    .sort((a, b) => a.t - b.t || Number(b.left) - Number(a.left));
  const steps: { t: number; s: number }[] = [];
  let s = 1;
  let atRisk = points.length;
  for (let i = 0; i < points.length; ) {
    const t = points[i].t;
    let left = 0;
    let gone = 0;
    while (i < points.length && points[i].t === t) {
      if (points[i].left) left += 1;
      gone += 1;
      i += 1;
    }
    if (left > 0 && atRisk > 0) {
      s *= 1 - left / atRisk;
      steps.push({ t, s });
    }
    atRisk -= gone;
  }
  return (at: number) => {
    let v = 1;
    for (const step of steps) {
      if (step.t > at) break;
      v = step.s;
    }
    return v;
  };
}

export interface RenewalRates {
  /** cycles the numbers are measured on */
  cycles: number;
  /** share of new cycles that are still subscribed on the renewal date */
  stay: number;
  /** share of those still subscribed on the date whose payment goes through */
  pay: number;
  /** finished cycles behind `pay` */
  payObserved: number;
  /** true when there were too few finished cycles and the first-renewal rate is used instead */
  borrowed: boolean;
}

export interface RenewalModel {
  /** chance that this active subscription pays its next renewal */
  chance(sub: ForecastSub): number;
  first: RenewalRates;
  later: RenewalRates;
}

export function buildRenewalModel(subs: ForecastSub[], now: Date, opts: { linkedFrom?: Instant; fallbackPay?: number | null } = {}): RenewalModel {
  const t = now.getTime();
  const linkedFrom = ms(opts.linkedFrom);
  const first: Cycle[] = [];
  const later: Cycle[] = [];
  for (const sub of subs) {
    // Older than the order history: its paid renewals are an estimate, so it is forecast but not measured on.
    const created = ms(sub.createdAt);
    if (created === null || (linkedFrom !== null && created < linkedFrom + DAY_MS)) continue;
    for (const c of cyclesOf(sub, t)) (c.later ? later : first).push(c);
  }
  const payOf = (cycles: Cycle[]) => {
    const atDate = cycles.filter((c) => c.settled && c.leftAt === null);
    return { n: atDate.length, rate: atDate.length ? atDate.filter((c) => c.paid).length / atDate.length : null };
  };
  const fallback = opts.fallbackPay && opts.fallbackPay > 0 && opts.fallbackPay <= 1 ? opts.fallbackPay : 0.7;
  const pFirst = payOf(first);
  const pLater = payOf(later);
  const firstPay = pFirst.n >= MIN_OBSERVED && pFirst.rate !== null ? pFirst.rate : fallback;
  const laterBorrowed = !(pLater.n >= MIN_OBSERVED && pLater.rate !== null);
  const laterPay = laterBorrowed ? firstPay : (pLater.rate as number);
  const sFirst = survival(first);
  // Too few later cycles to draw their own curve: assume they leave like first-cycle customers do.
  const sLater = later.length >= MIN_OBSERVED ? survival(later) : sFirst;

  const chance = (sub: ForecastSub): number => {
    const created = ms(sub.createdAt);
    if (created === null) return 0;
    const len = Math.max(1, sub.intervalDays) * DAY_MS;
    const n = Math.max(0, Math.floor(sub.paidRenewals || 0));
    const start = n > 0 ? ms(sub.lastPaidAt) ?? created : created;
    const at = Math.min(1, Math.max(0, (t - start) / len));
    const s = n > 0 ? sLater : sFirst;
    const here = s(at);
    const stay = here > 0 ? Math.min(1, s(1) / here) : 0;
    return stay * (n > 0 ? laterPay : firstPay);
  };

  return {
    chance,
    first: { cycles: first.length, stay: sFirst(1), pay: firstPay, payObserved: pFirst.n, borrowed: !(pFirst.n >= MIN_OBSERVED) },
    later: { cycles: later.length, stay: sLater(1), pay: laterPay, payObserved: pLater.n, borrowed: laterBorrowed },
  };
}

// ─── The forecast ────────────────────────────────────────────────────────────

export interface ForecastDay {
  day: string;
  isToday: boolean;
  /** renewals still on Loop's calendar for the day, and what they would bill */
  scheduled: number;
  scheduledValue: number;
  /** of those, what is expected to be paid */
  renewals: number;
  renewalRevenue: number;
  /** what the renewals leave after their own goods, shipping and fees */
  renewalContribution: number;
  newOrders: number;
  newRevenue: number;
  revenue: number;
  cogs: number;
  fees: number;
  refunds: number;
  adSpend: number;
  fixed: number;
  profit: number;
  /** today only: the result so far */
  actualProfit: number | null;
}

export interface ForecastSum {
  days: number;
  profit: number;
  revenue: number;
  renewalRevenue: number;
  newRevenue: number;
  adSpend: number;
  renewals: number;
  scheduled: number;
  scheduledValue: number;
  renewalContribution: number;
  fixed: number;
}

export interface Forecast {
  /** false until a Loop snapshot has been loaded */
  hasSubscriptions: boolean;
  today: string;
  basisDays: number;
  basisFrom: string;
  basisTo: string;
  /** today first, then every day ahead */
  days: ForecastDay[];
  next7: ForecastSum;
  next28: ForecastSum;
  month: {
    /** first day of the month, YYYY-MM-01 */
    start: string;
    /** result of the days that are over */
    actual: number;
    /** today + the days left */
    ahead: number;
    expected: number;
    daysLeft: number;
  };
  /** the daily averages the forecast repeats */
  baseline: { newOrders: number; newRevenue: number; newContribution: number; adSpend: number; refunds: number; roas: number | null };
  subs: {
    syncedAt: string | null;
    /** age of the snapshot in hours; cancellations and moved dates after it are not in here */
    ageHours: number | null;
    active: number;
    paused: number;
    /** active but stuck in payment recovery; left out of the forecast */
    failing: number;
    failingValue: number;
    mrr: number;
    loopMrr: number | null;
    /** subscriptions started or renewed after the snapshot, added from the shop's orders */
    sinceSync: number;
    first: RenewalRates;
    later: RenewalRates;
  };
}

const emptySum = (): ForecastSum => ({ days: 0, profit: 0, revenue: 0, renewalRevenue: 0, newRevenue: 0, adSpend: 0, renewals: 0, scheduled: 0, scheduledValue: 0, renewalContribution: 0, fixed: 0 });

function addToSum(sum: ForecastSum, d: ForecastDay): void {
  sum.days += 1;
  sum.profit += d.profit;
  sum.revenue += d.revenue;
  sum.renewalRevenue += d.renewalRevenue;
  sum.newRevenue += d.newRevenue;
  sum.adSpend += d.adSpend;
  sum.renewals += d.renewals;
  sum.scheduled += d.scheduled;
  sum.scheduledValue += d.scheduledValue;
  sum.renewalContribution += d.renewalContribution;
  sum.fixed += d.fixed;
}

/** Share of the current day (in tz) that is already over, 0..1. */
function dayElapsed(now: Date, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const num = (type: string) => parseInt(parts.find((p) => p.type === type)?.value ?? "0", 10) || 0;
  return Math.min(1, Math.max(0, (num("hour") * 60 + num("minute")) / 1440));
}

/** "Delivered every 28 days" style plan names are not stored; 28 days is the plan the shop sells. */
const DEFAULT_INTERVAL_DAYS = 28;

export function buildForecast(input: {
  subs: ForecastSub[];
  subsSyncedAt: Date | null;
  meta: ProfitSubsMeta | null;
  /** orders from the start of the basis window until now */
  orders: EngineOrder[];
  /** day rows (from the P&L engine) covering the basis window, this month and today */
  rows: DayRow[];
  settings: ProfitSettings;
  now: Date;
  basisDays: number;
}): Forecast {
  const { settings, now, meta } = input;
  const tz = settings.timezone;
  const today = dayInZone(now, tz);
  const basisDays = Math.min(Math.max(Math.round(input.basisDays), 1), 90);
  const basisFrom = addDays(today, -basisDays);
  const basisTo = addDays(today, -1);
  const rowOf = new Map(input.rows.map((r) => [r.day, r]));

  // 1. Daily averages of the basis window (full days only).
  const sum = { newOrders: 0, newRevenue: 0, newCogs: 0, newFees: 0, newSubFee: 0, refunds: 0, adSpend: 0, renewalRevenue: 0, renewalFees: 0 };
  for (let d = basisFrom; d <= basisTo; d = addDays(d, 1)) {
    const r = rowOf.get(d);
    if (!r) continue;
    sum.newOrders += r.newOrders;
    sum.newRevenue += r.newRevenue;
    sum.newCogs += r.newCogs;
    sum.newFees += r.newFees;
    sum.newSubFee += r.newSubscriptionFee;
    sum.refunds += r.refunds + r.chargebacks;
    sum.adSpend += r.adSpend;
    sum.renewalRevenue += r.renewalRevenue;
    sum.renewalFees += r.fees - r.newFees;
  }
  const avg = {
    newOrders: sum.newOrders / basisDays,
    newRevenue: sum.newRevenue / basisDays,
    newCogs: sum.newCogs / basisDays,
    newFees: (sum.newFees + sum.newSubFee) / basisDays,
    refunds: sum.refunds / basisDays,
    adSpend: sum.adSpend / basisDays,
  };
  // What the payment provider really took on renewals lately; the settings' rate until there is history.
  const feeRate = sum.renewalRevenue > 0 && sum.renewalFees > 0 ? sum.renewalFees / sum.renewalRevenue : settings.feePct / 100;
  const feeFixed = sum.renewalRevenue > 0 && sum.renewalFees > 0 ? 0 : settings.feeFixed;
  const subscriptionPct = settings.subscriptionFeePct / 100;

  // 2. Subscriptions: Loop's snapshot, plus what the shop's orders say has happened since.
  const subs = [...input.subs];
  const syncedAt = input.subsSyncedAt?.getTime() ?? null;
  let sinceSync = 0;
  let planOrders = 0;
  if (syncedAt !== null) {
    for (const o of input.orders) {
      if (o.isTest || o.cancelledAt) continue;
      const at = ms(o.createdAt);
      if (at === null) continue;
      const onPlan = o.isRenewal || (o.lines ?? []).some((l) => l.plan);
      if (!onPlan) continue;
      if (!o.isRenewal && dayInZone(o.createdAt, tz) >= basisFrom && dayInZone(o.createdAt, tz) <= basisTo) planOrders += 1;
      if (at <= syncedAt) continue;
      // A paid order after the snapshot starts a fresh cycle: its next renewal is one interval ahead.
      sinceSync += 1;
      subs.push({
        id: `order:${o.id}`,
        status: "active",
        createdAt: o.createdAt,
        nextBillingAt: new Date(at + DEFAULT_INTERVAL_DAYS * DAY_MS),
        cancelledAt: null,
        pausedAt: null,
        price: o.total - o.tax,
        lines: o.lines ?? [],
        intervalDays: DEFAULT_INTERVAL_DAYS,
        billingError: null,
        paidRenewals: o.isRenewal ? 1 : 0,
        lastPaidAt: o.createdAt,
        countryCode: o.countryCode,
      });
    }
  }
  const model = buildRenewalModel(input.subs, now, { linkedFrom: meta?.ordersLinkedFrom ?? null, fallbackPay: meta?.realizationPct ? meta.realizationPct / 100 : null });

  const active = input.subs.filter((s) => s.status === "active");
  const failing = active.filter((s) => s.billingError);
  const byDay = new Map<string, { scheduled: number; value: number; renewals: number; revenue: number; cogs: number; fees: number }>();
  for (const s of subs) {
    if (s.status !== "active" || s.billingError) continue;
    const due = ms(s.nextBillingAt);
    // Already past its time: Loop has tried it, so it shows up as an order or as a payment error.
    if (due === null || due <= now.getTime()) continue;
    const day = dayInZone(new Date(due), tz);
    const p = model.chance(s);
    const slot = byDay.get(day) ?? { scheduled: 0, value: 0, renewals: 0, revenue: 0, cogs: 0, fees: 0 };
    slot.scheduled += 1;
    slot.value += s.price;
    slot.renewals += p;
    slot.revenue += p * s.price;
    slot.cogs += p * costOfLines(s.lines, s.countryCode, settings).cogs;
    slot.fees += p * (s.price * (feeRate + subscriptionPct) + feeFixed);
    byDay.set(day, slot);
  }

  // 3. Day by day. The list runs at least four weeks and always to the end of the month.
  const monthStart = `${today.slice(0, 8)}01`;
  const monthEnd = `${today.slice(0, 8)}${String(daysInMonthOf(today)).padStart(2, "0")}`;
  const lastDay = addDays(today, HORIZON_DAYS) > monthEnd ? addDays(today, HORIZON_DAYS) : monthEnd;
  const monthlyFixed = settings.fixedCosts.reduce((s, c) => s + (c.monthly || 0), 0);
  const elapsed = dayElapsed(now, tz);
  const todayRow = rowOf.get(today) ?? null;
  // Orders placed on a forecast day renew one interval later; only reached when the list runs past four weeks.
  const perNewOrder = avg.newOrders > 0 ? { revenue: avg.newRevenue / avg.newOrders, cogs: avg.newCogs / avg.newOrders } : null;
  const firstFromStart = model.first.stay * model.first.pay;
  const planPerDay = planOrders / basisDays;

  const days: ForecastDay[] = [];
  for (let day = today, k = 0; day <= lastDay; day = addDays(day, 1), k += 1) {
    const isToday = k === 0;
    const left = isToday ? 1 - elapsed : 1;
    const slot = byDay.get(day) ?? { scheduled: 0, value: 0, renewals: 0, revenue: 0, cogs: 0, fees: 0 };
    let renewals = slot.renewals;
    let renewalRevenue = slot.revenue;
    let cogs = slot.cogs;
    let fees = slot.fees;
    if (k > DEFAULT_INTERVAL_DAYS && perNewOrder) {
      const n = planPerDay * firstFromStart;
      renewals += n;
      renewalRevenue += n * perNewOrder.revenue;
      cogs += n * perNewOrder.cogs;
      fees += n * (perNewOrder.revenue * (feeRate + subscriptionPct) + feeFixed);
    }
    // Up to here cogs and fees hold the renewals alone.
    let renewalCosts = cogs + fees;
    let newOrders = avg.newOrders * left;
    let newRevenue = avg.newRevenue * left;
    cogs += avg.newCogs * left;
    fees += avg.newFees * left;
    let refunds = avg.refunds * left;
    let adSpend = avg.adSpend * left;
    if (isToday && todayRow) {
      // What has already happened today stays as it is; only the rest of the day is forecast.
      renewals += todayRow.renewals;
      renewalRevenue += todayRow.renewalRevenue;
      newOrders += todayRow.newOrders;
      newRevenue += todayRow.newRevenue;
      cogs += todayRow.cogs;
      fees += todayRow.fees + todayRow.subscriptionFee;
      renewalCosts += (todayRow.cogs - todayRow.newCogs) + (todayRow.fees - todayRow.newFees) + (todayRow.subscriptionFee - todayRow.newSubscriptionFee);
      refunds += todayRow.refunds + todayRow.chargebacks;
      adSpend += todayRow.adSpend;
    }
    const fixed = monthlyFixed / daysInMonthOf(day);
    const revenue = renewalRevenue + newRevenue;
    days.push({
      day, isToday,
      scheduled: slot.scheduled, scheduledValue: slot.value,
      renewals, renewalRevenue, renewalContribution: renewalRevenue - renewalCosts, newOrders, newRevenue,
      revenue, cogs, fees, refunds, adSpend, fixed,
      profit: revenue - cogs - fees - refunds - adSpend - fixed,
      actualProfit: isToday && todayRow ? todayRow.profit : null,
    });
  }

  const next7 = emptySum();
  const next28 = emptySum();
  days.forEach((d, k) => {
    if (k >= 1 && k <= 7) addToSum(next7, d);
    if (k >= 1 && k <= HORIZON_DAYS) addToSum(next28, d);
  });
  let monthActual = 0;
  for (let d = monthStart; d < today; d = addDays(d, 1)) monthActual += rowOf.get(d)?.profit ?? 0;
  const monthAhead = days.filter((d) => d.day <= monthEnd).reduce((s, d) => s + d.profit, 0);

  const contribution = avg.newRevenue - avg.newCogs - avg.newFees;
  return {
    hasSubscriptions: input.subs.length > 0,
    today, basisDays, basisFrom, basisTo,
    days, next7, next28,
    month: {
      start: monthStart,
      actual: monthActual,
      ahead: monthAhead,
      expected: monthActual + monthAhead,
      daysLeft: days.filter((d) => d.day <= monthEnd && !d.isToday).length,
    },
    baseline: {
      newOrders: avg.newOrders,
      newRevenue: avg.newRevenue,
      newContribution: contribution,
      adSpend: avg.adSpend,
      refunds: avg.refunds,
      roas: avg.adSpend > 0 ? avg.newRevenue / avg.adSpend : null,
    },
    subs: {
      syncedAt: input.subsSyncedAt ? input.subsSyncedAt.toISOString() : null,
      ageHours: input.subsSyncedAt ? Math.max(0, (now.getTime() - input.subsSyncedAt.getTime()) / 3_600_000) : null,
      active: active.length,
      paused: input.subs.filter((s) => s.status === "paused").length,
      failing: failing.length,
      failingValue: failing.reduce((s, x) => s + x.price, 0),
      mrr: active.reduce((s, x) => s + (x.price * 30) / Math.max(1, x.intervalDays), 0),
      loopMrr: meta?.loopMrr ?? null,
      sinceSync,
      first: model.first,
      later: model.later,
    },
  };
}
