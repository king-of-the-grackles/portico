import type { Database } from "bun:sqlite";
import type { Activity } from "./activity";
import type { Changes } from "./changes";
import { PorticoError } from "./errors";
import { HOUR_MS, MINUTE_MS } from "./limits";
import { SECRET_UNREADABLE, type SecretPlace, type Secrets } from "./secrets";
import type { Agent } from "./types";
import {
  cleanWebhookUrl,
  laterTimer,
  newWakeSecret,
  postWithRetry,
  signWake,
  statusOf,
  WAKE_SIGNATURE_HEADER,
  type WebhookPost,
  type WebhookResult,
} from "./webhooks";

/**
 * After a wake that went through, the next waits for the agent to check in, or this long. Only a wake sent since
 * Portico last started counts: check-ins are kept in memory, so after a restart Portico can't tell whether the agent
 * has checked in since an older wake.
 */
export const REWAKE_MS = 10 * MINUTE_MS;
/**
 * The most wakes Portico sends one agent in an hour: well under Grok Bot's 200 runs an hour per routine. A wake over
 * the cap is put off until the oldest of the hour's wakes is an hour old, not dropped.
 */
export const MAX_WAKES_PER_HOUR = 30;
/**
 * The most test wakes one agent gets in an hour. A test posts at once to an address the agent chose, so without a cap
 * an agent could set one address after another and learn how each answers.
 */
export const MAX_WAKE_TESTS_PER_HOUR = 5;
/** What a test answers once the cap is reached: the wake URL is saved, and the first message is its test. */
const TEST_SKIPPED = "not_tested";
const MAX_KEY_CHARS = 512;
const SIGN_IN_ENDED = "This agent's sign-in ended during the call.";
/**
 * In front of a secret Portico issued, inside the one sealed value: what says "sign with this" and not "send this as
 * a bearer key". A key from outside can't hold it: `set` has refused any key with a space since wake keys began.
 */
const ISSUED_MARK = "signed ";
const issuedSecret = (stored: string): string | null =>
  stored.startsWith(ISSUED_MARK) ? stored.slice(ISSUED_MARK.length) : null;
/** How the last wake went, for a secret Portico issued, until one wake has gone through. */
export const WAKE_NOT_CONFIRMED = "not_confirmed";
/** The one next step, in the answer that carries a new secret. */
export const WAKE_SECRET_NEXT =
  "Set signing_secret and signature_header on the trigger, then call again with the same url and no key: Portico then sends the test wake. The secret is not shown again.";

/** What the agent page shows. The key never leaves Portico once saved. */
export interface WakeUrlView {
  host: string;
  createdAt: string;
  /** When the last wake was sent. */
  lastAt: string | null;
  /**
   * "ok", "http_401", "timeout", "unreachable", "blocked_address": how the last wake went. "secret_unreadable": Portico
   * can't read the stored key any more, and sends no wake until the wake URL is set again. "not_confirmed": Portico
   * issued the secret and no wake has gone through yet.
   */
  lastStatus: string | null;
}

/** The secret Portico made for a wake URL registered without a key, and its header: in that one answer and nothing after. */
export interface IssuedWakeSecret {
  signing_secret: string;
  signature_header: string;
}

type Registered = { wake: WakeUrlView; issued: IssuedWakeSecret | null; test: boolean };
interface WakeRow {
  agent_id: string;
  url: string;
  key: string;
  created_at: string;
  last_at: string | null;
  last_status: string | null;
}

/** What a wake says: who it's for, how many messages wait, and the newest one's ID and sender. Never message text. */
export interface WakeInfo {
  agentName: string;
  waiting: number;
  messageId: string;
  from: string;
  /** When the agent last checked the inbox, or null. */
  lastCheckIn: string | null;
}

/**
 * What a wake for one of Portico's own notices says: who it's for, how much waits in the inbox, and the notice's ID
 * and kind (such as `input_answered`). Never the notice's text. Any feature whose notice should start an app's run
 * sends one of these; a message's wake stays as it was.
 */
export interface NoticeWakeInfo {
  agentName: string;
  waiting: number;
  noticeId: string;
  kind: string;
  lastCheckIn: string | null;
}

/** The `event` a wake URL is posted for one of Portico's own notices, beside `message.received` and `wake.test`. */
const NOTICE_WAKE_EVENT = "notice.waiting";

