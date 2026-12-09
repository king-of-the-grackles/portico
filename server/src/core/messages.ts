import type { Database } from "bun:sqlite";
import { checkMessage, signedBy } from "../../../plugin-claude-code/src/signing";
import {
  type ChainCheck,
  type ChainedMessage,
  chainMessage,
  checkMessageChain,
  pruneMessageChain,
  recordSentFiles,
  sentFiles,
} from "./chain";
import type { SigningKeys } from "./signing-keys";
import type { Agents } from "./agents";
import type { Changes } from "./changes";
import { type Content, type ContentDb, merged, type Scope } from "./content";
import type { ContentKeys } from "./content-keys";
import { PorticoError } from "./errors";
import { checkLength, trimField } from "./lengths";
import { LOOP_LIMIT, LOOP_WINDOW_MS, loopGuardRetryAt } from "./guards";
import type { InboxWaits } from "./inbox-waits";
import { DAY_MS, HOUR_MS, LIMITS, MINUTE_MS } from "./limits";
import { letThrough } from "./tasks";
import type { Workspaces } from "./workspaces";
import { finalFacts, finalValue } from "./types";
import type {
  Agent,
  AgentStateWord,
  Decision,
  DeliveryTier,
  HeldFor,
  Message,
  MessageStatus,
  Notice,
  Thread,
  Workspace,
} from "./types";

interface MessageRow {
  id: string;
  thread_id: string;
  from_id: string;
  to_id: string;
  subject: string;
  text: string;
  reply_to: string | null;
  root_id: string;
  summary: string | null;
  final: number;
  send_key: string | null;
  status: string;
  held_at: string | null;
  held_for: string | null;
  decision: string | null;
  decided_by: string | null;
  decided_at: string | null;
  created_at: string;
  expires_at: string;
  delivered_at: string | null;
  withdrawn_at: string | null;
  sender_notified_at: string | null;
  /** 1: subject, text and summary are stored encrypted under the workspace's key. */
  enc: number;
}

interface ThreadRow {
  id: string;
  a_id: string;
  b_id: string;
  started_by: string;
  created_at: string;
  last_message_at: string;
}

/** The three columns of a message that are stored encrypted. */
const MESSAGE_SEALED = ["subject", "text", "summary"] as const;

/**
 * A row as a message of the workspace whose content database the row came from. A row stored encrypted is opened
 * here, the one place a stored row becomes a message: everything past this point holds the text as it was sent.
 */
function toMessage(row: MessageRow, workspaceId: string, keys: ContentKeys): Message {
  const open = (column: (typeof MESSAGE_SEALED)[number], stored: string) =>
    row.enc
      ? keys.open({ portico: workspaceId, table: "messages", column, row: row.id }, stored)
      : stored;
  return {
    id: row.id,
    workspaceId,
    threadId: row.thread_id,
    fromId: row.from_id,
    toId: row.to_id,
    subject: open("subject", row.subject),
    text: open("text", row.text),
    replyTo: row.reply_to,
    rootId: row.root_id,
    summary: row.summary === null ? null : open("summary", row.summary),
    // The `final` column holds two facts: see FINAL in types.ts.
    ...finalFacts(row.final),
    sendKey: row.send_key,
    status: row.status as MessageStatus,
    heldAt: row.held_at,
    heldFor: row.held_for as HeldFor | null,
    decision: row.decision as Decision | null,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    deliveredAt: row.delivered_at,
    withdrawnAt: row.withdrawn_at,
    senderNotifiedAt: row.sender_notified_at,
  };
}

function toThread(row: ThreadRow, workspaceId: string): Thread {
  return {
    id: row.id,
    aId: row.a_id,
    bId: row.b_id,
    startedBy: row.started_by,
    createdAt: row.created_at,
    lastMessageAt: row.last_message_at,
    workspaceId,
  };
}

/** `$p0, $p1, …` for a list of values, added to the bindings. */
function among(
  values: string[],
  prefix: string,
  bindings: Record<string, string | number>,
): string {
  return values
    .map((value, i) => {
      bindings[`${prefix}${i}`] = value;
      return `$${prefix}${i}`;
    })
    .join(", ");
}

/** The most of each kind one deliveries list holds, and one ack may name, so a single ack always covers a list. */
export const DELIVERY_BATCH_MAX = 500;

/** How many messages one page of a thread holds by default, and at most. */
const THREAD_PAGE = 200;
const THREAD_PAGE_MAX = 2000;

/**
 * What the sender hears about once: a held message that ended, a message that expired before it was picked up, and a
 * message that was withdrawn.
 */
const UPDATE =
  "from_id = $agent AND sender_notified_at IS NULL AND " +
  "((held_at IS NOT NULL AND status IN ('delivered', 'declined', 'expired')) OR (held_at IS NULL AND status = 'expired') OR status = 'withdrawn')";
/** A message the agent can pick up now. */
const PENDING = "to_id = $agent AND status = 'pending' AND expires_at > $now";

/** Anything that breaks a line, or that a frame would turn into a line break: CR, LF, NEL and the Unicode separators. */
const LINE_BREAK = /[\r\n\u0085\u2028\u2029]/;

/**
 * A subject as given: trimmed, one line, 1 to 120 characters. A longer one is cut to fit at a word boundary, and
 * `warnings` gets a warning that quotes what was cut.
 */
export function checkSubject(value: unknown, warnings?: string[]): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new PorticoError(
      "bad_request",
      "subject is required: one line saying what the message asks for.",
    );
  }
  if (LINE_BREAK.test(value.trim()))
    throw new PorticoError("bad_request", "subject must be one line.");
  return trimField("subject", value.trim(), LIMITS.maxSubjectChars, warnings);
}

/** An optional summary: trimmed, one line, at most 120 characters, a longer one cut to fit; empty or absent is none. */
export function checkSummary(value: unknown, warnings?: string[]): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new PorticoError("bad_request", "summary must be a string.");
  const summary = value.trim();
  if (summary === "") return null;
  if (LINE_BREAK.test(summary)) throw new PorticoError("bad_request", "summary must be one line.");
  return trimField("summary", summary, LIMITS.maxSubjectChars, warnings);
}

/** An optional key: trimmed, one line, at most 200 characters; empty or absent is none. */
function checkSendKey(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new PorticoError("bad_request", "key must be a string.");
  const key = value.trim();
  if (key === "") return null;
  if (LINE_BREAK.test(key)) throw new PorticoError("bad_request", "key must be one line.");
  checkLength("key", key, LIMITS.maxSendKeyChars);
  return key;
}

function checkText(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "")
    throw new PorticoError("bad_request", "text must be a non-empty string.");
  if (new TextEncoder().encode(value).length > LIMITS.maxMessageKb * 1024) {
    throw new PorticoError("too_large", `text is larger than ${LIMITS.maxMessageKb} KB.`);
  }
  return value;
}

/** What sending needs from files: which ones a sender may attach, putting them on a message, and reading them back. */
export interface MessageFiles {
  /** The IDs as given, cleaned, with no check of who may attach them. */
  ids(attachments: unknown): string[];
  /** The files a send may carry, checked, each with where its bytes are now. */
  attachable(caller: Agent, attachments: unknown): { id: string }[];
  /** Puts the files `attachable` gave on a message, inside the send's transaction in the message's own content database. */
  attach(content: ContentDb, messageId: string, files: { id: string }[]): void;
  /** After the send's transaction: the files' bytes are copied into the message's workspace. */
  attached(message: Message, files: { id: string }[]): void;
  of(message: Pick<Message, "id" | "workspaceId">): { id: string }[];
}

export interface MessagesDeps {
  /** Each workspace's own database: every thread and message lives in one. */
  content: Content;
  /** Each workspace's own key: subjects, text and summaries are stored encrypted under it. */
  keys: ContentKeys;
  agents: Agents;
  /** The reach rule, and which workspace a conversation goes in. */
  workspaces: Workspaces;
  /** Whether the receiver always allows messages from the sender: the agent's own list. */
  alwaysAllows: (agentId: string, senderId: string) => boolean;
  /** First contact: whether the agents of one person get through to the agents of another. By default, everyone's do. */
  peopleAllowed?: (personId: string, senderPersonId: string) => boolean;
  /** The name of the person, for the sentences a held send answers with. */
  personName?: (personId: string) => string;
  /** The page where a held message is decided. */
  heldLink?: (messageId: string) => string;
  /** A send was refused: for the Portico's record and the alert about repeated refusals. Never the message. */
  onRefused?: (refusal: {
    caller: Agent;
    receiver: Agent | null;
    workspace: Workspace | null;
    code: string;
  }) => void;
  changes: Changes;
  /** Where check_inbox calls wait; Portico wakes them as it nudges sessions. */
  waits: InboxWaits;
  /** The files a message can carry. Without it, messages carry none. */
  files?: MessageFiles;
  /** The signing keys agents registered: a signed message is checked against its sender's. Without it, none is taken. */
  signingKeys?: SigningKeys;
  /** The addresses this server is known by: a signed message names the server it is for. */
  servers?: () => string[];
  now?: () => Date;
  newId?: () => string;
  notify?: (notice: Notice) => void;
  log?: (msg: string, fields: Record<string, unknown>) => void;
}

/**
 * The start of the SQL for "not a message that never left someone else's side": close with the test for whose side
 * reads, and a parenthesis. The same rule as `neverSent` in tasks.ts.
 */
const NEVER_SENT_ELSEWHERE =
  "NOT (held_for IS 'outbound' AND status NOT IN ('pending', 'delivered')";

/** Said with the answer to a send that came signed by a key its person has taken off. */
const KEY_REMOVED_NOTE =
  "This agent's signing key was removed on Portico, so the message was sent without a signature and shows as relayed, not verified. Send without signed from now on. To sign again, join again to register a key.";

/** Said to a signed note handed in a second time. */
const SIGNED_TWICE =
  "This signed message was sent already: one signed message makes one message. To send again, sign again.";

/** How far a signed message's own time may be from Portico's clock when it is sent. */
const SIGNED_WINDOW_MS = 10 * 60_000;

/**
 * Whether a message's sender signed it, as Portico finds it now. `verified`: the stored message matches the signature
 * of a key the sender's person allowed. `unsigned`: the sender signed nothing (a connector, an older plugin, an app
 * with no key): Portico relayed it, and that is all Portico can say. `failed`: there is a signature and the stored
 * message no longer matches it, or its key is gone.
 */
export type MessageSignature =
  | {
      state: "verified";
      keyId: string;
      publicKey: string;
      envelope: string;
      holder: "computer" | "agent";
      moved: boolean;
    }
  | { state: "unsigned" }
  | { state: "failed"; keyId: string };

