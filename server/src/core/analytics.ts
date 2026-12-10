import type { AnalyticsConfig } from "./types";
import type { WebhookPost } from "./webhooks";

/** What an event may say: IDs, kinds, outcomes and timings. Never text a person or an agent wrote. */
export type AnalyticsProperties = Record<string, string | number | boolean | null | undefined>;

interface Queued {
  event: string;
  distinct_id: string;
  timestamp: string;
  properties: Record<string, unknown>;
}

/**
 * Properties of an event that name something of another person than the one the event is about (the agent a message
 * went to, the agent that answered a task): each property's name, with that other person's ID. Such a property is
 * sent empty when that person is left out.
 */
export type OthersNamed = Record<string, string>;

/** The IDs of the people left out of analytics, kept where a restart finds them. */
export interface OptOutStore {
  load(): string[];
  save(personIds: string[]): void;
}

/** An anonymous browser ID, as the browser module makes one and as a link may carry one (`ph_id`). */
export const ANON_ID = /^[A-Za-z0-9_.:-]{8,128}$/;

/** A browser that sent Do Not Track or Global Privacy Control: nothing about its visit is captured. */
export function optedOut(header: (name: string) => string | undefined): boolean {
  return header("dnt") === "1" || header("sec-gpc") === "1";
}

const UTM = ["source", "medium", "campaign", "term", "content"] as const;
const UTM_VALUE = /^[\w .-]{1,100}$/;
const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

/** The host of a referring address, or of a bare host name as a link carries one (`ph_ref`). Null for anything else. */
function hostOf(raw: unknown): string | null {
  if (typeof raw !== "string" || raw === "" || raw.length > 2048) return null;
  try {
    const url = new URL(raw);
    if (url.protocol === "https:" || url.protocol === "http:") return url.hostname.toLowerCase();
    return null;
  } catch {
    const host = raw.toLowerCase();
    return HOST.test(host) ? host : null;
  }
}

/**
 * Where a visit came from, as a browser reports it: campaign tags (`utm`, by short name), the referring address or
 * host, and the anonymous ID of the visit (the marketing site's own, when its link carried one). Reduced to what may
 * be sent on: tags of plain words, a host that isn't Portico's own, a well-formed ID. Anything else is left out.
 */
export function attributionOf(
  input: { utm?: unknown; referrer?: unknown; anonId?: unknown },
  ownHost: string | null,
): AnalyticsProperties {
  const out: AnalyticsProperties = {};
  if (typeof input.utm === "object" && input.utm !== null) {
    for (const name of UTM) {
      const value = (input.utm as Record<string, unknown>)[name];
      if (typeof value === "string" && UTM_VALUE.test(value)) out[`utm_${name}`] = value;
    }
  }
  const host = hostOf(input.referrer);
  if (host !== null && host !== ownHost) out.$referring_domain = host;
  if (typeof input.anonId === "string" && ANON_ID.test(input.anonId))
    out.anon_distinct_id = input.anonId;
  return out;
}

/** An attribution as it was kept (JSON), checked again on the way out. Empty for nothing kept or nothing readable. */
export function keptAttribution(raw: string | null): AnalyticsProperties {
  try {
    const kept = JSON.parse(raw ?? "null") as Record<string, unknown> | null;
    if (typeof kept !== "object" || kept === null) return {};
    const utm: Record<string, unknown> = {};
    for (const name of UTM) utm[name] = kept[`utm_${name}`];
    return attributionOf(
      { utm, referrer: kept.$referring_domain, anonId: kept.anon_distinct_id },
      null,
    );
  } catch {
    return {};
  }
}

const BATCH = 50;
const FLUSH_AFTER_MS = 10_000;
const QUEUE_MAX = 1000;
const STRING_MAX = 200;

