# Visitor gate: approve arena visitors from Telegram

A visitor who opens the arena on this machine (over Tailscale) waits on `/verify` with a short
code. The owner gets a Telegram message with the code, the visitor's metadata, and two signed
one-tap links, **Approve** and **Deny**. Approving moves the visitor's page into the arena within
about two seconds.

Off by default. With `VISITOR_GATE` unset the studio behaves exactly as before. The gate never
reads or writes the arena's rounds, votes or rankings: its requests live in their own git-ignored
file, `data/visitor-sessions.json`.

## How it works

There are two ways for the owner to let a visitor in. They can be used together.

**Typing the code (simplest; no Grafana or Telegram needed).** The visitor reads the code on
their waiting screen to the owner (on a call, say). The owner types it on their phone at
`/approve`, and the visitor's page moves on within two seconds. Typing it, rather than picking it
from a list, is the check that the person let in is the one on the call. `/approve` works only in
a browser holding the owner's pass (step 6; the owner link lands there). A visitor's pass lets
them use the studio but never lets them approve anyone.

```
visitor: /verify shows A94-U5C ── reads it out ──▶ owner's phone: /approve, types A94-U5C
                                                     │ POST /api/visitor/approve {code}
                                                     ▼   (owner pass + JSON body)
         /verify polls /api/visitor/status ◀── data/visitor-sessions.json: approved
```

**Paging through Grafana OnCall (SMS, a phone call, the Grafana IRM app).** With
`ONCALL_WEBHOOK_URL` set, every new request POSTs to an OnCall webhook integration
(`lib/visitor-oncall.ts`) carrying the code, the visitor's IP (with Cloudflare's country code behind a tunnel), a short browser label,
and the link `https://<public url>/approve?code=<code>`. OnCall runs the escalation chain it is
routed to, and the owner's own notification rules (Grafana: Profile → IRM) decide how they are
reached: push to the IRM app, SMS, a phone call that reads the code out. The page carries no
signed token, because SMS is plain text: the link opens `/approve` with the code filled in and the
waiting visitor shown, and still needs the owner's pass and a tap. When the request is approved,
declined or expires, a second POST with `state: "resolved"` closes the alert group, so OnCall stops
escalating. A failed POST is retried on the next tick.

```bash
# once; prints nothing secret, writes ONCALL_WEBHOOK_URL into the env file
node --env-file=<file with GRAFANA_SA_TOKEN> scripts/oncall-visitor-gate.mjs \
     --grafana https://<stack>.grafana.net --chain "<escalation chain>"
```

**Telegram, through Grafana Alerting**, for when the owner is not expecting anyone:

```
visitor ──/arena──▶ proxy.ts ── no pass ──▶ /verify (shows code, polls /api/visitor/status every 2 s)
                                              │ POST /api/visitor/session
                                              ▼
                          data/visitor-sessions.json   (pending, 15-minute TTL)
                                              │ lib/visitor-metrics.ts, OTLP/HTTP every 30 s
                                              ▼
              Grafana Cloud Prometheus: arena_visitor_pending{code, approve_url, …} = 1
                                              │ alert rule "Arena visitor waiting for approval" (30 s)
                                              ▼
              notification route gate=arena-visitor ─▶ Telegram contact point ─▶ owner's phone
                                              │ tap Approve (over Tailscale)
                                              ▼
              GET /api/visitor/grant?t=<signed>  → request approved, gauge pushed as 0 (alert resolves)
                                              │ next poll
                                              ▼
              /api/visitor/status sets the signed pass cookie → page goes to /arena
```

**Latency.** The visitor waits about 30–60 s for the message: one push interval plus one rule
evaluation. Grafana Alerting evaluates on a schedule. After the tap, the arena opens within two
seconds.

## Security

