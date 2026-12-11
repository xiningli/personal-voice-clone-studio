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
import { proxied, visitorText } from "./visitor-labels";
import { oncallUrl, syncOncall } from "./visitor-oncall";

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

/** OnCall paging, with its own failures reported as its own. True while anything is owed. */
async function oncallStep(): Promise<boolean> {
  try {
    return await syncOncall();
  } catch (e) {
    console.warn(`[visitor-gate] OnCall paging failed: ${e instanceof Error ? e.message : e}`);
    return true;
  }
}

/** The OTLP gauge push. True while there is something to report (the loop must keep running). */
async function otlpStep(): Promise<boolean> {
  const s = state();
  try {
    const { pending, settled } = await forMetrics();
    if (!pending.length && !settled.length) return false;
    const to = target();
    if (!to) {
      if (!s.warned && !oncallUrl()) console.warn("[visitor-gate] neither GRAFANA_OTLP_* nor ONCALL_WEBHOOK_URL is set: nobody is told about waiting visitors");
      s.warned = true;
      await markReported(settled.map((x) => x.id));
      return pending.length > 0;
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
      return true;
    }
    await markReported(settled.map((x) => x.id));
    return true;
  } catch (e) {
    // A Grafana outage never blocks a visitor or the owner: the next tick tries again.
    console.warn(`[visitor-gate] Grafana OTLP push failed: ${e instanceof Error ? e.message : e}`);
    return true;
  }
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
    // OnCall and OTLP side by side: a slow or failing one never holds the other back.
    const [oncallOwed, otlpOwed] = await Promise.all([oncallStep(), otlpStep()]);
    if (oncallOwed || otlpOwed) {
      // Something to report: the loop must be running, even if a push that saw an empty store
      // stopped it a moment ago.
      arm();
    } else {
      if (s.timer) clearInterval(s.timer);
      s.timer = null;
    }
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
