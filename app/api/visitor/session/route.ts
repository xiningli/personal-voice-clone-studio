import { NextRequest, NextResponse } from "next/server";
import { PASS_COOKIE, VISITOR_COOKIE, gateEnabled, gateReady, verifyPass } from "@/lib/visitor-gate";
import { TooManyPending, claimable, requestAccess } from "@/lib/visitor-store";
import { kick } from "@/lib/visitor-metrics";
import { metaFrom, setPassCookie, setVisitorCookie } from "@/lib/visitor-http";
import type { VisitorStateResponse } from "@/lib/types";

export const dynamic = "force-dynamic";

/**
 * Ask for access to the arena (docs/visitor-gate.md). Returns the visitor's open request, or
 * opens one: a short code to show on the waiting screen, and a pending gauge in Grafana that
 * becomes the owner's Telegram message.
 */
export async function POST(request: NextRequest) {
  if (!gateEnabled() || (gateReady() && verifyPass(request.cookies.get(PASS_COOKIE)?.value))) {
    return NextResponse.json<VisitorStateResponse>({ status: "approved" });
  }
  if (!gateReady()) {
    return NextResponse.json({ error: "The visitor gate is not configured on this server (VISITOR_GATE_SECRET, VISITOR_GATE_PUBLIC_URL)." }, { status: 503 });
  }
  try {
    const session = await requestAccess(request.cookies.get(VISITOR_COOKIE)?.value, metaFrom(request));
    kick(true);
    const response = NextResponse.json<VisitorStateResponse>({ status: session.status, code: session.code, expiresAt: session.expiresAt });
    setVisitorCookie(response, request, session.id);
    // Approved while the visitor was away (closed tab, reload): let them in, do not page again.
    if (claimable(session)) setPassCookie(response, request, session.id);
    return response;
  } catch (e) {
    if (e instanceof TooManyPending) return NextResponse.json({ error: e.message }, { status: 429 });
    throw e;
  }
}
