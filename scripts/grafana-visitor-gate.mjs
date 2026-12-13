#!/usr/bin/env node
// Visitor gate (docs/visitor-gate.md): apply grafana/provisioning/alerting/visitor-gate.yaml and
// grafana/notification-route.yaml to a Grafana (Cloud) stack via the alerting provisioning API.
//
//   node --env-file=.env.local scripts/grafana-visitor-gate.mjs            # apply
//   node --env-file=.env.local scripts/grafana-visitor-gate.mjs --dry-run  # print, change nothing
//
// Env: GRAFANA_URL (https://<stack>.grafana.net), GRAFANA_SA_TOKEN (service account, Editor or
// alerting writer), TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, optional GRAFANA_PROM_UID (looked up
// otherwise). Idempotent: re-running updates the same template, contact point, folder, rule
// group and route. The rest of the policy tree is left as it is.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const dryRun = process.argv.includes("--dry-run");
const env = (name, required = true) => {
  const v = (process.env[name] ?? "").trim();
  if (!v && required && !dryRun) {
    console.error(`${name} is not set (see docs/visitor-gate.md).`);
    process.exit(1);
  }
  return v;
};

const GRAFANA_URL = env("GRAFANA_URL").replace(/\/+$/, "");
const TOKEN = env("GRAFANA_SA_TOKEN");
const SECRET_NAMES = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"];

async function api(method, route, body) {
  if (dryRun && method !== "GET") {
    console.log(`\n${method} ${route}\n${redact(JSON.stringify(body, null, 2))}`);
    return {};
  }
  if (dryRun && !GRAFANA_URL) return null;
  const res = await fetch(`${GRAFANA_URL}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
      // Keep what this script creates editable in the Grafana UI.
      "X-Disable-Provenance": "true",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (method === "GET" && res.status === 404) return null;
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${route}: HTTP ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

function redact(text) {
  let out = text;
  for (const name of SECRET_NAMES) {
    const v = process.env[name];
    if (v) out = out.split(v).join(`<${name}>`);
  }
  return out;
}

/** ${VAR} substitution, the same syntax Grafana's own file provisioning uses. */
function substitute(text, values) {
  return text.replace(/\$\{([A-Z0-9_]+)\}/g, (match, name) => {
    if (name in values) return values[name];
    const v = process.env[name];
    if (v === undefined || v === "") {
      if (dryRun) return `<${name}>`;
      throw new Error(`${name} is referenced in the provisioning file but not set`);
    }
    return v;
  });
}

/** "30s", "1m", "1h" (or a bare number of seconds) as seconds; anything else is an error. */
function durationSeconds(value) {
  const m = /^(\d+)\s*([smh]?)$/.exec(String(value).trim());
  if (!m) throw new Error(`Unsupported rule-group interval: ${value} (use e.g. 30s, 1m)`);
  return Number(m[1]) * { "": 1, s: 1, m: 60, h: 3600 }[m[2]];
}

async function promUid() {
  const given = env("GRAFANA_PROM_UID", false);
  if (given) return given;
  const sources = (await api("GET", "/api/datasources")) ?? [];
  const prom = sources.filter((d) => d.type === "prometheus");
  const cloud = prom.find((d) => /^grafanacloud-.*-prom$/.test(d.name)) ?? prom[0];
  if (!cloud) {
    if (dryRun) return "<GRAFANA_PROM_UID>";
    throw new Error("No Prometheus data source found; set GRAFANA_PROM_UID");
  }
  console.log(`Prometheus data source: ${cloud.name} (${cloud.uid})`);
  return cloud.uid;
}

async function main() {
  const values = { GRAFANA_PROM_UID: await promUid() };
  const file = yaml.load(substitute(readFileSync(path.join(root, "grafana/provisioning/alerting/visitor-gate.yaml"), "utf-8"), values));
  const { route } = yaml.load(readFileSync(path.join(root, "grafana/notification-route.yaml"), "utf-8"));

  // 1. Message template.
  for (const t of file.templates) {
    const current = await api("GET", `/api/v1/provisioning/templates/${encodeURIComponent(t.name)}`);
    await api("PUT", `/api/v1/provisioning/templates/${encodeURIComponent(t.name)}`, {
      template: t.template,
      ...(current?.version ? { version: current.version } : {}),
    });
    console.log(`template ${t.name}: ${current ? "updated" : "created"}`);
  }

  // 2. Telegram contact point.
  const existing = (await api("GET", "/api/v1/provisioning/contact-points")) ?? [];
  for (const cp of file.contactPoints) {
    for (const r of cp.receivers) {
      const body = { uid: r.uid, name: cp.name, type: r.type, settings: r.settings, disableResolveMessage: r.disableResolveMessage ?? false };
      const found = existing.find((e) => e.uid === r.uid);
      if (found) await api("PUT", `/api/v1/provisioning/contact-points/${r.uid}`, body);
      else await api("POST", "/api/v1/provisioning/contact-points", body);
      console.log(`contact point ${cp.name}: ${found ? "updated" : "created"}`);
    }
  }

  // 3. Folder and rule group.
  for (const g of file.groups) {
    const folderUid = "visitor-gate";
    const folder = await api("GET", `/api/folders/${folderUid}`);
    if (!folder) await api("POST", "/api/folders", { uid: folderUid, title: g.folder });
    const seconds = durationSeconds(g.interval);
    await api("PUT", `/api/v1/provisioning/folder/${folderUid}/rule-groups/${encodeURIComponent(g.name)}`, {
      title: g.name,
      folderUid,
      interval: seconds,
      rules: g.rules.map((rule) => ({ ...rule, folderUID: folderUid, ruleGroup: g.name, orgID: g.orgId ?? 1 })),
    });
    console.log(`rule group ${g.folder}/${g.name}: applied (${g.rules.length} rule)`);
  }

  // 4. Notification route, merged into the existing tree: only a route with the same matcher is
  // replaced, so policies other than this one are never touched.
  const current = await api("GET", "/api/v1/provisioning/policies");
  // Never PUT a tree this script did not read: that would replace the owner's real policies.
  if (!current && !dryRun) throw new Error("Could not read the notification policy tree; nothing was changed.");
  const tree = current ?? { receiver: "<existing default receiver>", routes: [] };
  const key = JSON.stringify(route.object_matchers);
  const others = (tree.routes ?? []).filter((r) => JSON.stringify(r.object_matchers ?? []) !== key);
  await api("PUT", "/api/v1/provisioning/policies", { ...tree, routes: [route, ...others] });
  console.log(`notification route gate=arena-visitor: placed first of ${others.length + 1} top-level routes`);

  console.log(dryRun ? "\nDry run: nothing was changed." : "\nDone. Open Alerting → Alert rules → Visitor gate to see it.");
}

main().catch((e) => {
  console.error(redact(e instanceof Error ? e.message : String(e)));
  process.exit(1);
});