| Concern | What stops it |
|---|---|
| Forged or altered approval link | HMAC-SHA256 over a domain-separated payload (`grant.<body>`) with `VISITOR_GATE_SECRET` (≥ 32 chars), compared in constant time; each action (`approve`, `deny`, `owner`) is signed separately |
| Old link reused | The token expires with its request (15 min). A settled request cannot be re-settled: a second tap only reports what happened |
| An approved request id replayed later to mint passes | An approval turns into a pass only within 15 minutes of the tap; after that only the pass itself (12 h) counts |
| Open redirect via `/verify?next=` | `next` is resolved with `new URL()` and kept only if it stays on the same origin |
| Forged pass cookie | Same HMAC (`pass.<sid>.<exp>`), httpOnly, SameSite=Lax, Secure over HTTPS, 12 h (`VISITOR_PASS_HOURS`) |
| Visitor sends `Host: evil.example` so the owner taps a real token into an attacker's site | Links are built only from the configured `VISITOR_GATE_PUBLIC_URL`, never from the request |
| Telegram's link preview opens the approval link | Previews are disabled on the contact point, the link is on the tailnet (Telegram cannot reach it), and named preview fetchers (TelegramBot, Slackbot, …) are refused |
| A visitor floods the owner's phone | At most 10 requests wait at once (`429` after that); a denied visitor gets the refusal again for 15 minutes instead of a new code; an approved visitor who reloads is let in, not paged again |
| Misconfiguration | Gate on but no secret or public URL: nobody passes, existing passes included (fail closed), and `/verify` says the gate is not configured |
| Percent-encoded paths (`/audio/%61rena/…`) | The path is decoded and its slashes collapsed before the gate decides, because the file server decodes it too; a path that does not decode is gated |
| A visitor fakes who they are in the message | Host, browser and language come from the visitor and are labelled so. `Tailscale-User-Login` / `X-Forwarded-For` are shown as *unverified* unless `VISITOR_GATE_TRUST_PROXY_HEADERS=on`, which is only right when the studio is reachable solely through `tailscale serve` (bound to 127.0.0.1). URLs and domains in these fields are defanged so they never become links next to the real Approve link. Check the code with the visitor |

**Grafana sees the links.** The signed approve/deny URLs travel as metric labels, so anyone who
can query the stack's Prometheus can approve a waiting visitor for up to 15 minutes, provided they
can also reach the tailnet. That is acceptable for a one-owner stack. Do not reuse this design
where Grafana is shared.

**Scope.** `VISITOR_GATE_SCOPE=arena` (the default) gates the arena page, `/api/arena/*` and
`/audio/arena/*`; every other page and API is left as it is. Whenever visitors can reach the
studio at all, set `VISITOR_GATE_SCOPE=all` so the whole studio, including synthesis, is behind
the gate.

## Setup

### 1. Telegram bot

1. In Telegram, ask **@BotFather** for `/newbot` and keep the bot token.
2. Send the bot any message, then open
   `https://api.telegram.org/bot<token>/getUpdates` and read `message.chat.id`. That is the chat id.

### 2. Grafana Cloud

- **Metrics write token** (for the studio): Grafana Cloud portal → your stack → *OpenTelemetry*
  → *Configure*. Note the OTLP endpoint (`https://otlp-gateway-prod-<region>.grafana.net/otlp`),
  the instance ID, and a token with the `metrics:write` scope.
- **Service account token** (for the provisioning script): Administration → Users and access →
  Service accounts → add one with the *Editor* role, then add a token.

### 3. `.env.local` (git-ignored)

```bash
VISITOR_GATE=on
VISITOR_GATE_SCOPE=arena                      # or: all
VISITOR_GATE_SECRET=<openssl rand -base64 48>
VISITOR_GATE_PUBLIC_URL=https://<machine>.<tailnet>.ts.net   # what the phone opens
# VISITOR_PASS_HOURS=12   VISITOR_OWNER_PASS_DAYS=30
# VISITOR_GATE_TRUST_PROXY_HEADERS=on   # only if the studio is reachable solely via tailscale serve
# VISITOR_GATE_PROXY=cloudflare         # only behind a Cloudflare Tunnel (step 4b)

GRAFANA_OTLP_ENDPOINT=https://otlp-gateway-prod-<region>.grafana.net/otlp
GRAFANA_OTLP_INSTANCE_ID=<instance id>
GRAFANA_OTLP_TOKEN=<metrics:write token>

# only for scripts/grafana-visitor-gate.mjs
GRAFANA_URL=https://<stack>.grafana.net
GRAFANA_SA_TOKEN=<service account token>
TELEGRAM_BOT_TOKEN=<from BotFather>
TELEGRAM_CHAT_ID=<from getUpdates>
```

Restart `npm run dev` after editing it.

### 4. Reaching the studio from the phone

`VISITOR_GATE_PUBLIC_URL` must open on the phone. The simplest setup is `tailscale serve`, which
gives the machine a real certificate on its tailnet name (the dev server's own certificate is
self-signed, and a phone warns about it). It also adds the `Tailscale-User-Login` and
`X-Forwarded-For` headers that appear in the message. Those headers are trustworthy only if
nothing else can reach the dev server, so bind it to loopback
(`next dev --hostname 127.0.0.1 …`) before setting `VISITOR_GATE_TRUST_PROXY_HEADERS=on`:

