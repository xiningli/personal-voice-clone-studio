// How visitor-supplied request headers are shown to the owner (Prometheus labels, the OnCall page,
// the /approve page): labelled when unverified and defanged so none becomes a link.

/**
 * Headers a visitor can set themselves. Defanged so none turns into a tappable link in the
 * plain-text Telegram message, where it would sit beside the real Approve link.
 */
export function visitorText(value: string, max: number): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/:\/\//g, ":∕∕").replace(/\./g, "․").slice(0, max);
}

/**
 * Tailscale-User-Login and X-Forwarded-For only mean something when every request arrives
 * through `tailscale serve`, which sets them. Reached directly, a visitor can send any value,
 * so they are shown as unverified unless VISITOR_GATE_TRUST_PROXY_HEADERS=on says otherwise.
 */
export function proxied(value: string, max: number): string {
  if (!value) return "";
  const trusted = (process.env.VISITOR_GATE_TRUST_PROXY_HEADERS ?? "").trim().toLowerCase() === "on";
  return trusted ? value.slice(0, max) : `unverified: ${visitorText(value, max)}`;
}