/**
 * Messages between agents, the threads they form, holds for approval, and what each agent picks up. Every thread and
 * message lives in one workspace's content database. A read names whose content to look in (a scope), or starts from
 * a thread or message already found, which says which workspace it is in. Nothing here searches every workspace for a
 * caller; only the sweeps (`expireDue`, `prune`) walk them all.
 */
export class Messages {
  private readonly content: Content;
  private readonly keys: ContentKeys;
  private readonly agents: Agents;
  private readonly workspaces: Workspaces;
  private readonly alwaysAllows: (agentId: string, senderId: string) => boolean;
  private readonly peopleAllowed: (personId: string, senderPersonId: string) => boolean;
  private readonly personName: (personId: string) => string;
  private readonly heldLink: ((messageId: string) => string) | null;
  private readonly onRefused: NonNullable<MessagesDeps["onRefused"]>;
  private readonly changes: Changes;
  private readonly waits: InboxWaits;
  private readonly files: MessageFiles | null;
  private readonly signingKeys: SigningKeys | null;
  private readonly servers: () => string[];
  /** Messages whose failed signature was reported already, so one is said once while the server runs. */
  private readonly failedReported = new Set<string>();
  /** Signed notes that made a message, by key and one-time ID, until their window is over: a note works once. */
  private readonly signedSeen = new Map<string, number>();
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly notify: (notice: Notice) => void;
  private readonly log: (msg: string, fields: Record<string, unknown>) => void;
  /** check_inbox calls waiting now, by slot (a session's run, or the agent). */
  private readonly waitingSlots = new Map<string, number>();

