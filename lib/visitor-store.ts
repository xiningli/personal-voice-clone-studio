// Visitor gate (docs/visitor-gate.md): verification requests on disk, in
// data/visitor-sessions.json (git-ignored, beside the arena data but never mixed into it).
// Writes are serialised through one promise chain kept on globalThis, because Next.js bundles
// each route separately and every bundle would otherwise get its own copy of this module.

import fs from "fs/promises";
import path from "path";
import { MAX_PENDING, REQUEST_TTL_S, newCode, newSessionId } from "./visitor-gate";

const FILE = path.join(process.cwd(), "data", "visitor-sessions.json");
/** Settled requests are kept this long for the record, then dropped. */
const KEEP_MS = 7 * 24 * 3600 * 1000;

export type VisitorStatus = "pending" | "approved" | "denied" | "expired";

export interface VisitorMeta {
  userAgent: string;
  language: string;
  host: string;
  /** X-Forwarded-For as received: set by `tailscale serve`, unverified otherwise. */
  forwardedFor: string;
  /** Tailscale-User-Login, set by `tailscale serve` for a tailnet user. */
  tailscaleUser: string;
}

export interface VisitorSession {
  id: string;
  code: string;
  status: VisitorStatus;
  createdAt: string;
  expiresAt: string;
  settledAt?: string;
  meta: VisitorMeta;
  /** The settled value (0) has been pushed to Grafana, so the alert can resolve. */
  reported?: boolean;
}

export class TooManyPending extends Error {}

const shared = globalThis as typeof globalThis & { __visitorStoreChain?: Promise<unknown> };

function locked<T>(fn: () => Promise<T>): Promise<T> {
  const run = (shared.__visitorStoreChain ?? Promise.resolve()).then(fn, fn);
  shared.__visitorStoreChain = run.catch(() => undefined);
  return run;
}

async function read(): Promise<VisitorSession[]> {
  try {
    const parsed = JSON.parse(await fs.readFile(FILE, "utf-8")) as unknown;
    return Array.isArray(parsed) ? (parsed as VisitorSession[]) : [];
  } catch {
    return [];
  }
}

async function write(sessions: VisitorSession[]): Promise<void> {
  await fs.mkdir(path.dirname(FILE), { recursive: true });
  const tmp = `${FILE}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(sessions, null, 2), "utf-8");
  await fs.rename(tmp, FILE);
}

/** Expire overdue requests and drop old settled ones; returns whether anything changed. */
function tidy(sessions: VisitorSession[], now: number): { sessions: VisitorSession[]; changed: boolean } {
  let changed = false;
  for (const s of sessions) {
    if (s.status === "pending" && Date.parse(s.expiresAt) <= now) {
      s.status = "expired";
      s.settledAt = new Date(now).toISOString();
      s.reported = false;
      changed = true;
    }
  }
  const kept = sessions.filter((s) => s.status === "pending" || !s.settledAt || now - Date.parse(s.settledAt) < KEEP_MS);
  return { sessions: kept, changed: changed || kept.length !== sessions.length };
}

async function update<T>(fn: (sessions: VisitorSession[], now: number) => { result: T; changed: boolean }): Promise<T> {
  return locked(async () => {
    const now = Date.now();
    const tidied = tidy(await read(), now);
    const { result, changed } = fn(tidied.sessions, now);
    if (changed || tidied.changed) await write(tidied.sessions);
    return result;
  });
}

export function getSession(id: string | undefined): Promise<VisitorSession | null> {
  return update((sessions) => ({ result: (id && sessions.find((s) => s.id === id)) || null, changed: false }));
}

/** The visitor's pending request if it is still open, otherwise a new one. */
export function requestAccess(existingId: string | undefined, meta: VisitorMeta): Promise<VisitorSession> {
  return update((sessions, now) => {
    const mine = existingId ? sessions.find((s) => s.id === existingId) : undefined;
    if (mine?.status === "pending") return { result: mine, changed: false };
    // A denied visitor sees the refusal for a while instead of paging the owner again at once.
    // (Clearing cookies gets round this; MAX_PENDING is the hard bound.)
    if (mine?.status === "denied" && mine.settledAt && now - Date.parse(mine.settledAt) < REQUEST_TTL_S * 1000) {
      return { result: mine, changed: false };
    }
    const pending = sessions.filter((s) => s.status === "pending");
    if (pending.length >= MAX_PENDING) throw new TooManyPending("Too many visitors are waiting; try again in a few minutes.");
    const taken = new Set(pending.map((s) => s.code));
    let code = newCode();
    while (taken.has(code)) code = newCode();
    const session: VisitorSession = {
      id: newSessionId(),
      code,
      status: "pending",
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + REQUEST_TTL_S * 1000).toISOString(),
      meta,
    };
    sessions.push(session);
    return { result: session, changed: true };
  });
}

/**
 * Approve or deny a pending request. A request already settled is returned unchanged, so a
 * second tap on the same link reports what happened instead of failing.
 */
export function settle(id: string, status: "approved" | "denied"): Promise<VisitorSession | null> {
  return update((sessions, now) => {
    const s = sessions.find((x) => x.id === id);
    if (!s || s.status !== "pending") return { result: s ?? null, changed: false };
    s.status = status;
    s.settledAt = new Date(now).toISOString();
    s.reported = false;
    return { result: s, changed: true };
  });
}

/** What the metrics pusher reports: every open request, and settled ones not yet reported. */
export function forMetrics(): Promise<{ pending: VisitorSession[]; settled: VisitorSession[] }> {
  return update((sessions) => ({
    result: {
      pending: sessions.filter((s) => s.status === "pending"),
      settled: sessions.filter((s) => s.status !== "pending" && s.reported === false),
    },
    changed: false,
  }));
}

export function markReported(ids: string[]): Promise<void> {
  if (!ids.length) return Promise.resolve();
  const wanted = new Set(ids);
  return update((sessions) => {
    let changed = false;
    for (const s of sessions) {
      if (wanted.has(s.id) && s.reported === false) {
        s.reported = true;
        changed = true;
      }
    }
    return { result: undefined, changed };
  });
}
