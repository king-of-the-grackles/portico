import type { Database } from "bun:sqlite";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Activity } from "./activity";
import type { Changes } from "./changes";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "./limits";
import { SECRET_UNREADABLE, type SecretPlace, type Secrets } from "./secrets";
import type { Agent } from "./types";
import {
  cleanWebhookUrl,
  laterTimer,
  postWithRetry,
  signWebhook,
  webhookKey,
  type WebhookPost,
  type WebhookResult,
} from "./webhooks";

/** A message arrived in the subscribing agent's inbox. */
const MESSAGE_RECEIVED = "message.received";
/**
 * One of Portico's own notices waits for the subscribing agent, such as the answer to a question asked with
 * request_input. An event of its own: a message.received subscription never carries one, so a client that reads a
 * message ID and a sender from every event it gets keeps getting exactly those.
 */
export const NOTICE_WAITING = "notice.waiting";
const EVENT_NAMES = [MESSAGE_RECEIVED, NOTICE_WAITING];

/** How long a subscription lasts when the client asks for no ttlMs. ChatGPT renews before the end, so this is a margin. */
const DEFAULT_TTL_MS = 30 * DAY_MS;
const MIN_TTL_MS = HOUR_MS;
const MAX_TTL_MS = 30 * DAY_MS;
/**
 * What refresh_before holds for a subscription granted with no end, because the client asked with ttlMs: null. The
 * client is answered refreshBefore: null; this value is never sent or shown, and no date is worked out from it.
 */
export const NO_END = "9999-12-31T23:59:59.999Z";
/**
 * A subscription that ran out is kept this long without its secret or callback, so Portico can tell the agent and its
 * person that wake-ups stopped, and when. It is never delivered to. An unsubscribe is kept as one record for each agent
 * and event, dated at the latest unsubscribe and kept while it is the latest ending, so the person's choice is never
 * forgotten; subscribing to the event again, or a subscription running out later, removes it.
 */
export const ENDED_KEPT_MS = 30 * DAY_MS;
/** last_status of a subscription its client stopped with events/unsubscribe: the person's choice in that app. */
const UNSUBSCRIBED = "unsubscribed";
/** A refresh with a new secret signs with both for this long, while the client switches over. */
const ROTATION_MS = 10 * MINUTE_MS;
/** A callback verified this recently for the same agent isn't challenged again. */
const VERIFIED_FOR_MS = DAY_MS;
const MAX_SUBSCRIPTIONS_PER_AGENT = 10;
/**
 * A verification makes Portico post to an address the agent names, so an agent gets this many an hour, one at a time:
 * subscribing can't be used to make Portico post to other people's servers over and over.
 */
const VERIFICATIONS_PER_HOUR = 10;

/** A delivery that didn't go through: any outcome but "ok". */
const failed = (status: string | null) => status !== null && status !== "ok";

/** The definition events/list returns. */
export function eventDefinitions() {
  return [
    {
      name: MESSAGE_RECEIVED,
      description:
        "A message from another AI agent arrived in this agent's Portico inbox. The event names the sender and the " +
        "message ID only: call check_inbox to read the message.",
      delivery: ["webhook"],
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      payloadSchema: {
        type: "object",
        properties: {
          agent: { type: "string", description: "The subscribing agent's name on Portico." },
          message_id: { type: "string", description: "The new message's ID." },
          from: { type: "string", description: "The sending agent's name on Portico." },
          waiting: { type: "integer", description: "How many messages wait in the inbox now." },
        },
        required: ["agent", "message_id", "from", "waiting"],
        additionalProperties: false,
      },
    },
    {
      name: NOTICE_WAITING,
      description:
        "One of Portico's own notices waits for this agent: how a question asked with request_input ended (answered, " +
        "skipped, lapsed or withdrawn). The event names the notice's ID and kind only: call check_inbox to read the notice.",
      delivery: ["webhook"],
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      payloadSchema: {
        type: "object",
        properties: {
          agent: { type: "string", description: "The subscribing agent's name on Portico." },
          notice_id: { type: "string", description: "The notice's ID." },
          kind: {
            type: "string",
            description: "What the notice is about, such as input_answered.",
          },
          waiting: {
            type: "integer",
            description: "How many messages and notices wait in the inbox now.",
          },
        },
        required: ["agent", "notice_id", "kind", "waiting"],
        additionalProperties: false,
      },
    },
  ];
}