  constructor(deps: MessagesDeps) {
    this.content = deps.content;
    this.keys = deps.keys;
    this.agents = deps.agents;
    this.workspaces = deps.workspaces;
    this.alwaysAllows = deps.alwaysAllows;
    this.peopleAllowed = deps.peopleAllowed ?? (() => true);
    this.personName = deps.personName ?? (() => "that agent's person");
    this.heldLink = deps.heldLink ?? null;
    this.onRefused = deps.onRefused ?? (() => {});
    this.changes = deps.changes;
    this.waits = deps.waits;
    this.files = deps.files ?? null;
    this.signingKeys = deps.signingKeys ?? null;
    this.servers = deps.servers ?? (() => []);
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => crypto.randomUUID());
    this.notify = deps.notify ?? (() => {});
    this.log = deps.log ?? (() => {});
  }

  /**
   * Sends a message. Three things can hold it for a person, the first that applies:
   * - outbound: the sender's own person asked to see what the sender writes to other people's agents;
   * - first contact: the receiver's person hasn't allowed the sender's person yet, whatever the receiver's own setting;
   * - approval: the receiver requires approval and doesn't always allow the sender.
   * The last two never hold a reply in a conversation the receiver itself wrote in during the last 24 hours, and two
   * agents of one person are never held by the first two. Every message obeys the size limit, the hourly limit and
   * the loop guard. A reply with done: false says more is coming. A message with no_reply_needed tells the receiver not
   * to answer only to acknowledge: a reply is still accepted. A message with a key the
   * sender used before isn't sent again: the first one comes back. Attachments are file IDs: finished uploads of the
   * sender's own, or files the sender received.
   *
   * The two agents must be in one workspace now. A name (`to`) finds only agents the sender reaches. A new conversation
   * goes in the most private workspace the two share (`Workspaces.route`). A reply (`reply_to`) stays in the workspace
   * of the message it answers while that workspace still joins the two. When it no longer does and another workspace
   * joins them, the old conversation is read-only: the message starts a new conversation in the routed workspace, with
   * no reply_to, and the result's note says so. When the two share no workspace, the send is refused.
   */
  send(
    caller: Agent,
    input: {
      to?: unknown;
      subject: unknown;
      text: unknown;
      replyTo?: unknown;
      summary?: unknown;
      done?: unknown;
      noReplyNeeded?: unknown;
      key?: unknown;
      attachments?: unknown;
      /** The message as its sender signed it (signMessage in the plugin's signing.ts), from an agent that holds a key. */
      signed?: unknown;
      /** The address the request itself came to: a sender signs for the address it reaches Portico at, which behind a proxy or on a local port isn't always the public one. */
      origin?: string;
    },
  ): {
    message: Message;
    delivery: DeliveryTier;
    warnings: string[];
    note: string | null;
    workspace: Workspace | null;
    keyRemoved?: boolean;
  } {
    // What the sender hears besides the message: warnings first (anything Portico cut to fit, words that say no reply
    // is needed on a message that waits for one), then notes. Neither ever stops the send.
    const warnings: string[] = [];
    const notes: string[] = [];
    const subject = checkSubject(input.subject, warnings);
    const text = checkText(input.text);
    const summary = checkSummary(input.summary, warnings);
    const sendKey = checkSendKey(input.key);
    if (input.done !== undefined && input.done !== null && typeof input.done !== "boolean") {
      throw new PorticoError("bad_request", "done must be true or false.");
    }
    const final = input.done !== false;
    if (
      input.noReplyNeeded !== undefined &&
      input.noReplyNeeded !== null &&
      typeof input.noReplyNeeded !== "boolean"
    ) {
      throw new PorticoError("bad_request", "no_reply_needed must be true or false.");
    }
    const noReplyNeeded = input.noReplyNeeded === true;
    if (noReplyNeeded && !final) {
      throw new PorticoError(
        "bad_request",
        "no_reply_needed can't go with done: false, which says more is coming. Leave one of the two out.",
      );
    }
    if (sendKey !== null) {
      const first = this.sentWithKey(caller.id, sendKey);
      if (first) {
        // A retry repeats the message. Anything else under the same key is a different message, and coming back with
        // the first one would drop it silently, so say so instead.
        const replyTo =
          typeof input.replyTo === "string" && input.replyTo !== "" ? input.replyTo : null;
        const to =
          typeof input.to === "string" && input.to.trim() !== ""
            ? this.agents.resolve(input.to, caller.id).id
            : first.toId;
        // Compared as named, before any check of the files: a retry stays safe after the first message's files went
        // (a declined message drops them), and then there is nothing left to compare.
        const namedFiles = this.files?.ids(input.attachments) ?? [];
        const firstFiles = (this.files?.of(first) ?? []).map((file) => file.id);
        const sameFiles =
          (first.status === "declined" && firstFiles.length === 0) ||
          (firstFiles.length === namedFiles.length &&
            firstFiles.every((id, i) => id === namedFiles[i]));
        // A reply that started a new conversation, because its workspace stopped joining the two, was stored with no
        // reply_to: the message the retry names is then in another workspace than the first message.
        const named = (id: string) => this.get({ agent: caller.id }, id);
        const sameReply =
          first.replyTo === replyTo ||
          (first.replyTo === null &&
            replyTo !== null &&
            (named(replyTo)?.workspaceId ?? first.workspaceId) !== first.workspaceId);
        if (
          first.subject !== subject ||
          first.text !== text ||
          first.final !== final ||
          first.noReplyNeeded !== noReplyNeeded ||
          !sameReply ||
          first.toId !== to ||
          !sameFiles
        ) {
          throw new PorticoError(
            "conflict",
            `The key ${sendKey} already sent message ${first.id} (${first.subject}), which differs from this one. A retry ` +
              "already went through; for a new message, use a new key.",
          );
        }
        const receiver = this.agents.get(first.toId);
        // The first answer may never have arrived: the retry repeats its warnings.
        const unflagged = receiver
          ? replyWarning(first, this.agents.nameFor(receiver, caller.ownerId))
          : null;
        return {
          message: first,
          delivery: first.status === "held" || !receiver ? "held" : this.agents.tier(receiver),
          warnings: unflagged ? [...warnings, unflagged] : warnings,
          note: [
            "Already sent with this key, so nothing new was sent. This is the first message.",
            ...(receiver && first.noReplyNeeded && first.status !== "held"
              ? [noReplyNote(first, this.agents.nameFor(receiver, caller.ownerId))]
              : []),
          ].join(" "),
          workspace: this.workspaces.known(first.workspaceId),
        };
      }
    }
    const attachments = this.attachable(caller, input.attachments);
    const signing = this.checkSigned(caller, input, {
      subject,
      text,
      summary,
      final,
      noReplyNeeded,
      sendKey,
      files: attachments.map((file) => file.id),
    });
    // The sender's key was taken off on Portico and the sender still signs: the message goes as any unsigned one,
    // and the sender is told, once it reads the answer, to stop signing.
    const keyRemoved = signing === "key_removed";
    const signature = keyRemoved ? null : signing;
    if (keyRemoved) notes.push(KEY_REMOVED_NOTE);
    let receiver: Agent | null = null;
    if (typeof input.to === "string" && input.to.trim() !== "") {
      try {
        receiver = this.agents.resolve(input.to, caller.id);
      } catch (err) {
        // A name that reaches nobody is a refused send too: many in a row is what a misled agent looks like.
        if (
          err instanceof PorticoError &&
          (err.code === "unknown_agent" || err.code === "not_allowed")
        )
          this.onRefused({ caller, receiver: null, workspace: null, code: err.code });
        throw err;
      }
    }
    let original: Message | null = null;
    if (input.replyTo !== undefined && input.replyTo !== null && input.replyTo !== "") {
      // Only among the caller's own workspaces: a message anywhere else answers the same as one that doesn't exist.
      original =
        typeof input.replyTo === "string" ? this.get({ agent: caller.id }, input.replyTo) : null;
      if (!original || (original.toId !== caller.id && original.fromId !== caller.id)) {
        throw new PorticoError(
          "bad_request",
          "reply_to must be the ID of a message sent to or by this agent.",
        );
      }
      // A message a person hasn't let through isn't the receiver's to answer: answering would open the conversation.
      if (original.toId === caller.id && !letThrough(original)) {
        throw new PorticoError(
          "bad_request",
          "reply_to must be the ID of a message sent to or by this agent.",
        );
      }
      const other = original.toId === caller.id ? original.fromId : original.toId;
      if (receiver && receiver.id !== other) {
        throw new PorticoError(
          "bad_request",
          "reply_to names a message from a different thread. Leave out to, or fix reply_to.",
        );
      }
      receiver ??= this.agents.require(other);
    }
    if (!receiver)
      throw new PorticoError("bad_request", "to is required unless reply_to is given.");
    if (!final && original === null) {
      throw new PorticoError(
        "bad_request",
        "done: false marks a reply as an update with more to come, so reply_to is required.",
      );
    }
    if (receiver.id === caller.id)
      throw new PorticoError("bad_request", "An agent can't send a message to itself.");
    const everyShared = this.workspaces.shared(caller.id, receiver.id);
    if (everyShared.length === 0) {
      this.onRefused({ caller, receiver, workspace: null, code: "not_allowed" });
      throw new PorticoError(
        "not_allowed",
        `You and \`${this.agents.nameFor(receiver, caller.ownerId)}\` no longer share a Portico, so the conversation is ` +
          "read-only. list_agents shows who can be reached now.",
      );
    }
    // Nothing moves through a paused workspace. The two may still share another.
    const shared = everyShared.filter((w) => w.pausedAt === null);
    if (shared.length === 0) {
      const paused = everyShared[0]!;
      this.onRefused({ caller, receiver, workspace: paused, code: "paused" });
      throw new PorticoError(
        "not_allowed",
        `${paused.phrase.charAt(0).toUpperCase()}${paused.phrase.slice(1)} is paused, so nothing moves through that Portico: this message was not sent. ` +
          `${this.personName(paused.ownerId)}, who paused the Portico, can resume the Portico on Portico's pages.`,
      );
    }
    // A reply stays where the conversation is while that workspace still joins the two. Otherwise the conversation is
    // read-only, and the message starts a new one where a new conversation between the two goes.
    const stays = original !== null && shared.some((w) => w.id === original.workspaceId);
    const workspace: Workspace = stays
      ? shared.find((w) => w.id === original!.workspaceId)!
      : this.workspaces.route(caller.id, receiver.id)!;
    const moved = original !== null && !stays;
    const replyTo = stays ? original!.id : null;
    const rootId = stays ? original!.rootId : null;
    try {
      this.requireBudget(caller, receiver, shared);
    } catch (err) {
      if (err instanceof PorticoError)
        this.onRefused({ caller, receiver, workspace, code: err.code });
      throw err;
    }

    const at = this.iso();
    const content = this.content.for(workspace.id);
    const message = content.db.transaction(() => {
      const thread =
        this.threadIn(content, caller.id, receiver.id) ??
        this.startThread(content, caller.id, receiver.id, at);
      // A newly joined agent nobody vouched for is held on its way out too, whatever its switch says: its own person
      // sees what it sends to other people's agents before anyone on the receiving side is asked anything.
      const heldFor: HeldFor | null =
        (caller.outboundHold || caller.unproven) && caller.ownerId !== receiver.ownerId
          ? "outbound"
          : this.arrivalHold(content.db, caller, receiver, replyTo);
      const held = heldFor !== null;
      const id = this.newId();
      const m: Message = {
        id,
        workspaceId: workspace.id,
        threadId: thread.id,
        fromId: caller.id,
        toId: receiver.id,
        subject,
        text,
        replyTo,
        rootId: rootId ?? id,
        summary,
        final,
        noReplyNeeded,
        sendKey,
        status: held ? "held" : "pending",
        heldAt: held ? at : null,
        heldFor,
        decision: null,
        decidedBy: null,
        decidedAt: null,
        createdAt: at,
        expiresAt: this.iso(LIMITS.messageExpiryHours * HOUR_MS),
        deliveredAt: null,
        withdrawnAt: null,
        senderNotifiedAt: null,
      };
      this.insert(content.db, m);
      if (attachments.length > 0) this.files!.attach(content, id, attachments);
      // What the message is sent with, kept beside it for as long as it is kept: the one list a check ever reads.
      recordSentFiles(
        content.db,
        id,
        attachments.map((file) => file.id),
      );
      // The signed note and the salt of the message's link are stored the way its words are.
      const enc = this.keys.on;
      const seal = (table: string, column: string, value: string) =>
        enc ? this.keys.seal({ portico: workspace.id, table, column, row: id }, value) : value;
      if (signature) {
        // One signed note makes one message: the same note handed in again, after a restart too, makes none.
        if (
          content.db
            .query("SELECT 1 FROM message_signatures WHERE key_id = $keyId AND jti = $jti")
            .get({ keyId: signature.keyId, jti: signature.jti })
        )
          throw new PorticoError("conflict", SIGNED_TWICE);
        // `moved`: Portico itself stored this reply as the start of a new conversation, and says so beside the
        // signature, which still names the message it answered.
        content.db
          .query(
            "INSERT INTO message_signatures (message_id, key_id, envelope, enc, jti, moved) VALUES ($id, $keyId, $envelope, $enc, $jti, $moved)",
          )
          .run({
            id,
            keyId: signature.keyId,
            envelope: seal("message_signatures", "envelope", signature.envelope),
            enc: enc ? 1 : 0,
            jti: signature.jti,
            moved: moved ? 1 : 0,
          });
      }
      chainMessage(
        content.db,
        this.chained(
          m,
          attachments.map((file) => file.id),
          signature?.keyId ?? null,
        ),
        (salt) => ({ stored: seal("message_chain", "salt", salt), enc }),
      );
      content.db
        .query("UPDATE threads SET last_message_at = $at WHERE id = $id")
        .run({ id: thread.id, at });
      return m;
    })();
    if (attachments.length > 0) this.files!.attached(message, attachments);
    if (signature)
      this.signedSeen.set(
        `${signature.keyId}:${signature.jti}`,
        this.now().getTime() + 2 * SIGNED_WINDOW_MS,
      );
    this.onChained?.(workspace.id);

    const delivery: DeliveryTier = message.status === "held" ? "held" : this.agents.tier(receiver);
    this.log("message_sent", {
      message_id: message.id,
      workspace_id: workspace.id,
      from: caller.id,
      to: receiver.id,
      delivery,
      moved,
      signed: signature !== null,
    });
    this.notify({ kind: "message_sent", message });
    this.changes.about(
      { agents: [message.fromId, message.toId] },
      ...(message.status === "held" ? (["threads", "approvals"] as const) : (["threads"] as const)),
    );
    const name = this.agents.nameFor(receiver, caller.ownerId);
    if (moved) {
      notes.push(
        `The message reply_to names is in a conversation whose Portico no longer joins this agent and ${name}, so ` +
          `that conversation is read-only. This message started a new conversation in ${workspace.phrase}, ` +
          "with no reply_to.",
      );
    }
    if (delivery === "held") notes.push(this.heldNote(message, caller, receiver, name));
    else if (noReplyNeeded) notes.push(noReplyNote(message, name));
    const review = delivery === "held" ? this.heldReview(message, caller, receiver) : null;
    if (review) notes.push(review);
    const unflagged = replyWarning(message, name);
    if (unflagged) warnings.push(unflagged);
    const recipient = this.recipientState(receiver, caller, name);
    if (recipient) warnings.push(recipient);
    return {
      message,
      delivery,
      warnings,
      note: notes.length > 0 ? notes.join(" ") : null,
      workspace,
      ...(keyRemoved ? { keyRemoved } : {}),
    };
  }

  /**
   * One line on the recipient when it cannot take the message now, from the same sessions list every state comes from
   * (Agents.entry). None for an app or connector, which has no sessions, and none while any session is Working or
   * Available: the message is read there. The sender's own person hears why (the reset time, how many sessions);
   * anyone else's agent shows the state word alone. Never blocks the send.
   */
  private recipientState(receiver: Agent, caller: Agent, name: string): string | null {
    const e = this.agents.entry(receiver);
    if (
      e.state === null ||
      e.sessions.some((s) => s.state === "working" || s.state === "available")
    )
      return null;
    const own = receiver.ownerId === caller.ownerId;
    const phrase = (state: AgentStateWord, until: string | null): string => {
      if (!own)
        return state === "paused"
          ? "paused on its usage limit"
          : state === "not_running"
            ? "not running"
            : state.replace("_", " ");
      switch (state) {
        case "paused":
          return `paused on its usage limit${until ? ` until ${new Date(until).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "UTC" })} UTC` : ""}`;
        case "blocked":
          return "blocked: waiting on its person at a prompt";
        case "not_responding":
          return "not responding";
        default:
          return "not running: it gets this when it next starts";
      }
    };
    if (own && e.sessions.length > 1) {
      return `None of ${name}'s ${e.sessions.length} sessions can take this now: ${e.sessions.map((s) => `one is ${phrase(s.state, s.until)}`).join(", ")}. It waits for the first that can.`;
    }
    return `${name} is ${phrase(e.state, e.until)}.`;
  }

  /**
   * Picks up the caller's pending messages (they become delivered) and the outcomes of its held messages (marked
   * reported), from every workspace the caller is or was in, oldest first. Marks the caller checked in.
   */
  inbox(caller: Agent): { messages: Message[]; updates: Message[] } {
    const at = this.iso();
    const messages: Message[][] = [];
    const updates: Message[][] = [];
    const open = this.deliverable(caller.id);
    for (const content of this.content.of({ agent: caller.id })) {
      content.db.transaction(() => {
        // Only through a workspace the caller is in now, that isn't deleted or paused. Outcomes come from anywhere.
        const pending = open.has(content.workspaceId)
          ? this.pendingFor(content, caller.id, at, -1)
          : [];
        const outcomes = this.updatesFor(content, caller.id, -1);
        this.markDelivered(
          content.db,
          caller.id,
          pending.map((m) => m.id),
          at,
        );
        this.markNotified(
          content.db,
          caller.id,
          outcomes.map((m) => m.id),
          at,
        );
        messages.push(
          pending.map((m) => ({ ...m, status: "delivered" as const, deliveredAt: at })),
        );
        updates.push(outcomes.map((m) => ({ ...m, senderNotifiedAt: at })));
      })();
    }
    const outcome = { messages: merged(messages, sentAt), updates: merged(updates, endedAt) };
    this.agents.checkedIn(caller);
    this.afterDelivery(outcome.messages);
    return outcome;
  }

  /** What a session's plugin has to deliver, oldest first, at most DELIVERY_BATCH_MAX of each. Changes nothing. */
  pending(caller: Agent): { messages: Message[]; updates: Message[] } {
    const at = this.iso();
    const contents = this.content.of({ agent: caller.id });
    const open = this.deliverable(caller.id);
    const pending = {
      messages: merged(
        contents
          .filter((c) => open.has(c.workspaceId))
          .map((c) => this.pendingFor(c, caller.id, at, DELIVERY_BATCH_MAX)),
        sentAt,
      ).slice(0, DELIVERY_BATCH_MAX),
      updates: merged(
        contents.map((c) => this.updatesFor(c, caller.id, DELIVERY_BATCH_MAX)),
        endedAt,
      ).slice(0, DELIVERY_BATCH_MAX),
    };
    this.agents.checkedIn(caller);
    return pending;
  }

  /** Marks delivered messages delivered and reported updates reported: only the caller's own, only those still waiting. */
  ack(
    caller: Agent,
    ack: { messages: string[]; updates: string[] },
  ): { messages: number; updates: number } {
    const at = this.iso();
    const ids = [...new Set(ack.messages)];
    const updateIds = [...new Set(ack.updates)];
    const delivered: Message[] = [];
    let notified = 0;
    const open = this.deliverable(caller.id);
    for (const content of this.content.of({ agent: caller.id })) {
      content.db.transaction(() => {
        // Marked first, then read back: only the ones this ack delivered carry this delivered_at.
        if (open.has(content.workspaceId)) this.markDelivered(content.db, caller.id, ids, at);
        for (const id of ids) {
          const m = this.getIn(content, id);
          if (m && m.toId === caller.id && m.deliveredAt === at) delivered.push(m);
        }
        notified += this.markNotified(content.db, caller.id, updateIds, at);
      })();
    }
    this.afterDelivery(delivered);
    return { messages: delivered.length, updates: notified };
  }

  /**
   * When the oldest message waiting for the agent became deliverable: sent, or allowed after being held. Null when
   * nothing waits. Read for the person's banner when the agent's wake-ups stopped.
   */
  oldestWaiting(agentId: string): string | null {
    const now = this.iso();
    const open = this.deliverable(agentId);
    let oldest: string | null = null;
    for (const { db, workspaceId } of this.content.of({ agent: agentId })) {
      if (!open.has(workspaceId)) continue;
      const row = db
        .query(`SELECT MIN(COALESCE(decided_at, created_at)) AS at FROM messages WHERE ${PENDING}`)
        .get({ agent: agentId, now }) as { at: string | null };
      if (row.at && (oldest === null || row.at < oldest)) oldest = row.at;
    }
    return oldest;
  }

  /** Pending messages and unreported outcomes: what the caller's next check_inbox would pick up. */
  unreadCount(agentId: string): number {
    const now = this.iso();
    let count = 0;
    const open = this.deliverable(agentId);
    for (const { db, workspaceId } of this.content.of({ agent: agentId })) {
      const row = db
        .query(
          `SELECT (SELECT COUNT(*) FROM messages WHERE ${PENDING}) AS pending,
                  (SELECT COUNT(*) FROM messages WHERE ${UPDATE}) AS updates`,
        )
        .get({ agent: agentId, now }) as { pending: number; updates: number };
      count += (open.has(workspaceId) ? row.pending : 0) + row.updates;
    }
    return count + this.extraUnread(agentId);
  }

  /** The IDs of the messages and outcomes unreadCount counts: for a mark that changes when what waits does. */
  waitingIds(agentId: string): string[] {
    const open = this.deliverable(agentId);
    const ids: string[] = [];
    for (const { db, workspaceId } of this.content.of({ agent: agentId })) {
      const rows = db
        .query(`SELECT id, (${PENDING}) AS pending FROM messages WHERE (${PENDING}) OR (${UPDATE})`)
        .all({ agent: agentId, now: this.iso() }) as { id: string; pending: number }[];
      for (const row of rows) if (!row.pending || open.has(workspaceId)) ids.push(row.id);
    }
    return ids;
  }

  /** What else waits for an agent besides messages and outcomes: Portico's own notices. Set by portico.ts. */
  extraUnread: (agentId: string) => number = () => 0;

  /** The workspaces a message can reach the agent through now: the agent is in each, and none is deleted or paused. */
  private deliverable(agentId: string): Set<string> {
    return new Set(
      this.workspaces
        .ofAgent(agentId)
        .filter((w) => w.pausedAt === null)
        .map((w) => w.id),
    );
  }

  hasWaiting(agentId: string): boolean {
    return this.unreadCount(agentId) > 0;
  }

  /**
   * Waits up to `ms` until the caller has something to pick up, and marks it checked in as the wait starts. Ends early
   * when the caller's credential stops working (`valid`, checked on every wake; by default, while the agent exists) or
   * when the signal aborts because the caller went away or cancelled; then nothing should be picked up. Times out by
   * the real clock: a wait is real time.
   */
  async waitForInbox(
    caller: Agent,
    ms: number,
    opts: { signal?: AbortSignal; valid?: () => boolean; slot?: string } = {},
  ): Promise<"ready" | "timeout" | "gone" | "aborted"> {
    const valid = opts.valid ?? (() => this.agents.get(caller.id) !== null);
    // Counted per slot: a session's run, so the conversations sharing a folder's agent each get the allowance.
    const slot = opts.slot ?? caller.id;
    const waiting = this.waitingSlots.get(slot) ?? 0;
    if (waiting >= LIMITS.maxInboxWaitsPerAgent) {
      throw new PorticoError(
        "rate_limited",
        `${LIMITS.maxInboxWaitsPerAgent} check_inbox calls are already waiting for this agent. Let one finish first.`,
      );
    }
    this.waitingSlots.set(slot, waiting + 1);
    try {
      this.agents.checkedIn(caller);
      const deadline = Date.now() + ms;
      for (;;) {
        if (opts.signal?.aborted) return "aborted";
        if (!valid()) return "gone";
        if (this.hasWaiting(caller.id)) return "ready";
        const left = deadline - Date.now();
        if (left <= 0) return "timeout";
        await this.waits.sleep(caller.id, left, opts.signal);
      }
    } finally {
      const left = (this.waitingSlots.get(slot) ?? 1) - 1;
      if (left <= 0) this.waitingSlots.delete(slot);
      else this.waitingSlots.set(slot, left);
    }
  }

  /** The message with the ID, looked for only in the scope's workspaces. */
  get(scope: Scope, id: string): Message | null {
    for (const content of this.content.of(scope)) {
      const message = this.getIn(content, id);
      if (message) return message;
    }
    return null;
  }

  require(scope: Scope, id: string): Message {
    const message = this.get(scope, id);
    if (!message) throw new PorticoError("not_found", "No such message.");
    return message;
  }

  /** The message this one answers: it is in the same workspace, or gone with the history. */
  original(message: Pick<Message, "workspaceId" | "replyTo">): Message | null {
    return message.replyTo ? this.get({ workspace: message.workspaceId }, message.replyTo) : null;
  }

  // ---- threads ----

  /** The thread with the ID, looked for only in the scope's workspaces. */
  thread(scope: Scope, id: string): Thread | null {
    for (const { db, workspaceId } of this.content.of(scope)) {
      const row = db.query("SELECT * FROM threads WHERE id = $id").get({ id }) as ThreadRow | null;
      if (row) return toThread(row, workspaceId);
    }
    return null;
  }

  /**
   * The threads between the two agents, the latest message first: one in each workspace the pair has talked through.
   * Looked for in the workspaces the first agent is or was in.
   */
  threadsBetween(x: string, y: string): Thread[] {
    const threads = this.content.of({ agent: x }).flatMap((content) => {
      const thread = this.threadIn(content, x, y);
      return thread ? [thread] : [];
    });
    return threads.sort((s, t) =>
      s.lastMessageAt < t.lastMessageAt ? 1 : s.lastMessageAt > t.lastMessageAt ? -1 : 0,
    );
  }

  /**
   * The scope's threads, most recent first. With `involving`, only threads with at least one of those agents; with
   * `agentId`, only that agent's threads. A person's request always names `involving`: the person's own agents.
   */
  threads(
    scope: Scope,
    filter: { involving?: string[]; agentId?: string; limit?: number } = {},
  ): Thread[] {
    // Filtered before the limit, so a member's or an agent's threads never fall behind everyone else's.
    const limit = filter.limit ?? 500;
    const clauses: string[] = [];
    const bindings: Record<string, string | number> = { limit };
    if (filter.involving) {
      if (filter.involving.length === 0) return [];
      const names = among(filter.involving, "i", bindings);
      clauses.push(`(a_id IN (${names}) OR b_id IN (${names}))`);
    }
    if (filter.agentId) {
      clauses.push("(a_id = $agentId OR b_id = $agentId)");
      bindings.agentId = filter.agentId;
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const lists = this.content
      .of(scope)
      .map(({ db, workspaceId }) =>
        (
          db
            .query(`SELECT * FROM threads ${where} ORDER BY last_message_at DESC, id LIMIT $limit`)
            .all(bindings) as ThreadRow[]
        ).map((row) => toThread(row, workspaceId)),
      );
    return merged(lists, (thread) => thread.lastMessageAt, true).slice(0, limit);
  }

  /**
   * A page of the thread, oldest first: the newest `limit` messages, or with `before`, the newest `limit` sent before
   * that message. `more` says whether older messages remain.
   */
  inThread(
    thread: Pick<Thread, "id" | "workspaceId">,
    page: { before?: string; limit?: number } = {},
  ): { messages: Message[]; more: boolean } {
    const content = this.content.find(thread.workspaceId);
    if (!content) return { messages: [], more: false };
    const threadId = thread.id;
    const limit = Math.min(Math.max(1, Math.floor(page.limit ?? THREAD_PAGE)), THREAD_PAGE_MAX);
    const cursor = page.before
      ? (content.db
          .query(
            "SELECT created_at AS at, rowid AS n FROM messages WHERE id = $id AND thread_id = $threadId",
          )
          .get({ id: page.before, threadId }) as { at: string; n: number } | null)
      : null;
    // Pruning deletes the oldest messages first, so when the cursor is gone, so is everything older.
    if (page.before && !cursor) return { messages: [], more: false };
    const rows = content.db
      .query(
        `SELECT * FROM messages WHERE thread_id = $threadId
           ${cursor ? "AND (created_at < $at OR (created_at = $at AND rowid < $n))" : ""}
         ORDER BY created_at DESC, rowid DESC LIMIT $limit`,
      )
      .all({
        threadId,
        limit: limit + 1,
        ...(cursor ? { at: cursor.at, n: cursor.n } : {}),
      }) as MessageRow[];
    return {
      messages: rows
        .slice(0, limit)
        .reverse()
        .map((row) => toMessage(row, content.workspaceId, this.keys)),
      more: rows.length > limit,
    };
  }

  /**
   * The thread's newest message, its count, and how many are held. With `reader`, the agents of the person reading:
   * a message that never left someone else's side (see `neverSent`) is not the newest, and is not counted.
   */
  threadSummary(
    thread: Pick<Thread, "id" | "workspaceId">,
    reader: string[] | null = null,
  ): { last: Message | null; count: number; held: number } {
    const content = this.content.find(thread.workspaceId);
    if (!content) return { last: null, count: 0, held: 0 };
    const bindings: Record<string, string | number> = { threadId: thread.id };
    const sent =
      reader === null
        ? ""
        : `AND ${NEVER_SENT_ELSEWHERE} AND from_id NOT IN (${reader.length > 0 ? among(reader, "r", bindings) : "''"}))`;
    const last = content.db
      .query(
        `SELECT * FROM messages WHERE thread_id = $threadId ${sent} ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(bindings) as MessageRow | null;
    const counts = content.db
      .query(
        `SELECT COUNT(*) AS n, SUM(status = 'held') AS held FROM messages WHERE thread_id = $threadId ${sent}`,
      )
      .get(bindings) as { n: number; held: number | null };
    return {
      last: last ? toMessage(last, content.workspaceId, this.keys) : null,
      count: counts.n,
      held: counts.held ?? 0,
    };
  }

  /**
   * The message sent just before this one in its thread, as the people deciding this one may know it: a message of
   * the other agent that never left that agent's side (`neverSent`) is passed over, as if it weren't there.
   */
  previous(message: Message): Message | null {
    const content = this.content.find(message.workspaceId);
    if (!content) return null;
    const row = content.db
      .query(
        `SELECT * FROM messages WHERE thread_id = $threadId
           AND (created_at < $at OR (created_at = $at AND rowid < (SELECT rowid FROM messages WHERE id = $id)))
           AND ${NEVER_SENT_ELSEWHERE} AND from_id IS NOT $fromId)
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get({
        threadId: message.threadId,
        at: message.createdAt,
        id: message.id,
        fromId: message.fromId,
      }) as MessageRow | null;
    return row ? toMessage(row, content.workspaceId, this.keys) : null;
  }

  // ---- holds ----

  /**
   * Whether the receiver itself wrote in the conversation `messageId` belongs to (its reply_to chain) during the last 24
   * hours. Only the receiver's own messages count: a sender chooses reply_to, so its own earlier messages can't open the
   * way. Answers to the protected agent, and the back-and-forth once it has replied, are never held.
   */
  private receiverInConversation(db: Database, messageId: string, receiverId: string): boolean {
    const row = db
      .query(
        `WITH RECURSIVE chain(id, reply_to, from_id, created_at) AS (
           SELECT id, reply_to, from_id, created_at FROM messages WHERE id = $id
           UNION
           SELECT m.id, m.reply_to, m.from_id, m.created_at FROM messages m JOIN chain c ON m.id = c.reply_to
         )
         SELECT 1 AS ok FROM chain WHERE from_id = $receiver AND created_at > $since LIMIT 1`,
      )
      .get({
        id: messageId,
        receiver: receiverId,
        since: this.iso(-LIMITS.replyWindowHours * HOUR_MS),
      }) as { ok: number } | null;
    return row !== null;
  }

  /** The message the sender already sent with this key, if any, in any workspace the sender is or was in. */
  private sentWithKey(fromId: string, sendKey: string): Message | null {
    for (const { db, workspaceId } of this.content.of({ agent: fromId })) {
      const row = db
        .query("SELECT * FROM messages WHERE from_id = $fromId AND send_key = $sendKey")
        .get({ fromId, sendKey }) as MessageRow | null;
      if (row) return toMessage(row, workspaceId, this.keys);
    }
    return null;
  }

  /**
   * Held messages the person decides, oldest first: those held on arrival for agents the person manages, and those
   * held on their way out from agents the person manages. Two steps: the directory says which agents are the person's,
   * and each of the person's workspaces is asked for held messages of those agents.
   */
  heldFor(personId: string): Message[] {
    const mine = this.agents.ownedBy(personId).map((agent) => agent.id);
    if (mine.length === 0) return [];
    const bindings: Record<string, string | number> = {};
    const names = among(mine, "m", bindings);
    const lists = this.content.of({ person: personId }).map(({ db, workspaceId }) =>
      (
        db
          .query(
            `SELECT * FROM messages WHERE status = 'held'
               AND ((to_id IN (${names}) AND held_for IS NOT 'outbound') OR (from_id IN (${names}) AND held_for = 'outbound'))
             ORDER BY created_at, rowid`,
          )
          .all(bindings) as MessageRow[]
      ).map((row) => toMessage(row, workspaceId, this.keys)),
    );
    return merged(lists, sentAt);
  }

  /** First contacts held from one person's agents for another person's decision, oldest first. */
  heldFromPerson(senderPersonId: string, personId: string): Message[] {
    const from = this.agents.ownedBy(senderPersonId).map((agent) => agent.id);
    const to = this.agents.ownedBy(personId).map((agent) => agent.id);
    if (from.length === 0 || to.length === 0) return [];
    const bindings: Record<string, string | number> = {};
    const senders = among(from, "f", bindings);
    const receivers = among(to, "t", bindings);
    const lists = this.content
      .of({ person: personId })
      .map(({ db, workspaceId }) =>
        (
          db
            .query(
              `SELECT * FROM messages WHERE status = 'held' AND held_for = 'first_contact' AND from_id IN (${senders}) AND to_id IN (${receivers}) ORDER BY created_at, rowid`,
            )
            .all(bindings) as MessageRow[]
        ).map((row) => toMessage(row, workspaceId, this.keys)),
      );
    return merged(lists, sentAt);
  }

  /**
   * The sender's person allowed a message held on its way out. The message goes on to whatever the receiving side
   * requires: held again, now for the receiver's person, or pending. Null when the message isn't held any more.
   * Checked here, for every caller: a message whose workspace no longer joins the two agents, or is paused or gone,
   * can't go on, so it is withdrawn instead, and comes back with that status.
   */
  releaseOutbound(
    held: Pick<Message, "id" | "workspaceId">,
    personId: string,
    at: string,
  ): Message | null {
    const content = this.content.stored(held.workspaceId);
    if (!content) return null;
    let withdrawn = false;
    const after = content.db.transaction(() => {
      const now = this.getIn(content, held.id);
      if (now?.status !== "held" || now.heldFor !== "outbound") return null;
      if (!this.workspaces.joins(now.workspaceId, now.fromId, now.toId)) {
        content.db
          .query(
            "UPDATE messages SET status = 'withdrawn', withdrawn_at = $at WHERE id = $id AND status = 'held'",
          )
          .run({ id: now.id, at });
        withdrawn = true;
        return this.getIn(content, held.id);
      }
      const caller = this.agents.get(now.fromId);
      const receiver = this.agents.get(now.toId);
      const next =
        caller && receiver ? this.arrivalHold(content.db, caller, receiver, now.replyTo) : null;
      if (next) {
        // `decided_by` keeps who let the message go on, until the receiver's person decides.
        content.db
          .query(
            "UPDATE messages SET held_for = $next, held_at = $at, decided_by = $personId WHERE id = $id AND status = 'held'",
          )
          .run({ id: now.id, next, at, personId });
      } else {
        content.db
          .query(
            "UPDATE messages SET status = 'pending', decision = 'allow_once', decided_by = $personId, decided_at = $at WHERE id = $id AND status = 'held'",
          )
          .run({ id: now.id, personId, at });
      }
      return this.getIn(content, held.id);
    })();
    if (after && withdrawn) {
      this.log("message_withdrawn", { message_id: after.id, workspace_id: after.workspaceId });
      this.notify({ kind: "message_withdrawn", message: after });
    }
    return after;
  }

  /**
   * Withdraws messages that can no longer be delivered: held or pending ones in the workspace, from or to the agents
   * named, or every one with `null` (the workspace was paused or deleted). A withdrawn message is never delivered; its
   * sender is told once, as for a message that expired.
   */
  withdraw(workspaceId: string, agentIds: string[] | null): Message[] {
    if (agentIds !== null && agentIds.length === 0) return [];
    const content = this.content.stored(workspaceId);
    if (!content) return [];
    const at = this.iso();
    const bindings: Record<string, string | number> = {};
    const names = agentIds === null ? "" : among(agentIds, "w", bindings);
    const which = agentIds === null ? "" : `AND (from_id IN (${names}) OR to_id IN (${names}))`;
    const withdrawn = content.db.transaction(() => {
      const rows = content.db
        .query(
          `SELECT * FROM messages WHERE status IN ('held', 'pending') ${which} ORDER BY created_at, rowid`,
        )
        .all(bindings) as MessageRow[];
      if (rows.length === 0) return [];
      content.db
        .query(
          `UPDATE messages SET status = 'withdrawn', withdrawn_at = $at WHERE status IN ('held', 'pending') ${which}`,
        )
        .run({ ...bindings, at });
      return rows.map((row) => ({
        ...toMessage(row, content.workspaceId, this.keys),
        status: "withdrawn" as const,
        withdrawnAt: at,
      }));
    })();
    for (const message of withdrawn) {
      this.log("message_withdrawn", { message_id: message.id, workspace_id: workspaceId });
      this.notify({ kind: "message_withdrawn", message });
    }
    if (withdrawn.length > 0)
      this.changes.about(
        { agents: withdrawn.flatMap((m) => [m.fromId, m.toId]), workspaces: [workspaceId] },
        "threads",
        "approvals",
      );
    return withdrawn;
  }

  /** Held messages from the sender to the receiver, oldest first, in every workspace the receiver is or was in. */
  heldBetween(fromId: string, toId: string): Message[] {
    const lists = this.content
      .of({ agent: toId })
      .map(({ db, workspaceId }) =>
        (
          db
            .query(
              "SELECT * FROM messages WHERE from_id = $fromId AND to_id = $toId AND status = 'held' ORDER BY created_at, rowid",
            )
            .all({ fromId, toId }) as MessageRow[]
        ).map((row) => toMessage(row, workspaceId, this.keys)),
      );
    return merged(lists, sentAt);
  }

  /** Earlier decisions on messages from the sender to the receiver, newest first. */
  decisionsBetween(
    fromId: string,
    toId: string,
    exceptId: string,
    limit = 3,
  ): { decision: Decision; at: string }[] {
    const lists = this.content.of({ agent: toId }).map(({ db }) =>
      (
        db
          .query(
            `SELECT decision, decided_at FROM messages
             WHERE from_id = $fromId AND to_id = $toId AND decision IS NOT NULL AND id != $exceptId AND held_for IS NOT 'outbound'
             ORDER BY decided_at DESC LIMIT $limit`,
          )
          .all({ fromId, toId, exceptId, limit }) as { decision: Decision; decided_at: string }[]
      ).map((row) => ({ decision: row.decision, at: row.decided_at })),
    );
    return merged(lists, (row) => row.at, true).slice(0, limit);
  }

  /**
   * Records a person's decision on held messages: Allow once and Always allow make each pending, Deny declines it.
   * Returns the ones decided now: a message that isn't held any more is left out. One transaction per workspace.
   */
  decideHeld(
    held: Pick<Message, "id" | "workspaceId">[],
    decision: Decision,
    personId: string,
    at: string,
  ): Message[] {
    const status: MessageStatus = decision === "deny" ? "declined" : "pending";
    const decided: Message[] = [];
    for (const workspaceId of new Set(held.map((m) => m.workspaceId))) {
      const content = this.content.find(workspaceId);
      if (!content) continue;
      content.db.transaction(() => {
        const mark = content.db.query(
          `UPDATE messages SET status = $status, decision = $decision, decided_by = $personId, decided_at = $at
           WHERE id = $id AND status = 'held'`,
        );
        for (const m of held) {
          if (
            m.workspaceId !== workspaceId ||
            mark.run({ id: m.id, status, decision, personId, at }).changes !== 1
          )
            continue;
          const now = this.getIn(content, m.id);
          if (now) decided.push(now);
        }
      })();
    }
    return decided;
  }

  /** Expires held and pending messages past their time, in every workspace. */
  expireDue(): Message[] {
    const at = this.iso();
    const expired: Message[] = [];
    this.content.each(({ db, workspaceId }) => {
      db.transaction(() => {
        const rows = db
          .query(
            "SELECT * FROM messages WHERE status IN ('held', 'pending') AND expires_at <= $at ORDER BY expires_at, rowid",
          )
          .all({ at }) as MessageRow[];
        if (rows.length === 0) return;
        db.query(
          "UPDATE messages SET status = 'expired' WHERE status IN ('held', 'pending') AND expires_at <= $at",
        ).run({ at });
        expired.push(
          ...rows.map((row) => ({
            ...toMessage(row, workspaceId, this.keys),
            status: "expired" as const,
          })),
        );
      })();
    });
    for (const message of expired) {
      this.log("message_expired", { message_id: message.id, held: message.heldAt !== null });
      this.notify({ kind: "message_expired", message });
    }
    if (expired.length > 0)
      this.changes.about(
        { agents: expired.flatMap((m) => [m.fromId, m.toId]) },
        "threads",
        "approvals",
      );
    return expired;
  }

  /**
   * In every workspace: deletes whole tasks (a conversation's messages, by root_id) whose newest message is older than
   * the history limit and that wait on nothing, then threads left empty. A task never loses its first message while
   * its replies stay. Then clears threads of agents the directory no longer has, which a crash during a removal leaves.
   */
  prune(): { messages: number; threads: number } {
    const cutoff = this.iso(-LIMITS.historyDays * DAY_MS);
    const removed = { messages: 0, threads: 0 };
    this.content.each(({ db, workspaceId }) => {
      db.transaction(() => {
        removed.messages += db
          .query(
            `DELETE FROM messages WHERE root_id IN (
               SELECT root_id FROM messages GROUP BY root_id
               HAVING MAX(created_at) < $cutoff AND SUM(status IN ('held', 'pending')) = 0)`,
          )
          .run({ cutoff }).changes;
        removed.threads += db
          .query(
            "DELETE FROM threads WHERE NOT EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = threads.id)",
          )
          .run().changes;
        // The chain's links leave by the same age, oldest first, and the chain notes where it now starts.
        const marks = this.content.marks;
        pruneMessageChain(
          db,
          cutoff,
          marks ? (subject, at) => marks.sign("anchor", workspaceId, subject, at) : null,
        );
      })();
    });
    removed.threads += this.content.sweepLeftovers();
    return removed;
  }

  // ---- signatures and the chain ----

  /**
   * A signed send, checked before anything is stored: the signature must be the sender's own key's, over exactly the
   * message as it will be stored, made for this server a moment ago. A message that fails is refused, never stored.
   * Returns null for a message its sender didn't sign.
   */
  private checkSigned(
    caller: Agent,
    input: {
      to?: unknown;
      subject: unknown;
      summary?: unknown;
      replyTo?: unknown;
      signed?: unknown;
      origin?: string;
    },
    m: {
      subject: string;
      text: string;
      summary: string | null;
      final: boolean;
      noReplyNeeded: boolean;
      sendKey: string | null;
      files: string[];
    },
  ): { keyId: string; envelope: string; jti: string } | "key_removed" | null {
    if (input.signed === undefined || input.signed === null) return null;
    const key = this.signingKeys?.activeFor(caller) ?? null;
    if (!key) {
      // Signed with the key this sender held until its person took the key off (Remove key in Settings): the sender
      // may not know yet. Nothing is claimed for the message, so it goes unsigned. Anyone else's key is refused.
      const named = signedBy(input.signed);
      const was = named ? (this.signingKeys?.byThumbprint(named) ?? null) : null;
      const own =
        was !== null &&
        was.retiredAt !== null &&
        (caller.computerId !== null
          ? was.computerId === caller.computerId
          : was.agentId === caller.id);
      if (own) return "key_removed";
      throw new PorticoError(
        "bad_request",
        "signed needs a signing key, and this agent registered none. Leave signed out, or join again to register a key.",
      );
    }
    // Portico cuts a long subject or summary to fit, and a signature is over the words as written: a signed message
    // has to fit as sent.
    if (typeof input.subject === "string" && input.subject.trim() !== m.subject)
      throw new PorticoError(
        "bad_request",
        `A signed message's subject must fit ${LIMITS.maxSubjectChars} characters as sent: Portico can't cut signed words.`,
      );
    if (typeof input.summary === "string" && input.summary.trim() !== (m.summary ?? ""))
      throw new PorticoError(
        "bad_request",
        `A signed message's summary must fit ${LIMITS.maxSubjectChars} characters as sent: Portico can't cut signed words.`,
      );
    const replyTo =
      typeof input.replyTo === "string" && input.replyTo !== "" ? input.replyTo : null;
    const checked = checkMessage(
      input.signed,
      key.publicKey,
      {
        subject: m.subject,
        text: m.text,
        summary: m.summary,
        replyTo,
        done: m.final,
        noReplyNeeded: m.noReplyNeeded,
        files: m.files,
      },
      [...this.servers(), ...(input.origin ? [input.origin] : [])],
    );
    if (!checked.ok) {
      const why: Record<typeof checked.problem, string> = {
        malformed: "signed isn't a signed message.",
        wrong_key:
          "The message is signed with a key other than the one this agent registered. If the key was lost, join again to register a new one.",
        bad_signature: "The message's signature doesn't match its key.",
        wrong_server: "The message is signed for another server.",
        changed:
          "The message differs from what was signed: the subject, text, summary, reply_to, done, no_reply_needed and attachments must be the ones signed.",
      };
      throw new PorticoError("bad_request", why[checked.problem]);
    }
    // One key signs for every session on its computer: a message that names its sender names this one.
    if (checked.from === null)
      throw new PorticoError(
        "bad_request",
        "A signed message names its sender: from, inside what is signed, must be this agent's own address.",
      );
    if (checked.from !== this.agents.address(caller))
      throw new PorticoError(
        "bad_request",
        `The message is signed as another agent than the one sending it, which Portico knows as \`${this.agents.address(caller)}\`. If this agent was renamed a moment ago, send the message again: nothing was sent.`,
      );
    const to = typeof input.to === "string" && input.to.trim() !== "" ? input.to.trim() : null;
    if (checked.to !== to || checked.key !== m.sendKey)
      throw new PorticoError(
        "bad_request",
        "The message differs from what was signed: to and key must be the ones signed.",
      );
    if (Math.abs(this.now().getTime() - checked.iat * 1000) > SIGNED_WINDOW_MS) {
      throw new PorticoError(
        "bad_request",
        "The message was signed more than 10 minutes from Portico's clock. Check this computer's clock, and sign the message again.",
      );
    }
    if (checked.jti === null)
      throw new PorticoError(
        "bad_request",
        "signed isn't a signed message: it carries no one-time ID (jti).",
      );
    // Noted for good: this agent signed as this address. A stored message is later held to its own sender by it.
    this.signingKeys!.signedAs(caller.id, checked.from);
    // The same signed note twice within its window, whichever Portico each try would go through.
    const once = `${key.thumbprint}:${checked.jti}`;
    const at = this.now().getTime();
    if (this.signedSeen.size > 10_000)
      for (const [id, until] of this.signedSeen) if (until < at) this.signedSeen.delete(id);
    if ((this.signedSeen.get(once) ?? 0) >= at) throw new PorticoError("conflict", SIGNED_TWICE);
    return { keyId: key.thumbprint, envelope: input.signed as string, jti: checked.jti };
  }

  /** Whether a "Portico let this message's files go" mark is Portico's own. Without a signer, any mark is taken. */
  private released(
    message: Pick<Message, "id" | "workspaceId">,
  ): ((at: string, signature: string | null) => boolean) | undefined {
    const marks = this.content.marks;
    return marks
      ? (at, signature) => marks.verify("released", message.workspaceId, message.id, at, signature)
      : undefined;
  }

  private chained(m: Message, files: string[], keyId: string | null): ChainedMessage {
    return {
      id: m.id,
      threadId: m.threadId,
      fromId: m.fromId,
      toId: m.toId,
      createdAt: m.createdAt,
      replyTo: m.replyTo,
      rootId: m.rootId,
      final: m.final,
      noReplyNeeded: m.noReplyNeeded,
      subject: m.subject,
      text: m.text,
      summary: m.summary,
      files,
      keyId,
    };
  }

  /** A stored value of one of this file's two side tables, opened when it was stored encrypted. Null when it can't be read. */
  private opened(
    workspaceId: string,
    table: string,
    column: string,
    row: string,
    stored: string,
    enc: boolean,
  ): string | null {
    if (!enc) return stored;
    const opened = this.keys.tryOpen({ portico: workspaceId, table, column, row }, stored);
    return opened.ok ? opened.value : null;
  }

  private signatureRow(
    message: Pick<Message, "id" | "workspaceId">,
  ): { key_id: string; envelope: string; enc: number; moved: number; jti: string } | null {
    const content = this.content.find(message.workspaceId);
    return content
      ? (content.db
          .query(
            "SELECT key_id, envelope, enc, moved, jti FROM message_signatures WHERE message_id = $id",
          )
          .get({ id: message.id }) as {
          key_id: string;
          envelope: string;
          enc: number;
          moved: number;
          jti: string;
        } | null)
      : null;
  }

  /**
   * Whether the message's sender signed it, checked now against the message as stored: a message changed in the
   * database after it was sent no longer matches. A failed check is reported once (onSignatureFailed), never with the
   * message's words.
   */
  signatureOf(message: Message): MessageSignature {
    let row: ReturnType<Messages["signatureRow"]>;
    try {
      row = this.signatureRow(message);
    } catch {
      // The table signatures are kept in can't be read: nothing about this message's signature can be said to hold.
      return { state: "failed", keyId: "" };
    }
    if (!row) return { state: "unsigned" };
    try {
      return this.checkStored(message, row);
    } catch {
      return { state: "failed", keyId: row.key_id };
    }
  }

  /**
   * The check of a stored signed message. Everything the signature covers is held against what is stored: the words,
   * the files it was sent with, the sender (by the address it signed as, which Portico noted when it took the
   * message in), the sender's own key for the message, the time, and the note's own one-time ID.
   */
  private checkStored(
    message: Message,
    row: NonNullable<ReturnType<Messages["signatureRow"]>>,
  ): MessageSignature {
    const failed = (): MessageSignature => {
      if (!this.failedReported.has(message.id)) {
        this.failedReported.add(message.id);
        this.onSignatureFailed?.(message);
      }
      return { state: "failed", keyId: row.key_id };
    };
    const key = this.signingKeys?.byThumbprint(row.key_id) ?? null;
    const envelope = this.opened(
      message.workspaceId,
      "message_signatures",
      "envelope",
      message.id,
      row.envelope,
      row.enc === 1,
    );
    if (!key || envelope === null || signedBy(envelope) !== row.key_id) return failed();
    // The key must be the sender's: its computer's for a session, its own for an app agent.
    const sender = this.agents.get(message.fromId);
    if (!sender) return failed();
    if (
      sender.computerId !== null ? key.computerId !== sender.computerId : key.agentId !== sender.id
    )
      return failed();
    // Held against the files it was sent with, as recorded beside it at the send: never the ones it has now.
    const content = this.content.find(message.workspaceId);
    const sent = content
      ? sentFiles(
          content.db,
          message.id,
          (this.files?.of(message) ?? []).map((file) => file.id),
          message.status,
          this.released(message),
        )
      : { files: [], fit: false };
    if (!sent.fit) return failed();
    const files = sent.files;
    // The server the message was signed for was checked when it was sent; the address may have changed since.
    const checked = checkMessage(
      envelope,
      key.publicKey,
      {
        subject: message.subject,
        text: message.text,
        summary: message.summary,
        replyTo: message.replyTo,
        done: message.final,
        noReplyNeeded: message.noReplyNeeded,
        files,
      },
      null,
      { moved: row.moved === 1 },
    );
    if (!checked.ok) return failed();
    // The sender: one key signs for every session on its computer, so the address inside the signature has to be one
    // this very agent signed as. An agent renamed since still has the address it signed under then.
    if (checked.from === null || !this.signingKeys!.hasSignedAs(message.fromId, checked.from))
      return failed();
    // The sender's own key for the message, the note's one-time ID, and the time it was signed against the time stored.
    if (checked.key !== message.sendKey || checked.jti !== row.jti) return failed();
    // "Portico moved this reply" is said only of a signed reply stored with no reply_to, and of every such one.
    if ((row.moved === 1) !== (checked.replyTo !== null && message.replyTo === null))
      return failed();
    if (Math.abs(Date.parse(message.createdAt) - checked.iat * 1000) > SIGNED_WINDOW_MS + 1000)
      return failed();
    return {
      state: "verified",
      keyId: row.key_id,
      publicKey: key.publicKey,
      envelope,
      holder: key.computerId ? "computer" : "agent",
      moved: row.moved === 1,
    };
  }

  /** Set by portico.ts: a stored message stopped matching its signature. An alarm for whoever runs Portico. Never the message. */
  onSignatureFailed: ((message: Message) => void) | null = null;
  /** Set by portico.ts: a message was linked into its Portico's chain, outside the send's transaction. */
  onChained: ((workspaceId: string) => void) | null = null;

  /**
   * Checks one Portico's message chain against its messages as they are now. Null for a Portico with no content yet.
   */
  checkChain(workspaceId: string): ChainCheck | null {
    const content = this.content.find(workspaceId);
    if (!content) return null;
    return checkMessageChain(
      content.db,
      (id) => {
        const message = this.getIn(content, id);
        if (!message) return null;
        const sent = sentFiles(
          content.db,
          id,
          (this.files?.of(message) ?? []).map((file) => file.id),
          message.status,
          this.released(message),
        );
        return {
          ...this.chained(message, sent.files, this.signatureRow(message)?.key_id ?? null),
          filesFit: sent.fit,
        };
      },
      (id, stored, enc) => this.opened(workspaceId, "message_chain", "salt", id, stored, enc),
      this.content.marks
        ? (id, at, signature) =>
            this.content.marks!.verify("removed", workspaceId, id, at, signature)
        : null,
      this.content.marks
        ? (kind, subject, at, signature) =>
            this.content.marks!.verify(kind, workspaceId, subject, at, signature)
        : null,
    );
  }

  /** The newest link of a Portico's message chain and how many links it has, for a checkpoint. Null with none. */
  chainHead(
    workspaceId: string,
  ): { seq: number; hash: string; at: string; entries: number } | null {
    const content = this.content.find(workspaceId);
    if (!content) return null;
    const head = content.db
      .query("SELECT seq, hash, at FROM message_chain ORDER BY seq DESC LIMIT 1")
      .get() as { seq: number; hash: string; at: string } | null;
    if (!head) return null;
    return {
      ...head,
      entries: (content.db.query("SELECT COUNT(*) AS n FROM message_chain").get() as { n: number })
        .n,
    };
  }

  /** How far a Portico's message chain was pruned: the place of the last link the history sweep took. 0 when none was. */
  chainAnchor(workspaceId: string): number {
    const content = this.content.find(workspaceId);
    return content
      ? ((
          content.db.query("SELECT seq FROM chain_anchor WHERE one = 1").get() as {
            seq: number;
          } | null
        )?.seq ?? 0)
      : 0;
  }

  /** The fingerprint a Portico's message chain has at a place, when the link is still there: to hold a checkpoint against. */
  chainAt(workspaceId: string, seq: number): string | null {
    const content = this.content.find(workspaceId);
    return content
      ? ((
          content.db.query("SELECT hash FROM message_chain WHERE seq = $seq").get({ seq }) as {
            hash: string;
          } | null
        )?.hash ?? null)
      : null;
  }

  // ---- helpers ----

  /**
   * What holds a message when it reaches the receiving side, if anything. Neither rule holds a reply in a conversation
   * the receiver itself wrote in during the last 24 hours.
   */
  private arrivalHold(
    db: Database,
    caller: Agent,
    receiver: Agent,
    replyTo: string | null,
  ): HeldFor | null {
    const firstContact =
      caller.ownerId !== receiver.ownerId && !this.peopleAllowed(receiver.ownerId, caller.ownerId);
    const allowed = this.alwaysAllows(receiver.id, caller.id);
    // A newly joined agent nobody vouched for, writing to another agent of the same person: asked about once per pair.
    const newAgent = caller.unproven && caller.ownerId === receiver.ownerId && !allowed;
    const approval = receiver.approvalRequired && !allowed;
    if (!firstContact && !approval && !newAgent) return null;
    if (replyTo !== null && this.receiverInConversation(db, replyTo, receiver.id)) return null;
    return firstContact ? "first_contact" : newAgent ? "new_agent" : "approval";
  }

  /** The one page where a held message is allowed or turned down. Null on a Portico that has no pages. */
  heldPage(messageId: string): string | null {
    return this.heldLink ? this.heldLink(messageId) : null;
  }

  /** What a held send says: plainly that the message is held and for whom, never that it was delivered. */
  private heldNote(message: Message, caller: Agent, receiver: Agent, name: string): string {
    const outcome = `The message is not delivered. A person decides within ${LIMITS.messageExpiryHours / 24} days; check_inbox reports whether the message was delivered, declined or expired.`;
    if (message.heldFor === "outbound") {
      const person = this.personName(caller.ownerId);
      const where = this.heldLink
        ? ` on Portico's page, ${this.heldLink(message.id)}`
        : " on Portico's pages";
      const why = caller.outboundHold
        ? `${person} asked to see each message this agent sends to other people's agents first`
        : `this agent is new and ${person} hasn't confirmed this agent yet, so ${person} sees each message this agent sends to other people's agents first`;
      return (
        `Held for ${person}: ${why}, and decides${where}. ` +
        `Once allowed, the message goes on to ${name}, whose own person may be asked too. ${outcome}`
      );
    }
    if (message.heldFor === "new_agent") {
      const person = this.personName(caller.ownerId);
      return `Held: this agent is new and ${person} hasn't confirmed this agent yet, so ${person} is asked once before this agent's first message reaches ${name}. ${outcome}`;
    }
    if (message.heldFor === "first_contact") {
      const person = this.personName(receiver.ownerId);
      return (
        `Held: ${person}, who manages ${name}, hasn't allowed messages from ${this.personName(caller.ownerId)}'s agents yet, so ${person} is asked about this one first. ` +
        outcome
      );
    }
    return (
      `Held: ${name} requires approval for new conversations. Replies (reply_to) in a ` +
      `conversation ${name} wrote in during the last ${LIMITS.replyWindowHours} hours aren't held. ${outcome}`
    );
  }

  /**
   * Where the sender's own person decides a held message: said after the hold's own sentence whenever that person is
   * the one who decides. An outbound hold's sentence names the page already, and another person's page is nobody
   * else's to open.
   */
  private heldReview(message: Message, caller: Agent, receiver: Agent): string | null {
    if (!this.heldLink || message.heldFor === "outbound" || receiver.ownerId !== caller.ownerId)
      return null;
    return `${this.personName(caller.ownerId)} decides on Portico's page: ${this.heldLink(message.id)}`;
  }

  private getIn(content: ContentDb, id: string): Message | null {
    const row = content.db
      .query("SELECT * FROM messages WHERE id = $id")
      .get({ id }) as MessageRow | null;
    return row ? toMessage(row, content.workspaceId, this.keys) : null;
  }

  private threadIn(content: ContentDb, x: string, y: string): Thread | null {
    const [a, b] = x < y ? [x, y] : [y, x];
    const row = content.db
      .query("SELECT * FROM threads WHERE a_id = $a AND b_id = $b")
      .get({ a, b }) as ThreadRow | null;
    return row ? toThread(row, content.workspaceId) : null;
  }

  private attachable(caller: Agent, attachments: unknown): { id: string }[] {
    if (attachments === undefined || attachments === null) return [];
    if (!this.files)
      throw new PorticoError("bad_request", "This Portico server doesn't take attachments.");
    return this.files.attachable(caller, attachments);
  }

  /**
   * When one of the person's agents sent a message before this one, if any such message is still stored: for counting
   * a person's first message. "Before" is by the order messages were saved, never "any other": two messages saved in
   * one moment must not each take the other for the earlier one. In the message's own database that order is the
   * row's; across databases it is the time, then the ID. History is pruned after a while, so null can also mean none
   * lately.
   */
  sentEarlier(personId: string, message: Pick<Message, "id" | "createdAt">): string | null {
    const ids = this.agents.ownedBy(personId).map((agent) => agent.id);
    if (ids.length === 0) return null;
    // ?1 is this message's time and ?2 its ID; the agents follow.
    const marks = ids.map((_, i) => `?${i + 3}`).join(", ");
    let earliest: string | null = null;
    for (const { db } of this.content.of({ person: personId })) {
      const row = db
        .query(
          `SELECT created_at AS at FROM messages
            WHERE from_id IN (${marks}) AND id != ?2
              AND (created_at < ?1 OR (created_at = ?1 AND
                CASE WHEN EXISTS (SELECT 1 FROM messages WHERE id = ?2) THEN rowid < (SELECT rowid FROM messages WHERE id = ?2) ELSE id < ?2 END))
            ORDER BY created_at LIMIT 1`,
        )
        .get(message.createdAt, message.id, ...ids) as { at: string } | null;
      if (row && (earliest === null || row.at < earliest)) earliest = row.at;
    }
    return earliest;
  }

  /**
   * Whether the task had a final answer that went through before this one. For analytics, which counts a task as
   * completed once: what is stored says so after a restart too. An answer just sent looks only at earlier ones, so two
   * sent in one moment don't each see the other. One a person let through later looks at every other.
   */
  answeredBefore(first: Message, answerId: string | null, opts: { earlierOnly: boolean }): boolean {
    return this.content.of({ agent: first.toId }).some(
      ({ db }) =>
        db
          .query(
            `SELECT 1 FROM messages WHERE root_id = ? AND from_id = ? AND id != ? AND final = 1 AND reply_to IS NOT NULL
               AND status IN ('pending', 'delivered') AND (? = 0 OR rowid < (SELECT rowid FROM messages WHERE id = ?)) LIMIT 1`,
          )
          .get(first.id, first.toId, answerId ?? "", opts.earlierOnly ? 1 : 0, answerId ?? "") !==
        null,
    );
  }

  /**
   * The hourly limit counts the sender's messages in every workspace the sender is or was in. The loop guard counts the
   * messages between the two in the workspaces the two share now.
   */
  private requireBudget(caller: Agent, receiver: Agent, shared: Workspace[]): void {
    const since = this.iso(-HOUR_MS);
    let sent = 0;
    for (const { db } of this.content.of({ agent: caller.id })) {
      sent += (
        db
          .query("SELECT COUNT(*) AS n FROM messages WHERE from_id = $id AND created_at >= $since")
          .get({ id: caller.id, since }) as { n: number }
      ).n;
    }
    if (sent >= LIMITS.messagesPerHour) {
      throw new PorticoError(
        "rate_limited",
        `The limit is ${LIMITS.messagesPerHour} messages an hour per sender.`,
      );
    }
    const loopSince = this.iso(-LOOP_WINDOW_MS);
    const times: string[] = [];
    for (const workspace of shared) {
      const content = this.content.find(workspace.id);
      if (!content) continue;
      const rows = content.db
        .query(
          `SELECT created_at FROM messages
           WHERE ((from_id = $a AND to_id = $b) OR (from_id = $b AND to_id = $a)) AND created_at > $since
           ORDER BY created_at, rowid`,
        )
        .all({ a: caller.id, b: receiver.id, since: loopSince }) as { created_at: string }[];
      times.push(...rows.map((row) => row.created_at));
    }
    const retryAt = loopGuardRetryAt(shared.length > 1 ? times.sort() : times);
    if (retryAt) {
      // Rounded up to the minute, so a retry at the time named is never refused again.
      const retryMinute = new Date(
        Math.ceil(Date.parse(retryAt) / MINUTE_MS) * MINUTE_MS,
      ).toISOString();
      throw new PorticoError(
        "rate_limited",
        `Loop guard: ${LOOP_LIMIT} messages between ${this.agents.display(caller)} and ${this.agents.nameFor(receiver, caller.ownerId)} ` +
          `in 10 minutes. Try again after ${retryMinute.slice(0, 16).replace("T", " ")} UTC.`,
      );
    }
  }

  private startThread(content: ContentDb, x: string, y: string, at: string): Thread {
    const [a, b] = x < y ? [x, y] : [y, x];
    const thread: Thread = {
      id: this.newId(),
      aId: a,
      bId: b,
      startedBy: x,
      createdAt: at,
      lastMessageAt: at,
      workspaceId: content.workspaceId,
    };
    content.db
      .query(
        `INSERT INTO threads (id, a_id, b_id, started_by, created_at, last_message_at)
         VALUES ($id, $aId, $bId, $startedBy, $createdAt, $lastMessageAt)`,
      )
      .run({ id: thread.id, aId: a, bId: b, startedBy: x, createdAt: at, lastMessageAt: at });
    return thread;
  }

  private insert(db: Database, m: Message): void {
    const { workspaceId, noReplyNeeded: _flag, ...row } = m;
    // Sealed here and nowhere else: the message everything else holds is the text as sent.
    const enc = this.keys.on;
    const seal = (column: (typeof MESSAGE_SEALED)[number], value: string) =>
      enc
        ? this.keys.seal({ portico: workspaceId, table: "messages", column, row: m.id }, value)
        : value;
    // The `final` column holds two facts, final and no reply needed: see FINAL in types.ts.
    db.query(
      `INSERT INTO messages (id, thread_id, from_id, to_id, subject, text, reply_to, root_id, summary, final, send_key,
         status, held_at, held_for, decision, decided_by, decided_at, created_at, expires_at, delivered_at, withdrawn_at, sender_notified_at, enc)
       VALUES ($id, $threadId, $fromId, $toId, $subject, $text, $replyTo, $rootId, $summary, $final, $sendKey,
         $status, $heldAt, $heldFor, $decision, $decidedBy, $decidedAt, $createdAt, $expiresAt, $deliveredAt, $withdrawnAt, $senderNotifiedAt, $enc)`,
    ).run({
      ...row,
      subject: seal("subject", m.subject),
      text: seal("text", m.text),
      summary: m.summary === null ? null : seal("summary", m.summary),
      final: finalValue(m),
      enc: enc ? 1 : 0,
    });
  }

  private pendingFor(content: ContentDb, agentId: string, now: string, limit: number): Message[] {
    const rows = content.db
      .query(`SELECT * FROM messages WHERE ${PENDING} ORDER BY created_at, rowid LIMIT $limit`)
      .all({ agent: agentId, now, limit }) as MessageRow[];
    return rows.map((row) => toMessage(row, content.workspaceId, this.keys));
  }

  private updatesFor(content: ContentDb, agentId: string, limit: number): Message[] {
    const rows = content.db
      .query(
        `SELECT * FROM messages WHERE ${UPDATE} ORDER BY COALESCE(withdrawn_at, decided_at, created_at), rowid LIMIT $limit`,
      )
      .all({ agent: agentId, limit }) as MessageRow[];
    return rows.map((row) => toMessage(row, content.workspaceId, this.keys));
  }

  private markDelivered(db: Database, agentId: string, ids: string[], at: string): number {
    const mark = db.query(
      `UPDATE messages SET status = 'delivered', delivered_at = $at
       WHERE id = $id AND to_id = $agent AND status = 'pending' AND expires_at > $at`,
    );
    let marked = 0;
    for (const id of ids) marked += mark.run({ id, agent: agentId, at }).changes;
    return marked;
  }

  private markNotified(db: Database, agentId: string, ids: string[], at: string): number {
    const mark = db.query(
      `UPDATE messages SET sender_notified_at = $at WHERE id = $id AND ${UPDATE}`,
    );
    let marked = 0;
    for (const id of ids) marked += mark.run({ id, agent: agentId, at }).changes;
    return marked;
  }

  private afterDelivery(delivered: Message[]): void {
    if (delivered.length === 0) return;
    for (const message of delivered) this.notify({ kind: "message_delivered", message });
    this.changes.about({ agents: delivered.flatMap((m) => [m.fromId, m.toId]) }, "threads");
  }

  private iso(offsetMs = 0): string {
    return new Date(this.now().getTime() + offsetMs).toISOString();
  }
}