/**
 * Product analytics, sent from this server to PostHog's capture API. No browser talks to PostHog: the pages'
 * Content-Security-Policy stays as it is, and nothing a page shows (a subject, a name, the join code, an address with
 * a secret in it) can ride along. Without a configured key every method does nothing.
 *
 * Events wait in memory and go out together: when 50 wait, or 10 seconds after the first. A post that fails is logged
 * and its events are dropped, never tried again: analytics may lose events, and must never hold a request up.
 */
export class Analytics {
  readonly on: boolean;
  private readonly config: AnalyticsConfig | null;
  private readonly post: WebhookPost;
  private readonly now: () => Date;
  private readonly log: (level: "warn", msg: string, fields: Record<string, unknown>) => void;
  private queue: Queued[] = [];
  /** For events still waiting, which of their properties name something of another person. Never sent. */
  private readonly othersOf = new WeakMap<Queued, OthersNamed>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private sending: Promise<void> | null = null;
  private readonly optOuts: OptOutStore | null;
  /** The people left out, read from the store the first time anything asks. */
  private out: Set<string> | null = null;

  constructor(deps: {
    config: AnalyticsConfig | null;
    post: WebhookPost;
    now: () => Date;
    log?: (level: "warn", msg: string, fields: Record<string, unknown>) => void;
    /** Where the people who opted out are kept, so a restart doesn't forget them. Without one, memory only. */
    optOuts?: OptOutStore;
  }) {
    this.optOuts = deps.optOuts ?? null;
    this.config = deps.config;
    this.on = deps.config !== null;
    this.post = deps.post;
    this.now = deps.now;
    this.log = deps.log ?? (() => {});
  }

  /**
   * Queues one event. Never throws and never waits. `setOnce` holds properties PostHog keeps on the person only the
   * first time it sees them. `others` says which properties name something of another person: a person who is left
   * out is left out of other people's events too.
   */
  capture(
    event: string,
    distinctId: string,
    properties: AnalyticsProperties = {},
    setOnce?: AnalyticsProperties,
    others: OthersNamed = {},
  ): void {
    const kept = setOnce ? clean(setOnce) : {};
    this.queueEvent(
      event,
      distinctId,
      properties,
      Object.keys(kept).length > 0 ? { $set_once: kept } : {},
      others,
    );
  }

  /**
   * Says who the person is, on every sign-in: the account's email address becomes a property of the person in PostHog,
   * or is taken off it when Portico holds no verified address for them any more. The address goes only there, never
   * into an event's own properties. With the anonymous ID of the browser that signed in, what that visit did before
   * sign-in becomes the person's too.
   */
  identify(personId: string, who: { email: string | null; anonId?: unknown }): void {
    const properties: AnalyticsProperties = {};
    if (typeof who.anonId === "string" && ANON_ID.test(who.anonId) && who.anonId !== personId)
      properties.$anon_distinct_id = who.anonId;
    const email = typeof who.email === "string" && who.email !== "" ? who.email : null;
    this.queueEvent(
      "$identify",
      personId,
      properties,
      email === null ? { $unset: ["email"] } : { $set: { email } },
    );
  }

  /**
   * The account is being removed: the email address comes off the person in PostHog. Sent whatever Portico holds now
   * and whatever the person's browser said, since an address may have gone out at an earlier sign-in, before it was
   * taken off or before the person opted out. Only the person's live record changes; events PostHog already holds
   * stay as they were.
   */
  forget(personId: string): void {
    this.queueEvent("$set", personId, {}, { $unset: ["email"] }, {}, { evenIfLeftOut: true });
  }

