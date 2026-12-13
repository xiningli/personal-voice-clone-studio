import { NextRequest, NextResponse } from "next/server";
import { OWNER_SID, verifyGrant } from "@/lib/visitor-gate";
import { consumeOwnerGrant, settle } from "@/lib/visitor-store";
import { kick } from "@/lib/visitor-metrics";
import { escapeHtml, originOf, phonePage, setPassCookie } from "@/lib/visitor-http";

export const dynamic = "force-dynamic";

const PREVIEW_FETCHERS =
  /TelegramBot|facebookexternalhit|Facebot|Slackbot|Twitterbot|Discordbot|WhatsApp|LinkedInBot|SkypeUriPreview|Googlebot|bingbot|\bbot\b|\bcrawler\b|\bspider\b/i;

const html = (body: string, status = 200) =>
  new NextResponse(body, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });

/**
 * The one-tap links (docs/visitor-gate.md). `?t=` is a signed grant: approve or deny one
 * request (from the owner's Telegram message), or `owner`, which gives this browser a long pass
 * (from scripts/visitor-owner-link.mjs). A forged, altered or expired token changes nothing.
 */
export async function GET(request: NextRequest) {
  // Link-preview fetchers must not approve anyone. The message disables previews and the link
  // is on the tailnet, which Telegram cannot reach; this is the third line of defence. Named
  // fetchers only: a loose pattern like /bot\b/ also matches real phones (CUBOT devices).
  if (PREVIEW_FETCHERS.test(request.headers.get("user-agent") ?? "")) {
    return html(phonePage("Open this link in a browser", "Link previews do not approve visitors.", "warn"));
  }
  const grant = verifyGrant(request.nextUrl.searchParams.get("t"));
  if (!grant) {
    return html(phonePage("Link not valid", "This link is invalid or has expired. Nothing was changed.", "no"), 403);
  }
  if (grant.act === "owner") {
    if (!(await consumeOwnerGrant(grant.sid, grant.exp))) {
      return html(phonePage("Link already used", "Owner links work once. Print a new one with scripts/visitor-owner-link.mjs.", "no"), 403);
    }
    // The owner's page: type a visitor's code here; it links on to the studio.
    const response = NextResponse.redirect(new URL("/approve", originOf(request)));
    if (!setPassCookie(response, request, OWNER_SID, true)) {
      return html(phonePage("Gate not configured", "VISITOR_GATE_SECRET is missing on the server.", "no"), 503);
    }
    return response;
  }
  const session = await settle(grant.sid, grant.act === "approve" ? "approved" : "denied");
  if (!session) {
    return html(phonePage("Request not found", "This request no longer exists. Nothing was changed.", "no"), 404);
  }
  kick(true);
  const code = `<b style="font-family:ui-monospace,monospace;font-size:1.3rem">${escapeHtml(session.code)}</b>`;
  const asked = grant.act === "approve" ? "approved" : "denied";
  if (session.status === asked) {
    return html(phonePage(asked === "approved" ? "Visitor approved" : "Visitor denied",
      asked === "approved" ? `${code} can enter the arena now. Their page opens it within a few seconds.` : `${code} stays outside the arena.`,
      asked === "approved" ? "ok" : "no"));
  }
  return html(phonePage("Already settled", `${code} was already ${escapeHtml(session.status)}. Nothing was changed.`, "warn"), 409);
}
