// Visitor gate (docs/visitor-gate.md). Off unless VISITOR_GATE=on: the studio then behaves
// exactly as before. On, the gated paths (the arena by default, the whole studio with
// VISITOR_GATE_SCOPE=all) need a signed pass cookie; a visitor without one is sent to /verify,
// where the owner approves them from Telegram. With the gate on and no VISITOR_GATE_SECRET or
// VISITOR_GATE_PUBLIC_URL, nobody passes (fail closed).

import { NextResponse, type NextRequest } from "next/server";
import { PASS_COOKIE, gateEnabled, gateReady, gated, publicBaseUrl, verifyPass } from "@/lib/visitor-gate";
import { originOf } from "@/lib/visitor-http";

export function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  if (!gateEnabled() || !gated(pathname)) return NextResponse.next();
  // A misconfigured gate (no secret or public URL) honours no pass at all, old ones included.
  if (gateReady() && verifyPass(request.cookies.get(PASS_COOKIE)?.value)) return NextResponse.next();
  const page = request.method === "GET" && !pathname.startsWith("/api/") && !pathname.startsWith("/audio/");
  if (!page) {
    return NextResponse.json({ error: "This visitor is not verified yet.", verify: "/verify" }, { status: 401 });
  }
  // request.url carries the bind address (127.0.0.1:3011 behind a tunnel), not the host the
  // browser used, and Next refuses a relative Location here: build it from the request's Host.
  // The configured public URL when there is one; the Host (and X-Forwarded-Host) a client sends
  // could otherwise name any site.
  const url = new URL("/verify", publicBaseUrl() ?? originOf(request));
  url.searchParams.set("next", pathname + search);
  return NextResponse.redirect(url);
}

export const config = {
  // Everything but Next's own assets: which paths are gated is decided in gated(), at runtime,
  // because a matcher has to be a constant.
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
