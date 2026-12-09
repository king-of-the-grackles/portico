import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { SESSION_COOKIE } from "../core/accounts";
import { optedOut } from "../core/analytics";
import type { Core } from "../core/core";
import { PorticoError } from "../core/errors";
import type { Person } from "../core/types";

/**
 * What a signed-in person without a handle may still open: the handle page and its calls, sign-in and sign-out, and
 * the consent pages, which ask for the handle themselves, and the two public pages of steps (/share, /join): a share
 * link's secret is in the fragment, which a redirect to /welcome would carry off and then lose.
 */
const OPEN_WITHOUT_HANDLE =
  /^\/(welcome|sign-in|share|join|assets\/.*|c\/[^/]+|oauth\/authorize|api\/(session|welcome|handles\/check|handles\/suggest|me|consents\/[^/]+|share-links\/preview))\/?$/;

/** Every person-API route sees who is signed in, or null. */
export type PersonEnv = { Variables: { person: Person | null; signedIn?: () => boolean } };

/** The person signed in with the request's cookie, or null. Set on every /api route and every page. */
export function loadPerson(core: Core): MiddlewareHandler<PersonEnv> {
  return async (c, next) => {
    const cookie = getCookie(c, SESSION_COOKIE);
    const person = core.accounts.personForSession(cookie);
    c.set("person", person);
    // Asked again once a body is read (readJson): a body held back until the session was ended does nothing.
    if (person) c.set("signedIn", () => core.accounts.personForSession(cookie)?.id === person.id);
    // What the person's browser says about being counted, on every page and call that comes with the person's sign-in:
    // Do Not Track or Global Privacy Control leaves the person out of analytics, and a request without either brings
    // the person back. Nothing happens while analytics is off.
    if (person)
      core.analytics.track((a) =>
        a.setOptOut(
          person.id,
          optedOut((name) => c.req.header(name)),
        ),
      );
    // A person signed in with an outside account who has no handle yet can only pick one: nothing else opens, on any surface a person reaches.
    if (
      core.accountSignIn &&
      person &&
      person.handle === null &&
      !OPEN_WITHOUT_HANDLE.test(c.req.path)
    ) {
      if (c.req.path.startsWith("/api/"))
        return c.json({ error: "not_allowed", message: "Pick a handle first, at /welcome." }, 403);
      if (c.req.method !== "GET")
        return c.json({ error: "not_allowed", message: "Pick a handle first, at /welcome." }, 403);
      const url = new URL(c.req.url);
      const back = url.pathname + url.search;
      return c.redirect(`/welcome${back === "/" ? "" : `?next=${encodeURIComponent(back)}`}`, 303);
    }
    await next();
  };
}

/**
 * The signed-in, approved person, or a 401. A claimed invite still waiting for the owner's approval gets 403, except on
 * routes that pass `{ pending: true }` (the waiting page's own reads and Sign out).
 */
export function currentPerson(c: Context<PersonEnv>, opts: { pending?: boolean } = {}): Person {
  const person = c.get("person");
  if (!person) throw new PorticoError("unauthorized", "Sign in to Portico first.");
  if (person.status === "pending" && !opts.pending) {
    throw new PorticoError("not_allowed", "Waiting for the owner to approve this account.");
  }
  return person;
}

/** The signed-in owner, or 403 for a member. */
export function currentOwner(c: Context<PersonEnv>): Person {
  const person = currentPerson(c);
  if (person.role !== "owner") throw new PorticoError("not_allowed", "Only the owner can do this.");
  return person;
}

/** The sign-in cookie's options for this Portico. */
export function sessionCookie(core: Core, expiresAt: string) {
  return sessionCookieOptions(core.settings.publicUrl(), expiresAt);
}

/** What deleting the sign-in cookie needs to name: the same path the cookie was set with. */
export function sessionCookieGone(core: Core) {
  return { path: "/", secure: core.settings.publicUrl().startsWith("https:") };
}

/** The cookie a sign-in sets: HttpOnly, SameSite=Lax (connector consent pages arrive from other sites), Secure on https. */
function sessionCookieOptions(publicUrl: string, expiresAt: string) {
  return {
    httpOnly: true,
    secure: publicUrl.startsWith("https:"),
    sameSite: "Lax" as const,
    path: "/",
    expires: new Date(expiresAt),
  };
}