  /** Queues an event with its plain properties cleaned, plus what it changes on the person, as PostHog reads it. */
  private queueEvent(
    event: string,
    distinctId: string,
    properties: AnalyticsProperties,
    person: { $set_once?: AnalyticsProperties; $set?: { email: string }; $unset?: ["email"] },
    others: OthersNamed = {},
    { evenIfLeftOut = false }: { evenIfLeftOut?: boolean } = {},
  ): void {
    if (!this.config) return;
    try {
      const out = this.leftOut();
      if (out.has(distinctId) && !evenIfLeftOut) return;
      const sent: Record<string, unknown> = clean(properties);
      for (const [key, personId] of Object.entries(others))
        if (key in sent && out.has(personId)) sent[key] = null;
      Object.assign(sent, person);
      // The request to PostHog comes from this server, so its address says nothing about where the person is.
      Object.assign(sent, {
        environment: this.config.environment,
        $lib: "portico-server",
        $geoip_disable: true,
      });
      const queued: Queued = {
        event,
        distinct_id: distinctId,
        timestamp: this.now().toISOString(),
        properties: sent,
      };
      if (Object.keys(others).length > 0) this.othersOf.set(queued, others);
      this.queue.push(queued);
      // PostHog is slow or away: the oldest events go first.
      if (this.queue.length > QUEUE_MAX) this.queue.splice(0, this.queue.length - QUEUE_MAX);
      if (this.queue.length >= BATCH) void this.flush();
      else if (this.timer === null) {
        this.timer = setTimeout(() => void this.flush(), FLUSH_AFTER_MS);
        // Waiting events never keep the process alive.
        this.timer.unref?.();
      }
    } catch {
      // An event that can't be queued is lost.
    }
  }

  /**
   * What the person's browser said, seen on a sign-in or a page: Do Not Track or Global Privacy Control leaves the
   * person out of every event from then on, also the ones the person's agents cause, which come with no browser. A
   * later visit without either brings the person back. Written only when it changes. Never throws.
   */
  setOptOut(personId: string, optedOut: boolean): void {
    if (!this.config) return;
    try {
      const out = this.leftOut();
      if (out.has(personId) === optedOut) return;
      if (optedOut) {
        out.add(personId);
        // What already waits about the person doesn't leave either.
        this.queue = this.queue.filter((queued) => queued.distinct_id !== personId);
        for (const queued of this.queue) {
          for (const [key, owner] of Object.entries(this.othersOf.get(queued) ?? {}))
            if (owner === personId && key in queued.properties) queued.properties[key] = null;
        }
      } else out.delete(personId);
      this.optOuts?.save([...out]);
    } catch {
      // The store can't be read or written: nothing changes.
    }
  }

  private leftOut(): Set<string> {
    this.out ??= new Set(this.optOuts?.load() ?? []);
    return this.out;
  }

  /**
   * Runs the lookups a capture needs, so that nothing in them reaches the request that caused the event. Skipped
   * entirely while analytics is off.
   */
  track(fn: (analytics: Analytics) => void): void {
    if (!this.on) return;
    try {
      fn(this);
    } catch {
      // The event is lost; the request goes on.
    }
  }

  /** Sends everything that waits. Never rejects. */
  flush(): Promise<void> {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    // One post at a time: events queued meanwhile leave with the same run.
    this.sending ??= this.drain().finally(() => {
      this.sending = null;
    });
    return this.sending;
  }

  private async drain(): Promise<void> {
    const config = this.config;
    if (!config) return;
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0, BATCH);
      try {
        const answer = await this.post({
          url: `${config.host}/batch/`,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ api_key: config.key, batch }),
        });
        if (answer.status === null)
          this.log("warn", "analytics_flush_failed", { error: answer.error, events: batch.length });
        else if (answer.status >= 300)
          this.log("warn", "analytics_flush_failed", {
            status: answer.status,
            events: batch.length,
          });
      } catch (err) {
        this.log("warn", "analytics_flush_failed", {
          error: err instanceof Error ? err.name : typeof err,
          events: batch.length,
        });
      }
    }
  }
}

/** Only plain values, with long strings cut: a property is an ID, a kind or a number, never a text. */
function clean(properties: AnalyticsProperties): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(properties)) {
    if (typeof value === "string") out[key] = value.slice(0, STRING_MAX);
    else if (typeof value === "boolean" || value === null) out[key] = value;
    else if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
  }
  return out;
}
