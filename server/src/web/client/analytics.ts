// Page views, reported to Portico itself (POST /api/analytics), which sends on only the page's shape. On a page only
// where analytics is on. One thing is kept in the browser: a random visit ID, in localStorage for at most 30 minutes from when it
// was first kept and until sign-in, so a sign-in that leaves the page and comes back (Google's, an emailed link) is still the same
// visit. With it, where the visit came from when it started: the campaign tags of that address and the referring
// site's host, never a full address, and the marketing site's session ID when its link carried one beside the visit's
// ID, so the site's pages and this one are one session. No cookie, no sessionStorage, nothing else. For a browser that says Do Not Track
// or Global Privacy Control nothing runs, nothing is read, and what was kept is removed.

import { type KeptVisit, readKept, resolveVisit, withSource } from "./visit-id.js";

const KEPT = "portico-anon";
const privacy = navigator as Navigator & {
  doNotTrack?: string | null;
  globalPrivacyControl?: boolean;
};
const off = privacy.doNotTrack === "1" || privacy.globalPrivacyControl === true;
const signInPage =
  document.querySelector('script[src="/assets/analytics.js"][data-view="sign-in"]') !== null;

const query = new URLSearchParams(location.search);

function forget(): void {
  try {
    localStorage.removeItem(KEPT);
  } catch {
    // Nothing kept.
  }
}

function kept(): KeptVisit | null {
  try {
    return readKept(localStorage.getItem(KEPT), Date.now());
  } catch {
    return null;
  }
}

function keep(visit: KeptVisit): void {
  try {
    localStorage.setItem(KEPT, JSON.stringify(visit));
  } catch {
    // No storage: the ID lasts for this page.
  }
}

/**
 * The visit's ID: the one a link carries (`ph_id`), else the one kept from a moment ago, else a new one. Any page
 * with this module but the sign-in page is a signed-in one, where Portico knows the person: nothing is kept there.
 */
function startVisit(): KeptVisit | null {
  if (off || !signInPage) forget();
  if (off) return null;
  try {
    // The time the ID was first kept goes back into storage unchanged: opening the page again never renews it.
    const before = signInPage ? kept() : null;
    const visit = resolveVisit(
      query.get("ph_id"),
      before,
      Date.now(),
      () => crypto.randomUUID(),
      query.get("ph_sid"),
    );
    if (!signInPage) return visit;
    // Where the visit came from is kept with it, so it is still known after a sign-in that left this page.
    const sourced = withSource(visit, before, {
      utm: utm(),
      carriedRef: query.get("ph_ref"),
      referrer: document.referrer,
      ownHost: location.hostname,
    });
    keep(sourced);
    return sourced;
  } catch {
    return null;
  }
}
const visit = startVisit();
const id = visit?.id ?? null;

/** The anonymous ID of this page's visit, for the sign-in to hand to Portico. Null when nothing is reported. */
export function anonId(): string | null {
  return id;
}

/**
 * Where this visit came from, for the sign-in to hand to Portico with the ID: campaign tags, the referring host and
 * the marketing site's session ID, as kept when the visit started. Empty when nothing is reported or nothing is known.
 */
export function visitSource(): {
  utm?: Record<string, string>;
  referrer?: string;
  session_id?: string;
} {
  return {
    ...(visit?.utm ? { utm: visit.utm } : {}),
    ...(visit?.ref ? { referrer: visit.ref } : {}),
    ...(visit?.sid ? { session_id: visit.sid } : {}),
  };
}

/** Campaign tags from the address as it is now, the only part of the query that is sent. */
function utm(): Record<string, string> {
  const now = new URLSearchParams(location.search);
  const tags: Record<string, string> = {};
  for (const name of ["source", "medium", "campaign", "term", "content"]) {
    const value = now.get(`utm_${name}`);
    if (value) tags[name] = value;
  }
  return tags;
}

// Never the query, the fragment or the title: an address can hold a secret, and a title a name.
function send(event: "pageview" | "sign_in_viewed"): void {
  if (id === null) return;
  try {
    void fetch("/api/analytics", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // The referrer is where this page load came from: a move within the page afterwards has none.
      // On the sign-in page, where the visit came from when it started: the address there may have lost its tags
      // and its referrer by now (back from Google's page, or an emailed link).
      body: JSON.stringify(
        signInPage
          ? {
              event,
              anon_id: id,
              path: location.pathname,
              referrer: visit?.ref ?? "",
              utm: visit?.utm ?? {},
              ...(visit?.sid ? { session_id: visit.sid } : {}),
            }
          : {
              event,
              anon_id: id,
              path: location.pathname,
              referrer: moved ? "" : document.referrer,
              utm: utm(),
            },
      ),
      keepalive: true,
      credentials: "same-origin",
    }).catch(() => {});
  } catch {
    // Reporting a page view never gets in the page's way.
  }
}

let seen: string | null = null;
let moved = false;
function pageview(): void {
  if (location.pathname === seen) return;
  moved = seen !== null;
  seen = location.pathname;
  send("pageview");
}

if (!off) {
  pageview();
  if (signInPage) send("sign_in_viewed");
  // The signed-in pages move between each other without loading a page.
  const pushState = history.pushState.bind(history);
  history.pushState = (...args: Parameters<History["pushState"]>) => {
    pushState(...args);
    pageview();
  };
  window.addEventListener("popstate", pageview);
}