/**
 * A message or notice still to be decided, numbered in the order it reached `kick`. Its `lastCheckIn` was read just
 * before, and check-ins only move forward, so the newest arrival knows the latest check-in and judges strictest.
 */
type Pending = (WakeInfo | NoticeWakeInfo) & { arrival: number };

/** Every write of a pending arrival goes through here: the newest stays, and an older one replayed late never replaces it. */
function keepNewer(map: Map<string, Pending>, agentId: string, pending: Pending): void {
  const kept = map.get(agentId);
  if (!kept || pending.arrival >= kept.arrival) map.set(agentId, pending);
}

export interface WakeUrlsDeps {
  db: Database;
  post: WebhookPost;
  /** Encrypts each key before it is stored. */
  secrets: Secrets;
  changes: Changes;
  activity: Activity;
  /** How much waits in the agent's inbox now: what a wake that was put off says, and none is sent for an empty inbox. */
  unread: (agentId: string) => number;
  /** Accepts http:// and private addresses: local development only. */
  allowPrivate?: boolean;
  now?: () => Date;
  schedule?: (fn: () => void, ms: number) => void;
  log?: (msg: string, fields: Record<string, unknown>) => void;
}

/**
 * Wake URLs: an app's webhook trigger, such as a Grok Bot routine's, that the agent registers while joining or the
 * agent's manager gives Portico. When a
 * message for the agent arrives, Portico posts to it with the key as a bearer token, or signed with a secret Portico issued, and the app starts a run that
 * checks the inbox. One wake that went through covers every message until the agent checks in, for at most REWAKE_MS,
 * and only when this Portico sent it: after a restart the first message wakes the agent again. A message that arrives
 * while a wake is still on its way is decided when that wake ends, and one over the hourly cap when the cap allows,
 * never dropped. Of what waits to be decided, the newest arrival wins: one kept from earlier and replayed late never
 * replaces it.
 */
export class WakeUrls {
  private readonly db: Database;
  private readonly post: WebhookPost;
  private readonly secrets: Secrets;
  private readonly changes: Changes;
  private readonly activity: Activity;
  private readonly unread: (agentId: string) => number;
  private readonly allowPrivate: boolean;
  private readonly now: () => Date;
  private readonly schedule: (fn: () => void, ms: number) => void;
  private readonly log: (msg: string, fields: Record<string, unknown>) => void;
  /** Agents with a wake on its way, retries included. */
  private readonly sending = new Set<string>();
  /**
   * The newest message or notice that arrived while a wake was on its way, by agent, as it was then: its
   * `lastCheckIn` says whether the woken run had already checked the inbox, and so missed it. Written only by
   * `keepNewer`.
   */
  private readonly arrivedWhileSending = new Map<string, Pending>();
  /** Recent wake times by agent, for the hourly cap. */
  private readonly recent = new Map<string, number[]>();
  /**
   * The newest message or notice that came over the hourly cap, by agent: one wake for it is scheduled. Written only
   * by `keepNewer`.
   */
  private readonly deferred = new Map<string, Pending>();
  /** How many messages and notices have reached `kick`: each one's `arrival`. */
  private arrivals = 0;
  /** Recent test wakes by agent. Never cleared by a new wake URL: setting another address is what the cap is for. */
  private readonly tests = new Map<string, number[]>();
  private readonly registering = new Map<string, Promise<unknown>>();
  /** Bumped when the manager sets or removes the wake URL, so a chain of retries for the old one stops. */
  private readonly generation = new Map<string, number>();
  /** When this Portico started: a wake sent before it may have been followed by a check-in Portico no longer knows. */
  private readonly startedAt: number;

  constructor(deps: WakeUrlsDeps) {
    this.db = deps.db;
    this.post = deps.post;
    this.secrets = deps.secrets;
    this.changes = deps.changes;
    this.activity = deps.activity;
    this.unread = deps.unread;
    this.allowPrivate = deps.allowPrivate ?? false;
    this.now = deps.now ?? (() => new Date());
    this.schedule = deps.schedule ?? laterTimer;
    this.log = deps.log ?? (() => {});
    this.startedAt = this.now().getTime();
  }

