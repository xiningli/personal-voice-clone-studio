// Visitor gate (docs/visitor-gate.md): pending verification requests as a Prometheus gauge in
// Grafana Cloud, pushed over OTLP/HTTP (JSON). Grafana Alerting queries the gauge and sends the
// Telegram message; this process never talks to Telegram itself.
//
//   arena_visitor_pending{job="voice-studio", code, requested_at, host, forwarded_for,
//                         tailscale_user, user_agent, language, approve_url, deny_url} = 1 | 0
//
// 1 while the request is open, re-pushed every PUSH_MS so the series never goes stale; one
// final 0 once it is approved, denied or expired, so the alert resolves right away. Unset
// GRAFANA_OTLP_* means the gauge is not sent: the gate still works, only the phone stays quiet.

import { REQUEST_TTL_S, publicBaseUrl, signGrant } from "./visitor-gate";
import { forMetrics, markReported, type VisitorSession } from "./visitor-store";

const PUSH_MS = 30_000;
const SERVICE = "voice-studio";
export const METRIC = "arena_visitor_pending";

interface Target {
  url: string;
  auth: string;
}

function target(): Target | null {
  const endpoint = (process.env.GRAFANA_OTLP_ENDPOINT ?? "").trim().replace(/\/+$/, "");
  const user = (process.env.GRAFANA_OTLP_INSTANCE_ID ?? "").trim();
  const token = (process.env.GRAFANA_OTLP_TOKEN ?? "").trim();
  if (!endpoint || !user || !token) return null;
  return { url: `${endpoint}/v1/metrics`, auth: `Basic ${Buffer.from(`${user}:${token}`).toString("base64")}` };
}

/** The signed one-tap link for one action on one request; it expires with the request. */
export function grantUrl(session: VisitorSession, act: "approve" | "deny"): string {
  const exp = Math.floor(Date.parse(session.createdAt) / 1000) + REQUEST_TTL_S;
  const token = signGrant({ sid: session.id, act, exp });
  const base = publicBaseUrl();
  return token && base ? `${base}/api/visitor/grant?t=${token}` : "";
}

/**
 * Headers a visitor can set themselves. Defanged so none turns into a tappable link in the
 * plain-text Telegram message, where it would sit beside the real Approve link.
 */
export function visitorText(value: string, max: number): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/:\/\//g, ":∕∕").replace(/\./g, "․").slice(0, max);
}

/**
 * Tailscale-User-Login and X-Forwarded-For only mean something when every request arrives
 * through `tailscale serve`, which sets them. Reached directly, a visitor can send any value,
 * so they are shown as unverified unless VISITOR_GATE_TRUST_PROXY_HEADERS=on says otherwise.
 */
export function proxied(value: string, max: number): string {
  if (!value) return "";
  const trusted = (process.env.VISITOR_GATE_TRUST_PROXY_HEADERS ?? "").trim().toLowerCase() === "on";
  return trusted ? value.slice(0, max) : `unverified: ${visitorText(value, max)}`;
}

/** Label values exactly as Grafana will see them. Stable per request, so 1 and 0 land on one series. */
export function labels(session: VisitorSession): Record<string, string> {
  const m = session.meta;
  return {
    code: session.code,
    requested_at: session.createdAt,
    host: visitorText(m.host, 120),
    forwarded_for: proxied(m.forwardedFor, 120),
    tailscale_user: proxied(m.tailscaleUser, 120),
    user_agent: visitorText(m.userAgent, 160),
    language: visitorText(m.language, 60),
    approve_url: grantUrl(session, "approve"),
    deny_url: grantUrl(session, "deny"),
  };
}

export function otlpBody(points: { session: VisitorSession; value: 0 | 1 }[], now = Date.now()) {
  const attr = (key: string, value: string) => ({ key, value: { stringValue: value } });
  return {
    resourceMetrics: [
      {
        resource: { attributes: [attr("service.name", SERVICE)] },
        scopeMetrics: [
          {
            scope: { name: "visitor-gate" },
            metrics: [
              {
                name: METRIC,
                description: "1 while a visitor waits for approval to enter the voice arena; 0 once settled",
                gauge: {
                  dataPoints: points.map(({ session, value }) => ({
                    asInt: String(value),
                    timeUnixNano: `${now}000000`,
                    attributes: Object.entries(labels(session)).map(([k, v]) => attr(k, v)),
                  })),
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

const shared = globalThis as typeof globalThis & {
  __visitorMetrics?: { timer: ReturnType<typeof setInterval> | null; warned: boolean; busy: boolean; again: boolean };
};

function state() {
  shared.__visitorMetrics ??= { timer: null, warned: false, busy: false, again: false };
  return shared.__visitorMetrics;
}

async function push(): Promise<void> {
  const s = state();
  if (s.busy) {
    // The push in flight read its snapshot before this change: send another right after it.
    s.again = true;
    return;
  }
  s.busy = true;
  s.again = false;
  try {
    const { pending, settled } = await forMetrics();
    if (!pending.length && !settled.length) {
      if (s.timer) clearInterval(s.timer);
      s.timer = null;
      return;
    }
    // Something to report: the loop must be running, even if a push that saw an empty store
    // stopped it a moment ago.
    arm();
    const to = target();
    if (!to) {
      if (!s.warned) console.warn("[visitor-gate] GRAFANA_OTLP_* not set: pending requests are not sent to Grafana");
      s.warned = true;
      await markReported(settled.map((x) => x.id));
      return;
    }
    const body = otlpBody([...pending.map((session) => ({ session, value: 1 as const })), ...settled.map((session) => ({ session, value: 0 as const }))]);
    const res = await fetch(to.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: to.auth },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      console.warn(`[visitor-gate] Grafana OTLP push failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      return;
    }
    await markReported(settled.map((x) => x.id));
  } catch (e) {
    // A Grafana outage never blocks a visitor or the owner: the next tick tries again.
    console.warn(`[visitor-gate] Grafana OTLP push failed: ${e instanceof Error ? e.message : e}`);
  } finally {
    s.busy = false;
    if (s.again) void push();
  }
}

function arm(): void {
  const s = state();
  if (s.timer) return;
  s.timer = setInterval(() => void push(), PUSH_MS);
  s.timer.unref?.();
}

/**
 * Keep pushing while anything is open; `now` also pushes at once (a request opened or settled).
 * The visitor's polls call it without `now`, so a restarted server picks the loop back up.
 */
export function kick(now = false): void {
  const s = state();
  if (now || !s.timer) void push();
}