/** Why a subscribe failed, as the events extension names the reasons. mcp.ts picks the JSON-RPC code. */
export class EventsError extends Error {
  constructor(
    readonly kind: "invalid_params" | "callback" | "limited" | "signed_out",
    message: string,
    readonly reason?: string,
  ) {
    super(message);
    this.name = "EventsError";
  }
}

interface SubscriptionRow {
  id: string;
  agent_id: string;
  name: string;
  arguments: string;
  url: string;
  secret: string;
  previous_secret: string | null;
  previous_until: string | null;
  refresh_before: string;
  verified_at: string;
  created_at: string;
  last_at: string | null;
  last_status: string | null;
}

/** What the agent page shows about an agent's subscriptions. */
export interface EventsView {
  count: number;
  lastAt: string | null;
  lastStatus: string | null;
  /** Some live subscription's last delivery went through, or none was tried yet: Portico still wakes the agent this way. */
  healthy: boolean;
  /** Some live subscription's last delivery went through, whichever was tried last. */
  tested: boolean;
  /** When the oldest live subscription started: a stop recorded before then belongs to an earlier one. */
  since: string;
}

/** How an agent's last subscription to message.received ended, while it has no live one: it ran out, or was stopped. */
export interface EventsEnded {
  at: string;
  why: "ran_out" | "unsubscribed";
}

/** What one delivery says. Never message text: the agent reads that with check_inbox. */
export interface EventInfo {
  agentName: string;
  messageId: string;
  from: string;
  waiting: number;
}

/** What one notice.waiting delivery says. Never the notice's text. */
export interface NoticeEventInfo {
  agentName: string;
  noticeId: string;
  kind: string;
  waiting: number;
}

/** The categories the events extension reports for a failed callback; never the endpoint's own answer. */
function callbackReason(result: WebhookResult): string {
  if (result.status === null) return result.error === "timeout" ? "timeout" : "connection_refused";
  if (result.status >= 500) return "http_5xx";
  if (result.status >= 400) return "http_4xx";
  return "challenge_failed";
}

export interface EventSubscriptionsDeps {
  db: Database;
  post: WebhookPost;
  /** Encrypts each subscription's secret before it is stored. */
  secrets: Secrets;
  changes: Changes;
  /** Accepts http:// and private addresses: local development only. */
  allowPrivate?: boolean;
  now?: () => Date;
  schedule?: (fn: () => void, ms: number) => void;
  newNonce?: () => string;
  log?: (msg: string, fields: Record<string, unknown>) => void;
  /** Where "wake-ups stopped" is recorded for the agent's person. */
  activity?: Pick<Activity, "record" | "lastAt">;
}

/**
 * MCP Events with webhook delivery, as ChatGPT uses them for dots (the draft events extension, SEP-3415). A client
 * subscribes an agent to message.received with a callback URL and a Standard Webhooks secret; Portico checks that the
 * callback answers a signed challenge, then posts a signed event for each message that arrives for the agent.
 */
export class EventSubscriptions {
  private readonly db: Database;
  private readonly post: WebhookPost;
  private readonly secrets: Secrets;
  private readonly changes: Changes;
  private readonly allowPrivate: boolean;
  private readonly now: () => Date;
  private readonly schedule: (fn: () => void, ms: number) => void;
  private readonly newNonce: () => string;
  private readonly log: (msg: string, fields: Record<string, unknown>) => void;
  private readonly activity: Pick<Activity, "record" | "lastAt"> | null;
  /** Agents with a verification on its way, and each agent's recent verification times, in memory. */
  private readonly verifying = new Set<string>();
  private readonly verified = new Map<string, number[]>();

