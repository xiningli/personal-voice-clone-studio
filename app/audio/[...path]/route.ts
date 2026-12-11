import fs from "fs/promises";
import { createReadStream } from "fs";
import path from "path";
import { Readable } from "stream";
import type { NextRequest } from "next/server";

// `next start` serves only the public/ files that existed when it started, so audio written
// at runtime (arena candidates, generations, uploads) would 404 in production and the player
// would show 0:00. Files present at startup are still served by the static handler; this
// route serves the rest. The visitor gate (proxy.ts) sees the same /audio/... path either way.

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const AUDIO_ROOT = path.join(process.cwd(), "public", "audio");
const TYPES: Record<string, string> = {
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".webm": "audio/webm",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
};

async function locate(parts: string[]): Promise<{ file: string; size: number; type: string } | null> {
  const file = path.resolve(AUDIO_ROOT, ...parts);
  if (!file.startsWith(AUDIO_ROOT + path.sep)) return null;
  const type = TYPES[path.extname(file).toLowerCase()];
  if (!type) return null;
  try {
    const st = await fs.stat(file);
    return st.isFile() ? { file, size: st.size, type } : null;
  } catch {
    return null;
  }
}

/** Parse a single "bytes=a-b" range; null when absent, "bad" when unsatisfiable. */
function parseRange(header: string | null, size: number): { start: number; end: number } | null | "bad" {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return "bad";
  let start: number;
  let end: number;
  if (m[1] === "") {
    const suffix = Number(m[2]);
    if (suffix === 0) return "bad";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start > end || start >= size) return "bad";
  return { start, end };
}

async function serve(request: NextRequest, params: Promise<{ path: string[] }>, head: boolean): Promise<Response> {
  const found = await locate((await params).path);
  if (!found) return new Response("Not found", { status: 404 });
  const base = {
    "Content-Type": found.type,
    "Accept-Ranges": "bytes",
    // Personal audio: never let a shared cache keep it.
    "Cache-Control": "private, no-cache",
  };
  const range = parseRange(request.headers.get("range"), found.size);
  if (range === "bad") {
    return new Response(null, { status: 416, headers: { ...base, "Content-Range": `bytes */${found.size}` } });
  }
  const { start, end } = range ?? { start: 0, end: found.size - 1 };
  const headers = { ...base, "Content-Length": String(end - start + 1) } as Record<string, string>;
  if (range) headers["Content-Range"] = `bytes ${start}-${end}/${found.size}`;
  const status = range ? 206 : 200;
  if (head || found.size === 0) return new Response(null, { status, headers });
  const body = Readable.toWeb(createReadStream(found.file, { start, end })) as ReadableStream<Uint8Array>;
  return new Response(body, { status, headers });
}

export function GET(request: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  return serve(request, params, false);
}

export function HEAD(request: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  return serve(request, params, true);
}
