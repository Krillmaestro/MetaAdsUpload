"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, ArrowDown, ArrowUp, Calculator, CircleDollarSign, Plus, RefreshCw, Settings2, Trash2, TrendingUp } from "lucide-react";
import { toast } from "sonner";
import { Bar, CartesianGrid, Cell, ComposedChart, Line, ReferenceDot, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { ProfitSettings } from "@/lib/profit/config";
import { sumRows, type DayRow, type ProfitReport } from "@/lib/profit/engine";
import type { Forecast } from "@/lib/profit/forecast";
import type { ProfitOverview } from "@/lib/profit/sync";
import { INK, PALETTE_SLOTS } from "@/lib/work-palette";

// Chart colours come from the app's validated palette: plus = turquoise, minus = red, running total = blue.
const PLUS = PALETTE_SLOTS[2].hex;
const MINUS = PALETTE_SLOTS[7].hex;
const TOTAL = PALETTE_SLOTS[0].hex;
type Basis = 7 | 14 | 30;

type Payload = {
  report: ProfitReport;
  overview: ProfitOverview;
  forecast: Forecast;
  settings: ProfitSettings;
  sync: { ordersSyncedAt: string | null; adsSyncedAt: string | null; lastError: string | null; shopifyConfigured: boolean; stale: boolean };
};

/** "month" = the running month, "YYYY-MM" = an earlier one, "all" = since the first order, "custom" = the date fields. */
type Period = string;

// ─── Formatting ──────────────────────────────────────────────────────────────

const nf = (n: number, d = 0) => n.toLocaleString("sv-SE", { minimumFractionDigits: d, maximumFractionDigits: d });
/** $1 234 / −$263 — dollars, Swedish digit grouping. */
const usd = (n: number, d = 0) => `${n < -0.0049 ? "−" : ""}$${nf(Math.abs(n), d)}`;
/** A result with its sign spelled out: +$152 / −$546. */
const plus = (n: number, d = 0) => `${n > 0.0049 ? "+" : ""}${usd(n, d)}`;
const pct = (n: number | null, d = 0) => (n === null || !Number.isFinite(n) ? "–" : `${nf(n * 100, d)} %`);
const ratio = (n: number | null) => (n === null || !Number.isFinite(n) ? "–" : nf(n, 2));
const dayLabel = (day: string) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString("sv-SE", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
const timeSv = (s: string | null) =>
  s ? new Date(s).toLocaleString("sv-SE", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "aldrig";

const addDays = (day: string, n: number) => {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};

const monthEndOf = (day: string) => {
  const [y, m] = day.split("-").map(Number);
  return `${day.slice(0, 8)}${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`;
};
const monthName = (day: string) => new Date(`${day.slice(0, 7)}-15T12:00:00Z`).toLocaleDateString("sv-SE", { month: "long", timeZone: "UTC" });
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Calendar range for a period. A month that is still running ends today. */
function rangeFor(period: Period, today: string, first: string | null): { from: string; to: string } {
  if (period === "all") return { from: first ?? addDays(today, -60), to: today };
  const ym = /^\d{4}-\d{2}$/.test(period) ? period : today.slice(0, 7);
  const end = monthEndOf(`${ym}-01`);
  return { from: `${ym}-01`, to: end > today ? today : end };
}

// ─── Derived numbers ─────────────────────────────────────────────────────────

function derive(t: DayRow) {
  const beforeAds = t.revenue - t.refunds - t.chargebacks - t.cogs - t.fees - t.subscriptionFee;
  const newMargin = t.newRevenue - t.newCogs - t.newFees - t.newSubscriptionFee;
  return {
    beforeAds,
    margin: t.revenue > 0 ? t.profit / t.revenue : null,
    roasNew: t.adSpend > 0 ? t.newRevenue / t.adSpend : null,
    mer: t.adSpend > 0 ? t.revenue / t.adSpend : null,
    cpa: t.newOrders > 0 && t.adSpend > 0 ? t.adSpend / t.newOrders : null,
    aovNew: t.newOrders > 0 ? t.newRevenue / t.newOrders : null,
    costPerNewOrder: t.newOrders > 0 ? (t.newCogs + t.newFees + t.newSubscriptionFee) / t.newOrders : null,
    beRoas: newMargin > 0 ? t.newRevenue / newMargin : null,
    renewalContribution: t.renewalRevenue - (t.cogs - t.newCogs) - (t.fees - t.newFees) - (t.subscriptionFee - t.newSubscriptionFee),
  };
}

const profitColor = (n: number) => (n > 0.005 ? "text-emerald-400" : n < -0.005 ? "text-red-400" : "text-slate-300");
function roasColor(roas: number | null, be: number | null) {
  if (roas === null || be === null) return "text-slate-300";
  if (roas >= be) return "text-emerald-400";
  if (roas >= be * 0.85) return "text-amber-400";
  return "text-red-400";
}

// ─── Small pieces ────────────────────────────────────────────────────────────

/** One headline number with a single line of context under it. */
function Tile({ label, hint, value, sub }: { label: string; hint?: string; value: number; sub: ReactNode }) {
  return (
    <div className="rounded-xl border border-white/5 bg-[#111827] p-4">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[11px] uppercase tracking-wider text-slate-400">{label}</span>
        {hint && <span className="text-[10px] text-slate-600 whitespace-nowrap">{hint}</span>}
      </div>
      <div className={`mt-1.5 text-3xl font-semibold ${profitColor(value)}`}>{plus(value)}</div>
      <div className="mt-1.5 text-xs text-slate-400 leading-relaxed">{sub}</div>
    </div>
  );
}

const inputCls = "w-full px-2 py-1.5 rounded bg-[#0a0e1a] border border-white/10 text-sm text-white tabular-nums focus:border-cyan-500/40 focus:outline-none";
const th = "text-right text-[10px] text-slate-500 uppercase tracking-wider px-3 py-2 whitespace-nowrap";
const td = "px-3 py-2 text-right tabular-nums text-sm whitespace-nowrap";
const thL = "text-left text-[10px] text-slate-500 uppercase tracking-wider px-3 py-2 whitespace-nowrap";
const tdL = "px-3 py-2 text-left tabular-nums text-sm whitespace-nowrap";

function NumField({ label, value, onChange, prefix, suffix, hint }: { label: string; value: string; onChange: (v: string) => void; prefix?: string; suffix?: string; hint?: string }) {
  return (
    <label className="block">
      <span className="text-[11px] text-slate-500">{label}</span>
      <div className="mt-1 flex items-center gap-1.5">
        {prefix && <span className="text-sm text-slate-500">{prefix}</span>}
        <input inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value)} className={inputCls} />
        {suffix && <span className="text-sm text-slate-500 whitespace-nowrap">{suffix}</span>}
      </div>
      {hint && <span className="mt-1 block text-[10px] text-slate-600">{hint}</span>}
    </label>
  );
}

const toNum = (s: string) => {
  const n = Number(String(s).replace(/\s/g, "").replace(",", "."));
  return Number.isFinite(n) ? n : 0;
};
const numStr = (n: number | null, d = 2) => (n === null || !Number.isFinite(n) ? "" : String(Math.round(n * 10 ** d) / 10 ** d).replace(".", ","));

// ─── The period in one picture ───────────────────────────────────────────────

/** One day on the chart and in the day list: real up to today, expected after it. */
type SeriesRow = {
  day: string;
  kind: "actual" | "today" | "expected";
  /** the day's result: real for days that are over or running, expected for the days ahead */
  bar: number;
  /** today only: where the day is expected to end */
  dayExpected: number | null;
  /** running total of real results */
  cumActual: number | null;
  /** running total with the expected days added; starts at the last finished day */
  cumExpected: number | null;
};

function ChartTip({ row }: { row: SeriesRow | undefined }) {
  if (!row) return null;
  const cum = row.kind === "expected" ? row.cumExpected : row.cumActual;
  const line = (label: string, value: string) => (
    <div className="flex justify-between gap-6"><span className="text-slate-400">{label}</span><span className="tabular-nums text-white">{value}</span></div>
  );
  return (
    <div className="rounded-xl border border-white/10 bg-[#0f1629] px-3 py-2 text-xs shadow-lg space-y-1">
      <div className="text-slate-200 font-medium">{dayLabel(row.day)}{row.kind === "expected" ? " · väntat" : row.kind === "today" ? " · pågår" : ""}</div>
      {line(row.kind === "expected" ? "Väntad vinst" : row.kind === "today" ? "Vinst hittills" : "Vinst", plus(row.bar))}
      {row.dayExpected !== null && line("Dagen väntas sluta på", plus(row.dayExpected))}
      {cum !== null && line(row.kind === "expected" ? "Sammanlagt, väntat" : "Sammanlagt", plus(cum))}
    </div>
  );
}

/**
 * Two plots on one time axis instead of two scales in one plot: the running total on top,
 * the single days below. Real results are solid; expected ones are dashed and pale.
 */
function PeriodChart({ series, sameMonth }: { series: SeriesRow[]; sameMonth: boolean }) {
  const hasExpected = series.some((r) => r.kind === "expected");
  const lastActual = [...series].reverse().find((r) => r.cumActual !== null) ?? null;
  const end = series[series.length - 1] ?? null;
  const endExpected = end && end.kind === "expected" && end.cumExpected !== null ? end : null;
  // The expected line leaves today's point upwards or downwards; the label goes on the other side.
  const rising = !!(endExpected && lastActual && (endExpected.cumExpected as number) >= (lastActual.cumActual as number));
  const tick = (v: string) => (sameMonth ? String(Number(v.slice(8))) : `${Number(v.slice(8))}/${Number(v.slice(5, 7))}`);
  const axis = { fill: INK.muted, fontSize: 10 };
  const margin = { top: 22, right: 72, left: 0, bottom: 0 };

  return (
    <div>
      <div className="flex items-center justify-between gap-3 flex-wrap mb-1">
        <span className="text-[11px] uppercase tracking-wider text-slate-500">Sammanlagt sedan {dayLabel(series[0].day)}</span>
        <span className="text-[11px] text-slate-500 flex items-center gap-3">
          <span className="flex items-center gap-1.5"><span className="inline-block h-0.5 w-4" style={{ background: TOTAL }} /> verkligt</span>
          {hasExpected && <span className="flex items-center gap-1.5"><span className="inline-block w-4 border-t-2 border-dashed" style={{ borderColor: TOTAL }} /> väntat</span>}
        </span>
      </div>
      <ResponsiveContainer width="100%" height={190}>
        <ComposedChart data={series} syncId="profit-period" margin={margin}>
          <CartesianGrid stroke={INK.grid} vertical={false} />
          <XAxis dataKey="day" hide />
          <YAxis tick={axis} tickFormatter={(v) => usd(Number(v))} width={60} />
          <Tooltip content={({ active, payload }) => (active ? <ChartTip row={payload?.[0]?.payload as SeriesRow | undefined} /> : null)} cursor={{ stroke: INK.axis }} />
          <ReferenceLine y={0} stroke={INK.axis} />
          <Line type="linear" dataKey="cumActual" stroke={TOTAL} strokeWidth={2} dot={false} isAnimationActive={false} />
          {hasExpected && <Line type="linear" dataKey="cumExpected" stroke={TOTAL} strokeWidth={2} strokeDasharray="6 4" dot={false} isAnimationActive={false} />}
          {lastActual && (
            <ReferenceDot x={lastActual.day} y={lastActual.cumActual as number} r={4} fill={TOTAL} stroke="#111827" strokeWidth={2}
              label={{ value: `${hasExpected ? "idag " : ""}${plus(lastActual.cumActual as number)}`, position: hasExpected ? (rising ? "bottom" : "top") : "right", fill: INK.primary, fontSize: 11 }} />
          )}
          {endExpected && (
            <ReferenceDot x={endExpected.day} y={endExpected.cumExpected as number} r={4} fill="#111827" stroke={TOTAL} strokeWidth={2}
              label={{ value: plus(endExpected.cumExpected as number), position: "right", fill: INK.primary, fontSize: 11 }} />
          )}
        </ComposedChart>
      </ResponsiveContainer>

      <div className="flex items-center justify-between gap-3 flex-wrap mt-3 mb-1">
        <span className="text-[11px] uppercase tracking-wider text-slate-500">Per dag</span>
        <span className="text-[11px] text-slate-500 flex items-center gap-3">
          <span className="flex items-center gap-1.5"><span className="inline-block h-2 w-2 rounded-sm" style={{ background: PLUS }} /> plus</span>
          <span className="flex items-center gap-1.5"><span className="inline-block h-2 w-2 rounded-sm" style={{ background: MINUS }} /> minus</span>
          {hasExpected && <span className="flex items-center gap-1.5"><span className="inline-block h-2 w-2 rounded-sm opacity-40" style={{ background: PLUS }} /> ljus = väntat</span>}
        </span>
      </div>
      <ResponsiveContainer width="100%" height={140}>
        <ComposedChart data={series} syncId="profit-period" margin={{ ...margin, top: 5 }}>
          <CartesianGrid stroke={INK.grid} vertical={false} />
          <XAxis dataKey="day" tick={axis} tickFormatter={tick} minTickGap={12} />
          <YAxis tick={axis} tickFormatter={(v) => usd(Number(v))} width={60} />
          <Tooltip content={() => null} cursor={{ fill: "rgba(255,255,255,0.04)" }} />
          <ReferenceLine y={0} stroke={INK.axis} />
          <Bar dataKey="bar" radius={[3, 3, 0, 0]} maxBarSize={22} isAnimationActive={false}>
            {series.map((x) => <Cell key={x.day} fill={x.bar >= 0 ? PLUS : MINUS} fillOpacity={x.kind === "expected" ? 0.35 : 1} />)}
          </Bar>
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

// ─── Why the result is what it is ────────────────────────────────────────────

/** The result per day split into its three parts, for one stretch of days. */
type WhyCol = {
  key: string;
  label: string;
  hint: string;
  expected: boolean;
  /** new orders: revenue minus goods, shipping, fees, refunds and the ads that bought them */
  newAfterAds: number;
  /** renewals: revenue minus goods, shipping and fees */
  renewals: number;
  fixed: number;
  profit: number;
  roas: number | null;
  /** the ROAS on new orders at which the stretch lands on zero, with these renewals */
  roasNeeded: number | null;
  /** new orders and paid renewals per day */
  newCount: number;
  renewalCount: number;
};

const roasForZero = (adSpend: number, fixed: number, renewals: number, be: number | null) =>
  be !== null && adSpend > 0 ? Math.max(0, ((adSpend + fixed - renewals) / adSpend) * be) : null;

function whyOfRows(t: DayRow, days: number, key: string, label: string, hint: string): WhyCol | null {
  if (days <= 0) return null;
  const d = derive(t);
  return {
    key, label, hint, expected: false,
    newAfterAds: (t.profit + t.fixed - d.renewalContribution) / days,
    renewals: d.renewalContribution / days,
    fixed: t.fixed / days,
    profit: t.profit / days,
    roas: d.roasNew,
    roasNeeded: roasForZero(t.adSpend, t.fixed, d.renewalContribution, d.beRoas),
    newCount: t.newOrders / days,
    renewalCount: t.renewals / days,
  };
}

function whyOfForecast(f: Forecast): WhyCol | null {
  const s = f.next28;
  if (s.days <= 0) return null;
  const be = f.baseline.newContribution > 0 ? f.baseline.newRevenue / f.baseline.newContribution : null;
  return {
    key: "ahead", label: "Väntat framåt", hint: `kommande ${nf(s.days)} dagar`, expected: true,
    newAfterAds: (s.profit + s.fixed - s.renewalContribution) / s.days,
    renewals: s.renewalContribution / s.days,
    fixed: s.fixed / s.days,
    profit: s.profit / s.days,
    roas: f.baseline.roas,
    roasNeeded: roasForZero(s.adSpend, s.fixed, s.renewalContribution, be),
    newCount: f.baseline.newOrders,
    renewalCount: s.renewals / s.days,
  };
}

function WhyCard({ cols, phrase, beRoas, basis, onBasis, dimmed }: { cols: WhyCol[]; phrase: string; beRoas: number | null; basis: Basis; onBasis: (b: Basis) => void; dimmed: boolean }) {
  const now = cols.find((c) => c.key === "period") ?? cols.find((c) => !c.expected) ?? null;
  const ahead = cols.find((c) => c.expected) ?? null;
  const cell = "px-4 py-2.5 text-right tabular-nums text-sm whitespace-nowrap";
  const line = (label: string, hint: string, pick: (c: WhyCol) => number, strong = false, count?: (c: WhyCol) => string) => (
    <tr className={`border-b border-white/5 ${strong ? "bg-white/[0.02]" : ""}`}>
      <td className="px-4 py-2.5 text-left">
        <div className={`text-sm ${strong ? "text-white font-semibold" : "text-slate-200"}`}>{label}</div>
        {hint && <div className="text-[11px] text-slate-500">{hint}</div>}
      </td>
      {cols.map((c) => (
        <td key={c.key} className={`${cell} ${strong ? "font-semibold text-base" : ""}`}>
          <div className={profitColor(pick(c))}>{plus(pick(c))}</div>
          {count && <div className="text-[11px] text-slate-500 font-normal">{count(c)}</div>}
        </td>
      ))}
    </tr>
  );

  return (
    <div className={`rounded-xl border border-white/5 bg-[#111827] overflow-hidden ${dimmed ? "opacity-60" : ""}`}>
      <div className="p-4 border-b border-white/5">
        <h3 className="text-sm font-semibold text-white">Varför blir det så? Räknat per dag</h3>
        <p className="mt-2 text-sm text-slate-300 leading-relaxed max-w-4xl">
          {now && (
            <>
              {cap(phrase)} {now.newAfterAds < 0 ? "kostar" : "ger"} nya ordrar <span className="text-white font-medium">{usd(Math.abs(now.newAfterAds))} per dag</span> efter annonser,
              och förnyelserna ger <span className="text-white font-medium">{usd(now.renewals)} per dag</span>. Med fasta kostnader blir det <span className={`font-medium ${profitColor(now.profit)}`}>{plus(now.profit)} per dag</span>.{" "}
            </>
          )}
          {ahead && (
            <>
              Framåt väntas {nf(ahead.renewalCount, 1)} förnyelser per dag{now ? ` mot ${nf(now.renewalCount, 1)} nu` : ""}, och de ger <span className="text-white font-medium">{usd(ahead.renewals)} per dag</span>. Med samma annonser som nu blir det <span className={`font-medium ${profitColor(ahead.profit)}`}>{plus(ahead.profit)} per dag</span>.
            </>
          )}
        </p>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full">
          <thead>
            <tr className="border-b border-white/5">
              <th className="px-4 py-2 text-left text-[10px] text-slate-500 uppercase tracking-wider">Per dag</th>
              {cols.map((c) => (
                <th key={c.key} className="px-4 py-2 text-right whitespace-nowrap">
                  <div className="text-[10px] text-slate-400 uppercase tracking-wider">{c.label}</div>
                  <div className="text-[10px] text-slate-600 font-normal">{c.hint}</div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {line("Nya ordrar efter annonser", "intäkt minus vara, frakt, avgifter och annonser", (c) => c.newAfterAds, false, (c) => `${nf(c.newCount, 1)} ordrar per dag`)}
            {line("Förnyelser", "intäkt minus vara, frakt och avgifter", (c) => c.renewals, false, (c) => `${nf(c.renewalCount, 1)} förnyelser per dag`)}
            {line("Fasta kostnader", "", (c) => -c.fixed)}
            {line("Resultat per dag", "", (c) => c.profit, true)}
            <tr className="border-b border-white/5">
              <td className="px-4 py-2.5 text-left">
                <div className="text-sm text-slate-200">ROAS på nya ordrar</div>
                <div className="text-[11px] text-slate-500">nya ordrars intäkt delat med annonserna</div>
              </td>
              {cols.map((c) => <td key={c.key} className={`${cell} font-medium ${roasColor(c.roas, c.roasNeeded)}`}>{ratio(c.roas)}</td>)}
            </tr>
            <tr>
              <td className="px-4 py-2.5 text-left">
                <div className="text-sm text-slate-200">ROAS som krävs för att gå plus</div>
                <div className="text-[11px] text-slate-500">med de förnyelserna</div>
              </td>
              {cols.map((c) => <td key={c.key} className={`${cell} text-slate-300`}>{ratio(c.roasNeeded)}</td>)}
            </tr>
          </tbody>
        </table>
      </div>
      <div className="p-3 border-t border-white/5 flex items-center justify-between gap-3 flex-wrap">
        <span className="text-[11px] text-slate-500">
          Utan förnyelser krävs ROAS {ratio(beRoas)} för att första köpet ska bära sig. Väntat framåt räknar med samma annonser och ROAS som snittet för de senaste {basis} dagarna.
        </span>
        <span className="flex items-center gap-1.5">
          <span className="text-[11px] text-slate-500 mr-1">Snitt från</span>
          {([7, 14, 30] as Basis[]).map((b) => (
            <button key={b} onClick={() => onBasis(b)}
              className={`px-2.5 py-1 rounded text-xs border transition-all ${basis === b ? "bg-cyan-500/10 text-cyan-400 border-cyan-500/20" : "text-slate-400 border-white/5 hover:bg-white/[0.03]"}`}>
              {b} dagar
            </button>
          ))}
        </span>
      </div>
    </div>
  );
}

// ─── What the forecast rests on ──────────────────────────────────────────────

function ForecastDetails({ forecast: f, dimmed }: { forecast: Forecast; dimmed: boolean }) {
  const [showDays, setShowDays] = useState(false);
  const running = useMemo(
    () => f.days.reduce<number[]>((rows, d) => { rows.push((rows.length ? rows[rows.length - 1] : 0) + d.profit); return rows; }, []),
    [f.days]
  );
  const { first, later } = f.subs;
  const stale = f.subs.ageHours !== null && f.subs.ageHours > 36;

  return (
    <div className={`rounded-xl border border-white/5 bg-[#111827] overflow-hidden ${dimmed ? "opacity-60" : ""}`}>
      <div className="p-4 border-b border-white/5">
        <h3 className="text-sm font-semibold text-white flex items-center gap-2"><TrendingUp className="h-4 w-4 text-cyan-400" /> Prenumerationerna bakom prognosen</h3>
        <p className="text-[11px] text-slate-500 mt-1">Förnyelserna räknas från Loops inplanerade dragningar, viktade med hur ofta en dragning brukar bli betald.</p>
      </div>

      {!f.hasSubscriptions && (
        <div className="mx-4 mt-4 rounded-lg border border-amber-500/20 bg-amber-500/5 p-3 text-xs text-amber-300">
          Loop-prenumerationerna är inte inlästa, så prognosen saknar förnyelser och visar bara nya ordrar och annonser.
        </div>
      )}
      {stale && (
        <div className="mx-4 mt-4 rounded-lg border border-amber-500/20 bg-amber-500/5 p-3 text-xs text-amber-300">
          Loop-datan är från {timeSv(f.subs.syncedAt)}. Avslut och flyttade dragningar efter det syns inte i prognosen.
        </div>
      )}

      {f.hasSubscriptions && (
        <div className="m-4 grid gap-px grid-cols-2 lg:grid-cols-4 rounded-lg overflow-hidden border border-white/5 bg-white/5">
          <div className="bg-[#0a0e1a] p-3"><div className="text-[10px] uppercase tracking-wider text-slate-500">MRR enligt Loop</div><div className="mt-0.5 text-base font-semibold text-white">{usd(f.subs.loopMrr ?? f.subs.mrr)}</div></div>
          <div className="bg-[#0a0e1a] p-3"><div className="text-[10px] uppercase tracking-wider text-slate-500">Aktiva prenumerationer</div><div className="mt-0.5 text-base font-semibold text-white">{nf(f.subs.active)}</div><div className="text-[11px] text-slate-600">{nf(f.subs.paused)} pausade · {nf(f.subs.failing)} med betalfel</div></div>
          <div className="bg-[#0a0e1a] p-3"><div className="text-[10px] uppercase tracking-wider text-slate-500">Inplanerat 28 dagar</div><div className="mt-0.5 text-base font-semibold text-white">{usd(f.next28.scheduledValue)}</div><div className="text-[11px] text-slate-600">{nf(f.next28.scheduled)} dragningar</div></div>
          <div className="bg-[#0a0e1a] p-3"><div className="text-[10px] uppercase tracking-wider text-slate-500">Väntas bli betalt</div><div className="mt-0.5 text-base font-semibold text-white">{usd(f.next28.renewalRevenue)}</div><div className="text-[11px] text-slate-600">{nf(f.next28.renewals)} dragningar · {pct(f.next28.scheduledValue > 0 ? f.next28.renewalRevenue / f.next28.scheduledValue : null)} av beloppet</div></div>
        </div>
      )}

      <div className="px-4 py-2 border-t border-white/5">
        <button onClick={() => setShowDays(!showDays)} className="text-xs text-cyan-400 hover:underline">
          {showDays ? "Dölj dagarna" : `Visa de kommande ${nf(Math.max(0, f.days.length - 1))} dagarna dag för dag`}
        </button>
      </div>
      {showDays && (
        <div className="overflow-x-auto border-t border-white/5">
          <table className="w-full">
            <thead>
              <tr className="border-b border-white/5">
                <th className={thL}>Dag</th>
                <th className={th}>Inplanerade dragningar</th>
                <th className={th}>Väntade förnyelser</th>
                <th className={th}>Nya ordrar</th>
                <th className={th}>Intäkt</th>
                <th className={th}>Vara + frakt</th>
                <th className={th}>Avgifter</th>
                <th className={th}>Annonser</th>
                <th className={th}>Väntad vinst</th>
                <th className={th}>Sammanlagt</th>
              </tr>
            </thead>
            <tbody>
              {f.days.map((d, i) => (
                <tr key={d.day} className="border-b border-white/5 hover:bg-white/[0.02]">
                  <td className={`${tdL} text-slate-200`}>
                    {dayLabel(d.day)}
                    {d.isToday && <span className="ml-2 px-1.5 py-0.5 rounded border border-cyan-500/20 bg-cyan-500/10 text-[10px] text-cyan-400">idag, hela dygnet</span>}
                  </td>
                  <td className={`${td} text-slate-400`}>{d.scheduled > 0 ? `${nf(d.scheduled)} st · ${usd(d.scheduledValue)}` : "–"}</td>
                  <td className={`${td} text-slate-300`}>{nf(d.renewals, 1)} st · {usd(d.renewalRevenue)}</td>
                  <td className={`${td} text-slate-300`}>{nf(d.newOrders, 1)} st · {usd(d.newRevenue)}</td>
                  <td className={`${td} text-slate-200`}>{usd(d.revenue)}</td>
                  <td className={`${td} text-slate-400`}>{usd(-d.cogs)}</td>
                  <td className={`${td} text-slate-400`}>{usd(-d.fees)}</td>
                  <td className={`${td} text-slate-400`}>{usd(-d.adSpend)}</td>
                  <td className={`${td} font-semibold ${profitColor(d.profit)}`}>{plus(d.profit)}</td>
                  <td className={`${td} ${profitColor(running[i] ?? 0)}`}>{plus(running[i] ?? 0)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="p-4 border-t border-white/5 space-y-1.5 text-[11px] text-slate-500">
        <div>
          <span className="text-slate-400">Förnyelser:</span> varje inplanerad dragning räknas med chansen att den blir betald, mätt på butikens egna prenumerationer.
          Av nya prenumeranter står {pct(first.stay)} kvar på dragningsdagen, och {pct(first.pay)} av dem betalar ({nf(first.payObserved)} avslutade cykler).{" "}
          {later.borrowed
            ? `För förnyelse nummer två och framåt finns ${later.payObserved > 0 ? `bara ${nf(later.payObserved)}` : "ännu inga"} avslutade cykler, så samma betalandel används tills det finns 30.`
            : `Vid senare förnyelser står ${pct(later.stay)} kvar och ${pct(later.pay)} betalar (${nf(later.payObserved)} avslutade cykler).`}
        </div>
        <div>
          <span className="text-slate-400">Nya ordrar och annonser:</span> snittet per dag {dayLabel(f.basisFrom)} – {dayLabel(f.basisTo)}: {nf(f.baseline.newOrders, 1)} nya ordrar för {usd(f.baseline.newRevenue)} och {usd(f.baseline.adSpend)} i annonser (ROAS {ratio(f.baseline.roas)}).
          Ändrar du annonsbudgeten flyttar sig utfallet; prova i kalkylatorn längre ned.
        </div>
        {f.hasSubscriptions && (
          <div>
            <span className="text-slate-400">Loop:</span> hämtat {timeSv(f.subs.syncedAt)}.
            {f.subs.sinceSync > 0 ? ` ${nf(f.subs.sinceSync)} prenumerationsordrar därefter är tillagda från Shopify.` : ""}
            {f.subs.failing > 0 ? ` ${nf(f.subs.failing)} aktiva med betalfel (${usd(f.subs.failingValue)}) är inte medräknade.` : ""}
          </div>
        )}
      </div>
    </div>
  );
}

// ─── Calculator ──────────────────────────────────────────────────────────────

type CalcInputs = { budget: string; roas: string; aov: string; cost: string; renewals: string; fixed: string };

function calcDefaults(t: DayRow, days: number): CalcInputs {
  const d = derive(t);
  const n = Math.max(days, 1);
  return {
    budget: numStr(t.adSpend / n, 0),
    roas: numStr(d.roasNew, 2),
    aov: numStr(d.aovNew, 2),
    cost: numStr(d.costPerNewOrder, 2),
    renewals: numStr(d.renewalContribution / n, 0),
    fixed: numStr(t.fixed / n, 2),
  };
}

function ProfitCalculator({ totals, days, periodLabel }: { totals: DayRow; days: number; periodLabel: string }) {
  const defaults = useMemo(() => calcDefaults(totals, days), [totals, days]);
  // null = follow the period; the fields only detach once something is typed.
  const [edited, setEdited] = useState<CalcInputs | null>(null);
  const v = edited ?? defaults;
  const set = (k: keyof CalcInputs) => (val: string) => setEdited({ ...v, [k]: val });

  const budget = toNum(v.budget), roas = toNum(v.roas), aov = toNum(v.aov), cost = toNum(v.cost), renewals = toNum(v.renewals), fixed = toNum(v.fixed);
  const newOrders = aov > 0 ? (budget * roas) / aov : 0;
  const perOrder = aov - cost;
  const fromNew = newOrders * perOrder - budget;
  const perDay = fromNew + renewals - fixed;
  const beRoas = perOrder > 0 ? aov / perOrder : null;
  const zeroRoas = beRoas !== null && budget > 0 ? Math.max(0, ((budget + fixed - renewals) / budget) * beRoas) : null;

  return (
    <div className="rounded-xl border border-white/5 bg-[#111827] overflow-hidden">
      <div className="p-4 border-b border-white/5 flex items-center justify-between gap-3 flex-wrap">
        <h3 className="text-sm font-semibold text-white flex items-center gap-2"><Calculator className="h-4 w-4 text-cyan-400" /> Kalkylator: vad händer om…</h3>
        <div className="flex items-center gap-3">
          <span className="text-[11px] text-slate-500">{edited ? "Egna siffror" : `Förifylld med ${periodLabel}`}</span>
          {edited && (
            <button onClick={() => setEdited(null)} className="px-2.5 py-1 rounded-lg text-[11px] text-cyan-400 border border-cyan-500/20 bg-cyan-500/10 hover:bg-cyan-500/20">
              Återställ till periodens siffror
            </button>
          )}
        </div>
      </div>
      <div className="p-4 grid gap-6 lg:grid-cols-[1fr_minmax(260px,340px)]">
        <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
          <NumField label="Annonsbudget per dag" prefix="$" value={v.budget} onChange={set("budget")} />
          <NumField label="ROAS på nya ordrar" value={v.roas} onChange={set("roas")} hint="nya ordrars intäkt ÷ annonser" />
          <NumField label="Snittorder, ny kund" prefix="$" value={v.aov} onChange={set("aov")} />
          <NumField label="Kostnad per ny order" prefix="$" value={v.cost} onChange={set("cost")} hint="varor, frakt och avgifter" />
          <NumField label="Förnyelser ger per dag" prefix="$" value={v.renewals} onChange={set("renewals")} hint="efter varor, frakt och avgifter" />
          <NumField label="Fasta kostnader per dag" prefix="$" value={v.fixed} onChange={set("fixed")} />
        </div>
        <div className="rounded-lg border border-white/5 bg-[#0a0e1a] p-4 space-y-2.5">
          <div className="flex items-baseline justify-between"><span className="text-xs text-slate-500">Vinst per dag</span><span className={`text-2xl font-semibold tabular-nums ${profitColor(perDay)}`}>{usd(perDay)}</span></div>
          <div className="flex items-baseline justify-between"><span className="text-xs text-slate-500">Vinst på 30 dagar</span><span className={`text-base font-semibold tabular-nums ${profitColor(perDay)}`}>{usd(perDay * 30)}</span></div>
          <div className="border-t border-white/5 pt-2.5 space-y-1.5 text-xs">
            <div className="flex justify-between"><span className="text-slate-500">Nya ordrar per dag</span><span className="text-slate-300 tabular-nums">{nf(newOrders, 1)}</span></div>
            <div className="flex justify-between"><span className="text-slate-500">Nya ordrar efter annonser</span><span className={`tabular-nums ${profitColor(fromNew)}`}>{usd(fromNew)}</span></div>
            <div className="flex justify-between"><span className="text-slate-500">Förnyelser</span><span className="text-slate-300 tabular-nums">{usd(renewals)}</span></div>
            <div className="flex justify-between"><span className="text-slate-500">Fasta kostnader</span><span className="text-slate-300 tabular-nums">{usd(-fixed, 2)}</span></div>
          </div>
          <div className="border-t border-white/5 pt-2.5 space-y-1.5 text-xs">
            <div className="flex justify-between"><span className="text-slate-500">Break-even-ROAS på första ordern</span><span className="text-white tabular-nums">{ratio(beRoas)}</span></div>
            <div className="flex justify-between"><span className="text-slate-500">ROAS för noll, med förnyelserna</span><span className="text-white tabular-nums">{ratio(zeroRoas)}</span></div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── Settings dialog ─────────────────────────────────────────────────────────

type Draft = {
  markets: { key: string; label: string; countries: string; packs: [string, string, string] }[];
  otherProducts: { match: string; costPerUnit: string }[];
  fixedCosts: { name: string; monthly: string }[];
  subscriptionFeePct: string;
  chargebackFee: string;
  feePct: string;
  feeFixed: string;
  campaignTerms: string;
  mainProductMatch: string;
};

function toDraft(s: ProfitSettings): Draft {
  return {
    markets: s.markets.map((m) => ({ key: m.key, label: m.label, countries: m.countries.join(", "), packs: [numStr(m.packs[0]), numStr(m.packs[1]), numStr(m.packs[2])] })),
    otherProducts: s.otherProducts.map((p) => ({ match: p.match, costPerUnit: numStr(p.costPerUnit) })),
    fixedCosts: s.fixedCosts.map((c) => ({ name: c.name, monthly: numStr(c.monthly) })),
    subscriptionFeePct: numStr(s.subscriptionFeePct),
    chargebackFee: numStr(s.chargebackFee),
    feePct: numStr(s.feePct),
    feeFixed: numStr(s.feeFixed),
    campaignTerms: s.campaignTerms.join(", "),
    mainProductMatch: s.mainProductMatch.join(", "),
  };
}
const splitList = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);
function fromDraft(d: Draft, base: ProfitSettings): ProfitSettings {
  return {
    ...base,
    markets: d.markets.map((m) => ({ key: m.key, label: m.label, countries: splitList(m.countries).map((c) => c.toUpperCase()), packs: [toNum(m.packs[0]), toNum(m.packs[1]), toNum(m.packs[2])] })),
    otherProducts: d.otherProducts.filter((p) => p.match.trim()).map((p) => ({ match: p.match.trim(), costPerUnit: toNum(p.costPerUnit) })),
    fixedCosts: d.fixedCosts.filter((c) => c.name.trim()).map((c) => ({ name: c.name.trim(), monthly: toNum(c.monthly) })),
    subscriptionFeePct: toNum(d.subscriptionFeePct),
    chargebackFee: toNum(d.chargebackFee),
    feePct: toNum(d.feePct),
    feeFixed: toNum(d.feeFixed),
    campaignTerms: splitList(d.campaignTerms),
    mainProductMatch: splitList(d.mainProductMatch),
  };
}

function SettingsDialog({ open, onOpenChange, settings, onSaved }: { open: boolean; onOpenChange: (o: boolean) => void; settings: ProfitSettings; onSaved: () => Promise<void> }) {
  const [draft, setDraft] = useState<Draft>(() => toDraft(settings));
  const [saving, setSaving] = useState(false);

  const save = async () => {
    setSaving(true);
    try {
      const res = await fetch("/api/profit/settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(fromDraft(draft, settings)) });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || "Kunde inte spara");
      toast.success("Kostnaderna är sparade – alla dagar räknas om");
      await onSaved();
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Kunde inte spara");
    } finally { setSaving(false); }
  };

  const section = "space-y-2";
  const h = "text-xs font-semibold text-white";
  const help = "text-[11px] text-slate-500";
  const small = "px-2 py-1.5 rounded bg-[#0a0e1a] border border-white/10 text-sm text-white focus:border-cyan-500/40 focus:outline-none";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[96vw] sm:max-w-3xl bg-[#111827] border-white/10 max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="text-white">Kostnader och antaganden</DialogTitle>
          <DialogDescription className="text-slate-500">Allt räknas om bakåt när du sparar. Belopp i dollar.</DialogDescription>
        </DialogHeader>

        <div className="space-y-6">
          <div className={section}>
            <div className={h}>Vara + frakt per försändelse</div>
            <div className={help}>Leverantörens pris för ett paket med 1, 2 eller 3 st. Fler än 3 räknas som flera paket (4 st = två 2-pack).</div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[520px]">
                <thead>
                  <tr>
                    <th className="text-left text-[10px] text-slate-500 uppercase tracking-wider py-1 pr-2">Marknad</th>
                    <th className="text-left text-[10px] text-slate-500 uppercase tracking-wider py-1 pr-2">Länder</th>
                    <th className="text-left text-[10px] text-slate-500 uppercase tracking-wider py-1 pr-2">1 st</th>
                    <th className="text-left text-[10px] text-slate-500 uppercase tracking-wider py-1 pr-2">2 st</th>
                    <th className="text-left text-[10px] text-slate-500 uppercase tracking-wider py-1">3 st</th>
                  </tr>
                </thead>
                <tbody>
                  {draft.markets.map((m, i) => (
                    <tr key={m.key}>
                      <td className="py-1 pr-2 text-sm text-slate-300 whitespace-nowrap">{m.label}</td>
                      <td className="py-1 pr-2">
                        <input value={m.countries} aria-label={`Länder, ${m.label}`}
                          onChange={(e) => setDraft({ ...draft, markets: draft.markets.map((x, j) => (j === i ? { ...x, countries: e.target.value } : x)) })}
                          className={`${small} w-32`} />
                      </td>
                      {[0, 1, 2].map((k) => (
                        <td key={k} className={k < 2 ? "py-1 pr-2" : "py-1"}>
                          <input inputMode="decimal" value={m.packs[k]} aria-label={`${k + 1} st, ${m.label}`}
                            onChange={(e) => setDraft({
                              ...draft,
                              markets: draft.markets.map((x, j) => {
                                if (j !== i) return x;
                                const packs = [...x.packs] as [string, string, string];
                                packs[k] = e.target.value;
                                return { ...x, packs };
                              }),
                            })}
                            className={`${small} w-24 tabular-nums`} />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <label className="block">
              <span className={help}>Produkter som följer tabellen (artikelnummer eller namn innehåller, kommaseparerat)</span>
              <input value={draft.mainProductMatch} onChange={(e) => setDraft({ ...draft, mainProductMatch: e.target.value })} className={`${small} w-full mt-1`} />
            </label>
          </div>

          <div className={section}>
            <div className={h}>Övriga produkter</div>
            <div className={help}>Produkter med eget pris per styck. Matchas på artikelnummer eller namn.</div>
            {draft.otherProducts.map((p, i) => (
              <div key={i} className="flex items-center gap-2">
                <input value={p.match} placeholder="t.ex. small dog co" aria-label="Produkt innehåller"
                  onChange={(e) => setDraft({ ...draft, otherProducts: draft.otherProducts.map((x, j) => (j === i ? { ...x, match: e.target.value } : x)) })}
                  className={`${small} flex-1 min-w-0`} />
                <span className="text-sm text-slate-500">$</span>
                <input inputMode="decimal" value={p.costPerUnit} placeholder="0,00" aria-label="Kostnad per styck"
                  onChange={(e) => setDraft({ ...draft, otherProducts: draft.otherProducts.map((x, j) => (j === i ? { ...x, costPerUnit: e.target.value } : x)) })}
                  className={`${small} w-24 tabular-nums`} />
                <span className="text-[11px] text-slate-500 whitespace-nowrap">per st</span>
                <button onClick={() => setDraft({ ...draft, otherProducts: draft.otherProducts.filter((_, j) => j !== i) })} title="Ta bort" className="p-1.5 rounded text-slate-500 hover:text-red-400">
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            ))}
            <button onClick={() => setDraft({ ...draft, otherProducts: [...draft.otherProducts, { match: "", costPerUnit: "" }] })} className="text-xs text-cyan-400 hover:underline flex items-center gap-1">
              <Plus className="h-3.5 w-3.5" /> Lägg till produkt
            </button>
          </div>

          <div className={section}>
            <div className={h}>Fasta kostnader per månad</div>
            <div className={help}>Appar, Shopify-plan, löner och annat som inte följer ordrarna. Fördelas jämnt per dag.</div>
            {draft.fixedCosts.map((c, i) => (
              <div key={i} className="flex items-center gap-2">
                <input value={c.name} placeholder="Namn" aria-label="Kostnadens namn"
                  onChange={(e) => setDraft({ ...draft, fixedCosts: draft.fixedCosts.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })}
                  className={`${small} flex-1 min-w-0`} />
                <span className="text-sm text-slate-500">$</span>
                <input inputMode="decimal" value={c.monthly} placeholder="0" aria-label="Belopp per månad"
                  onChange={(e) => setDraft({ ...draft, fixedCosts: draft.fixedCosts.map((x, j) => (j === i ? { ...x, monthly: e.target.value } : x)) })}
                  className={`${small} w-24 tabular-nums`} />
                <span className="text-[11px] text-slate-500 whitespace-nowrap">per mån</span>
                <button onClick={() => setDraft({ ...draft, fixedCosts: draft.fixedCosts.filter((_, j) => j !== i) })} title="Ta bort" className="p-1.5 rounded text-slate-500 hover:text-red-400">
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            ))}
            <button onClick={() => setDraft({ ...draft, fixedCosts: [...draft.fixedCosts, { name: "", monthly: "" }] })} className="text-xs text-cyan-400 hover:underline flex items-center gap-1">
              <Plus className="h-3.5 w-3.5" /> Lägg till kostnad
            </button>
          </div>

          <div className={section}>
            <div className={h}>Avgifter</div>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <NumField label="Prenumerationsappen tar" suffix="%" value={draft.subscriptionFeePct} onChange={(val) => setDraft({ ...draft, subscriptionFeePct: val })} hint="av prenumerationsordrar" />
              <NumField label="Förlorad chargeback" prefix="$" value={draft.chargebackFee} onChange={(val) => setDraft({ ...draft, chargebackFee: val })} hint="utöver orderbeloppet" />
              <NumField label="Betalavgift, reserv" suffix="%" value={draft.feePct} onChange={(val) => setDraft({ ...draft, feePct: val })} hint="bara när Shopify inte anger avgiften" />
              <NumField label="Betalavgift, reserv" prefix="$" value={draft.feeFixed} onChange={(val) => setDraft({ ...draft, feeFixed: val })} hint="fast del per order" />
            </div>
          </div>

          <div className={section}>
            <div className={h}>Kampanjer som räknas</div>
            <label className="block">
              <span className={help}>En kampanj räknas när namnet innehåller något av orden (kommaseparerat).</span>
              <input value={draft.campaignTerms} onChange={(e) => setDraft({ ...draft, campaignTerms: e.target.value })} className={`${small} w-full mt-1`} />
            </label>
          </div>
        </div>

        <div className="flex justify-end gap-2 pt-2">
          <button onClick={() => onOpenChange(false)} className="px-3 py-2 rounded-lg border border-white/10 text-sm text-slate-300 hover:bg-white/[0.05]">Avbryt</button>
          <button onClick={save} disabled={saving} className="px-4 py-2 rounded-lg bg-cyan-500 text-[#0a0e1a] text-sm font-semibold hover:bg-cyan-400 disabled:opacity-50">
            {saving ? "Sparar…" : "Spara"}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ─── Page ────────────────────────────────────────────────────────────────────

export default function ProfitPage() {
  const [data, setData] = useState<Payload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [period, setPeriod] = useState<Period>("month");
  const [custom, setCustom] = useState<{ from: string; to: string } | null>(null);
  const [basis, setBasis] = useState<Basis>(30);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [showCampaigns, setShowCampaigns] = useState(false);
  const [newestFirst, setNewestFirst] = useState(false);
  const [showCosts, setShowCosts] = useState(false);
  const autoSynced = useRef(false);
  // The latest request wins: a slow answer for an earlier period must not overwrite a newer one.
  const requestId = useRef(0);

  const today = data?.report.today ?? null;
  const first = data?.report.quality.firstOrderDay ?? null;
  const range = useMemo(() => {
    if (period === "custom" && custom) return custom;
    if (!today) return null; // first load: the server picks the default (this month so far)
    return rangeFor(period, today, first);
  }, [period, custom, today, first]);
  const rangeKey = range ? `${range.from}_${range.to}` : "default";

  const fetchData = useCallback(async (opts: { quiet?: boolean } = {}) => {
    const id = ++requestId.current;
    if (!opts.quiet) setLoading(true);
    setError(null);
    try {
      const [from, to] = rangeKey === "default" ? [null, null] : rangeKey.split("_");
      const qs = new URLSearchParams({ basis: String(basis) });
      if (from && to) { qs.set("from", from); qs.set("to", to); }
      const res = await fetch(`/api/profit?${qs}`);
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || "Kunde inte hämta profit-data");
      if (id === requestId.current) setData(j as Payload);
      return j as Payload;
    } catch (err) {
      if (id === requestId.current) setError(err instanceof Error ? err.message : "Okänt fel");
      return null;
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, [rangeKey, basis]);

  const runSync = useCallback(async (opts: { days: number; ifStale?: boolean; quiet?: boolean }) => {
    setSyncing(true);
    try {
      const res = await fetch("/api/profit/sync", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ days: opts.days, ifStale: !!opts.ifStale }) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || "Synk misslyckades");
      if (!opts.quiet) {
        if (j.skipped) toast.info("En synk pågår redan – siffrorna uppdateras strax");
        else if (j.errors?.length) toast.warning(j.errors.join(" · "));
        else toast.success(`Synkat ${nf(j.orders?.fetched ?? 0)} ordrar och ${nf(j.ads?.rows ?? 0)} kampanjdagar`);
      }
      return true;
    } catch (err) {
      if (!opts.quiet) toast.error(err instanceof Error ? err.message : "Synk misslyckades");
      return false;
    } finally { setSyncing(false); }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const j = await fetchData();
      // Opening the page brings the numbers up to date once, without a click.
      if (!cancelled && j?.sync.stale && !autoSynced.current) {
        autoSynced.current = true;
        if (await runSync({ days: 4, ifStale: true, quiet: true })) await fetchData({ quiet: true });
      }
    })();
    return () => { cancelled = true; };
  }, [fetchData, runSync]);

  const manualSync = async () => {
    if (await runSync({ days: 35 })) await fetchData({ quiet: true });
  };

  const report = data?.report ?? null;
  const forecast = data?.forecast ?? null;
  const totals = report?.totals ?? null;
  const d = totals ? derive(totals) : null;
  const elapsedDays = report ? report.days.filter((x) => x.day <= report.today).length : 0;

  // What is on screen decides the wording, not what was clicked: the two differ while a new period loads.
  const thisMonth = !!(report && forecast && report.from === forecast.month.start && report.to >= forecast.today);
  const sameMonth = !!(report && report.from.slice(0, 7) === report.to.slice(0, 7));
  const wholeMonth = !!(report && sameMonth && report.from.endsWith("-01") && (report.to === monthEndOf(report.from) || report.to === report.today));
  const periodName = !report ? "perioden" : wholeMonth ? monthName(report.from) : period === "all" ? "hela perioden" : `${dayLabel(report.from)} – ${dayLabel(report.to)}`;
  const periodLabel = periodName;
  const phrase = !report ? "i perioden" : thisMonth ? `hittills i ${monthName(report.from)}` : wholeMonth ? `i ${monthName(report.from)}` : period === "all" ? "sedan starten" : "i den valda perioden";

  // The months that have data, newest first; the running month is the default view.
  const months = useMemo(() => {
    if (!today) return [];
    const start = (first ?? today).slice(0, 7);
    const out: string[] = [];
    let [y, m] = today.slice(0, 7).split("-").map(Number);
    for (let i = 0; i < 36; i += 1) {
      const ym = `${y}-${String(m).padStart(2, "0")}`;
      out.push(ym);
      if (ym <= start) break;
      m -= 1;
      if (m === 0) { m = 12; y -= 1; }
    }
    return out;
  }, [today, first]);

  // Every day of the view in order: real results up to today, then the expected days to the end of the month.
  const series = useMemo<SeriesRow[]>(() => {
    if (!report) return [];
    const rows: SeriesRow[] = [];
    let cum = 0;
    for (const x of [...report.days].filter((r) => r.day <= report.today).sort((a, b) => (a.day < b.day ? -1 : 1))) {
      cum += x.profit;
      rows.push({ day: x.day, kind: x.partial ? "today" : "actual", bar: x.profit, dayExpected: null, cumActual: cum, cumExpected: null });
    }
    if (thisMonth && forecast) {
      const monthEnd = monthEndOf(forecast.today);
      // The dashed line leaves from the last finished day, so it meets the solid one.
      const lastDone = [...rows].reverse().find((r) => r.kind === "actual");
      if (lastDone) lastDone.cumExpected = lastDone.cumActual;
      let expected = forecast.month.actual;
      for (const e of forecast.days) {
        if (e.day > monthEnd) break;
        expected += e.profit;
        const running = rows.find((r) => r.day === e.day);
        if (running) { running.cumExpected = expected; running.dayExpected = e.profit; }
        else rows.push({ day: e.day, kind: "expected", bar: e.profit, dayExpected: null, cumActual: null, cumExpected: expected });
      }
    }
    return rows;
  }, [report, forecast, thisMonth]);
  const hasExpected = series.some((r) => r.kind === "expected");
  const dayRows = useMemo(() => new Map((report?.days ?? []).map((x) => [x.day, x] as const)), [report]);
  const expectedRows = useMemo(() => new Map((forecast?.days ?? []).map((x) => [x.day, x] as const)), [forecast]);

  // Per day: the period (whole days only), the last week, and what is expected ahead.
  const whyCols = useMemo<WhyCol[]>(() => {
    if (!report || !data) return [];
    const whole = report.days.filter((x) => x.day < report.today);
    return [
      whyOfRows(sumRows(whole, "period"), whole.length, "period", thisMonth ? `${cap(monthName(report.from))} hittills` : cap(periodName), `${nf(whole.length)} hela dagar`),
      whyOfRows(data.overview.last7, 7, "last7", "Senaste 7 dagarna", "hela dagar"),
      forecast ? whyOfForecast(forecast) : null,
    ].filter((c): c is WhyCol => c !== null);
  }, [report, data, forecast, thisMonth, periodName]);

  const q = report?.quality;
  const beforeFirst = !!(report && first && report.from < first);

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-xl font-bold text-white flex items-center gap-2"><CircleDollarSign className="h-5 w-5 text-cyan-400" /> Profit – Groundwork</h1>
          <p className="text-xs text-slate-500 mt-1">
            Vinst dag för dag efter varor, frakt, avgifter och annonser. Dygnen följer annonskontots tid ({report?.timezone.split("/").pop()?.replace("_", " ") ?? "…"}), samma som i Ads Manager.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[11px] text-slate-500">
            {syncing ? "Hämtar nya ordrar och annonskostnad…" : `Uppdaterat ${timeSv(data?.sync.ordersSyncedAt ?? null)}`}
          </span>
          <button onClick={manualSync} disabled={syncing}
            className="px-3 py-1.5 rounded-lg bg-cyan-500/10 text-cyan-400 border border-cyan-500/20 hover:bg-cyan-500/20 text-xs flex items-center gap-1.5 disabled:opacity-50">
            <RefreshCw className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} /> Synka
          </button>
          <button onClick={() => setSettingsOpen(true)} disabled={!data}
            className="px-3 py-1.5 rounded-lg border border-white/10 text-slate-300 hover:bg-white/[0.05] text-xs flex items-center gap-1.5 disabled:opacity-50">
            <Settings2 className="h-3.5 w-3.5" /> Kostnader
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-red-500/20 bg-red-500/5 p-4 flex items-center gap-3">
          <AlertTriangle className="h-5 w-5 text-red-400 shrink-0" />
          <span className="text-sm text-red-300">{error}</span>
          <button onClick={() => fetchData()} className="ml-auto text-xs text-cyan-400 hover:underline">Försök igen</button>
        </div>
      )}

      {data && !data.sync.shopifyConfigured && (
        <div className="rounded-xl border border-amber-500/20 bg-amber-500/5 p-3 text-xs text-amber-300">
          Servern saknar kopplingen till Groundworks Shopify, så nya ordrar hämtas inte. Siffrorna gäller till och med senaste inläsningen ({timeSv(data.sync.ordersSyncedAt)}).
        </div>
      )}
      {data?.sync.lastError && data.sync.shopifyConfigured && (
        <div className="rounded-xl border border-amber-500/20 bg-amber-500/5 p-3 text-xs text-amber-300">
          Senaste synken blev inte hel: {data.sync.lastError}
        </div>
      )}
      {q?.costsMissing && (
        <div className="rounded-xl border border-amber-500/20 bg-amber-500/5 p-3 text-xs text-amber-300 flex items-center gap-3">
          <span>Varukostnaden är inte ifylld, så vinsten visas utan kostnad för vara och frakt.</span>
          <button onClick={() => setSettingsOpen(true)} className="ml-auto text-cyan-400 hover:underline whitespace-nowrap">Fyll i kostnader</button>
        </div>
      )}

      {loading && !data && <div className="rounded-xl border border-white/5 bg-[#111827] p-10 text-center text-sm text-slate-500">Läser in…</div>}

      {data && (
        <>
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[11px] uppercase tracking-wider text-slate-500 mr-1">Visa</span>
            {months.map((ym, i) => {
              const key = i === 0 ? "month" : ym;
              const year = ym.slice(0, 4) !== months[0].slice(0, 4) ? ` ${ym.slice(0, 4)}` : "";
              return (
                <button key={key} onClick={() => { setPeriod(key); setCustom(null); }}
                  className={`px-2.5 py-1 rounded text-xs border transition-all ${period === key
                    ? "bg-cyan-500/10 text-cyan-400 border-cyan-500/20"
                    : "text-slate-400 border-white/5 hover:bg-white/[0.03]"}`}>
                  {cap(monthName(`${ym}-01`))}{year}
                </button>
              );
            })}
            <button onClick={() => { setPeriod("all"); setCustom(null); }}
              className={`px-2.5 py-1 rounded text-xs border transition-all ${period === "all"
                ? "bg-cyan-500/10 text-cyan-400 border-cyan-500/20"
                : "text-slate-400 border-white/5 hover:bg-white/[0.03]"}`}>
              Allt
            </button>
            <span className="flex items-center gap-1.5 ml-auto">
              <input type="date" aria-label="Från" value={range?.from ?? report?.from ?? ""} max={today ?? undefined}
                onChange={(e) => { if (e.target.value) { setCustom({ from: e.target.value, to: (range?.to ?? report?.to ?? e.target.value) < e.target.value ? e.target.value : (range?.to ?? report?.to ?? e.target.value) }); setPeriod("custom"); } }}
                className="px-2 py-1 rounded bg-[#0a0e1a] border border-white/10 text-xs text-white focus:border-cyan-500/40 focus:outline-none" />
              <span className="text-slate-600 text-xs">–</span>
              <input type="date" aria-label="Till" value={range?.to ?? report?.to ?? ""} max={today ?? undefined}
                onChange={(e) => { if (e.target.value) { setCustom({ from: (range?.from ?? report?.from ?? e.target.value) > e.target.value ? e.target.value : (range?.from ?? report?.from ?? e.target.value), to: e.target.value }); setPeriod("custom"); } }}
                className="px-2 py-1 rounded bg-[#0a0e1a] border border-white/10 text-xs text-white focus:border-cyan-500/40 focus:outline-none" />
            </span>
            {beforeFirst && first && (
              <span className="basis-full text-[11px] text-slate-600">Ordrar finns från {dayLabel(first)}; dagarna före visar bara annonskostnad.</span>
            )}
          </div>

          {report && totals && d && (
            <div className={`grid gap-3 grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 ${loading ? "opacity-60" : ""}`}>
              <Tile label="Igår" hint={dayLabel(data.overview.yesterday.day)} value={data.overview.yesterday.profit}
                sub={`ROAS ${ratio(derive(data.overview.yesterday).roasNew)} · ${nf(data.overview.yesterday.newOrders)} nya ordrar · ${nf(data.overview.yesterday.renewals)} förnyelser`} />
              <Tile label="Idag hittills" hint={`${dayLabel(report.today)} · pågår`} value={data.overview.today.profit}
                sub={forecast?.days[0]?.isToday
                  ? <>Väntas sluta på <span className="text-slate-200">{plus(forecast.days[0].profit)}</span>{derive(data.overview.today).roasNew !== null ? ` · ROAS ${ratio(derive(data.overview.today).roasNew)} hittills` : ""}</>
                  : `ROAS ${ratio(derive(data.overview.today).roasNew)} · ${nf(data.overview.today.newOrders)} nya ordrar · ${nf(data.overview.today.renewals)} förnyelser`} />
              <Tile label={thisMonth ? `${cap(periodName)} hittills` : cap(periodName)} hint={`${nf(elapsedDays)} dagar`} value={totals.profit}
                sub={`Snitt ${plus(totals.profit / Math.max(1, elapsedDays))} per dag · ROAS ${ratio(d.roasNew)}`} />
              {thisMonth && forecast ? (
                <Tile label={`${cap(periodName)} väntas sluta på`} hint={`${nf(forecast.month.daysLeft)} dagar kvar`} value={forecast.month.expected}
                  sub={<><span className="text-slate-200">{plus(forecast.month.expected - totals.profit)}</span> väntas under resten av månaden</>} />
              ) : forecast ? (
                <Tile label="Kommande 28 dagar väntas ge" hint="från imorgon" value={forecast.next28.profit}
                  sub={`Snitt ${plus(forecast.next28.profit / Math.max(1, forecast.next28.days))} per dag`} />
              ) : null}
            </div>
          )}

          {series.length > 1 && (
            <div className={`rounded-xl border border-white/5 bg-[#111827] p-4 ${loading ? "opacity-60" : ""}`}>
              <h3 className="text-sm font-semibold text-white mb-3">
                {hasExpected ? `${cap(periodName)} i en bild: så har det gått, och dit är det på väg` : `${cap(periodName)} i en bild`}
              </h3>
              <PeriodChart series={series} sameMonth={sameMonth} />
            </div>
          )}

          {whyCols.length > 0 && <WhyCard cols={whyCols} phrase={phrase} beRoas={d?.beRoas ?? null} basis={basis} onBasis={setBasis} dimmed={loading} />}

          {report && totals && d && (
            <div className={`rounded-xl border border-white/5 bg-[#111827] overflow-hidden ${loading ? "opacity-60" : ""}`}>
              <div className="p-4 border-b border-white/5 flex items-center justify-between gap-3 flex-wrap">
                <div>
                  <h3 className="text-sm font-semibold text-white">Dag för dag</h3>
                  <p className="text-[11px] text-slate-500 mt-0.5">
                    {series.length > 0 ? `${dayLabel(series[0].day)} – ${dayLabel(series[series.length - 1].day)}` : ""}
                    {hasExpected ? ". Dagarna efter idag är väntade, inte verkliga." : ""}
                  </p>
                </div>
                <button onClick={() => setShowCosts(!showCosts)} className="text-xs text-cyan-400 hover:underline">
                  {showCosts ? "Dölj kostnaderna" : "Visa alla kostnader"}
                </button>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full">
                  <thead>
                    <tr className="border-b border-white/5">
                      <th className={thL}>
                        <button onClick={() => setNewestFirst((v) => !v)} title={newestFirst ? "Nyast först – klicka för äldst först" : "Äldst först – klicka för nyast först"}
                          className="inline-flex items-center gap-1 uppercase tracking-wider hover:text-slate-300">
                          Dag {newestFirst ? <ArrowDown className="h-3 w-3" /> : <ArrowUp className="h-3 w-3" />}
                        </button>
                      </th>
                      <th className={th}>Nya ordrar</th>
                      <th className={th}>Förnyelser</th>
                      <th className={th}>Intäkt</th>
                      {showCosts && <><th className={th}>Återbetalt</th><th className={th}>Vara + frakt</th><th className={th}>Avgifter</th></>}
                      <th className={th}>Annonser</th>
                      {showCosts && <th className={th}>Fasta</th>}
                      <th className={th}>ROAS</th>
                      <th className={th}>Vinst</th>
                      {showCosts && <th className={th}>Marginal</th>}
                      <th className={th}>Sammanlagt</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr className="border-b border-white/10 bg-white/[0.02] font-semibold">
                      <td className={`${tdL} text-white`}>Summa hittills</td>
                      <td className={`${td} text-slate-200`}>{nf(totals.newOrders)}</td>
                      <td className={`${td} text-slate-200`}>{nf(totals.renewals)}</td>
                      <td className={`${td} text-white`}>{usd(totals.revenue)}</td>
                      {showCosts && (
                        <>
                          <td className={`${td} text-slate-300`}>{totals.refunds + totals.chargebacks > 0 ? usd(-(totals.refunds + totals.chargebacks)) : "–"}</td>
                          <td className={`${td} text-slate-300`}>{usd(-totals.cogs)}</td>
                          <td className={`${td} text-slate-300`}>{usd(-(totals.fees + totals.subscriptionFee))}</td>
                        </>
                      )}
                      <td className={`${td} text-slate-300`}>{usd(-totals.adSpend)}</td>
                      {showCosts && <td className={`${td} text-slate-300`}>{totals.fixed > 0 ? usd(-totals.fixed) : "–"}</td>}
                      <td className={`${td} text-slate-200`}>{ratio(d.roasNew)}</td>
                      <td className={`${td} ${profitColor(totals.profit)}`}>{plus(totals.profit)}</td>
                      {showCosts && <td className={`${td} ${profitColor(totals.profit)}`}>{pct(d.margin)}</td>}
                      <td className={`${td} ${profitColor(totals.profit)}`}>{plus(totals.profit)}</td>
                    </tr>
                    {(newestFirst ? [...series].reverse() : series).map((r, i, list) => {
                      const prev = list[i - 1];
                      const divider = prev && (prev.kind === "expected") !== (r.kind === "expected") ? (
                        <tr className="border-b border-white/5 bg-white/[0.02]">
                          <td colSpan={showCosts ? 13 : 8} className="px-3 py-1.5 text-left text-[10px] uppercase tracking-wider text-slate-500">
                            {r.kind === "expected" ? "Väntat resten av månaden – inte verkliga siffror" : "Verkliga dagar"}
                          </td>
                        </tr>
                      ) : null;
                      if (r.kind === "expected") {
                        const e = expectedRows.get(r.day);
                        if (!e) return null;
                        const dim = `${td} text-slate-500`;
                        return (
                          <Fragment key={r.day}>
                            {divider}
                            <tr className="border-b border-white/5">
                              <td className={`${tdL} text-slate-500`}>
                                {dayLabel(e.day)}
                                <span className="ml-2 px-1.5 py-0.5 rounded border border-white/10 text-[10px] text-slate-500">väntat</span>
                              </td>
                              <td className={dim}>{nf(e.newOrders, 1)}</td>
                              <td className={dim}>{nf(e.renewals, 1)}</td>
                              <td className={dim}>{usd(e.revenue)}</td>
                              {showCosts && (
                                <>
                                  <td className={dim}>{e.refunds > 0.5 ? usd(-e.refunds) : "–"}</td>
                                  <td className={dim}>{usd(-e.cogs)}</td>
                                  <td className={dim}>{usd(-e.fees)}</td>
                                </>
                              )}
                              <td className={dim}>{usd(-e.adSpend)}</td>
                              {showCosts && <td className={dim}>{e.fixed > 0 ? usd(-e.fixed, 2) : "–"}</td>}
                              <td className={dim}>{ratio(e.adSpend > 0 ? e.newRevenue / e.adSpend : null)}</td>
                              <td className={`${td} opacity-70 ${profitColor(e.profit)}`}>{plus(e.profit)}</td>
                              {showCosts && <td className={dim}>{pct(e.revenue > 0 ? e.profit / e.revenue : null)}</td>}
                              <td className={`${td} opacity-70 ${profitColor(r.cumExpected ?? 0)}`}>{r.cumExpected === null ? "–" : plus(r.cumExpected)}</td>
                            </tr>
                          </Fragment>
                        );
                      }
                      const x = dayRows.get(r.day);
                      if (!x) return null;
                      const dx = derive(x);
                      return (
                        <Fragment key={r.day}>
                          {divider}
                          <tr className={`border-b border-white/5 hover:bg-white/[0.02] ${x.partial ? "bg-cyan-500/[0.04]" : ""}`}>
                            <td className={`${tdL} text-slate-200`}>
                              {dayLabel(x.day)}
                              {x.partial && <span className="ml-2 px-1.5 py-0.5 rounded border border-cyan-500/20 bg-cyan-500/10 text-[10px] text-cyan-400">idag, pågår</span>}
                            </td>
                            <td className={`${td} text-slate-300`}>{nf(x.newOrders)}</td>
                            <td className={`${td} text-slate-300`}>{nf(x.renewals)}</td>
                            <td className={`${td} text-slate-200`}>{usd(x.revenue)}</td>
                            {showCosts && (
                              <>
                                <td className={`${td} text-slate-400`}>{x.refunds + x.chargebacks > 0 ? usd(-(x.refunds + x.chargebacks)) : "–"}</td>
                                <td className={`${td} text-slate-400`}>{usd(-x.cogs)}</td>
                                <td className={`${td} text-slate-400`}>{usd(-(x.fees + x.subscriptionFee))}</td>
                              </>
                            )}
                            <td className={`${td} text-slate-400`}>{usd(-x.adSpend)}</td>
                            {showCosts && <td className={`${td} text-slate-500`}>{x.fixed > 0 ? usd(-x.fixed, 2) : "–"}</td>}
                            <td className={`${td} text-slate-300`}>{ratio(dx.roasNew)}</td>
                            <td className={`${td} font-semibold ${profitColor(x.profit)}`}>{plus(x.profit)}</td>
                            {showCosts && <td className={`${td} ${profitColor(x.profit)}`}>{pct(dx.margin)}</td>}
                            <td className={`${td} ${profitColor(r.cumActual ?? 0)}`}>{r.cumActual === null ? "–" : plus(r.cumActual)}</td>
                          </tr>
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="p-3 border-t border-white/5 text-[11px] text-slate-600">
                Intäkt är exklusive moms. ROAS är nya ordrars intäkt delat med annonskostnaden. Sammanlagt räknar från periodens första dag.
                {showCosts ? " Avgifter är Shopifys faktiska betalavgift per order plus prenumerationsappens andel." : ""}
              </div>
            </div>
          )}

          {forecast && <ForecastDetails forecast={forecast} dimmed={loading} />}

          {/* key: a new period refills the calculator unless the fields were edited — remount resets nothing the user typed within a period */}
          {totals && <ProfitCalculator key={rangeKey} totals={totals} days={elapsedDays} periodLabel={periodLabel} />}

          {report && q && (
            <div className="rounded-xl border border-white/5 bg-[#111827] overflow-hidden">
              <div className="p-4 border-b border-white/5 flex items-center justify-between gap-3 flex-wrap">
                <h3 className="text-sm font-semibold text-white">Underlag</h3>
                <button onClick={() => setShowCampaigns(!showCampaigns)} className="text-xs text-cyan-400 hover:underline">
                  {showCampaigns ? "Dölj kampanjer" : `Visa kampanjer (${nf(report.campaigns.filter((c) => c.included).length)} räknas, ${nf(report.campaigns.filter((c) => !c.included).length)} räknas inte)`}
                </button>
              </div>
              <div className="p-4 space-y-2 text-xs text-slate-400">
                <div>Ordrar hämtade {timeSv(data.sync.ordersSyncedAt)} · annonskostnad hämtad {timeSv(data.sync.adsSyncedAt)}. Sidan hämtar nytt när den öppnas och varje natt.</div>
                {first && <div>Orderhistoriken börjar {dayLabel(first)}. Shopify visar appen 60 dagar bakåt; varje dag sparas här, så historiken växer framåt.</div>}
                {q.unknownProducts.length > 0 && (
                  <div className="text-amber-300">
                    Saknar varukostnad: {q.unknownProducts.map((p) => `${p.label} (${nf(p.units)} st i ${nf(p.orders)} ordrar)`).join(", ")}.{" "}
                    <button onClick={() => setSettingsOpen(true)} className="text-cyan-400 hover:underline">Lägg in kostnaden</button>
                  </div>
                )}
                {q.openDisputes > 0 && (
                  <div className="text-amber-300">
                    {nf(q.openDisputes)} öppna chargebacks på {usd(q.openDisputeAmount)} i perioden är inte avdragna. De dras om de förloras.
                  </div>
                )}
                {q.lostDisputes > 0 && <div>{nf(q.lostDisputes)} förlorade chargebacks är avdragna på orderns dag, med {usd(data.settings.chargebackFee)} i avgift per styck.</div>}
                {q.estimatedFeeOrders > 0 && <div>{nf(q.estimatedFeeOrders)} ordrar saknar betalavgift från Shopify och räknas med {nf(data.settings.feePct, 1)} % + {usd(data.settings.feeFixed, 2)}.</div>}
                {data.settings.fixedCosts.length > 0 && (
                  <div>Fasta kostnader: {data.settings.fixedCosts.map((c) => `${c.name} ${usd(c.monthly)}/mån`).join(", ")}.</div>
                )}
              </div>
              {showCampaigns && (
                <div className="border-t border-white/5 overflow-x-auto">
                  <table className="w-full">
                    <thead>
                      <tr className="border-b border-white/5">
                        <th className={thL}>Kampanj</th>
                        <th className={th}>Annonskostnad i perioden</th>
                        <th className={thL}>Räknas</th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.campaigns.map((c) => (
                        <tr key={c.id} className="border-b border-white/5">
                          <td className={`${tdL} ${c.included ? "text-slate-200" : "text-slate-500"}`}>{c.name}</td>
                          <td className={`${td} ${c.included ? "text-slate-300" : "text-slate-500"}`}>{usd(c.spend)}</td>
                          <td className={`${tdL}`}>
                            {c.included
                              ? <span className="px-2 py-0.5 rounded border text-[11px] bg-emerald-500/10 text-emerald-400 border-emerald-500/20">ja</span>
                              : <span className="px-2 py-0.5 rounded border text-[11px] text-slate-500 border-white/10">nej</span>}
                          </td>
                        </tr>
                      ))}
                      {report.campaigns.length === 0 && <tr><td colSpan={3} className="px-3 py-4 text-center text-xs text-slate-600">Ingen annonskostnad i perioden.</td></tr>}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* key: reopen with the saved values, never a stale draft */}
          {settingsOpen && (
            <SettingsDialog key={JSON.stringify(data.settings)} open={settingsOpen} onOpenChange={setSettingsOpen} settings={data.settings} onSaved={async () => { await fetchData({ quiet: true }); }} />
          )}
        </>
      )}
    </div>
  );
}