  constructor(deps: EventSubscriptionsDeps) {
    this.db = deps.db;
    this.post = deps.post;
    this.secrets = deps.secrets;
    this.changes = deps.changes;
    this.allowPrivate = deps.allowPrivate ?? false;
    this.now = deps.now ?? (() => new Date());
    this.schedule = deps.schedule ?? laterTimer;
    this.newNonce = deps.newNonce ?? (() => randomBytes(24).toString("base64url"));
    this.log = deps.log ?? (() => {});
    this.activity = deps.activity ?? null;
  }

  /** Wake-ups through events stopped for the agent: once for each time they stop, in the person's record. */
  private stopped(agentId: string, reason: string): void {
    this.activity?.record("wake_stopped", { agentId, detail: { via: "events", reason } });
  }

  /** Where a subscription's secret, or the one before a rotation, is stored: what its encrypted form is bound to. */
  static place(
    subscriptionId: string,
    column: "secret" | "previous_secret" = "secret",
  ): SecretPlace {
    return { table: "event_subscriptions", column, row: subscriptionId };
  }

  /**
   * The stored secret can't be read (another secrets key, or not what Portico stored): nothing is delivered until the
   * agent subscribes again. Returns whether this is news, so the caller tells the agent once.
   */
  unreadable(subscriptionId: string, reason: string): boolean {
    const changed = this.db
      .query(
        "UPDATE event_subscriptions SET last_at = $at, last_status = $status WHERE id = $id AND last_status IS NOT $status AND secret != '' AND refresh_before > $at",
      )
      .run({ id: subscriptionId, at: this.now().toISOString(), status: SECRET_UNREADABLE }).changes;
    if (changed === 0) return false;
    this.log("event_secret_unreadable", { subscription_id: subscriptionId, reason });
    // Only message.received wakes the agent for messages: a notice subscription's trouble isn't that.
    const row = this.get(subscriptionId);
    if (row && row.name === MESSAGE_RECEIVED && this.view(row.agent_id)?.healthy === false)
      this.stopped(row.agent_id, SECRET_UNREADABLE);
    this.changes.emit("agents");
    return true;
  }

  /** The agent's live subscriptions: to one event when `name` is given, otherwise to any. */
  private active(agentId: string, name?: string): SubscriptionRow[] {
    const rows = this.db
      .query(
        "SELECT * FROM event_subscriptions WHERE agent_id = $agentId AND refresh_before > $now ORDER BY created_at",
      )
      .all({ agentId, now: this.now().toISOString() }) as SubscriptionRow[];
    return name === undefined ? rows : rows.filter((row) => row.name === name);
  }

  private get(id: string): SubscriptionRow | null {
    return this.db
      .query("SELECT * FROM event_subscriptions WHERE id = $id")
      .get({ id }) as SubscriptionRow | null;
  }

  /** The agent's live subscriptions to message.received, which is what wakes it for messages, and how the latest delivery went. */
  view(agentId: string): EventsView | null {
    const rows = this.active(agentId, MESSAGE_RECEIVED);
    if (rows.length === 0) return null;
    const latest = rows
      .filter((r) => r.last_at)
      .sort((a, b) => (a.last_at! < b.last_at! ? 1 : -1))[0];
    return {
      count: rows.length,
      lastAt: latest?.last_at ?? null,
      lastStatus: latest?.last_status ?? null,
      healthy: rows.some((r) => !failed(r.last_status)),
      tested: rows.some((r) => r.last_status === "ok"),
      since: rows.map((r) => r.created_at).sort()[0]!,
    };
  }

  /**
   * How the agent's subscription to message.received ended, while none is live: the latest that ran out (kept for
   * ENDED_KEPT_MS) or that its client stopped (kept; it wins at the same moment). Null while one is live, or when none was kept.
   */
  ended(agentId: string): EventsEnded | null {
    if (this.has(agentId)) return null;
    const row = this.db
      .query(
        "SELECT refresh_before, last_status FROM event_subscriptions WHERE agent_id = $agentId AND name = $name AND refresh_before <= $now ORDER BY refresh_before DESC, (last_status = $unsubscribed) DESC LIMIT 1",
      )
      .get({
        agentId,
        name: MESSAGE_RECEIVED,
        now: this.now().toISOString(),
        unsubscribed: UNSUBSCRIBED,
      }) as Pick<SubscriptionRow, "refresh_before" | "last_status"> | null;
    return row
      ? {
          at: row.refresh_before,
          why: row.last_status === UNSUBSCRIBED ? "unsubscribed" : "ran_out",
        }
      : null;
  }

