import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { isFounderLevel } from "@/lib/access";
import { saveProfitSettings } from "@/lib/profit/sync";

export const dynamic = "force-dynamic";

/** Replace the cost assumptions. The body is the whole settings object; it is validated and clamped. */
export async function PUT(request: Request) {
  try {
    const session = await auth();
    if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    if (!isFounderLevel(session.user)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") return NextResponse.json({ error: "Ogiltig begäran" }, { status: 400 });
    const settings = await saveProfitSettings(body);
    return NextResponse.json({ settings });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Kunde inte spara" },
      { status: 500 }
    );
  }
}
