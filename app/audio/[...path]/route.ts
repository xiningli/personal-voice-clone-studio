import fs from "fs/promises";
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

type Found = { handle: fs.FileHandle; size: number; type: string; etag: string; modified: string };

/**
 * Open the file the path names. Each segment must be a plain name: no separators and no dot
 * segments, so the file served is exactly the one the gate judged (it never resolves
 * "x/../arena" into /audio/arena). The handle is opened before replying, so a file deleted
 * or replaced meanwhile cannot cut a response short.
 */
async function locate(parts: string[]): Promise<Found | null> {
  if (parts.length === 0 || parts.some((p) => !p || p === "." || p === ".." || /[\\/\0]/.test(p))) return null;
  const file = path.join(AUDIO_ROOT, ...parts);
  if (!file.startsWith(AUDIO_ROOT + path.sep)) return null;
  const type = TYPES[path.extname(file).toLowerCase()];
  if (!type) return null;
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(file, "r");
    const st = await handle.stat();
    if (!st.isFile()) throw new Error("not a file");
    const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    return { handle, size: st.size, type, etag, modified: st.mtime.toUTCString() };
  } catch {
    await handle?.close().catch(() => {});
    return null;
  }
}

/**
 * Parse a single "bytes=a-b" range. null (serve the whole file) when absent or not understood,
 * multiple ranges included, as RFC 9110 allows; "bad" only for one well-formed range that
 * cannot be satisfied.
 */
function parseRange(header: string | null, size: number): { start: number; end: number } | null | "bad" {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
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
    // Personal audio: never let a shared cache keep it (next.config.ts says the same for
    // files the static handler serves).
    "Cache-Control": "private, no-cache",
    ETag: found.etag,
    "Last-Modified": found.modified,
  };
  // A file rewritten in place (a rebuilt profile prompt) must not be stitched from two
  // versions: a range is honoured only while If-Range still names this one.
  const ifRange = request.headers.get("if-range");
  const fresh = !ifRange || ifRange === found.etag || ifRange === found.modified;
  const range = fresh ? parseRange(request.headers.get("range"), found.size) : null;
  if (range === "bad") {
    await found.handle.close();
    return new Response(null, { status: 416, headers: { ...base, "Content-Range": `bytes */${found.size}` } });
  }
  const { start, end } = range ?? { start: 0, end: found.size - 1 };
  const headers = { ...base, "Content-Length": String(found.size === 0 ? 0 : end - start + 1) } as Record<string, string>;
  if (range) headers["Content-Range"] = `bytes ${start}-${end}/${found.size}`;
  const status = range ? 206 : 200;
  if (head || found.size === 0) {
    await found.handle.close();
    return new Response(null, { status, headers });
  }
  // The stream owns the handle from here and closes it when done.
  const stream = found.handle.createReadStream({ start, end, autoClose: true });
  const body = Readable.toWeb(stream) as ReadableStream<Uint8Array>;
  return new Response(body, { status, headers });
}

export function GET(request: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  return serve(request, params, false);
}

export function HEAD(request: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  return serve(request, params, true);
}
