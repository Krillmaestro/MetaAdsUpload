import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { isFounderLevel } from "@/lib/access";
import { addDays, isDay, todayInZone } from "@/lib/profit/dates";
import { getProfitState, loadForecast, loadOverview, loadReport } from "@/lib/profit/sync";
import { profitShopifyConfigured } from "@/lib/profit/shopify";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const STALE_AFTER_MS = 10 * 60 * 1000;

/**
 * The P&L for ?from=YYYY-MM-DD&to=YYYY-MM-DD (default: this month so far), plus the forecast,
 * whose daily averages come from the last ?basis=7|14|30 days. Reads only what is stored.
 */
export async function GET(request: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    if (!isFounderLevel(session.user)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    const { settings } = await getProfitState();
    const today = todayInZone(settings.timezone);
    const qFrom = request.nextUrl.searchParams.get("from");
    const qTo = request.nextUrl.searchParams.get("to");
    let to = isDay(qTo) ? qTo : today;
    let from = isDay(qFrom) ? qFrom : `${to.slice(0, 8)}01`;
    if (from > to) [from, to] = [to, from];
    // Keep one request bounded: at most two years of days.
    if (from < addDays(to, -730)) from = addDays(to, -730);

    const qBasis = Number(request.nextUrl.searchParams.get("basis"));
    const basis = [7, 14, 30].includes(qBasis) ? qBasis : 30;

    const [{ report, state }, overview, forecast] = await Promise.all([loadReport(from, to), loadOverview(), loadForecast(basis)]);
    const age = (d: Date | null) => (d ? Date.now() - d.getTime() : Infinity);
    return NextResponse.json({
      report,
      overview,
      forecast,
      settings: state.settings,
      sync: {
        ordersSyncedAt: state.ordersSyncedAt,
        adsSyncedAt: state.adsSyncedAt,
        lastError: state.lastError,
        shopifyConfigured: await profitShopifyConfigured(),
        stale: age(state.ordersSyncedAt) > STALE_AFTER_MS || age(state.adsSyncedAt) > STALE_AFTER_MS,
      },
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Kunde inte läsa profit-data" },
      { status: 500 }
    );
  }
}
