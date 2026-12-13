// Visitor gate (docs/visitor-gate.md): verification requests on disk, in
// data/visitor-sessions.json (git-ignored, beside the arena data but never mixed into it).
// Writes are serialised through one promise chain kept on globalThis, because Next.js bundles
// each route separately and every bundle would otherwise get its own copy of this module.

import fs from "fs/promises";
import path from "path";
import { MAX_PENDING, REQUEST_TTL_S, newCode, newSessionId } from "./visitor-gate";
import type { VisitorMeta, VisitorSession } from "./types";

export type { VisitorMeta, VisitorSession };

const FILE = path.join(process.cwd(), "data", "visitor-sessions.json");
const OWNER_FILE = path.join(process.cwd(), "data", "visitor-owner-grants.json");
/** Settled requests are kept this long for the record, then dropped. */
const KEEP_MS = 7 * 24 * 3600 * 1000;

export class TooManyPending extends Error {}

/**
 * An approved request can be turned into a pass for this long after approval, by the visitor's
 * own poll or a reload. After that only the pass itself counts: a request id kept from the
 * cookie cannot mint new passes for the 7 days the record is kept.
 */
export function claimable(s: VisitorSession, now = Date.now()): boolean {
  return s.status === "approved" && !!s.settledAt && now - Date.parse(s.settledAt) < REQUEST_TTL_S * 1000;
}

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
    // Still waiting, or approved while the tab was closed: the same request, not a second page.
    if (mine && (mine.status === "pending" || claimable(mine, now))) return { result: mine, changed: false };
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

/**
 * Approve or deny the waiting request whose code the owner typed (the /approve page). Only an
 * open request matches: codes are unique among pending requests, and an expired one is gone.
 */
export function settleByCode(code: string, status: "approved" | "denied"): Promise<VisitorSession | null> {
  return update((sessions, now) => {
    const s = sessions.find((x) => x.status === "pending" && x.code === code);
    if (!s) return { result: null, changed: false };
    s.status = status;
    s.settledAt = new Date(now).toISOString();
    s.reported = false;
    return { result: s, changed: true };
  });
}

/** How many visitors are waiting right now (shown on the owner's /approve page, codes withheld). */
export function pendingCount(): Promise<number> {
  return update((sessions) => ({ result: sessions.filter((s) => s.status === "pending").length, changed: false }));
}

/** What the OnCall pager still owes: new requests to page, settled ones whose page is still open. */
export function forOncall(): Promise<{ toPage: VisitorSession[]; toResolve: VisitorSession[] }> {
  return update((sessions) => ({
    result: {
      toPage: sessions.filter((s) => s.status === "pending" && !s.paged),
      toResolve: sessions.filter((s) => s.status !== "pending" && s.paged === "firing"),
    },
    changed: false,
  }));
}

export function markPaged(id: string, state: "firing" | "resolved"): Promise<void> {
  return update((sessions) => {
    const s = sessions.find((x) => x.id === id);
    if (!s || s.paged === state) return { result: undefined, changed: false };
    s.paged = state;
    return { result: undefined, changed: true };
  });
}

/** The open request with this code, for the owner's last look before letting it in. */
export function pendingByCode(code: string): Promise<VisitorSession | null> {
  return update((sessions) => ({ result: sessions.find((s) => s.status === "pending" && s.code === code) ?? null, changed: false }));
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

/**
 * Spend an owner pass link (scripts/visitor-owner-link.mjs): true the first time its nonce is
 * seen, false after, so a link left in scrollback or a chat is worthless once used.
 */
export function consumeOwnerGrant(nonce: string, exp: number): Promise<boolean> {
  return locked(async () => {
    let used: { nonce: string; exp: number }[] = [];
    try {
      const parsed = JSON.parse(await fs.readFile(OWNER_FILE, "utf-8")) as unknown;
      if (Array.isArray(parsed)) used = parsed as typeof used;
    } catch {
      // No file yet.
    }
    const now = Math.floor(Date.now() / 1000);
    used = used.filter((u) => u.exp >= now);
    if (used.some((u) => u.nonce === nonce)) return false;
    used.push({ nonce, exp });
    await fs.mkdir(path.dirname(OWNER_FILE), { recursive: true });
    const tmp = `${OWNER_FILE}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(used), "utf-8");
    await fs.rename(tmp, OWNER_FILE);
    return true;
  });
}
