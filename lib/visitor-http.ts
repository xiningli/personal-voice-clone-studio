// Visitor gate (docs/visitor-gate.md): request/response helpers shared by the /api/visitor routes.

import type { NextRequest, NextResponse } from "next/server";
import { PASS_COOKIE, VISITOR_COOKIE, REQUEST_TTL_S, passSeconds, signPass } from "./visitor-gate";
import type { VisitorMeta } from "./visitor-store";

function behindCloudflare(): boolean {
  return (process.env.VISITOR_GATE_PROXY ?? "").trim().toLowerCase() === "cloudflare";
}

export function metaFrom(request: NextRequest): VisitorMeta {
  const h = request.headers;
  const base = {
    userAgent: h.get("user-agent") ?? "",
    language: (h.get("accept-language") ?? "").split(",")[0] ?? "",
    host: h.get("host") ?? "",
  };
  // Behind a Cloudflare Tunnel (VISITOR_GATE_PROXY=cloudflare) the edge sets CF-Connecting-IP
  // and CF-IPCountry, overwriting anything the visitor sent; X-Forwarded-For there may carry
  // visitor-supplied entries, and a Tailscale-User-Login is the visitor's own invention. In any
  // other setup the CF headers are the visitor's own and are ignored.
  const cfIp = behindCloudflare() ? h.get("cf-connecting-ip") : null;
  if (behindCloudflare()) {
    if (!cfIp) return { ...base, forwardedFor: "", tailscaleUser: "" };
    const country = h.get("cf-ipcountry");
    return { ...base, forwardedFor: country ? `${cfIp} (${country})` : cfIp, tailscaleUser: "" };
  }
  return { ...base, forwardedFor: h.get("x-forwarded-for") ?? "", tailscaleUser: h.get("tailscale-user-login") ?? "" };
}

/**
 * The origin the browser actually used. `request.url` in a route handler carries the bind
 * address (https://0.0.0.0:3010 under `next dev --hostname 0.0.0.0`), not the Host it was asked for.
 */
export function originOf(request: NextRequest): string {
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? request.nextUrl.host;
  return `${secure(request) ? "https" : "http"}://${host}`;
}

function secure(request: NextRequest): boolean {
  return request.nextUrl.protocol === "https:" || request.headers.get("x-forwarded-proto") === "https";
}

export function setVisitorCookie(response: NextResponse, request: NextRequest, sid: string): void {
  response.cookies.set(VISITOR_COOKIE, sid, {
    // The request lives REQUEST_TTL_S, and the deny cooldown and the approval claim window each
    // run another REQUEST_TTL_S from the tap: the cookie has to outlast both.
    httpOnly: true, sameSite: "lax", secure: secure(request), path: "/", maxAge: 2 * REQUEST_TTL_S,
  });
}

/** Issue the pass cookie proxy.ts checks. False when no secret is configured. */
export function setPassCookie(response: NextResponse, request: NextRequest, sid: string, owner = false): boolean {
  const ttl = passSeconds(owner);
  const pass = signPass(sid, Math.floor(Date.now() / 1000) + ttl);
  if (!pass) return false;
  response.cookies.set(PASS_COOKIE, pass, { httpOnly: true, sameSite: "lax", secure: secure(request), path: "/", maxAge: ttl });
  return true;
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ESCAPES[c]);

/** A small page for the owner's phone after tapping a link in Telegram. */
export function phonePage(title: string, body: string, tone: "ok" | "no" | "warn"): string {
  const colour = { ok: "#15803d", no: "#b91c1c", warn: "#b45309" }[tone];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(title)}</title></head>
<body style="font-family:system-ui,sans-serif;max-width:28rem;margin:18vh auto;padding:0 1.5rem;text-align:center;color:#111827">
<h1 style="font-size:1.4rem;color:${colour}">${escapeHtml(title)}</h1><p style="line-height:1.5">${body}</p></body></html>`;
}