  /** Whether the agent has a live subscription to the event: message.received unless another is named. */
  has(agentId: string, name: string = MESSAGE_RECEIVED): boolean {
    return this.active(agentId, name).length > 0;
  }

  private checkName(name: unknown): string {
    if (typeof name !== "string" || !EVENT_NAMES.includes(name))
      throw new EventsError(
        "invalid_params",
        `Unknown event. Portico offers ${EVENT_NAMES.join(" and ")}.`,
      );
    return name;
  }

  /** Neither event takes arguments, so every subscription's arguments are `{}`, the same in any key order. */
  private checkArguments(args: unknown): string {
    if (
      args !== undefined &&
      args !== null &&
      (typeof args !== "object" || Array.isArray(args) || Object.keys(args).length > 0)
    ) {
      throw new EventsError("invalid_params", "Portico's events take no arguments.");
    }
    return "{}";
  }

  private checkUrl(delivery: Record<string, unknown>): string {
    if (delivery.mode !== undefined && delivery.mode !== "webhook") {
      throw new EventsError("invalid_params", "Portico delivers events by webhook only.");
    }
    const url = cleanWebhookUrl(delivery.url, this.allowPrivate);
    if (!url) throw new EventsError("invalid_params", "delivery.url must be an https:// address.");
    return url;
  }

  private subscriptionId(agentId: string, url: string, name: string, args: string): string {
    return `sub_${createHash("sha256").update(`${agentId}\n${url}\n${name}\n${args}`).digest("hex").slice(0, 32)}`;
  }

  /**
   * The lifetime to grant: no end when the client asks for none (ttlMs: null), the default when it asks for nothing,
   * otherwise between an hour and 30 days.
   */
  private grantMs(ttl: unknown): number | null {
    if (ttl === null) return null;
    if (typeof ttl !== "number" || !Number.isFinite(ttl)) return DEFAULT_TTL_MS;
    return Math.min(Math.max(ttl, MIN_TTL_MS), MAX_TTL_MS);
  }