  private row(agentId: string): WakeRow | null {
    return this.db
      .query("SELECT * FROM wake_urls WHERE agent_id = $agentId")
      .get({ agentId }) as WakeRow | null;
  }

  view(agentId: string): WakeUrlView | null {
    const row = this.row(agentId);
    if (!row) return null;
    return {
      host: new URL(row.url).host,
      createdAt: row.created_at,
      lastAt: row.last_at,
      lastStatus: row.last_status,
    };
  }

  has(agentId: string): boolean {
    return (
      this.db.query("SELECT 1 FROM wake_urls WHERE agent_id = $agentId").get({ agentId }) !== null
    );
  }

  /** A new or removed wake URL starts over: no chain of retries for the old one, and a fresh hourly count. */
  private reset(agentId: string): void {
    this.generation.set(agentId, (this.generation.get(agentId) ?? 0) + 1);
    this.sending.delete(agentId);
    this.arrivedWhileSending.delete(agentId);
    this.recent.delete(agentId);
    this.deferred.delete(agentId);
  }

  /** Where an agent's key is stored: what its encrypted form is bound to. */
  static place(agentId: string): SecretPlace {
    return { table: "wake_urls", column: "key", row: agentId };
  }

  /**
   * What proves a wake is Portico's: a signature when Portico issued the stored secret, and otherwise the stored key
   * as a bearer token. Made again for every try, so a signature's time is the time the try was sent.
   */
  private proof(stored: string, body: string): Record<string, string> {
    const secret = issuedSecret(stored);
    if (secret === null) return { authorization: `Bearer ${stored}` };
    return {
      [WAKE_SIGNATURE_HEADER]: signWake(secret, Math.floor(this.now().getTime() / 1000), body),
    };
  }

  /**
   * Saves the agent's wake URL and key, replacing any earlier one. Only for apps and connectors. `personId` is the
   * manager who set it, or null when the agent registered its own while joining. The key is stored encrypted.
   * `signedIn` says whether the caller's credential (the agent's token, or the manager's session) still works and may set one: asked just before the wake URL is
   * stored, so a call that outlasts a revocation or its key's replacement stores nothing.
   */
  async set(
    agent: Agent,
    personId: string | null,
    input: { url?: unknown; key?: unknown },
    signedIn: () => boolean = () => true,
  ): Promise<WakeUrlView> {
    return this.save(agent, personId, input, signedIn, null);
  }

  /** `issued` is a secret Portico just made, stored with its mark in place of a key from outside. */
  private async save(
    agent: Agent,
    personId: string | null,
    input: { url?: unknown; key?: unknown },
    signedIn: () => boolean,
    issued: string | null,
  ): Promise<WakeUrlView> {
    if (agent.type === "session")
      throw new PorticoError(
        "not_allowed",
        "Sessions get messages pushed and don't use a wake URL.",
      );
    const url = cleanWebhookUrl(input.url, this.allowPrivate);
    if (!url)
      throw new PorticoError(
        "bad_request",
        "The wake URL must be an https:// address, without a user name or password.",
      );
    const key = typeof input.key === "string" ? input.key.trim() : "";
    // No spaces in a key from outside, ever: ISSUED_MARK rests on it.
    if (issued === null && (!key || key.length > MAX_KEY_CHARS || /\s/.test(key))) {
      throw new PorticoError(
        "bad_request",
        "The key must be the routine's key: one word, no spaces.",
      );
    }
    const sealed = await this.secrets.seal(
      WakeUrls.place(agent.id),
      issued === null ? key : `${ISSUED_MARK}${issued}`,
    );
    if (!signedIn()) throw new PorticoError("unauthorized", SIGN_IN_ENDED);
    this.db
      .query(
        `INSERT INTO wake_urls (agent_id, url, key, set_by, created_at, last_status) VALUES ($agentId, $url, $key, $personId, $at, $status)
         ON CONFLICT (agent_id) DO UPDATE SET url = $url, key = $key, set_by = $personId, created_at = $at,
           last_at = NULL, last_status = $status`,
      )
      .run({
        agentId: agent.id,
        url,
        key: sealed,
        personId,
        at: this.now().toISOString(),
        status: issued === null ? null : WAKE_NOT_CONFIRMED,
      });
    this.reset(agent.id);
    this.activity.record("wake_set", {
      agentId: agent.id,
      personId,
      detail: { host: new URL(url).host, by_agent: personId === null },
    });
    this.changes.about({ agents: [agent.id] }, "agents");
    return this.view(agent.id)!;
  }

