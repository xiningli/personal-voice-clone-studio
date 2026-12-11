// Visitor gate (docs/visitor-gate.md). Off unless VISITOR_GATE=on: the studio then behaves
// exactly as before. On, the gated paths (the arena by default, the whole studio with
// VISITOR_GATE_SCOPE=all) need a signed pass cookie; a visitor without one is sent to /verify,
// where the owner approves them from Telegram. With the gate on and no VISITOR_GATE_SECRET or
// VISITOR_GATE_PUBLIC_URL, nobody passes (fail closed).

import { NextResponse, type NextRequest } from "next/server";
import { PASS_COOKIE, gateEnabled, gateReady, gated, verifyPass } from "@/lib/visitor-gate";

export function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  if (!gateEnabled() || !gated(pathname)) return NextResponse.next();
  // A misconfigured gate (no secret or public URL) honours no pass at all, old ones included.
  if (gateReady() && verifyPass(request.cookies.get(PASS_COOKIE)?.value)) return NextResponse.next();
  const page = request.method === "GET" && !pathname.startsWith("/api/") && !pathname.startsWith("/audio/");
  if (!page) {
    return NextResponse.json({ error: "This visitor is not verified yet.", verify: "/verify" }, { status: 401 });
  }
  // A relative Location: request.url carries the bind address (127.0.0.1:3011 behind a tunnel),
  // not the host the browser used, so an absolute URL built from it would point nowhere.
  const target = `/verify?${new URLSearchParams({ next: pathname + search })}`;
  return new NextResponse(null, { status: 307, headers: { Location: target } });
}

export const config = {
  // Everything but Next's own assets: which paths are gated is decided in gated(), at runtime,
  // because a matcher has to be a constant.
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
