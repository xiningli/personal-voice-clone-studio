// Visitor gate → Grafana OnCall (docs/visitor-gate.md, "Paging through Grafana OnCall"). Each new
// request POSTs to an OnCall webhook integration, which runs the owner's escalation chain (push
// to the Grafana IRM app, SMS, a phone call, by the owner's notification rules). Once the request
// is approved, declined or expired, a second POST with state "resolved" closes the alert group,
// so OnCall stops escalating. Off unless ONCALL_WEBHOOK_URL is set.
//
// The page carries no signed approval token: SMS is plain text. Its link opens /approve with the
// code filled in, which still needs the owner's pass and a tap.

import { createHash } from "node:crypto";
import { forOncall, markPaged } from "./visitor-store";
import { publicBaseUrl } from "./visitor-gate";
import { proxied, visitorText } from "./visitor-labels";
import type { VisitorSession } from "./types";
import { browserLabel } from "./visitor-code";

export function oncallUrl(): string | null {
  const raw = (process.env.ONCALL_WEBHOOK_URL ?? "").trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    // https only; plain http just for a loopback receiver (local testing).
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
    return url.protocol === "https:" || (url.protocol === "http:" && loopback) ? raw : null;
  } catch {
    return null;
  }
}

/** "A94-U5C" → "A, 9, 4, U, 5, C": a phone call reads it out one character at a time. */
export function spoken(code: string): string {
  return [...code.replace("-", "")].join(", ");
}

/**
 * One alert group per request. Codes are unique only among open requests, so a new visitor can
 * get the code of one whose "resolved" has not gone out yet; grouping by code would fold the new
 * page into that group and close it with the old one. The request id is the visitor's cookie, so
 * it is hashed rather than sent.
 */
export function alertId(session: VisitorSession): string {
  return createHash("sha256").update(`oncall.${session.id}`).digest("hex").slice(0, 16);
}

let warnedNoBase = false;

/** The webhook body; the integration's templates (scripts/oncall-visitor-gate.mjs) render it. */
export function oncallPayload(session: VisitorSession, state: "firing" | "resolved"): Record<string, string> {
  const m = session.meta;
  const base = publicBaseUrl();
  if (!base && !warnedNoBase) {
    // A relative link cannot be tapped from an SMS: send none rather than a dead one.
    console.warn("[visitor-gate] VISITOR_GATE_PUBLIC_URL is not set: OnCall pages carry no approve link");
    warnedNoBase = true;
  }
  return {
    alert_id: alertId(session),
    state,
    status: session.status,
    code: session.code,
    code_spoken: spoken(session.code),
    // Visitor-supplied headers are labelled and defanged exactly as in the Prometheus labels.
    ip: proxied(m.forwardedFor, 80) || proxied(m.tailscaleUser, 80) || "unknown",
    browser: browserLabel(m.userAgent),
    language: visitorText(m.language, 40),
    requested_at: session.createdAt,
    approve_url: base ? `${base}/approve?code=${encodeURIComponent(session.code)}` : "",
  };
}

async function post(url: string, body: Record<string, string>): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) console.warn(`[visitor-gate] OnCall webhook: HTTP ${res.status}`);
    return res.ok;
  } catch (e) {
    console.warn(`[visitor-gate] OnCall webhook failed: ${e instanceof Error ? e.message : e}`);
    return false;
  }
}

/**
 * Page new requests and resolve settled ones. Returns whether anything is still owed (a failed
 * POST is retried on the next tick), so the push loop keeps running until it is all sent.
 */
export async function syncOncall(): Promise<boolean> {
  const url = oncallUrl();
  if (!url) return false;
  const { toPage, toResolve } = await forOncall();
  // Resolves first, then new pages, each batch in parallel: one slow POST holds up no other.
  const send = async (s: VisitorSession, state: "firing" | "resolved"): Promise<boolean> => {
    if (!(await post(url, oncallPayload(s, state)))) return false;
    await markPaged(s.id, state);
    return true;
  };
  const resolved = await Promise.all(toResolve.map((s) => send(s, "resolved")));
  const paged = await Promise.all(toPage.map((s) => send(s, "firing")));
  return [...resolved, ...paged].some((ok) => !ok);
}
