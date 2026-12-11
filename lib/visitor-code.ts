// Shared by the server (lib/visitor-gate.ts) and the owner's /approve page: no Node imports here,
// so the client bundle can use it.

/** Characters a visitor code can contain: no 0/O, 1/I/L (read aloud, typed on a phone). */
export const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/** A short "Chrome on macOS"-style label; the full string stays in the record.
 * Built from fixed names only, so nothing the visitor typed into their User-Agent reaches the owner. */
export function browserLabel(ua: string): string {
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "a browser";
  const os = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}