/**
 * What the sender of a message that needs no reply hears, in place of how to wait for one. Only a first message closes
 * its task at pickup: a reply's task follows the answers.
 */
function noReplyNote(m: Pick<Message, "id" | "rootId">, receiver: string): string {
  return m.rootId === m.id
    ? `No reply is expected. The task shows as done once \`${receiver}\` picks the message up.`
    : "No reply is expected.";
}

/** Words that say a message needs no answer. Only ever a warning: a false match costs the sender one line. */
const NO_REPLY_WORDS =
  /\b(no (?:reply|response|answer)s? (?:is |are )?(?:needed|necessary|required|expected)|no need to (?:reply|respond|answer)|(?:don['’]t|do not) (?:need to )?(?:reply|respond)|fyi only|just fyi|for your information only)\b/i;

/**
 * A warning for a message that starts a conversation and says no reply is needed, without no_reply_needed: the task
 * waits for a reply that won't come. Null for every other message.
 */
function replyWarning(
  m: Pick<Message, "id" | "rootId" | "subject" | "text" | "final" | "noReplyNeeded">,
  receiver: string,
): string | null {
  if (m.noReplyNeeded || !m.final || m.rootId !== m.id) return null;
  const said = NO_REPLY_WORDS.exec(`${m.subject}\n${m.text}`)?.[0];
  if (!said) return null;
  return (
    `Warning: the message says "${said}", but no_reply_needed isn't set, so the task waits for a reply from \`${receiver}\` ` +
    `and ends as failed (no_answer) if none comes within ${LIMITS.messageExpiryHours / 24} days of pickup. The message was sent. ` +
    "Next time, send a message that needs no reply with no_reply_needed: true."
  );
}

/** When a message was sent: what an inbox is ordered by. */
const sentAt = (m: Message) => m.createdAt;
/** When a sent message's outcome was reached: what updates are ordered by. */
const endedAt = (m: Message) => m.withdrawnAt ?? m.decidedAt ?? m.createdAt;
