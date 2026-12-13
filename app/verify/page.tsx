"use client";

// Visitor gate waiting screen (docs/visitor-gate.md): shows the visitor's code while the owner
// approves it (typed on their phone, or from Telegram), polls every two seconds, and moves on to the arena once approved.

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import type { VisitorStateResponse, VisitorStatus } from "@/lib/types";

type Status = VisitorStatus | "lapsed" | "loading" | "error";

const POLL_MS = 2000;
/** Polls that may fail in a row (network, a server error page) before the screen says so. */
const MAX_FAILED_POLLS = 5;

/**
 * Where to go once approved: `next` resolved the way the browser will resolve it, and kept only
 * if it stays on this origin. A string check is not enough: browsers drop tabs and newlines, so
 * "/\t/evil.example" becomes "//evil.example", another site.
 */
function sameOriginTarget(next: string | null): string {
  if (!next) return "/arena";
  try {
    const url = new URL(next, window.location.origin);
    if (url.origin !== window.location.origin) return "/arena";
    // Back to this page (or an API) would only reload it, forever.
    if (/^\/(verify|api)(\/|$)/.test(url.pathname)) return "/arena";
    return url.pathname + url.search + url.hash;
  } catch {
    return "/arena";
  }
}

function Waiting() {
  const next = useSearchParams().get("next");
  const [status, setStatus] = useState<Status>("loading");
  const [code, setCode] = useState("");
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const active = useRef(true);

  const enter = useCallback(() => {
    active.current = false;
    window.location.replace(sameOriginTarget(next));
  }, [next]);

  const request = useCallback(async () => {
    setStatus("loading");
    setMessage("");
    try {
      const res = await fetch("/api/visitor/session", { method: "POST", cache: "no-store" });
      const data = (await res.json()) as VisitorStateResponse;
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      if (data.status === "approved") return enter();
      setNow(Date.now());
      setCode(data.code ?? "");
      setExpiresAt(data.expiresAt ?? null);
      setStatus(data.status === "none" ? "expired" : data.status);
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
    let failed = 0;
    const timer = setInterval(async () => {
      setNow(Date.now());
      let res: Response;
      let data: VisitorStateResponse | null = null;
      try {
        res = await fetch("/api/visitor/status", { cache: "no-store" });
        data = (await res.json().catch(() => null)) as VisitorStateResponse | null;
      } catch {
        res = new Response(null, { status: 0 });
      }
      if (!active.current) return;
      if (!res.ok || !data) {
        // A missed poll is retried; a server that keeps failing (a misconfigured gate, an error
        // page) must say so instead of spinning until the code runs out.
        failed += 1;
        if (failed >= MAX_FAILED_POLLS || (res.ok === false && res.status >= 500 && data?.error)) {
          setMessage(data?.error ?? (res.status ? `The server answered HTTP ${res.status}.` : "The server cannot be reached."));
          setStatus("error");
        }
        return;
      }
      failed = 0;
      if (data.status === "approved") enter();
      else if (data.status === "denied" || data.status === "expired" || data.status === "lapsed") setStatus(data.status);
      else if (data.status === "none") setStatus("expired");
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [status, enter]);

  const seconds = expiresAt ? Math.max(0, Math.floor((Date.parse(expiresAt) - now) / 1000)) : null;
  const remaining =
    seconds === null ? null : seconds < 60 ? `${seconds} second${seconds === 1 ? "" : "s"}` : `${Math.ceil(seconds / 60)} minutes`;

  return (
    <div className="max-w-lg mx-auto mt-16 text-center space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-gray-900">
          {status === "denied"
            ? "Request declined"
            : status === "expired" || status === "lapsed"
              ? "Code expired"
              : status === "error"
                ? "Something went wrong"
                : "Waiting for approval"}
        </h1>
        {(status === "loading" || status === "pending" || status === "approved") && (
          <p className="mt-2 text-sm text-gray-600">
            This studio is open by invitation. If you are talking to the owner, read them this code: they
            type it on their phone to let you in. Otherwise keep this page open while they approve it.
          </p>
        )}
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
          {remaining !== null && <p className="text-xs text-indigo-500">The code is valid for {seconds! < 60 ? "" : "up to "}{remaining} more.</p>}
        </div>
      )}

      {status === "denied" && (
        <div className="rounded-2xl border border-red-200 bg-red-50 px-6 py-6 text-sm text-red-800">
          The request for code <span className="font-mono font-semibold">{code}</span> was declined.
        </div>
      )}

      {(status === "expired" || status === "lapsed" || status === "error") && (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 px-6 py-6 space-y-3 text-sm text-amber-800">
          <p>
            {status === "expired"
              ? "This code expired before it was approved."
              : status === "lapsed"
                ? "Your request was approved, but this page did not pick it up in time. Ask again for a new code."
                : message}
          </p>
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