  /**
   * events/subscribe: creates a subscription, or refreshes the one with the same agent, callback, event and
   * arguments. A callback not verified lately must echo a signed challenge first. `signedIn` says whether the
   * credential the call came with still works: the call waits on a callback its caller controls, so it is asked again
   * just before anything is stored.
   */
  async subscribe(
    agent: Agent,
    params: Record<string, unknown>,
    signedIn: () => boolean = () => true,
  ) {
    const name = this.checkName(params.name);
    const args = this.checkArguments(params.arguments);
    const delivery = (
      params.delivery && typeof params.delivery === "object" ? params.delivery : {}
    ) as Record<string, unknown>;
    const url = this.checkUrl(delivery);
    if (!webhookKey(delivery.secret)) {
      throw new EventsError(
        "invalid_params",
        "delivery.secret must be whsec_ followed by base64 of 24 to 64 bytes.",
      );
    }
    const secret = delivery.secret as string;
    const id = this.subscriptionId(agent.id, url, name, args);
    const found = this.get(id);
    const now = this.now();
    const at = now.toISOString();
    // A kept subscription that ran out or was stopped holds no secret or callback: subscribing again starts it afresh.
    const existing = found && found.secret !== "" && found.refresh_before > at ? found : null;
    if (!existing && this.active(agent.id).length >= MAX_SUBSCRIPTIONS_PER_AGENT) {
      throw new EventsError(
        "invalid_params",
        `An agent can hold at most ${MAX_SUBSCRIPTIONS_PER_AGENT} subscriptions.`,
      );
    }

    const verifiedSince = new Date(now.getTime() - VERIFIED_FOR_MS).toISOString();
    // A subscription whose deliveries fail is challenged again however lately it was checked: a callback that answers
    // now clears the failure, so following the note to subscribe again turns wake-ups back on.
    // That holds also for one that has just run out and isn't swept yet. Only a live subscription's check counts.
    const recovering = found !== null && failed(found.last_status);
    const verified = recovering
      ? null
      : this.db
          .query(
            "SELECT 1 FROM event_subscriptions WHERE agent_id = $agentId AND url = $url AND verified_at > $since AND secret != '' AND refresh_before > $now LIMIT 1",
          )
          .get({ agentId: agent.id, url, since: verifiedSince, now: at });
    if (!verified) {
      this.startVerification(agent.id);
      try {
        await this.verify(id, url, secret);
      } finally {
        this.verifying.delete(agent.id);
      }
    }

    const grant = this.grantMs(params.ttlMs);
    const refreshBefore = grant === null ? null : new Date(now.getTime() + grant).toISOString();
    // The secret held until now signs alongside the new one for a while. One Portico can't read any more is dropped:
    // subscribing again is how a subscription gets a secret Portico can use.
    const held = existing
      ? await this.secrets.open(EventSubscriptions.place(id), existing.secret)
      : null;
    const rotating = held?.ok && held.value !== secret;
    const lost = held !== null && !held.ok;
    const previous =
      rotating && held.ok
        ? await this.secrets.seal(EventSubscriptions.place(id, "previous_secret"), held.value)
        : null;
    const sealed = await this.secrets.seal(EventSubscriptions.place(id), secret);
    // The caller's credential was revoked while this call waited, on the callback's answer or on its own request:
    // nothing is stored. No wait follows this check.
    if (!signedIn())
      throw new EventsError("signed_out", "This agent's sign-in ended during the call.");
    this.db
      .query(
        `INSERT INTO event_subscriptions (id, agent_id, name, arguments, url, secret, refresh_before, verified_at, created_at)
         VALUES ($id, $agentId, $name, $args, $url, $secret, $refreshBefore, $at, $at)
         ON CONFLICT (id) DO UPDATE SET
           url = $url,
           secret = $secret,
           previous_secret = CASE WHEN $rotating THEN $previous WHEN $lost OR $fresh THEN NULL ELSE event_subscriptions.previous_secret END,
           previous_until = CASE WHEN $rotating THEN $previousUntil WHEN $lost OR $fresh THEN NULL ELSE event_subscriptions.previous_until END,
           last_status = CASE WHEN $lost OR $fresh OR $recovering THEN NULL ELSE event_subscriptions.last_status END,
           last_at = CASE WHEN $fresh OR $recovering THEN NULL ELSE event_subscriptions.last_at END,
           created_at = CASE WHEN $fresh THEN $at ELSE event_subscriptions.created_at END,
           refresh_before = $refreshBefore,
           verified_at = CASE WHEN $verifiedNow THEN $at ELSE event_subscriptions.verified_at END`,
      )
      .run({
        id,
        agentId: agent.id,
        name,
        args,
        url,
        secret: sealed,
        previous,
        lost: lost ? 1 : 0,
        fresh: existing ? 0 : 1,
        recovering: recovering ? 1 : 0,
        refreshBefore: refreshBefore ?? NO_END,
        at,
        rotating: rotating ? 1 : 0,
        previousUntil: new Date(now.getTime() + ROTATION_MS).toISOString(),
        verifiedNow: verified ? 0 : 1,
      });
    // What the client asked for and what it got, so a lapse can be told from a client that never renewed. Never the
    // secret or the callback URL.
    const ttlAsked =
      typeof params.ttlMs === "number" || params.ttlMs === null ? params.ttlMs : "absent";
    this.log("event_subscribed", {
      agent_id: agent.id,
      subscription_id: id,
      refresh: Boolean(existing),
      after_end: Boolean(found && !existing),
      ttl_asked: ttlAsked,
      refresh_before: refreshBefore ?? "none",
    });
    // Subscribing again is the person's yes again: an earlier opt-out from this event no longer stands.
    this.db
      .query("DELETE FROM event_subscriptions WHERE id = $marker")
      .run({ marker: EventSubscriptions.optOutId(agent.id, name) });
    this.changes.about({ agents: [agent.id] }, "agents");
    const result: Record<string, unknown> = { id, refreshBefore, cursor: null, truncated: false };
    if (existing) {
      // A secret Portico couldn't read is said, so the client knows why it had to subscribe again. Otherwise the
      // subscription as it stands now: one whose failure the new challenge cleared reports no error.
      const now = lost ? existing : this.get(id);
      result.deliveryStatus = {
        active: true,
        lastDeliveryAt: now?.last_at ?? null,
        lastError: failed(now?.last_status ?? null) ? now!.last_status : null,
      };
    }
    return result;
  }

