// Visitor gate (docs/visitor-gate.md): signed tokens and configuration. No I/O, so proxy.ts,
// the route handlers and the metrics pusher can all import it.
//
// Two kinds of token, both HMAC-SHA256 over a domain-separated payload with VISITOR_GATE_SECRET:
// - a *grant*: the one-time link in the owner's Telegram message (approve / deny one session),
//   or the owner's own pass link (`owner`). Opaque, single query parameter, expires.
// - a *pass*: the cookie an approved visitor carries; proxy.ts checks it on every arena request.

import path from "path";
import { CODE_CHARS } from "./visitor-code";
import { createHmac, randomBytes, randomInt, timingSafeEqual } from "crypto";

export const VISITOR_COOKIE = "arena_visitor";
export const PASS_COOKIE = "arena_pass";
/** How long a verification request (and its approval link) stays valid. */
export const REQUEST_TTL_S = 15 * 60;
/** At most this many requests wait at once, so nobody can flood the owner's phone. */
export const MAX_PENDING = 10;

export type GrantAction = "approve" | "deny" | "owner";
export interface Grant {
  sid: string;
  act: GrantAction;
  /** Unix seconds. */
  exp: number;
}

/**
 * What the gate covers. `arena` (default): the arena page, its API and its audio. `all`: the whole
 * studio, so a visitor cannot reach the voice profiles or synthesize in the owner's voice either.
 */
export function gateScope(): "arena" | "all" {
  return (process.env.VISITOR_GATE_SCOPE ?? "").trim().toLowerCase() === "all" ? "all" : "arena";
}

const ARENA_PATHS = [/^\/arena(\/|$)/, /^\/api\/arena(\/|$)/, /^\/audio\/arena(\/|$)/];

/** Whether a path needs a pass under the configured scope. The gate's own routes never do. */
export function gated(rawPathname: string): boolean {
  // Decide on the path the server will actually serve. The static file server decodes it, so
  // "/audio/%61rena/x.wav" and "/audio%2farena/x.wav" are /audio/arena/x.wav (measured: both
  // were served without a pass before this). A path that does not decode is gated (fail closed).
  let pathname: string;
  try {
    pathname = decodeURIComponent(rawPathname).replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  } catch {
    return true;
  }
  // Dot segments too: "/audio/x%2f..%2farena/y.wav" decodes to /audio/x/../arena/y.wav, which a
  // file handler resolves into /audio/arena. A path that climbs above the root is gated.
  pathname = path.posix.normalize(pathname);
  if (!pathname.startsWith("/") || pathname.startsWith("/..")) return true;
  // The gate's own pages and API, and Next's internals (assets, dev HMR), are never gated.
  // /approve checks the owner's pass itself, so a lapsed owner sees how to get a new one.
  if (/^\/(verify|approve|api\/visitor|_next)(\/|$)/.test(pathname) || pathname.startsWith("/__nextjs")) return false;
  return gateScope() === "all" || ARENA_PATHS.some((re) => re.test(pathname));
}

export function gateEnabled(): boolean {
  return (process.env.VISITOR_GATE ?? "").trim().toLowerCase() === "on";
}

function secret(): string | null {
  const s = process.env.VISITOR_GATE_SECRET ?? "";
  // A short secret is a misconfiguration, not a weaker gate: refuse it and fail closed.
  return s.length >= 32 ? s : null;
}

/**
 * True when tokens can be issued and checked. With the gate on and no secret or no public URL,
 * nobody gets in.
 */
export function gateReady(): boolean {
  return secret() !== null && publicBaseUrl() !== null;
}

function positive(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** How long a pass lasts: VISITOR_PASS_HOURS (12) for a visitor, VISITOR_OWNER_PASS_DAYS (30) for the owner. */
export function passSeconds(owner: boolean): number {
  const hours = owner ? positive(process.env.VISITOR_OWNER_PASS_DAYS, 30) * 24 : positive(process.env.VISITOR_PASS_HOURS, 12);
  return Math.round(hours * 3600);
}

/**
 * Base URL the owner's phone opens (the tailnet name), without a trailing slash. Configured,
 * never taken from the request: a visitor who sent `Host: evil.example` would otherwise have the
 * owner tap a valid approval token straight into their hands.
 */
export function publicBaseUrl(): string | null {
  const url = (process.env.VISITOR_GATE_PUBLIC_URL ?? "").trim().replace(/\/+$/, "");
  return /^https?:\/\/[^/]+/.test(url) ? url : null;
}

const nowS = () => Math.floor(Date.now() / 1000);

function mac(payload: string): string | null {
  const key = secret();
  return key ? createHmac("sha256", key).update(payload).digest("base64url") : null;
}

function sameString(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function signGrant(grant: Grant): string | null {
  const body = Buffer.from(JSON.stringify({ s: grant.sid, a: grant.act, e: grant.exp })).toString("base64url");
  const sig = mac(`grant.${body}`);
  return sig ? `${body}.${sig}` : null;
}

export function verifyGrant(token: string | null | undefined, now = nowS()): Grant | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const want = mac(`grant.${body}`);
  if (!want || !sameString(sig, want)) return null;
  try {
    const o = JSON.parse(Buffer.from(body, "base64url").toString("utf-8")) as { s?: unknown; a?: unknown; e?: unknown };
    if (typeof o.s !== "string" || typeof o.e !== "number") return null;
    if (o.a !== "approve" && o.a !== "deny" && o.a !== "owner") return null;
    if (o.e < now) return null;
    return { sid: o.s, act: o.a, exp: o.e };
  } catch {
    return null;
  }
}

export function signPass(sid: string, exp: number): string | null {
  const sig = mac(`pass.${sid}.${exp}`);
  return sig ? `${sid}.${exp}.${sig}` : null;
}

/** The session id a valid, unexpired pass belongs to; null otherwise. */
export function verifyPass(value: string | null | undefined, now = nowS()): string | null {
  if (!value) return null;
  const parts = value.split(".");
  if (parts.length !== 3) return null;
  const [sid, expText, sig] = parts;
  const exp = Number(expText);
  if (!sid || !Number.isInteger(exp) || exp < now) return null;
  const want = mac(`pass.${sid}.${exp}`);
  return want && sameString(sig, want) ? sid : null;
}

/** The pass id of the owner's own pass (scripts/visitor-owner-link.mjs); visitors get random ids. */
export const OWNER_SID = "owner";

/**
 * A typed code in canonical form: "a94u5c", "A94 U5C" and "a94-u5c" are all "A94-U5C".
 * Null when it cannot be one (wrong length, or a letter the alphabet never uses).
 */
export function normalizeCode(input: string): string | null {
  const raw = input.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (raw.length !== 6 || [...raw].some((c) => !CODE_ALPHABET.includes(c))) return null;
  return `${raw.slice(0, 3)}-${raw.slice(3)}`;
}

export function newSessionId(): string {
  return randomBytes(18).toString("base64url");
}

// No 0/O, 1/I/L: the code is read aloud or typed from a phone.
const CODE_ALPHABET = CODE_CHARS;
export { CODE_CHARS };

export function newCode(): string {
  let code = "";
  for (let i = 0; i < 6; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `${code.slice(0, 3)}-${code.slice(3)}`;
}