  /**
   * An agent registers its own wake URL. With a key, the same as `set`. With none, Portico makes a fresh secret, stores
   * it where a key is stored and the same way, and signs each wake with it: `issued` is for the caller to answer once.
   * `test` says whether to send the test wake now: not with a secret just issued, which the trigger can't have yet. The
   * same address again with no key keeps the stored secret, so that call is the test. A new secret is made only for
   * another address, after the wake URL was removed, or when `new_secret` is true; the old one then signs nothing.
   */
  register(
    agent: Agent,
    input: { url?: unknown; key?: unknown; new_secret?: unknown },
    signedIn: () => boolean = () => true,
  ): Promise<Registered> {
    // One at a time for an agent: of two calls at once, the second finds the first one's secret and makes no other.
    const turn = (this.registering.get(agent.id) ?? Promise.resolve()).then(() =>
      this.registerNow(agent, input, signedIn),
    );
    this.registering.set(
      agent.id,
      turn.catch(() => {}),
    );
    return turn;
  }

  private async registerNow(
    agent: Agent,
    input: { url?: unknown; key?: unknown; new_secret?: unknown },
    signedIn: () => boolean,
  ): Promise<Registered> {
    if (input.key !== undefined && input.key !== null)
      return { wake: await this.set(agent, null, input, signedIn), issued: null, test: true };
    const row = this.row(agent.id);
    if (
      row &&
      input.new_secret !== true &&
      row.url === cleanWebhookUrl(input.url, this.allowPrivate)
    ) {
      const stored = await this.secrets.open(WakeUrls.place(agent.id), row.key);
      if (!signedIn()) throw new PorticoError("unauthorized", SIGN_IN_ENDED);
      const wake = this.view(agent.id);
      if (stored.ok && issuedSecret(stored.value) !== null && wake)
        return { wake, issued: null, test: true };
    }
    const secret = newWakeSecret();
    const wake = await this.save(agent, null, input, signedIn, secret);
    return {
      wake,
      issued: { signing_secret: secret, signature_header: WAKE_SIGNATURE_HEADER },
      test: false,
    };
  }

  /**
   * One test wake, sent right after an agent or its manager set the wake URL, so joining ends with wake-ups known to
   * work. Says "wake.test" and no message. Returns how the wake went ("ok", "http_401", "timeout"), which the agent's
   * page shows like any other wake's outcome, or null when there is no wake URL. At most MAX_WAKE_TESTS_PER_HOUR an
   * hour for one agent: after that nothing is posted and the answer is "not_tested".
   */
  async test(
    agent: Agent,
    agentName: string,
    signedIn: () => boolean = () => true,
  ): Promise<string | null> {
    const row = this.row(agent.id);
    if (!row) return null;
    const at = this.now().getTime();
    const tests = (this.tests.get(agent.id) ?? []).filter((t) => at - t < HOUR_MS);
    if (tests.length >= MAX_WAKE_TESTS_PER_HOUR) {
      this.log("wake_test_capped", { agent_id: agent.id });
      return TEST_SKIPPED;
    }
    this.tests.set(agent.id, [...tests, at]);
    const generation = this.generation.get(agent.id) ?? 0;
    const key = await this.secrets.open(WakeUrls.place(agent.id), row.key);
    if (!key.ok) {
      this.unreadable(agent.id, key.reason);
      return SECRET_UNREADABLE;
    }
    // Asked again after the last wait, as before a wake URL is stored: a credential that ended posts nothing.
    if (!signedIn()) throw new PorticoError("unauthorized", SIGN_IN_ENDED);
    // Removed while its key was being read, as when the agent's credentials are revoked: nothing is posted.
    if (!this.row(agent.id)) return null;
    const sentAt = this.now();
    let result: WebhookResult;
    try {
      const body = JSON.stringify({
        portico: { event: "wake.test", agent: agentName, waiting: 0 },
      });
      result = await this.post({ url: row.url, headers: this.proof(key.value, body), body });
    } catch {
      result = { status: null, error: "unreachable" };
    }
    const status = statusOf(result);
    this.log("wake_test", { agent_id: agent.id, status });
    // A wake URL set again while the test was on its way keeps its own outcome.
    if ((this.generation.get(agent.id) ?? 0) === generation) {
      // Not confirmed stays so until a wake goes through: most often the trigger doesn't have the secret yet. A secret
      // that worked before keeps the failure itself.
      const kept =
        status !== "ok" && this.row(agent.id)?.last_status === WAKE_NOT_CONFIRMED
          ? WAKE_NOT_CONFIRMED
          : status;
      this.db
        .query(
          "UPDATE wake_urls SET last_at = $at, last_status = $status WHERE agent_id = $agentId",
        )
        .run({ agentId: agent.id, at: sentAt.toISOString(), status: kept });
      this.changes.about({ agents: [agent.id] }, "agents");
    }
    return status;
  }