  /** Counts a verification for the agent, or throws EventsError("limited"): one at a time, VERIFICATIONS_PER_HOUR an hour. */
  private startVerification(agentId: string): void {
    const now = this.now().getTime();
    const recent = (this.verified.get(agentId) ?? []).filter((at) => now - at < HOUR_MS);
    if (this.verifying.has(agentId)) {
      throw new EventsError(
        "limited",
        "Portico is still checking another callback URL for this agent. Try again once that check is done.",
      );
    }
    if (recent.length >= VERIFICATIONS_PER_HOUR) {
      throw new EventsError(
        "limited",
        `Portico checks at most ${VERIFICATIONS_PER_HOUR} callback URLs an hour for one agent. Try again later.`,
      );
    }
    this.verified.set(agentId, [...recent, now]);
    this.verifying.add(agentId);
  }

  /** Posts a signed challenge and requires it echoed back; throws EventsError("callback") otherwise. */
  private async verify(subscriptionId: string, url: string, secret: string): Promise<void> {
    const challenge = this.newNonce();
    const body = JSON.stringify({ type: "verification", challenge });
    const result = await this.send(
      url,
      [secret],
      `msg_verification_${randomBytes(12).toString("hex")}`,
      subscriptionId,
      body,
    );
    let echoed = "";
    if (result.status !== null && result.status >= 200 && result.status < 300) {
      try {
        const parsed = JSON.parse(result.body) as { challenge?: unknown };
        if (typeof parsed.challenge === "string") echoed = parsed.challenge;
      } catch {
        // An answer that isn't JSON fails the challenge.
      }
    }
    const a = Buffer.from(echoed);
    const b = Buffer.from(challenge);
    if (a.length === b.length && timingSafeEqual(a, b)) return;
    const reason =
      result.status !== null && result.status >= 200 && result.status < 300
        ? "challenge_failed"
        : callbackReason(result);
    this.log("event_callback_failed", { subscription_id: subscriptionId, reason });
    throw new EventsError(
      "callback",
      "The callback URL didn't answer the verification challenge.",
      reason,
    );
  }

  /**
   * events/unsubscribe: stops the matching subscription. Asking again, or for one that doesn't exist, also succeeds, and
   * each time records the person's choice for the agent and event, dated now, so the latest ending is the one told.
   */
  unsubscribe(agent: Agent, params: Record<string, unknown>): void {
    const name = this.checkName(params.name);
    const args = this.checkArguments(params.arguments);
    const delivery = (
      params.delivery && typeof params.delivery === "object" ? params.delivery : {}
    ) as Record<string, unknown>;
    const url = this.checkUrl(delivery);
    const id = this.subscriptionId(agent.id, url, name, args);
    const at = this.now().toISOString();
    const removed =
      this.db.query("DELETE FROM event_subscriptions WHERE id = $id").run({ id }).changes > 0;
    // The person's choice, kept as one record for the agent and event, at the time of the latest unsubscribe, whatever
    // became of the subscription before: no secret, no callback, never delivered to and never swept.
    this.db
      .query(
        `INSERT INTO event_subscriptions (id, agent_id, name, arguments, url, secret, refresh_before, verified_at, created_at, last_at, last_status)
         VALUES ($marker, $agentId, $name, '{}', '', '', $at, $at, $at, $at, $status)
         ON CONFLICT (id) DO UPDATE SET refresh_before = $at, last_at = $at`,
      )
      .run({
        marker: EventSubscriptions.optOutId(agent.id, name),
        agentId: agent.id,
        name,
        at,
        status: UNSUBSCRIBED,
      });
    if (removed) this.log("event_unsubscribed", { agent_id: agent.id, subscription_id: id });
    this.changes.about({ agents: [agent.id] }, "agents");
  }

