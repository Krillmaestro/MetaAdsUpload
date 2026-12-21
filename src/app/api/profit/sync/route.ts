import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { isFounderLevel } from "@/lib/access";
import { syncProfit } from "@/lib/profit/sync";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Fetch new orders and ad spend now.
 * Body: { days?: number (ad spend window, default 4), ifStale?: boolean, full?: boolean }.
 */
export async function POST(request: Request) {
  try {
    const session = await auth();
    if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    if (!isFounderLevel(session.user)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    const body = (await request.json().catch(() => ({}))) as { days?: number; ifStale?: boolean; full?: boolean };
    const days = Math.min(Math.max(Number(body?.days) || 4, 1), 400);
    const result = await syncProfit({ adDays: days, ifStale: !!body?.ifStale, full: !!body?.full });
    if (!result) return NextResponse.json({ skipped: true });
    return NextResponse.json({ skipped: false, ...result });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Synk misslyckades" },
      { status: 500 }
    );
  }
}