  /** Returns whether there was one to remove. `personId` is null when the agent removed its own. */
  clear(agent: Agent, personId: string | null): boolean {
    const row = this.row(agent.id);
    if (!row) return false;
    this.db.query("DELETE FROM wake_urls WHERE agent_id = $agentId").run({ agentId: agent.id });
    this.reset(agent.id);
    this.activity.record("wake_removed", {
      agentId: agent.id,
      personId,
      detail: { host: new URL(row.url).host, by_agent: personId === null },
    });
    this.changes.about({ agents: [agent.id] }, "agents");
    return true;
  }

  /**
   * The stored key can't be read (another secrets key, or not what Portico stored): no wake goes out until the wake
   * URL is set again. Returns whether this is news, so the caller tells the agent once.
   */
  unreadable(agentId: string, reason: string): boolean {
    const changed = this.db
      .query(
        "UPDATE wake_urls SET last_at = $at, last_status = $status WHERE agent_id = $agentId AND last_status IS NOT $status",
      )
      .run({ agentId, at: this.now().toISOString(), status: SECRET_UNREADABLE }).changes;
    if (changed === 0) return false;
    this.log("wake_key_unreadable", { agent_id: agentId, reason });
    this.activity.record("wake_stopped", {
      agentId,
      detail: { via: "wake_url", reason: SECRET_UNREADABLE },
    });
    this.changes.about({ agents: [agentId] }, "agents");
    return true;
  }

  /**
   * A message for the agent is waiting, or one of Portico's own notices: wake the agent, unless the last wake covers
   * it. It does while that wake went through less than REWAKE_MS ago, was sent since this Portico started, and the
   * agent hasn't checked in since it was sent. Over the hourly cap, one wake is scheduled for when the cap allows it,
   * for whatever still waits then. While a wake is on its way, the run it started may already have checked the inbox,
   * so what arrives then is kept and decided by the same rule when that wake ends. A notice's wake has the same
   * envelope as a message's, with its own `event` and a `notice` in place of `latest`: there is no message behind it.
   */
  kick(agentId: string, info: WakeInfo | NoticeWakeInfo): void {
    this.attempt(agentId, { ...info, arrival: ++this.arrivals });
  }

