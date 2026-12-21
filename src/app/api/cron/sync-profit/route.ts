import { NextRequest, NextResponse } from "next/server";
import { syncProfit } from "@/lib/profit/sync";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

function isAuthorized(request: NextRequest): boolean {
  const cronSecret = (process.env.CRON_SECRET ?? "").trim();
  if (!cronSecret) return false;
  return request.headers.get("authorization") === `Bearer ${cronSecret}`;
}

/**
 * Nightly: store the day's orders and re-read five weeks of ad spend.
 * Shopify only shows the app 60 days of orders, so this is what keeps the history —
 * the page being closed for a while must not cost any days.
 */
export async function GET(request: NextRequest) {
  if (!(process.env.CRON_SECRET ?? "").trim()) {
    return NextResponse.json({ error: "Server configuration error" }, { status: 500 });
  }
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const result = await syncProfit({ adDays: 35 });
    return NextResponse.json({ ok: !!result && result.errors.length === 0, ...(result ?? { skipped: true }) });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Sync failed" },
      { status: 500 }
    );
  }
}
