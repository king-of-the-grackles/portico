import type { AnalyticsConfig } from "./types";
import { laterTimer, type WebhookPost } from "./webhooks";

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

/** A list of person IDs kept where a restart finds them: the people left out, or the removals not yet confirmed. */
export interface PersonIdStore {
  load(): string[];
  save(personIds: string[]): void;
}

/** An anonymous browser ID, as the browser module makes one and as a link may carry one (`ph_id`). */
export const ANON_ID = /^[A-Za-z0-9_.:-]{8,128}$/;

/** The marketing site's session ID, as its link carries one (`ph_sid`): a UUID, made by posthog-js. */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The session an event belongs to, as PostHog names it (`$session_id`): the marketing site's, when the visit's link
 * carried one, so the site's pages and Portico's sign-in are one session. Nothing for anything else.
 */
export function sessionOf(raw: unknown): AnalyticsProperties {
  return typeof raw === "string" && SESSION_ID.test(raw) ? { $session_id: raw } : {};
}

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
/** How long a removal PostHog didn't accept waits before the next try, doubling each time up to an hour. */
const RETRY_FIRST_MS = 30_000;
const RETRY_MAX_MS = 3_600_000;

/**
 * Product analytics, sent from this server to PostHog's capture API. No browser talks to PostHog: the pages'
 * Content-Security-Policy stays as it is, and nothing a page shows (a subject, a name, the join code, an address with
 * a secret in it) can ride along. Without a configured key every method does nothing.
 *
 * Events wait in memory and go out together: when 50 wait, or 10 seconds after the first. A post that fails is logged
 * and its events are dropped, never tried again: analytics may lose events, and must never hold a request up.
 *
 * Taking an email address off a person is the one thing that must arrive. Such a removal is kept in the store until
 * PostHog has accepted it, goes out before any waiting event, is tried again with a growing pause while PostHog is
 * away (other events going out meanwhile don't cut the pause short), and outlasts a full queue and a restart. A new
 * address for that person waits until the removal is accepted, so the removal can't land after it and take it off.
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
  private readonly optOuts: PersonIdStore | null;
  /** The people left out, read from the store the first time anything asks. */
  private out: Set<string> | null = null;
  private readonly removals: PersonIdStore | null;
  /** The people whose email address is still to come off in PostHog. */
  private readonly pending = new Set<string>();
  private readonly schedule: (fn: () => void, ms: number) => void;
  /** A try of the removals is already set for later. */
  private retrying = false;
  private retryDelay = RETRY_FIRST_MS;
  /** The last try of the removals failed: they wait for the try set for later, while other events go on. */
  private removalsWait = false;

  constructor(deps: {
    config: AnalyticsConfig | null;
    post: WebhookPost;
    now: () => Date;
    log?: (level: "warn", msg: string, fields: Record<string, unknown>) => void;
    /** Where the people who opted out are kept, so a restart doesn't forget them. Without one, memory only. */
    optOuts?: PersonIdStore;
    /** Where the email removals PostHog hasn't accepted yet are kept, so a restart sends them. Else memory only. */
    removals?: PersonIdStore;
    /** Runs the next try of the removals later: by default a timer that doesn't keep the process alive. */
    schedule?: (fn: () => void, ms: number) => void;
  }) {
    this.optOuts = deps.optOuts ?? null;
    this.removals = deps.removals ?? null;
    this.config = deps.config;
    this.on = deps.config !== null;
    this.post = deps.post;
    this.now = deps.now;
    this.log = deps.log ?? (() => {});
    this.schedule = deps.schedule ?? laterTimer;
    if (this.on && this.removals) {
      try {
        for (const id of this.removals.load()) this.pending.add(id);
      } catch {
        this.log("warn", "analytics_removals_unreadable", {});
      }
      if (this.pending.size > 0) this.retryLater();
    }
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
      clean(properties),
      Object.keys(kept).length > 0 ? { $set_once: kept } : {},
      others,
    );
  }

  /**
   * Queues one event of PostHog MCP Analytics (`$mcp_tool_call` and the others, and `$exception`), whose properties
   * PostHog names and shapes itself: longer strings (an intent, already redacted), lists of names, and the list of an
   * exception's parts. `at` is when the request came in. Never throws and never waits.
   */
  captureMcp(
    event: string,
    distinctId: string,
    properties: Record<string, unknown>,
    at?: Date,
  ): void {
    try {
      this.queueEvent(event, distinctId, cleanMcp(properties), {}, {}, at);
    } catch {
      // An event that can't be queued is lost.
    }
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
      clean(properties),
      email === null ? { $unset: ["email"] } : { $set: { email } },
    );
  }

  /**
   * The email address sent at an earlier sign-in comes off the person in PostHog: the account is being removed, or
   * Portico no longer holds an address for it. Sent whatever the person's browser said, since the address may have
   * gone out before the person opted out. Kept until PostHog accepts it (see the class): an address still waiting to go
   * out for the person doesn't go, and one set later waits until then. Only the person's live record changes; events
   * PostHog already holds stay as they were. Never throws.
   */
  removeEmail(personId: string): void {
    if (!this.config) return;
    this.pending.add(personId);
    this.savePending();
    for (const queued of this.queue)
      if (queued.distinct_id === personId) delete queued.properties.$set;
    void this.flush();
  }

  /** Queues an event with its properties already cleaned, plus what it changes on the person, as PostHog reads it. */
  private queueEvent(
    event: string,
    distinctId: string,
    sent: Record<string, unknown>,
    person: { $set_once?: AnalyticsProperties; $set?: { email: string }; $unset?: ["email"] },
    others: OthersNamed = {},
    at?: Date,
  ): void {
    if (!this.config) return;
    try {
      const out = this.leftOut();
      if (out.has(distinctId)) return;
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
        timestamp: (at ?? this.now()).toISOString(),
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
    for (;;) {
      // Removals first, so that no event sent in this run lands before one. After a failed try they wait for the try
      // set for later, however many events go out meanwhile.
      const ids = this.removalsWait ? [] : [...this.pending].slice(0, BATCH);
      if (ids.length > 0) {
        const at = this.now().toISOString();
        const batch: Queued[] = ids.map((id) => ({
          event: "$set",
          distinct_id: id,
          timestamp: at,
          properties: {
            $unset: ["email"],
            environment: config.environment,
            $lib: "portico-server",
            $geoip_disable: true,
          },
        }));
        if (await this.send(config, batch, "analytics_removal_failed", "removals")) {
          for (const id of ids) this.pending.delete(id);
          this.savePending();
          this.retryDelay = RETRY_FIRST_MS;
        } else {
          this.removalsWait = true;
          this.retryLater();
        }
        continue;
      }
      // The other events go in their order, except a new address for a person whose old one is still to come off.
      const batch: Queued[] = [];
      this.queue = this.queue.filter((queued) => {
        if (batch.length >= BATCH || this.held(queued)) return true;
        batch.push(queued);
        return false;
      });
      if (batch.length === 0) return;
      await this.send(config, batch, "analytics_flush_failed", "events");
    }
  }

  /**
   * An event that sets the person's email address while a removal for the person waits for PostHog. It stays in the
   * queue until the removal is accepted: sent before, the removal would land after it and take the new address off.
   */
  private held(queued: Queued): boolean {
    return queued.properties.$set !== undefined && this.pending.has(queued.distinct_id);
  }

  /** Posts one batch. True only when PostHog took it; anything else is logged under `failure`. Never rejects. */
  private async send(
    config: AnalyticsConfig,
    batch: Queued[],
    failure: string,
    counted: "events" | "removals",
  ): Promise<boolean> {
    try {
      const answer = await this.post({
        url: `${config.host}/batch/`,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ api_key: config.key, batch }),
      });
      if (answer.status !== null && answer.status >= 200 && answer.status < 300) return true;
      this.log(
        "warn",
        failure,
        answer.status === null
          ? { error: answer.error, [counted]: batch.length }
          : { status: answer.status, [counted]: batch.length },
      );
    } catch (err) {
      this.log("warn", failure, {
        error: err instanceof Error ? err.name : typeof err,
        [counted]: batch.length,
      });
    }
    return false;
  }

  /** Writes the removals still to go out. A store that can't be written keeps them in memory only. */
  private savePending(): void {
    if (!this.removals) return;
    try {
      this.removals.save([...this.pending]);
    } catch {
      this.log("warn", "analytics_removals_unsaved", { removals: this.pending.size });
    }
  }

  /** Tries the removals again after a pause that doubles each time, up to an hour. One timer at a time. */
  private retryLater(): void {
    if (this.retrying) return;
    this.retrying = true;
    this.schedule(() => {
      this.retrying = false;
      this.removalsWait = false;
      void this.flush();
    }, this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, RETRY_MAX_MS);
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

const MCP_STRING_MAX = 2048;

/**
 * The properties of an MCP Analytics event: plain values with strings cut at 2048 characters, lists of strings, and
 * `$exception_list`, the parts of an exception as PostHog reads them. Anything else is dropped.
 */
function cleanMcp(properties: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(properties)) {
    if (typeof value === "string") out[key] = value.slice(0, MCP_STRING_MAX);
    else if (typeof value === "boolean" || value === null) out[key] = value;
    else if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    else if (key === "$exception_list" && Array.isArray(value))
      out[key] = value.filter(isExceptionPart).map((part) => ({
        type: part.type.slice(0, STRING_MAX),
        value: part.value.slice(0, MCP_STRING_MAX),
        mechanism: { type: "generic", handled: true },
      }));
    else if (Array.isArray(value) && value.every((item) => typeof item === "string"))
      out[key] = value.map((item) => item.slice(0, STRING_MAX));
  }
  return out;
}

function isExceptionPart(part: unknown): part is { type: string; value: string } {
  if (typeof part !== "object" || part === null) return false;
  const { type, value } = part as Record<string, unknown>;
  return typeof type === "string" && typeof value === "string";
}
