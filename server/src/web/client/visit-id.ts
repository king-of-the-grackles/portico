// The visit ID's rule, apart from the browser so it can be tested: which ID a page load uses, and what is kept.

const VISIT_ID = /^[A-Za-z0-9_.:-]{8,128}$/;
/** The marketing site's session ID, as its link carries one (`ph_sid`): a UUID, made by posthog-js. */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A kept ID is used for this long after it was first kept, and never longer: using it again doesn't renew it. */
const VISIT_KEPT_MS = 30 * 60_000;

export interface KeptVisit {
  id: string;
  /** When the ID was first kept, in milliseconds. */
  at: number;
  /** Campaign tags of the page load that started the visit, by short name (`source`, `medium`, `campaign`, …). */
  utm?: Record<string, string>;
  /** The host the visit came from: the one a link carried (`ph_ref`), else the referring page's. */
  ref?: string;
  /** The marketing site's session ID, carried by the same link as the visit's ID (`ph_sid` with `ph_id`). */
  sid?: string;
}

const UTM_NAMES = ["source", "medium", "campaign", "term", "content"];
const HOST_MAX = 253;

/** Campaign tags as short strings by known name, or nothing. */
function cleanUtm(raw: unknown): Record<string, string> | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const tags: Record<string, string> = {};
  for (const name of UTM_NAMES) {
    const value = (raw as Record<string, unknown>)[name];
    if (typeof value === "string" && value !== "" && value.length <= 100) tags[name] = value;
  }
  return Object.keys(tags).length > 0 ? tags : undefined;
}

/** The host of an address, or a bare host name as it is. Nothing for Portico's own host or anything unreadable. */
export function hostOf(raw: string | null, ownHost: string): string | undefined {
  if (!raw || raw.length > 2048) return undefined;
  let host = raw;
  try {
    host = new URL(raw).hostname;
  } catch {
    // Not an address: a bare host name, or nothing usable.
  }
  host = host.toLowerCase();
  return /^[a-z0-9.-]+$/.test(host) && host.length <= HOST_MAX && host !== ownHost.toLowerCase()
    ? host
    : undefined;
}

/**
 * Where a visit came from, set once, by the page load that starts it: the tags in that address, and the host a link
 * carried (`ph_ref`) or else the referring page's. A visit that was kept keeps what it has, so coming back from a
 * sign-in elsewhere (Google's page, an emailed link) changes nothing. Returns the visit, with nothing empty in it.
 */
export function withSource(
  visit: KeptVisit,
  kept: KeptVisit | null,
  load: {
    utm: Record<string, string>;
    carriedRef: string | null;
    referrer: string;
    ownHost: string;
  },
): KeptVisit {
  if (visit === kept) return visit;
  const utm = cleanUtm(load.utm);
  const ref = hostOf(load.carriedRef, load.ownHost) ?? hostOf(load.referrer, load.ownHost);
  return {
    id: visit.id,
    at: visit.at,
    ...(utm ? { utm } : {}),
    ...(ref ? { ref } : {}),
    ...(visit.sid ? { sid: visit.sid } : {}),
  };
}

/** What was kept, if it is a visit ID first kept less than 30 minutes ago. */
export function readKept(raw: string | null, now: number): KeptVisit | null {
  try {
    const value = JSON.parse(raw ?? "null") as { id?: unknown; at?: unknown } | null;
    if (
      value &&
      typeof value.id === "string" &&
      VISIT_ID.test(value.id) &&
      typeof value.at === "number" &&
      now >= value.at &&
      now - value.at < VISIT_KEPT_MS
    ) {
      const more = value as { utm?: unknown; ref?: unknown; sid?: unknown };
      const utm = cleanUtm(more.utm);
      const ref = typeof more.ref === "string" ? hostOf(more.ref, "") : undefined;
      const sid = typeof more.sid === "string" && SESSION_ID.test(more.sid) ? more.sid : undefined;
      return {
        id: value.id,
        at: value.at,
        ...(utm ? { utm } : {}),
        ...(ref ? { ref } : {}),
        ...(sid ? { sid } : {}),
      };
    }
  } catch {
    // Nothing kept, or nothing readable.
  }
  return null;
}

/**
 * The visit for this page load: the ID a link carries (`ph_id`), else the one kept, else a new one. A kept ID keeps
 * the time it was first kept, so it ends 30 minutes after that however often the page is opened. An ID from a link,
 * or a new one, starts its own 30 minutes; the same ID carried again doesn't start them over.
 *
 * The marketing site's session ID (`ph_sid`) counts only beside a well-formed `ph_id`: a visit started by that link
 * keeps it, and a kept visit keeps the one it started with.
 */
export function resolveVisit(
  carried: string | null,
  kept: KeptVisit | null,
  now: number,
  newId: () => string,
  carriedSid: string | null = null,
): KeptVisit {
  if (carried !== null && VISIT_ID.test(carried)) {
    if (kept?.id === carried) return kept;
    const sid = carriedSid !== null && SESSION_ID.test(carriedSid) ? carriedSid : undefined;
    return { id: carried, at: now, ...(sid ? { sid } : {}) };
  }
  return kept ?? { id: newId(), at: now };
}
