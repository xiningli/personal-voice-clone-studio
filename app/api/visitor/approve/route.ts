import { NextRequest, NextResponse } from "next/server";
import { OWNER_SID, PASS_COOKIE, gateReady, normalizeCode, verifyPass } from "@/lib/visitor-gate";
import { pendingCount, settleByCode } from "@/lib/visitor-store";
import { kick } from "@/lib/visitor-metrics";
import type { VisitorApproveResponse } from "@/lib/types";

export const dynamic = "force-dynamic";

// The owner approves a visitor from their phone by typing the code the visitor reads out
// (docs/visitor-gate.md). Only the owner's own pass may do this: a visitor's pass lets them use
// the studio, never let others in. The pass cookie is SameSite=Lax and a JSON body is required,
// so another site cannot post here on the owner's behalf.

function isOwner(request: NextRequest): boolean {
  return gateReady() && verifyPass(request.cookies.get(PASS_COOKIE)?.value) === OWNER_SID;
}

export async function GET(request: NextRequest) {
  if (!isOwner(request)) return NextResponse.json<VisitorApproveResponse>({ owner: false }, { status: 403 });
  return NextResponse.json<VisitorApproveResponse>({ owner: true, pending: await pendingCount() });
}

export async function POST(request: NextRequest) {
  if (!isOwner(request)) {
    return NextResponse.json<VisitorApproveResponse>({ owner: false, error: "Only the owner's pass can approve visitors." }, { status: 403 });
  }
  if (!(request.headers.get("content-type") ?? "").includes("application/json")) {
    return NextResponse.json<VisitorApproveResponse>({ owner: true, error: "Expected a JSON body." }, { status: 415 });
  }
  const body = (await request.json().catch(() => null)) as { code?: unknown; action?: unknown } | null;
  const code = typeof body?.code === "string" ? normalizeCode(body.code) : null;
  if (!code) {
    return NextResponse.json<VisitorApproveResponse>({ owner: true, error: "A code is six letters and digits, like A94-U5C." }, { status: 400 });
  }
  const action = body?.action === "deny" ? "denied" : "approved";
  const session = await settleByCode(code, action);
  if (!session) {
    return NextResponse.json<VisitorApproveResponse>(
      { owner: true, result: "not-found", code, pending: await pendingCount() },
      { status: 404 },
    );
  }
  kick(true);
  const m = session.meta;
  return NextResponse.json<VisitorApproveResponse>({
    owner: true,
    result: action,
    code,
    pending: await pendingCount(),
    visitor: { from: m.forwardedFor || m.host, userAgent: m.userAgent.slice(0, 160), language: m.language.slice(0, 40) },
  });
}
