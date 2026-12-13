#!/usr/bin/env node
// Visitor gate → Grafana OnCall (docs/visitor-gate.md): create or update the webhook integration
// that pages the owner when a visitor is waiting, route it to an existing escalation chain, and
// write its webhook URL into the studio's env file as ONCALL_WEBHOOK_URL. Secrets never print.
//
//   node --env-file=<file with GRAFANA_SA_TOKEN> scripts/oncall-visitor-gate.mjs \
//        --grafana https://<stack>.grafana.net [--chain "Page the owner"] [--env .env.production.local] [--dry-run]
//
// GRAFANA_SA_TOKEN (or GRAFANA_CLOUD_SA_TOKEN): a service-account token with the Admin role
// (OnCall's public API reads almost nothing with less). How the owner is reached (IRM app push,
// SMS, phone call) is their own notification rules in Grafana: Profile → IRM.

import { readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const dryRun = args.includes("--dry-run");
const grafana = (opt("grafana", process.env.GRAFANA_URL) ?? "").replace(/\/+$/, "");
const token = process.env.GRAFANA_SA_TOKEN || process.env.GRAFANA_CLOUD_SA_TOKEN || "";
const chainName = opt("chain", "Page the owner");
const envFile = opt("env", ".env.production.local");
const NAME = "voice-studio-visitors";

// Rendered by OnCall from the studio's webhook body (lib/visitor-oncall.ts: oncallPayload).
const TITLE = "Studio visitor {{ payload.code }} from {{ payload.ip }}";
const MESSAGE = [
  "Code: {{ payload.code }}",
  "IP: {{ payload.ip }}",
  "Browser: {{ payload.browser }}",
  "Language: {{ payload.language }}",
  "Requested: {{ payload.requested_at }}",
  "Approve: {{ payload.approve_url }}",
].join("\n");
const TEMPLATES = {
  // One alert group per request (alert_id, not the code: codes are reused once a request is
  // settled); the "resolved" POST closes it and stops the escalation.
  grouping_key: "{{ payload.alert_id }}",
  resolve_signal: '{{ payload.state == "resolved" }}',
  source_link: "{{ payload.approve_url }}",
  web: { title: TITLE, message: MESSAGE },
  mobile_app: { title: TITLE, message: "{{ payload.browser }} · {{ payload.language }}\nTap to open: {{ payload.approve_url }}" },
  sms: { title: "Studio visitor {{ payload.code }} from {{ payload.ip }}. Approve: {{ payload.approve_url }}" },
  phone_call: { title: "A visitor is waiting for your voice studio. The code is {{ payload.code_spoken }}. Again: {{ payload.code_spoken }}." },
  email: { title: TITLE, message: MESSAGE },
  slack: { title: TITLE, message: MESSAGE },
  telegram: { title: TITLE, message: MESSAGE },
};

if (dryRun) {
  console.log(JSON.stringify({ name: NAME, type: "webhook", chain: chainName, envFile, templates: TEMPLATES }, null, 2));
  process.exit(0);
}
if (!grafana || !token) {
  console.error("Need --grafana https://<stack>.grafana.net and GRAFANA_SA_TOKEN (or GRAFANA_CLOUD_SA_TOKEN) in the environment.");
  process.exit(1);
}

async function call(url, init = {}, headers = {}) {
  const res = await fetch(url, { ...init, headers: { "Content-Type": "application/json", ...headers }, signal: AbortSignal.timeout(20_000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${init.method ?? "GET"} ${new URL(url).pathname}: HTTP ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

// The OnCall API lives on its own host; the IRM plugin's settings name it.
const settings = await call(`${grafana}/api/plugins/grafana-irm-app/settings`, {}, { Authorization: `Bearer ${token}` });
const oncallBase = String(settings?.jsonData?.onCallApiUrl ?? "").replace(/\/+$/, "");
if (!oncallBase) throw new Error("The grafana-irm-app plugin settings carry no onCallApiUrl; is IRM enabled on this stack?");
const oc = (path, init) => call(`${oncallBase}/api/v1${path}`, init, { Authorization: token, "X-Grafana-URL": grafana });

const chains = (await oc(`/escalation_chains/?name=${encodeURIComponent(chainName)}`)).results ?? [];
if (!chains.length) throw new Error(`No escalation chain named "${chainName}" (pass --chain).`);
const chainId = chains[0].id;

const existing = ((await oc(`/integrations/?name=${encodeURIComponent(NAME)}`)).results ?? []).find((i) => i.name === NAME);
const body = { name: NAME, templates: TEMPLATES, default_route: { escalation_chain_id: chainId } };
const integration = existing
  ? await oc(`/integrations/${existing.id}/`, { method: "PUT", body: JSON.stringify(body) })
  : await oc(`/integrations/`, { method: "POST", body: JSON.stringify({ ...body, type: "webhook" }) });
console.log(`${existing ? "Updated" : "Created"} integration ${NAME} (${integration.id}) → escalation chain "${chainName}" (${chainId}).`);

const link = integration.link;
if (!link) throw new Error("OnCall returned no webhook link for the integration.");
// Upsert ONCALL_WEBHOOK_URL without printing it: anyone holding it can page the owner.
const lines = existsSync(envFile) ? readFileSync(envFile, "utf-8").split("\n") : [];
const at = lines.findIndex((l) => l.startsWith("ONCALL_WEBHOOK_URL="));
if (at >= 0) lines[at] = `ONCALL_WEBHOOK_URL=${link}`;
else lines.push(`ONCALL_WEBHOOK_URL=${link}`);
writeFileSync(envFile, lines.join("\n").replace(/\n*$/, "\n"), { mode: 0o600 });
chmodSync(envFile, 0o600);
console.log(`Wrote ONCALL_WEBHOOK_URL (${new URL(link).host}/…) to ${envFile}. Restart the studio to use it.`);
