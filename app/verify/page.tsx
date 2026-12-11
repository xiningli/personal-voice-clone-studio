"use client";

// Visitor gate waiting screen (docs/visitor-gate.md): shows the visitor's code while the owner
// approves it from Telegram, polls every two seconds, and moves on to the arena once approved.

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";

type Status = "loading" | "pending" | "approved" | "denied" | "expired" | "error";

const POLL_MS = 2000;

function safeNext(next: string | null): string {
  return next && next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/\\") ? next : "/arena";
}

function Waiting() {
  const next = safeNext(useSearchParams().get("next"));
  const [status, setStatus] = useState<Status>("loading");
  const [code, setCode] = useState("");
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const active = useRef(true);

  const enter = useCallback(() => {
    active.current = false;
    window.location.replace(next);
  }, [next]);

  const request = useCallback(async () => {
    setStatus("loading");
    setMessage("");
    try {
      const res = await fetch("/api/visitor/session", { method: "POST", cache: "no-store" });
      const data = (await res.json()) as { status?: Status; code?: string; expiresAt?: string; error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      if (data.status === "approved") return enter();
      setNow(Date.now());
      setCode(data.code ?? "");
      setExpiresAt(data.expiresAt ?? null);
      setStatus(data.status ?? "pending");
    } catch (e) {
      setStatus("error");
      setMessage(e instanceof Error ? e.message : "The request could not be sent.");
    }
  }, [enter]);

  useEffect(() => {
    void request();
  }, [request]);

  useEffect(() => {
    if (status !== "pending") return;
    const timer = setInterval(async () => {
      setNow(Date.now());
      try {
        const res = await fetch("/api/visitor/status", { cache: "no-store" });
        const data = (await res.json()) as { status?: Status | "none" };
        if (!active.current) return;
        if (data.status === "approved") enter();
        else if (data.status === "denied" || data.status === "expired") setStatus(data.status);
        else if (data.status === "none") setStatus("expired");
      } catch {
        // A missed poll is retried on the next tick.
      }
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [status, enter]);

  const minutes = expiresAt ? Math.max(0, Math.round((Date.parse(expiresAt) - now) / 60000)) : null;

  return (
    <div className="max-w-lg mx-auto mt-16 text-center space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-gray-900">Waiting for approval</h1>
        <p className="mt-2 text-sm text-gray-600">
          This studio is open by invitation. The owner has been sent this code and approves visitors from
          their phone.
        </p>
      </div>

      {status === "loading" && <p className="text-sm text-gray-500">Requesting a code…</p>}

      {(status === "pending" || status === "approved") && (
        <div className="rounded-2xl border border-indigo-200 bg-indigo-50 px-6 py-8 space-y-3">
          <p className="text-xs uppercase tracking-widest text-indigo-500">Your verification code</p>
          <p className="font-mono text-5xl font-bold tracking-[0.2em] text-indigo-900" aria-live="polite">{code}</p>
          <p className="text-sm text-indigo-700 flex items-center justify-center gap-2">
            <span className="inline-block h-2 w-2 rounded-full bg-indigo-500 animate-pulse" />
            Checking every few seconds; this page opens the arena by itself once approved.
          </p>
          {minutes !== null && <p className="text-xs text-indigo-500">The code is valid for about {minutes} more minute{minutes === 1 ? "" : "s"}.</p>}
        </div>
      )}

      {status === "denied" && (
        <div className="rounded-2xl border border-red-200 bg-red-50 px-6 py-6 text-sm text-red-800">
          The request for code <span className="font-mono font-semibold">{code}</span> was declined.
        </div>
      )}

      {(status === "expired" || status === "error") && (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 px-6 py-6 space-y-3 text-sm text-amber-800">
          <p>{status === "expired" ? "This code expired before it was approved." : message}</p>
          <button
            onClick={() => void request()}
            className="px-4 py-2 rounded-lg bg-indigo-600 text-white text-sm hover:bg-indigo-700 transition-colors"
          >
            Ask again
          </button>
        </div>
      )}
    </div>
  );
}

export default function VerifyPage() {
  return (
    <Suspense fallback={null}>
      <Waiting />
    </Suspense>
  );
}