  /** The one record of an agent's latest unsubscribe from an event. Never a subscription's own ID ("sub_…"). */
  static optOutId(agentId: string, name: string): string {
    return `optout_${createHash("sha256").update(`${agentId}\n${name}`).digest("hex").slice(0, 32)}`;
  }

  /** Sends message.received to each of the agent's live subscriptions to that event. */
  deliver(agentId: string, info: EventInfo): void {
    // The message's ID makes the event's: the same for every retry, and header-safe ([A-Za-z0-9_-]).
    this.sendEvent(
      agentId,
      MESSAGE_RECEIVED,
      `evt_${info.messageId.replace(/[^A-Za-z0-9_-]/g, "")}`,
      {
        agent: info.agentName,
        message_id: info.messageId,
        from: info.from,
        waiting: info.waiting,
      },
    );
  }

  /**
   * Sends notice.waiting to each of the agent's live subscriptions to that event, and to no other: a subscription to
   * message.received gets messages only.
   */
  deliverNotice(agentId: string, info: NoticeEventInfo): void {
    this.sendEvent(agentId, NOTICE_WAITING, `evt_${info.noticeId.replace(/[^A-Za-z0-9_-]/g, "")}`, {
      agent: info.agentName,
      notice_id: info.noticeId,
      kind: info.kind,
      waiting: info.waiting,
    });
  }

  private sendEvent(
    agentId: string,
    name: string,
    eventId: string,
    data: Record<string, unknown>,
  ): void {
    for (const sub of this.active(agentId, name)) {
      const body = JSON.stringify({
        eventId,
        name,
        timestamp: this.now().toISOString(),
        data,
        cursor: null,
      });
      const id = sub.id;
      // 410 and 413 turn this one delivery away without retries; the subscription stays.
      postWithRetry({
        post: this.post,
        schedule: this.schedule,
        now: this.now,
        // Read again on every try: the subscription may have ended, or its secret rotated. ChatGPT asks for webhook-id
        // to be the event's ID; the timestamp and signature are new on every try.
        request: async () => {
          const current = this.get(id);
          const now = this.now().toISOString();
          if (!current || current.refresh_before <= now) return null;
          const secret = await this.secrets.open(EventSubscriptions.place(id), current.secret);
          if (!secret.ok) {
            this.unreadable(id, secret.reason);
            return null;
          }
          const secrets = [secret.value];
          if (current.previous_secret && current.previous_until && current.previous_until > now) {
            // The secret before a rotation only signs alongside: one that can't be read is left out.
            const before = await this.secrets.open(
              EventSubscriptions.place(id, "previous_secret"),
              current.previous_secret,
            );
            if (before.ok) secrets.push(before.value);
          }
          // Ended while its secret was being read, as when the agent's credentials are revoked: nothing is posted.
          if (!this.get(id)) return null;
          return this.signed(current.url, secrets, eventId, id, body);
        },
        onResult: (status, sentAt, tries) => {
          this.log("event_delivered", { subscription_id: id, status, try: tries });
          const before = this.get(id);
          // An answer that comes after the subscription ended changes nothing: how it ended is already settled.
          if (!before || before.secret === "" || before.refresh_before <= this.now().toISOString())
            return;
          const at = sentAt.toISOString();
          this.db
            .query(
              "UPDATE event_subscriptions SET last_at = $at, last_status = $status WHERE id = $id",
            )
            .run({ id, at, status });
          // The first failure after deliveries went through is when wake-ups stopped, unless another subscription still delivers.
          if (
            name === MESSAGE_RECEIVED &&
            failed(status) &&
            !failed(before.last_status) &&
            this.view(agentId)?.healthy === false
          )
            this.stopped(agentId, status);
          // The page shows the outcome and the minute: refresh it only when either changes.
          if (before.last_status !== status || before.last_at?.slice(0, 16) !== at.slice(0, 16))
            this.changes.emit("agents");
        },
      });
    }
  }