```bash
tailscale serve --bg --https=443 https+insecure://localhost:3010
```

### 4b. Or: a public demo behind a Cloudflare Tunnel

For showing the studio to someone outside the tailnet (an interview, say), run a production build
on loopback and publish it through a Cloudflare Tunnel:

```bash
npm run build
npm run start:demo          # next start on 127.0.0.1:3011; only the tunnel can reach it
```

Put the gate settings in `.env.production.local` instead of `.env.local`: Next reads that file only
in production, so the local dev server stays ungated. There, set `VISITOR_GATE_SCOPE=all`,
`VISITOR_GATE_PUBLIC_URL=https://studio.<your-domain>`, `VISITOR_GATE_PROXY=cloudflare` and
`VISITOR_GATE_TRUST_PROXY_HEADERS=on`. Trusting the headers is right here because only the tunnel
can reach the loopback port and Cloudflare's edge sets `CF-Connecting-IP`/`CF-IPCountry` itself,
overwriting anything the visitor sends. The message then shows the visitor's IP and country, and a
`Tailscale-User-Login` header on such a request is dropped. Without `VISITOR_GATE_PROXY=cloudflare`
the CF headers are ignored, since anyone can send them. A shorter `VISITOR_PASS_HOURS` (e.g. 2)
suits a one-off demo. Put the Grafana and Telegram variables from step 3 in the same file and pass
`--env-file=.env.production.local` to the scripts in steps 5 and 6.

In this mode the approve and deny links are on the public internet, not on the tailnet. They are
still signed and single-purpose, and preview fetchers are refused, but anyone who can read the
alert's labels (your Grafana stack's metrics) can approve a waiting visitor. Keep that stack's
access to yourself.

Tunnel ingress, before the catch-all rule:

```yaml
  - hostname: studio.<your-domain>
    service: http://127.0.0.1:3011
```

then `cloudflared tunnel route dns <tunnel> studio.<your-domain>` and restart the tunnel. Until the
secret and public URL are set, the gate fails closed: every visitor gets "not configured".

### 5. Apply the alerting configuration

```bash
node --env-file=.env.local scripts/grafana-visitor-gate.mjs --dry-run   # shows every request, changes nothing
node --env-file=.env.local scripts/grafana-visitor-gate.mjs
```

This creates or updates the message template `arena_visitor`, the contact point
*Telegram – arena visitor gate*, the folder *Visitor gate* with the rule group `visitor-gate`,
and one notification route (`gate=arena-visitor`). The route is merged into the existing policy
tree: other routes are kept, and a tree it could not read is never overwritten.

The source of truth is `grafana/provisioning/alerting/visitor-gate.yaml`, which self-hosted
Grafana can load directly as file provisioning. The route fragment is in
`grafana/notification-route.yaml`. A `policies:` provisioning file would replace the whole tree,
so merge that fragment by hand on self-hosted Grafana.

### 6. Let yourself in

```bash
node --env-file=.env.local scripts/visitor-owner-link.mjs
```

This prints a link that works **once**, within 10 minutes. Opening it gives that browser a
30-day pass. The server records the link's nonce in `data/visitor-owner-grants.json`, so a
copy left in scrollback is worthless once it has been used.

## The alert, for building it in the UI instead

- **Query A** (Prometheus, instant):
  `max by (code, requested_at, host, forwarded_for, tailscale_user, user_agent, language, approve_url, deny_url) (arena_visitor_pending{job="voice-studio"})`
- **B**: Reduce A with *Last*, mode *Drop non-numeric*. **C**: Threshold B *is above* 0. Condition: C.
- Evaluate every 30 s, pending period 0 s. No data → **OK** (nobody waiting is the normal state).
  Error → Error.
- Label `gate=arena-visitor`. Notification route: that matcher, group by `alertname, code`,
  group wait 0 s, repeat 10 m.
- Contact point: Telegram, parse mode **None**, *disable web page preview* on, *disable resolved
  message* on, message `{{ template "arena_visitor.message" . }}` (the template is in the YAML).

## Code

`proxy.ts`, `lib/visitor-gate.ts` (tokens and config, no I/O), `lib/visitor-store.ts`
(requests on disk), `lib/visitor-metrics.ts` (OTLP push), `lib/visitor-http.ts`,
`app/api/visitor/{session,status,grant}`, `app/verify/page.tsx`.
