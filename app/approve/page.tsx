"use client";

// The owner's side of the visitor gate (docs/visitor-gate.md): the visitor reads out the code on
// their waiting screen, the owner types it here on their phone, and the visitor is let in within
// a poll (two seconds). Typing the code, rather than tapping it in a list, is the check that the
// person approved is the one on the call. Needs the owner's pass (scripts/visitor-owner-link.mjs).

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { VisitorApproveResponse } from "@/lib/types";
import { CODE_CHARS, browserLabel } from "@/lib/visitor-code";

type Outcome =
  | { kind: "approved" | "denied"; code: string; visitor?: VisitorApproveResponse["visitor"] }
  | { kind: "not-found"; code: string }
  | { kind: "error"; message: string };

/**
 * "a94u5c" → "A94-U5C" as it is typed, so the field reads like the visitor's screen. Characters
 * a code never uses (0, O, 1, I, L) are dropped and reported, so a misheard one is caught here.
 */
function formatTyped(input: string): { code: string; rejected: string } {
  const upper = input.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const rejected = [...new Set([...upper].filter((c) => !CODE_CHARS.includes(c)))].join(", ");
  const raw = [...upper].filter((c) => CODE_CHARS.includes(c)).join("").slice(0, 6);
  return { code: raw.length > 3 ? `${raw.slice(0, 3)}-${raw.slice(3)}` : raw, rejected };
}


export default function ApprovePage() {
  const [owner, setOwner] = useState<boolean | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [rejected, setRejected] = useState("");
  const [pending, setPending] = useState(0);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const input = useRef<HTMLInputElement>(null);
  // Opened from the OnCall page's link (/approve?code=A94-U5C): the code is filled in and the
  // visitor waiting with it is shown, so letting them in is one look and one tap.
  const [waiting, setWaiting] = useState<VisitorApproveResponse["visitor"] | "gone" | "invalid" | null>(null);
  // The code whose waiting visitor is shown; every refresh re-checks it, so the card disappears
  // once that visitor is let in some other way (Telegram) or their code expires.
  const lookup = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const asked = lookup.current;
      const res = await fetch(`/api/visitor/approve${asked ? `?code=${encodeURIComponent(asked)}` : ""}`, { cache: "no-store" });
      const data = (await res.json().catch(() => null)) as VisitorApproveResponse | null;
      if (!data) {
        setProblem(`The studio answered HTTP ${res.status}.`);
        return;
      }
      // A misconfigured gate is a server problem, not a missing owner pass.
      setProblem(res.status === 503 ? (data.error ?? "The visitor gate is not configured.") : null);
      setOwner(data.owner);
      if (data.owner) setPending(data.pending ?? 0);
      if (data.owner && asked && lookup.current === asked) {
        if (data.visitor) setWaiting(data.visitor);
        else if (data.result === "not-found") setWaiting("gone");
        else setWaiting("invalid");
      }
    } catch {
      setProblem("The studio cannot be reached; retrying.");
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 3000);
    return () => clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    const asked = new URLSearchParams(window.location.search).get("code");
    if (!asked) return;
    const typed = formatTyped(asked);
    setCode(typed.code);
    setRejected(typed.rejected);
    lookup.current = asked;
    void refresh();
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
        lookup.current = null;
        setWaiting(null);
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

  if (problem && !owner) return <p className="mt-16 text-center text-sm text-amber-700">{problem}</p>;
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
            lookup.current = null;
            setWaiting(null);
            const typed = formatTyped(e.target.value);
            setCode(typed.code);
            setRejected(typed.rejected);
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
        {waiting === "invalid" && (
          <p className="text-center text-xs text-amber-700">
            The code in this link is not a valid code. Ask the visitor to read theirs out.
          </p>
        )}
        {waiting === "gone" && (
          <p className="text-center text-xs text-amber-700">
            No one is waiting with this code any more (approved, declined or expired).
          </p>
        )}
        {waiting && typeof waiting === "object" && (
          <div className="rounded-xl border border-gray-200 bg-white px-4 py-3 text-sm text-gray-700">
            <p className="text-xs uppercase tracking-wider text-gray-400">Waiting with this code</p>
            <p className="mt-1 font-medium">{waiting.from || "address unknown"}</p>
            <p className="text-xs text-gray-500">
              {browserLabel(waiting.userAgent)}
              {waiting.language ? ` · ${waiting.language}` : ""}
              {waiting.requestedAt ? ` · since ${new Date(waiting.requestedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}
            </p>
          </div>
        )}
        {rejected && (
          <p className="text-center text-xs text-amber-700" role="alert">
            Codes never use 0, O, 1, I or L ({rejected} skipped). Ask them to spell it again.
          </p>
        )}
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