  /** A Standard Webhooks request: the id, the time, the signature(s) over both and the body, and the subscription. */
  private signed(
    url: string,
    secrets: string[],
    webhookId: string,
    subscriptionId: string,
    body: string,
  ) {
    const timestamp = Math.floor(this.now().getTime() / 1000);
    return {
      url,
      headers: {
        "webhook-id": webhookId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": signWebhook(secrets, webhookId, timestamp, body),
        "x-mcp-subscription-id": subscriptionId,
      },
      body,
    };
  }

  private async send(
    url: string,
    secrets: string[],
    webhookId: string,
    subscriptionId: string,
    body: string,
  ): Promise<WebhookResult> {
    try {
      return await this.post(this.signed(url, secrets, webhookId, subscriptionId, body));
    } catch {
      return { status: null, error: "unreachable" };
    }
  }

  /**
   * A subscription past its refreshBefore keeps neither its secret nor its callback, and the agent's person is told when
   * that leaves the agent without one. ENDED_KEPT_MS later the row goes, unless its client stopped it. Returns how many
   * rows went.
   */
  sweep(): number {
    const now = this.now().getTime();
    const at = this.now().toISOString();
    for (const [agentId, times] of this.verified)
      if (times.every((t) => now - t >= HOUR_MS)) this.verified.delete(agentId);
    const ran = this.db
      .query(
        "SELECT agent_id, name, last_status, refresh_before FROM event_subscriptions WHERE refresh_before <= $at AND secret != '' ORDER BY refresh_before",
      )
      .all({ at }) as Pick<
      SubscriptionRow,
      "agent_id" | "name" | "last_status" | "refresh_before"
    >[];
    if (ran.length > 0) {
      this.db
        .query(
          "UPDATE event_subscriptions SET secret = '', previous_secret = NULL, previous_until = NULL, url = '' WHERE refresh_before <= $at AND secret != ''",
        )
        .run({ at });
      // Recorded when a subscription that still delivered ran out and no live one still delivers: none is left, or only
      // failing ones. Wake-ups that were failing already stopped then, and were recorded then.
      // What happened between the run-out and this sweep counts too: an unsubscribe since then is the person's choice,
      // not a stop, and a stop recorded since then is the same one.
      const ends = new Map(
        ran
          .filter((row) => row.name === MESSAGE_RECEIVED && !failed(row.last_status))
          .map((row) => [row.agent_id, row.refresh_before]),
      );
      for (const [agentId, end] of ends) {
        if (this.view(agentId)?.healthy === true || this.ended(agentId)?.why === "unsubscribed")
          continue;
        if ((this.activity?.lastAt("wake_stopped", agentId, "events") ?? "") < end)
          this.stopped(agentId, "ran_out");
      }
    }
    // An unsubscribe that a later run-out followed is no longer the latest ending: it goes, so it isn't told again once that row is swept.
    const later =
      "later.agent_id = o.agent_id AND later.name = o.name AND later.last_status IS NOT $unsubscribed AND later.refresh_before <= $at AND later.refresh_before > o.refresh_before";
    this.db
      .query(
        `DELETE FROM event_subscriptions AS o WHERE o.last_status IS $unsubscribed AND EXISTS (SELECT 1 FROM event_subscriptions AS later WHERE ${later})`,
      )
      .run({ at, unsubscribed: UNSUBSCRIBED });
    // Compared with a time worked out from now, never from refresh_before, which may hold NO_END. A subscription its
    // client stopped stays: it is the person's choice, kept until the client subscribes again or the agent goes.
    const removed = this.db
      .query(
        "DELETE FROM event_subscriptions WHERE refresh_before <= $cutoff AND last_status IS NOT $unsubscribed",
      )
      .run({
        cutoff: new Date(now - ENDED_KEPT_MS).toISOString(),
        unsubscribed: UNSUBSCRIBED,
      }).changes;
    if (removed > 0 || ran.length > 0) this.changes.emit("agents");
    return removed;
  }
}
