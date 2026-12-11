import { NextRequest, NextResponse } from "next/server";
import { PASS_COOKIE, VISITOR_COOKIE, gateEnabled, verifyPass } from "@/lib/visitor-gate";
import { claimable, getSession } from "@/lib/visitor-store";
import type { VisitorStateResponse } from "@/lib/types";
import { kick } from "@/lib/visitor-metrics";
import { setPassCookie } from "@/lib/visitor-http";

export const dynamic = "force-dynamic";

/**
 * The waiting screen polls this (docs/visitor-gate.md). Once the owner has approved the
 * request, the response carries the pass cookie and the page moves on to the arena.
 */
export async function GET(request: NextRequest) {
  if (!gateEnabled() || verifyPass(request.cookies.get(PASS_COOKIE)?.value)) {
    return NextResponse.json<VisitorStateResponse>({ status: "approved" });
  }
  const session = await getSession(request.cookies.get(VISITOR_COOKIE)?.value);
  if (!session) return NextResponse.json<VisitorStateResponse>({ status: "none" });
  if (session.status === "pending") kick();
  // An approval only turns into a pass within its claim window; an old request id is spent.
  const status = session.status === "approved" && !claimable(session) ? "expired" : session.status;
  const response = NextResponse.json<VisitorStateResponse>({ status, code: session.code, expiresAt: session.expiresAt });
  if (status === "approved" && !setPassCookie(response, request, session.id)) {
    return NextResponse.json({ error: "The visitor gate is not configured on this server." }, { status: 503 });
  }
  return response;
}
