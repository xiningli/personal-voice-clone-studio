"use client";

// The owner's side of the visitor gate (docs/visitor-gate.md): the visitor reads out the code on
// their waiting screen, the owner types it here on their phone, and the visitor is let in within
// a poll (two seconds). Typing the code, rather than tapping it in a list, is the check that the
// person approved is the one on the call. Needs the owner's pass (scripts/visitor-owner-link.mjs).

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { VisitorApproveResponse } from "@/lib/types";

type Outcome =
  | { kind: "approved" | "denied"; code: string; visitor?: VisitorApproveResponse["visitor"] }
  | { kind: "not-found"; code: string }
  | { kind: "error"; message: string };

/** "a94u5c" → "A94-U5C" as it is typed, so the field reads like the visitor's screen. */
function formatTyped(input: string): string {
  const raw = input.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
  return raw.length > 3 ? `${raw.slice(0, 3)}-${raw.slice(3)}` : raw;
}

/** A short "Chrome on macOS"-style label; the full string stays in the record. */
function browserLabel(ua: string): string {
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "a browser";
  const os = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}

export default function ApprovePage() {
  const [owner, setOwner] = useState<boolean | null>(null);
  const [pending, setPending] = useState(0);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/visitor/approve", { cache: "no-store" });
      const data = (await res.json()) as VisitorApproveResponse;
      setOwner(data.owner);
      if (data.owner) setPending(data.pending ?? 0);
    } catch {
      // Keep the last state; the next tick retries.
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 3000);
    return () => clearInterval(timer);
  }, [refresh]);

  async function submit(action: "approve" | "deny") {
    if (code.replace("-", "").length !== 6 || busy) return;
    setBusy(true);
    try {
      const res = await fetch("/api/visitor/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, action }),
      });
      const data = (await res.json()) as VisitorApproveResponse;
      if (data.pending !== undefined) setPending(data.pending);
      if (data.result === "approved" || data.result === "denied") {
        setOutcome({ kind: data.result, code: data.code ?? code, visitor: data.visitor });
        setCode("");
      } else if (data.result === "not-found") {
        setOutcome({ kind: "not-found", code: data.code ?? code });
      } else {
        setOutcome({ kind: "error", message: data.error ?? `HTTP ${res.status}` });
        if (res.status === 403) setOwner(false);
      }
    } catch {
      setOutcome({ kind: "error", message: "The studio cannot be reached." });
    } finally {
      setBusy(false);
      input.current?.focus();
    }
  }

  if (owner === null) return <p className="mt-16 text-center text-sm text-gray-500">Checking…</p>;

  if (!owner) {
    return (
      <div className="max-w-md mx-auto mt-16 space-y-3 text-center">
        <h1 className="text-xl font-semibold text-gray-900">Owner only</h1>
        <p className="text-sm text-gray-600">
          This page approves visitors. Open your owner link on this phone first: run{" "}
          <code className="text-xs">scripts/visitor-owner-link.mjs</code> on the studio machine.
        </p>
      </div>
    );
  }

  const complete = code.replace("-", "").length === 6;
  return (
    <div className="max-w-md mx-auto mt-10 space-y-6 px-2">
      <div className="text-center">
        <h1 className="text-2xl font-semibold text-gray-900">Let a visitor in</h1>
        <p className="mt-2 text-sm text-gray-600">Type the code the visitor reads to you.</p>
        <p className="mt-1 text-xs text-gray-500" aria-live="polite">
          {pending === 0 ? "No one is waiting right now." : `${pending} visitor${pending === 1 ? " is" : "s are"} waiting.`}
        </p>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit("approve");
        }}
        className="space-y-3"
      >
        <input
          ref={input}
          value={code}
          onChange={(e) => {
            setCode(formatTyped(e.target.value));
            setOutcome(null);
          }}
          inputMode="text"
          autoCapitalize="characters"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          autoFocus
          placeholder="A94-U5C"
          aria-label="Visitor code"
          className="w-full rounded-2xl border border-indigo-200 bg-indigo-50 px-4 py-5 text-center font-mono text-4xl font-bold tracking-[0.2em] text-indigo-900 placeholder:text-indigo-200 focus:outline-none focus:ring-2 focus:ring-indigo-400"
        />
        <button
          type="submit"
          disabled={!complete || busy}
          className="w-full rounded-xl bg-indigo-600 py-4 text-lg font-semibold text-white disabled:opacity-40 hover:bg-indigo-700 transition-colors"
        >
          {busy ? "…" : "Let in"}
        </button>
        <button
          type="button"
          onClick={() => void submit("deny")}
          disabled={!complete || busy}
          className="w-full rounded-xl border border-gray-300 py-3 text-sm text-gray-700 disabled:opacity-40"
        >
          Decline
        </button>
      </form>

      {outcome && (
        <div
          role="status"
          className={`rounded-2xl px-5 py-4 text-sm ${
            outcome.kind === "approved"
              ? "border border-green-200 bg-green-50 text-green-900"
              : outcome.kind === "denied"
                ? "border border-gray-200 bg-gray-50 text-gray-800"
                : "border border-amber-200 bg-amber-50 text-amber-900"
          }`}
        >
          {outcome.kind === "approved" && (
            <>
              <p className="font-semibold">✓ {outcome.code} is in.</p>
              {outcome.visitor && (
                <p className="mt-1 text-xs">
                  {browserLabel(outcome.visitor.userAgent)}
                  {outcome.visitor.from ? ` · ${outcome.visitor.from}` : ""}
                  {outcome.visitor.language ? ` · ${outcome.visitor.language}` : ""}
                </p>
              )}
            </>
          )}
          {outcome.kind === "denied" && <p>{outcome.code} was declined.</p>}
          {outcome.kind === "not-found" && (
            <p>
              No one is waiting with <span className="font-mono font-semibold">{outcome.code}</span>. Check the code with
              them; an expired code needs a new one from their screen.
            </p>
          )}
          {outcome.kind === "error" && <p>{outcome.message}</p>}
        </div>
      )}

      <p className="text-center text-xs text-gray-500">
        <Link href="/arena" className="underline">
          Open the studio
        </Link>
      </p>
    </div>
  );
}
