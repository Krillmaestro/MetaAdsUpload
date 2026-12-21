"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowDown, ArrowUp, Calculator, CircleDollarSign, Plus, RefreshCw, Settings2, Trash2, TrendingUp } from "lucide-react";
import { toast } from "sonner";
import { Bar, CartesianGrid, Cell, ComposedChart, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { ProfitSettings } from "@/lib/profit/config";
import type { DayRow, ProfitReport } from "@/lib/profit/engine";
import type { Forecast, ForecastSum } from "@/lib/profit/forecast";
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

type PresetKey = "today" | "yesterday" | "7" | "14" | "30" | "month" | "lastMonth" | "all" | "custom";
const PRESETS: { key: PresetKey; label: string }[] = [
  { key: "today", label: "Idag" },
  { key: "yesterday", label: "Igår" },
  { key: "7", label: "7 dagar" },
  { key: "14", label: "14 dagar" },
  { key: "30", label: "30 dagar" },
  { key: "month", label: "Denna månad" },
  { key: "lastMonth", label: "Förra månaden" },
  { key: "all", label: "Allt" },
];

// ─── Formatting ──────────────────────────────────────────────────────────────

const nf = (n: number, d = 0) => n.toLocaleString("sv-SE", { minimumFractionDigits: d, maximumFractionDigits: d });
/** $1 234 / −$263 — dollars, Swedish digit grouping. */
const usd = (n: number, d = 0) => `${n < -0.0049 ? "−" : ""}$${nf(Math.abs(n), d)}`;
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

/** Calendar range for a preset. N days = N full days up to yesterday, like Ads Manager. */
function rangeFor(key: PresetKey, today: string, first: string | null): { from: string; to: string } {
  const yesterday = addDays(today, -1);
  switch (key) {
    case "today": return { from: today, to: today };
    case "yesterday": return { from: yesterday, to: yesterday };
    case "7": case "14": case "30": return { from: addDays(today, -Number(key)), to: yesterday };
    case "month": return { from: `${today.slice(0, 8)}01`, to: today };
    case "lastMonth": {
      const end = addDays(`${today.slice(0, 8)}01`, -1);
      return { from: `${end.slice(0, 8)}01`, to: end };
    }
    case "all": return { from: first ?? addDays(today, -60), to: today };
    default: return { from: addDays(today, -30), to: yesterday };
  }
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

function WindowTile({ title, hint, row }: { title: string; hint: string; row: DayRow }) {
  const d = derive(row);
  return (
    <div className="rounded-xl border border-white/5 bg-[#111827] p-4">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[11px] uppercase tracking-wider text-slate-500">{title}</span>
        <span className="text-[10px] text-slate-600">{hint}</span>
      </div>
      <div className={`mt-1 text-2xl font-semibold tabular-nums ${profitColor(row.profit)}`}>{usd(row.profit)}</div>
      <div className="mt-2 grid grid-cols-3 gap-2 text-[11px]">
        <div><div className="text-slate-600">Intäkt</div><div className="text-slate-300 tabular-nums">{usd(row.revenue)}</div></div>
        <div><div className="text-slate-600">Annonser</div><div className="text-slate-300 tabular-nums">{usd(row.adSpend)}</div></div>
        <div><div className="text-slate-600">ROAS</div><div className={`tabular-nums ${roasColor(d.roasNew, d.beRoas)}`}>{ratio(d.roasNew)}</div></div>
      </div>
      <div className="mt-1.5 text-[11px] text-slate-600">
        {nf(row.newOrders)} nya · {nf(row.renewals)} förnyelser
      </div>
    </div>
  );
}

function Kpi({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: string }) {
  return (
    <div className="rounded-xl border border-white/5 bg-[#111827] p-4">
      <div className="text-[11px] uppercase tracking-wider text-slate-500">{label}</div>
      <div className={`mt-1 text-xl font-semibold tabular-nums ${tone ?? "text-white"}`}>{value}</div>
      {sub && <div className="mt-1 text-[11px] text-slate-500">{sub}</div>}
    </div>
  );
}

const inputCls = "w-full px-2 py-1.5 rounded bg-[#0a0e1a] border border-white/10 text-sm text-white tabular-nums focus:border-cyan-500/40 focus:outline-none";
const th = "text-right text-[10px] text-slate-500 uppercase tracking-wider px-3 py-2 whitespace-nowrap";
const td = "px-3 py-2 text-right tabular-nums text-sm whitespace-nowrap";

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

// ─── Forecast ────────────────────────────────────────────────────────────────

function ForecastTile({ title, hint, value, sum, perDay, rows }: { title: string; hint: string; value: number; sum?: Pick<ForecastSum, "days" | "renewalRevenue" | "newRevenue" | "adSpend">; perDay?: boolean; rows?: { label: string; value: number }[] }) {
  return (
    <div className="rounded-xl border border-white/5 bg-[#0a0e1a] p-4">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[11px] uppercase tracking-wider text-slate-500">{title}</span>
        <span className="text-[10px] text-slate-600">{hint}</span>
      </div>
      <div className={`mt-1 text-2xl font-semibold tabular-nums ${profitColor(value)}`}>{usd(value)}</div>
      {sum && (
        <div className="mt-2 grid grid-cols-3 gap-2 text-[11px]">
          <div><div className="text-slate-600">Förnyelser</div><div className="text-slate-300 tabular-nums">{usd(sum.renewalRevenue)}</div></div>
          <div><div className="text-slate-600">Nya ordrar</div><div className="text-slate-300 tabular-nums">{usd(sum.newRevenue)}</div></div>
          <div><div className="text-slate-600">Annonser</div><div className="text-slate-300 tabular-nums">{usd(sum.adSpend)}</div></div>
        </div>
      )}
      {rows && (
        <div className="mt-2 grid grid-cols-2 gap-2 text-[11px]">
          {rows.map((r) => (
            <div key={r.label}><div className="text-slate-600">{r.label}</div><div className={`tabular-nums ${profitColor(r.value)}`}>{usd(r.value)}</div></div>
          ))}
        </div>
      )}
      {sum && perDay && sum.days > 0 && <div className="mt-1.5 text-[11px] text-slate-600">{usd(value / sum.days)} per dag</div>}
    </div>
  );
}

function ForecastSection({ forecast: f, basis, onBasis, dimmed }: { forecast: Forecast; basis: Basis; onBasis: (b: Basis) => void; dimmed: boolean }) {
  const [showAll, setShowAll] = useState(false);
  const todayRow = f.days[0];
  const monthName = new Date(`${f.month.start}T12:00:00Z`).toLocaleDateString("sv-SE", { month: "long", timeZone: "UTC" });
  const running = useMemo(
    () => f.days.reduce<{ day: string; profit: number; cumulative: number }[]>((rows, d) => {
      const prev = rows.length ? rows[rows.length - 1].cumulative : 0;
      rows.push({ day: d.day, profit: Math.round(d.profit), cumulative: Math.round(prev + d.profit) });
      return rows;
    }, []),
    [f.days]
  );
  const visible = showAll ? f.days : f.days.slice(0, 8);
  const { first, later } = f.subs;
  const stale = f.subs.ageHours !== null && f.subs.ageHours > 36;

  return (
    <div className={`rounded-xl border border-white/5 bg-[#111827] overflow-hidden ${dimmed ? "opacity-60" : ""}`}>
      <div className="p-4 border-b border-white/5 flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h3 className="text-sm font-semibold text-white flex items-center gap-2"><TrendingUp className="h-4 w-4 text-cyan-400" /> Prognos: förväntat resultat dag för dag</h3>
          <p className="text-[11px] text-slate-500 mt-1">Förnyelser enligt Loops inplanerade dragningar. Nya ordrar och annonser på snittet för de senaste {basis} dagarna.</p>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="text-[11px] text-slate-500 mr-1">Snitt från</span>
          {([7, 14, 30] as Basis[]).map((b) => (
            <button key={b} onClick={() => onBasis(b)}
              className={`px-2.5 py-1 rounded text-xs border transition-all ${basis === b ? "bg-cyan-500/10 text-cyan-400 border-cyan-500/20" : "text-slate-400 border-white/5 hover:bg-white/[0.03]"}`}>
              {b} dagar
            </button>
          ))}
        </div>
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

      <div className="p-4 grid gap-3 grid-cols-1 sm:grid-cols-2 xl:grid-cols-4">
        <ForecastTile title="Idag väntas sluta på" hint={todayRow?.actualProfit !== null && todayRow ? `hittills ${usd(todayRow.actualProfit)}` : "pågår"} value={todayRow?.profit ?? 0}
          sum={todayRow ? { days: 1, renewalRevenue: todayRow.renewalRevenue, newRevenue: todayRow.newRevenue, adSpend: todayRow.adSpend } : undefined} />
        <ForecastTile title="Kommande 7 dagar" hint="från imorgon" value={f.next7.profit} sum={f.next7} perDay />
        <ForecastTile title="Kommande 28 dagar" hint="en hel dragningscykel" value={f.next28.profit} sum={f.next28} perDay />
        <ForecastTile title={`${monthName} väntas sluta på`} hint={`${nf(f.month.daysLeft)} dagar kvar`} value={f.month.expected}
          rows={[{ label: "Hittills, till och med igår", value: f.month.actual }, { label: "Idag och resten", value: f.month.ahead }]} />
      </div>

      {f.hasSubscriptions && (
        <div className="mx-4 mt-3 grid gap-px grid-cols-2 lg:grid-cols-4 rounded-lg overflow-hidden border border-white/5 bg-white/5">
          <div className="bg-[#0a0e1a] p-3"><div className="text-[10px] uppercase tracking-wider text-slate-500">MRR enligt Loop</div><div className="mt-0.5 text-base font-semibold text-white tabular-nums">{usd(f.subs.loopMrr ?? f.subs.mrr)}</div></div>
          <div className="bg-[#0a0e1a] p-3"><div className="text-[10px] uppercase tracking-wider text-slate-500">Aktiva prenumerationer</div><div className="mt-0.5 text-base font-semibold text-white tabular-nums">{nf(f.subs.active)}</div><div className="text-[11px] text-slate-600">{nf(f.subs.paused)} pausade · {nf(f.subs.failing)} med betalfel</div></div>
          <div className="bg-[#0a0e1a] p-3"><div className="text-[10px] uppercase tracking-wider text-slate-500">Inplanerat 28 dagar</div><div className="mt-0.5 text-base font-semibold text-white tabular-nums">{usd(f.next28.scheduledValue)}</div><div className="text-[11px] text-slate-600">{nf(f.next28.scheduled)} dragningar</div></div>
          <div className="bg-[#0a0e1a] p-3"><div className="text-[10px] uppercase tracking-wider text-slate-500">Väntas bli betalt</div><div className="mt-0.5 text-base font-semibold text-white tabular-nums">{usd(f.next28.renewalRevenue)}</div><div className="text-[11px] text-slate-600">{nf(f.next28.renewals)} dragningar · {pct(f.next28.scheduledValue > 0 ? f.next28.renewalRevenue / f.next28.scheduledValue : null)} av beloppet</div></div>
        </div>
      )}

      <div className="p-4">
        <div className="flex items-center justify-end mb-2">
          <span className="text-[11px] text-slate-500 flex items-center gap-3">
            <span className="flex items-center gap-1.5"><span className="inline-block h-2 w-2 rounded-sm" style={{ background: PLUS }} /> väntat plus</span>
            <span className="flex items-center gap-1.5"><span className="inline-block h-2 w-2 rounded-sm" style={{ background: MINUS }} /> väntat minus</span>
            <span className="flex items-center gap-1.5"><span className="inline-block h-0.5 w-4" style={{ background: TOTAL }} /> sammanlagt från idag</span>
          </span>
        </div>
        <ResponsiveContainer width="100%" height={220}>
          <ComposedChart data={running} margin={{ top: 5, right: 0, left: 0, bottom: 0 }}>
            <CartesianGrid strokeDasharray="3 3" stroke={INK.grid} vertical={false} />
            <XAxis dataKey="day" tick={{ fill: INK.muted, fontSize: 10 }} tickFormatter={(v) => `${Number(String(v).slice(8))}/${Number(String(v).slice(5, 7))}`} minTickGap={16} />
            <YAxis yAxisId="day" tick={{ fill: INK.muted, fontSize: 10 }} tickFormatter={(v) => usd(Number(v))} width={56} />
            <YAxis yAxisId="sum" orientation="right" tick={{ fill: INK.muted, fontSize: 10 }} tickFormatter={(v) => usd(Number(v))} width={60} />
            <Tooltip
              contentStyle={{ background: "#0f1629", border: "1px solid rgba(255,255,255,0.1)", borderRadius: 12, fontSize: 12 }}
              labelStyle={{ color: "#e2e8f0" }}
              labelFormatter={(v) => dayLabel(String(v))}
              formatter={(value, name) => [usd(Number(value)), name === "profit" ? "Väntad vinst" : "Sammanlagt"]}
              cursor={{ fill: "rgba(255,255,255,0.03)" }}
            />
            <ReferenceLine yAxisId="day" y={0} stroke={INK.axis} />
            <Bar yAxisId="day" dataKey="profit" radius={[3, 3, 0, 0]} maxBarSize={26} fillOpacity={0.7}>
              {running.map((x) => <Cell key={x.day} fill={x.profit >= 0 ? PLUS : MINUS} />)}
            </Bar>
            <Line yAxisId="sum" type="monotone" dataKey="cumulative" stroke={TOTAL} strokeWidth={2} dot={false} />
          </ComposedChart>
        </ResponsiveContainer>
      </div>

      <div className="overflow-x-auto border-t border-white/5">
        <table className="w-full">
          <thead>
            <tr className="border-b border-white/5">
              <th className={`${th} text-left`}>Dag</th>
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
            {visible.map((d, i) => (
              <tr key={d.day} className="border-b border-white/5 hover:bg-white/[0.02]">
                <td className={`${td} text-left text-slate-200`}>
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
                <td className={`${td} font-semibold ${profitColor(d.profit)}`}>{usd(d.profit)}</td>
                <td className={`${td} ${profitColor(running[i]?.cumulative ?? 0)}`}>{usd(running[i]?.cumulative ?? 0)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {f.days.length > 8 && (
        <div className="px-4 py-2 border-t border-white/5">
          <button onClick={() => setShowAll(!showAll)} className="text-xs text-cyan-400 hover:underline">
            {showAll ? "Visa bara den närmaste veckan" : `Visa alla ${nf(f.days.length)} dagar`}
          </button>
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
  const [preset, setPreset] = useState<PresetKey>("month");
  const [custom, setCustom] = useState<{ from: string; to: string } | null>(null);
  const [basis, setBasis] = useState<Basis>(30);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [showCampaigns, setShowCampaigns] = useState(false);
  const [oldestFirst, setOldestFirst] = useState(false);
  const autoSynced = useRef(false);
  // The latest request wins: a slow answer for an earlier period must not overwrite a newer one.
  const requestId = useRef(0);

  const today = data?.report.today ?? null;
  const first = data?.report.quality.firstOrderDay ?? null;
  const range = useMemo(() => {
    if (preset === "custom" && custom) return custom;
    if (!today) return null; // first load: the server picks the default (this month so far)
    return rangeFor(preset, today, first);
  }, [preset, custom, today, first]);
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
  const totals = report?.totals ?? null;
  const d = totals ? derive(totals) : null;
  const elapsedDays = report ? report.days.filter((x) => x.day <= report.today).length : 0;
  const periodLabel = preset === "custom" && range ? `${dayLabel(range.from)} – ${dayLabel(range.to)}` : PRESETS.find((p) => p.key === preset)?.label.toLowerCase() ?? "perioden";

  const chartData = useMemo(() => {
    if (!report) return [];
    const asc = [...report.days].filter((x) => x.day <= report.today).sort((a, b) => (a.day < b.day ? -1 : 1));
    return asc.reduce<{ day: string; profit: number; cumulative: number }[]>((rows, x) => {
      const prev = rows.length ? rows[rows.length - 1].cumulative : 0;
      rows.push({ day: x.day, profit: Math.round(x.profit), cumulative: Math.round(prev + x.profit) });
      return rows;
    }, []);
  }, [report]);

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
          <div className="grid gap-3 grid-cols-1 sm:grid-cols-2 xl:grid-cols-4">
            <WindowTile title="Idag" hint="pågår" row={data.overview.today} />
            <WindowTile title="Igår" hint={dayLabel(data.overview.yesterday.day)} row={data.overview.yesterday} />
            <WindowTile title="Senaste 7 dagarna" hint="hela dagar" row={data.overview.last7} />
            <WindowTile title="Denna månad" hint={`${nf(data.overview.monthDays)} dagar hittills`} row={data.overview.month} />
          </div>

          <div className="rounded-xl border border-white/5 bg-[#111827] p-3 flex items-center gap-2 flex-wrap">
            <span className="text-[11px] uppercase tracking-wider text-slate-500 mr-1">Period</span>
            {PRESETS.map((p) => (
              <button key={p.key} onClick={() => { setPreset(p.key); setCustom(null); }}
                className={`px-2.5 py-1 rounded text-xs border transition-all ${preset === p.key
                  ? "bg-cyan-500/10 text-cyan-400 border-cyan-500/20"
                  : "text-slate-400 border-white/5 hover:bg-white/[0.03]"}`}>
                {p.label}
              </button>
            ))}
            <span className="flex items-center gap-1.5 ml-auto">
              <input type="date" aria-label="Från" value={range?.from ?? report?.from ?? ""} max={today ?? undefined}
                onChange={(e) => { if (e.target.value) { setCustom({ from: e.target.value, to: (range?.to ?? report?.to ?? e.target.value) < e.target.value ? e.target.value : (range?.to ?? report?.to ?? e.target.value) }); setPreset("custom"); } }}
                className="px-2 py-1 rounded bg-[#0a0e1a] border border-white/10 text-xs text-white focus:border-cyan-500/40 focus:outline-none" />
              <span className="text-slate-600 text-xs">–</span>
              <input type="date" aria-label="Till" value={range?.to ?? report?.to ?? ""} max={today ?? undefined}
                onChange={(e) => { if (e.target.value) { setCustom({ from: (range?.from ?? report?.from ?? e.target.value) > e.target.value ? e.target.value : (range?.from ?? report?.from ?? e.target.value), to: e.target.value }); setPreset("custom"); } }}
                className="px-2 py-1 rounded bg-[#0a0e1a] border border-white/10 text-xs text-white focus:border-cyan-500/40 focus:outline-none" />
            </span>
            <span className="basis-full text-[11px] text-slate-600">
              7, 14 och 30 dagar räknar hela dagar till och med igår.
              {beforeFirst && first ? ` Ordrar finns från ${dayLabel(first)}; dagarna före visar bara annonskostnad.` : ""}
            </span>
          </div>

          {totals && d && (
            <div className={`grid gap-3 grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 ${loading ? "opacity-60" : ""}`}>
              <Kpi label="Vinst" value={usd(totals.profit)} tone={profitColor(totals.profit)}
                sub={`marginal ${pct(d.margin)}${elapsedDays > 1 ? ` · ${usd(totals.profit / elapsedDays)} per dag` : ""}`} />
              <Kpi label="Intäkt" value={usd(totals.revenue)}
                sub={`${nf(totals.orders)} ordrar · ${nf(totals.units)} st`} />
              <Kpi label="Annonser" value={usd(totals.adSpend)}
                sub={d.cpa !== null ? `${usd(d.cpa, 2)} per ny order` : "ingen annonskostnad"} />
              <Kpi label="ROAS, nya ordrar" value={ratio(d.roasNew)} tone={roasColor(d.roasNew, d.beRoas)}
                sub={`break-even ${ratio(d.beRoas)} · all intäkt ${ratio(d.mer)}`} />
              <Kpi label="Nya ordrar" value={nf(totals.newOrders)}
                sub={`${usd(totals.newRevenue)}${d.aovNew !== null ? ` · snitt ${usd(d.aovNew, 2)}` : ""}`} />
              <Kpi label="Förnyelser" value={nf(totals.renewals)}
                sub={`${usd(totals.renewalRevenue)} · ger ${usd(d.renewalContribution)} efter kostnader`} />
            </div>
          )}

          {report && totals && d && (
            <div className={`rounded-xl border border-white/5 bg-[#111827] overflow-hidden ${loading ? "opacity-60" : ""}`}>
              <div className="p-4 border-b border-white/5 flex items-center justify-between">
                <h3 className="text-sm font-semibold text-white">Dag för dag</h3>
                <span className="text-[11px] text-slate-500">{dayLabel(report.from)} – {dayLabel(report.to)}</span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full">
                  <thead>
                    <tr className="border-b border-white/5">
                      <th className={`${th} text-left`}>
                        <button onClick={() => setOldestFirst((v) => !v)} title={oldestFirst ? "Äldst först – klicka för nyast först" : "Nyast först – klicka för äldst först"}
                          className="inline-flex items-center gap-1 uppercase tracking-wider hover:text-slate-300">
                          Dag {oldestFirst ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />}
                        </button>
                      </th>
                      <th className={th}>Nya</th>
                      <th className={th}>Förnyelser</th>
                      <th className={th}>Intäkt</th>
                      <th className={th}>Återbetalt</th>
                      <th className={th}>Vara + frakt</th>
                      <th className={th}>Avgifter</th>
                      <th className={th}>Annonser</th>
                      <th className={th}>Fasta</th>
                      <th className={th}>Vinst</th>
                      <th className={th}>Marginal</th>
                      <th className={th}>ROAS</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr className="border-b border-white/10 bg-white/[0.02] font-semibold">
                      <td className={`${td} text-left text-white`}>Summa</td>
                      <td className={`${td} text-slate-200`}>{nf(totals.newOrders)}</td>
                      <td className={`${td} text-slate-200`}>{nf(totals.renewals)}</td>
                      <td className={`${td} text-white`}>{usd(totals.revenue)}</td>
                      <td className={`${td} text-slate-300`}>{totals.refunds + totals.chargebacks > 0 ? usd(-(totals.refunds + totals.chargebacks)) : "–"}</td>
                      <td className={`${td} text-slate-300`}>{usd(-totals.cogs)}</td>
                      <td className={`${td} text-slate-300`}>{usd(-(totals.fees + totals.subscriptionFee))}</td>
                      <td className={`${td} text-slate-300`}>{usd(-totals.adSpend)}</td>
                      <td className={`${td} text-slate-300`}>{totals.fixed > 0 ? usd(-totals.fixed) : "–"}</td>
                      <td className={`${td} ${profitColor(totals.profit)}`}>{usd(totals.profit)}</td>
                      <td className={`${td} ${profitColor(totals.profit)}`}>{pct(d.margin)}</td>
                      <td className={`${td} ${roasColor(d.roasNew, d.beRoas)}`}>{ratio(d.roasNew)}</td>
                    </tr>
                    {(oldestFirst ? [...report.days].reverse() : report.days).filter((x) => x.day <= report.today).map((x) => {
                      const dx = derive(x);
                      return (
                        <tr key={x.day} className="border-b border-white/5 hover:bg-white/[0.02]">
                          <td className={`${td} text-left text-slate-200`}>
                            {dayLabel(x.day)}
                            {x.partial && <span className="ml-2 px-1.5 py-0.5 rounded border border-cyan-500/20 bg-cyan-500/10 text-[10px] text-cyan-400">pågår</span>}
                          </td>
                          <td className={`${td} text-slate-300`}>{nf(x.newOrders)}</td>
                          <td className={`${td} text-slate-400`}>{nf(x.renewals)}</td>
                          <td className={`${td} text-slate-200`}>{usd(x.revenue)}</td>
                          <td className={`${td} text-slate-400`}>{x.refunds + x.chargebacks > 0 ? usd(-(x.refunds + x.chargebacks)) : "–"}</td>
                          <td className={`${td} text-slate-400`}>{usd(-x.cogs)}</td>
                          <td className={`${td} text-slate-400`}>{usd(-(x.fees + x.subscriptionFee))}</td>
                          <td className={`${td} text-slate-400`}>{usd(-x.adSpend)}</td>
                          <td className={`${td} text-slate-500`}>{x.fixed > 0 ? usd(-x.fixed, 2) : "–"}</td>
                          <td className={`${td} font-semibold ${profitColor(x.profit)}`}>{usd(x.profit)}</td>
                          <td className={`${td} ${profitColor(x.profit)}`}>{pct(dx.margin)}</td>
                          <td className={`${td} ${roasColor(dx.roasNew, d.beRoas)}`}>{ratio(dx.roasNew)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="p-3 border-t border-white/5 text-[11px] text-slate-600">
                Intäkt är exklusive moms. Avgifter är Shopifys faktiska betalavgift per order plus prenumerationsappens andel. ROAS är nya ordrars intäkt delat med annonskostnaden; färgen jämför mot periodens break-even ({ratio(d.beRoas)}).
              </div>
            </div>
          )}

          {chartData.length > 1 && (
            <div className="rounded-xl border border-white/5 bg-[#111827] p-4">
              <div className="flex items-center justify-between mb-2">
                <h3 className="text-sm font-semibold text-white">Vinst per dag</h3>
                <span className="text-[11px] text-slate-500 flex items-center gap-3">
                  <span className="flex items-center gap-1.5"><span className="inline-block h-2 w-2 rounded-sm" style={{ background: PLUS }} /> plus</span>
                  <span className="flex items-center gap-1.5"><span className="inline-block h-2 w-2 rounded-sm" style={{ background: MINUS }} /> minus</span>
                  <span className="flex items-center gap-1.5"><span className="inline-block h-0.5 w-4" style={{ background: TOTAL }} /> sammanlagt</span>
                </span>
              </div>
              <ResponsiveContainer width="100%" height={240}>
                <ComposedChart data={chartData} margin={{ top: 5, right: 0, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke={INK.grid} vertical={false} />
                  <XAxis dataKey="day" tick={{ fill: INK.muted, fontSize: 10 }} tickFormatter={(v) => `${Number(String(v).slice(8))}/${Number(String(v).slice(5, 7))}`} minTickGap={16} />
                  <YAxis yAxisId="day" tick={{ fill: INK.muted, fontSize: 10 }} tickFormatter={(v) => usd(Number(v))} width={56} />
                  <YAxis yAxisId="sum" orientation="right" tick={{ fill: INK.muted, fontSize: 10 }} tickFormatter={(v) => usd(Number(v))} width={60} />
                  <Tooltip
                    contentStyle={{ background: "#0f1629", border: "1px solid rgba(255,255,255,0.1)", borderRadius: 12, fontSize: 12 }}
                    labelStyle={{ color: "#e2e8f0" }}
                    labelFormatter={(v) => dayLabel(String(v))}
                    formatter={(value, name) => [usd(Number(value)), name === "profit" ? "Vinst" : "Sammanlagt"]}
                    cursor={{ fill: "rgba(255,255,255,0.03)" }}
                  />
                  <ReferenceLine yAxisId="day" y={0} stroke={INK.axis} />
                  <Bar yAxisId="day" dataKey="profit" radius={[3, 3, 0, 0]} maxBarSize={26}>
                    {chartData.map((x) => <Cell key={x.day} fill={x.profit >= 0 ? PLUS : MINUS} />)}
                  </Bar>
                  <Line yAxisId="sum" type="monotone" dataKey="cumulative" stroke={TOTAL} strokeWidth={2} dot={false} />
                </ComposedChart>
              </ResponsiveContainer>
            </div>
          )}

          {data.forecast && <ForecastSection forecast={data.forecast} basis={basis} onBasis={setBasis} dimmed={loading} />}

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
                        <th className={`${th} text-left`}>Kampanj</th>
                        <th className={th}>Annonskostnad i perioden</th>
                        <th className={`${th} text-left`}>Räknas</th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.campaigns.map((c) => (
                        <tr key={c.id} className="border-b border-white/5">
                          <td className={`${td} text-left ${c.included ? "text-slate-200" : "text-slate-500"}`}>{c.name}</td>
                          <td className={`${td} ${c.included ? "text-slate-300" : "text-slate-500"}`}>{usd(c.spend)}</td>
                          <td className={`${td} text-left`}>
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
