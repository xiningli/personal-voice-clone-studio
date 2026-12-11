#!/usr/bin/env node
// Visitor gate (docs/visitor-gate.md): print a one-time link that gives the owner's own browser
// a long pass (VISITOR_OWNER_PASS_DAYS, default 30), so the owner never waits at their own gate.
// Single use: the server records the link's nonce, and a second open is refused.
//
//   node --env-file=.env.local scripts/visitor-owner-link.mjs [base-url]
//
// With `qrencode` installed it also prints the link as a QR code, so a phone can scan it off the
// screen. The pass lands the phone on /approve, where the owner types visitors' codes.
//
// The token format must match signGrant in lib/visitor-gate.ts. The link expires in 10 minutes;
// until it is used, treat it like a password.

import { createHmac, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";

const secret = process.env.VISITOR_GATE_SECRET ?? "";
if (secret.length < 32) {
  console.error("VISITOR_GATE_SECRET is missing or shorter than 32 characters (see docs/visitor-gate.md).");
  process.exit(1);
}
const base = (process.argv[2] ?? process.env.VISITOR_GATE_PUBLIC_URL ?? "https://localhost:3010").replace(/\/+$/, "");
const exp = Math.floor(Date.now() / 1000) + 600;
// `s` carries a fresh nonce for an owner grant; the pass itself is issued to the id "owner".
const body = Buffer.from(JSON.stringify({ s: randomBytes(12).toString("base64url"), a: "owner", e: exp })).toString("base64url");
const sig = createHmac("sha256", secret).update(`grant.${body}`).digest("base64url");
const link = `${base}/api/visitor/grant?t=${body}.${sig}`;
console.log(link);
const qr = spawnSync("qrencode", ["-t", "ansiutf8", "-m", "2", link], { encoding: "utf-8" });
if (qr.status === 0) console.log(`\n${qr.stdout}\nScan with the phone camera. Works once, within 10 minutes.`);