  /**
   * Decides one arrival, new or kept from earlier: a kept one is replayed with its own `arrival` and `lastCheckIn`, so
   * it is judged as it was when it came and can't take the place of anything newer.
   */
  private attempt(agentId: string, info: Pending): void {
    const row = this.row(agentId);
    if (!row) return;
    if (this.sending.has(agentId)) {
      keepNewer(this.arrivedWhileSending, agentId, info);
      return;
    }
    const now = this.now().getTime();
    if (row.last_status === "ok" && row.last_at) {
      const sentAt = Date.parse(row.last_at);
      const checkedInSince = info.lastCheckIn !== null && info.lastCheckIn >= row.last_at;
      if (sentAt >= this.startedAt && !checkedInSince && now - sentAt < REWAKE_MS) return;
    }
    const recent = (this.recent.get(agentId) ?? []).filter((at) => now - at < HOUR_MS);
    if (recent.length >= MAX_WAKES_PER_HOUR) {
      this.defer(agentId, info, HOUR_MS - (now - recent[0]!));
      return;
    }
    this.recent.set(agentId, [...recent, now]);
    this.sending.add(agentId);
    const generation = this.generation.get(agentId) ?? 0;
    const current = () => (this.generation.get(agentId) ?? 0) === generation;
    const body = JSON.stringify({
      portico:
        "messageId" in info
          ? {
              event: "message.received",
              agent: info.agentName,
              waiting: info.waiting,
              latest: { message_id: info.messageId, from: info.from },
            }
          : {
              event: NOTICE_WAKE_EVENT,
              agent: info.agentName,
              waiting: info.waiting,
              notice: { id: info.noticeId, kind: info.kind },
            },
    });
    postWithRetry({
      post: this.post,
      schedule: this.schedule,
      now: this.now,
      // Read again on every try: a changed or removed wake URL ends the chain.
      request: async () => {
        const latest = current() ? this.row(agentId) : null;
        if (!latest) return null;
        const key = await this.secrets.open(WakeUrls.place(agentId), latest.key);
        if (!key.ok) {
          this.unreadable(agentId, key.reason);
          return null;
        }
        // Removed while its key was being read, as when the agent's credentials are revoked: nothing is posted.
        return current() && this.row(agentId)
          ? { url: latest.url, headers: this.proof(key.value, body), body }
          : null;
      },
      onResult: (status, sentAt, tries) => {
        this.log("wake_sent", { agent_id: agentId, status, try: tries });
        const before = this.row(agentId);
        // An answer that comes after the wake URL was changed or removed changes nothing and records nothing.
        if (!current() || !before) return;
        const at = sentAt.toISOString();
        const kept =
          status !== "ok" && before.last_status === WAKE_NOT_CONFIRMED
            ? WAKE_NOT_CONFIRMED
            : status;
        this.db
          .query(
            "UPDATE wake_urls SET last_at = $at, last_status = $status WHERE agent_id = $agentId",
          )
          .run({ agentId, at, status: kept });
        // The first failure after a wake went through, or after the wake URL was set, is when wake-ups stopped.
        if (status !== "ok" && (before?.last_status ?? "ok") === "ok")
          this.activity.record("wake_stopped", {
            agentId,
            detail: { via: "wake_url", reason: status },
          });
        // The page shows the outcome and the minute: refresh it only when either changes.
        if (before?.last_status !== kept || before?.last_at?.slice(0, 16) !== at.slice(0, 16))
          this.changes.about({ agents: [agentId] }, "agents");
      },
      onEnd: () => {
        if (!current()) return;
        this.sending.delete(agentId);
        // What arrived while this wake was on its way: woken for now, when the run had checked the inbox before it
        // arrived and it still waits. Its check-in time is the one read on arrival, so a check after it counts as none.
        const arrived = this.arrivedWhileSending.get(agentId);
        this.arrivedWhileSending.delete(agentId);
        const waiting = arrived ? this.unread(agentId) : 0;
        if (arrived && waiting > 0) this.attempt(agentId, { ...arrived, waiting });
      },
    });
  }

  /**
   * Over the hourly cap: one wake for the agent when the cap allows it, if something still waits then. When the timer
   * runs late, a wake may have started in between: the replay then waits behind it, and anything newer kept for that
   * wake stays.
   */
  private defer(agentId: string, info: Pending, ms: number): void {
    const scheduled = this.deferred.has(agentId);
    keepNewer(this.deferred, agentId, info);
    if (scheduled) return;
    this.log("wake_capped", { agent_id: agentId, retry_in_ms: ms });
    const generation = this.generation.get(agentId) ?? 0;
    this.schedule(() => {
      // A wake URL set or removed since then started over.
      if ((this.generation.get(agentId) ?? 0) !== generation) return;
      const latest = this.deferred.get(agentId);
      this.deferred.delete(agentId);
      const waiting = latest ? this.unread(agentId) : 0;
      if (latest && waiting > 0) this.attempt(agentId, { ...latest, waiting });
    }, ms);
  }
}

/** What the agent's own routes answer after registering: the status, the host, and how the test went or, once, the new secret and the step left. */
export function wakeAnswer<S extends { wake?: object }>(
  { wake, issued }: { wake: WakeUrlView; issued: IssuedWakeSecret | null },
  test: string | null,
  status: S,
) {
  return {
    ...status,
    wake: {
      host: wake.host,
      ...(issued ? { ...issued, next: WAKE_SECRET_NEXT } : { test }),
      ...status.wake,
    },
  };
}
