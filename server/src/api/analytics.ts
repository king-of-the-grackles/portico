import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { clientIp } from "../client-ip";
import { WindowLimiter } from "../computer-api/limiter";
import { SESSION_COOKIE } from "../core/accounts";
import {
  ANON_ID,
  type AnalyticsProperties,
  attributionOf,
  optedOut,
  sessionOf,
} from "../core/analytics";
import type { Core } from "../core/core";
import { HOUR_MS } from "../core/limits";

const MAX_BODY_CHARS = 2048;
const PER_ADDRESS_AN_HOUR = 600;

/** The pages the browser module runs on, as shapes: the only form of an address that is ever sent on. */
const SHAPES: [RegExp, string][] = [
  [/^\/$/, "/"],
  [/^\/sign-in\/?$/, "/sign-in"],
  [/^\/welcome\/?$/, "/welcome"],
  [/^\/activity\/?$/, "/activity"],
  [/^\/settings\/?$/, "/settings"],
  [/^\/a\/[^/?#]+\/?$/, "/a/:id"],
  [/^\/p\/[^/?#]+\/?$/, "/p/:id"],
];

/** The page's path as one of the known shapes, or "other": an ID, a query or anything unexpected never leaves. */
export function pathShape(path: unknown): string {
  return typeof path === "string"
    ? (SHAPES.find(([shape]) => shape.test(path))?.[1] ?? "other")
    : "other";
}

/**
 * POST /api/analytics, there only while analytics is on: what the browser module (web/client/analytics.ts) reports,
 * a page view or that the sign-in page was seen. This server sends the event on to PostHog, reduced to the page's
 * shape, the referring site's host and campaign tags. Always answers 204: the page has nothing to do with the outcome.
 * Nothing is sent on for a browser that says Do Not Track or Global Privacy Control.
 */
export function analyticsRoute(core: Core): (c: Context) => Promise<Response> {
  const limiter = new WindowLimiter(core.now, PER_ADDRESS_AN_HOUR, HOUR_MS);
  return async (c) => {
    c.header("Cache-Control", "no-store");
    try {
      const address = clientIp(c);
      const text = await c.req.text();
      if (
        text.length <= MAX_BODY_CHARS &&
        !optedOut((name) => c.req.header(name)) &&
        !limiter.blocked(address)
      ) {
        limiter.record(address);
        forward(core, c, JSON.parse(text));
      }
    } catch {
      // Not JSON, or nothing usable: dropped.
    }
    return c.body(null, 204);
  };
}

function forward(core: Core, c: Context, body: unknown): void {
  if (typeof body !== "object" || body === null) return;
  const {
    event,
    anon_id: anonId,
    path,
    referrer,
    utm,
    session_id: sessionId,
  } = body as Record<string, unknown>;
  if (event !== "pageview" && event !== "sign_in_viewed") return;
  const person = core.accounts.personForSession(getCookie(c, SESSION_COOKIE));
  const distinctId =
    person?.id ?? (typeof anonId === "string" && ANON_ID.test(anonId) ? anonId : null);
  if (distinctId === null) return;
  const publicUrl = core.settings.publicUrl();
  const shape = pathShape(path);
  // Where the visit came from: campaign tags, the referring site's host, and on the sign-in page the visit's own ID,
  // which is the marketing site's when its link carried one.
  const from = attributionOf(
    { utm, referrer, anonId: event === "sign_in_viewed" ? anonId : null },
    new URL(publicUrl).hostname,
  );
  const properties: AnalyticsProperties = {
    $pathname: shape,
    $current_url: `${publicUrl}${shape === "other" ? "" : shape}`,
    signed_in: person !== null,
    ...from,
    // The marketing site's session, when the sign-in page's link carried one: its pages and this one are one session.
    ...sessionOf(sessionId),
  };
  const first: AnalyticsProperties = {};
  for (const [name, value] of Object.entries(from))
    if (name.startsWith("utm_")) first[`initial_${name}`] = value;
  core.analytics.capture(
    event === "pageview" ? "$pageview" : "sign_in_viewed",
    distinctId,
    properties,
    first,
  );
}
