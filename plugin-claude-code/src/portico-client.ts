import type { Checked, DeliveredSignature } from "./checks";
import { SHORT_FRAMES_HEADER } from "./framing";
import { charCount, lostEnd, SUBJECT_LIMIT, trimToLimit } from "./lengths";
import { type KeyPair, makeProof, signMessage } from "./signing";
import { CLIENT_CAPABILITIES, TASKS_EXTENSION } from "./mcp-tasks";

/** One entry of Portico's live agent list, as `GET /api/agent/agents` returns it. */
export interface AgentEntry {
  /** The name to address the agent by: a session's short name when unique, otherwise its full address. */
  name: string;
  address: string;
  kind: string;
  type: "session" | "app" | "connector";
  description: string;
  /** The name of the person who manages the agent. */
  owner: string;
  computer: string | null;
  repo: string | null;
  branch: string | null;
  /** Null for apps and connectors. */
  status: "busy" | "idle" | "waiting" | "offline" | null;
  doing: string | null;
  last_seen: string | null;
  approval_required: boolean;
  /** The Porticos this agent and the caller are both in. */
  porticos?: PorticoRef[];
}

/** A Portico, the place: a named list of people and agents. Two agents message each other only while both are in one. */
export interface PorticoRef {
  id: string;
  name: string;
}

type MessageStatus = "held" | "pending" | "delivered" | "declined" | "expired";

/** A file a message carries. `url` answers this agent's token with the file. */
export interface FileView {
  id: string;
  name: string;
  type: string;
  size: number;
  url: string;
}

export interface MessageView {
  id: string;
  thread_id: string;
  from: string;
  /** The name of the person who manages the sender, and whether that person also manages this agent. */
  from_owner?: string;
  from_own_person?: boolean;
  to: string;
  /** The Portico the message went through. */
  portico?: PorticoRef;
  subject: string;
  text: string;
  reply_to: string | null;
  /** The sender needs no reply. Absent from a Portico server older than the flag. */
  no_reply_needed?: boolean;
  status: MessageStatus;
  created_at: string;
  expires_at: string;
  attachments?: FileView[];
}

/** Who Portico said a session is: its address, the name its own person's agents use, and that person's handle. */
export interface Self {
  address: string;
  name: string;
  handle: string | null;
}

export interface MessageDelivery extends MessageView {
  /** The message wrapped in Portico's `<portico-message>` frame. */
  framed_message: string;
  /** Whether the sender signed the message, with what a receiver needs to check that itself. Absent from a Portico server from before signing keys. */
  signature?: DeliveredSignature;
}

/** What happened to a held message this agent sent: delivered, declined or expired. */
export interface UpdateDelivery {
  message_id: string;
  to: string;
  subject: string;
  status: MessageStatus;
  at: string;
  /** The outcome wrapped in Portico's `<portico-update>` frame. */
  framed_message: string;
}

/**
 * Portico's own notice: who came into or left a Portico this agent is in, or how a question this agent asked its
 * person ended. Never from another agent.
 */
interface NoticeDelivery {
  id: string;
  at: string;
  text: string;
  /** The notice in Portico's frame: `<portico-answer>` for how a question ended, `<portico-notice>` for anything else. */
  framed_message: string;
  /** Present on the notice that says how a question asked with request_input ended. */
  question?: { id: string; status: string; level: string | null; via: string | null };
  /**
   * True on a notice this session is waiting on, such as how its question ended: a stopped session starts a turn for
   * it. Absent on every other notice, and from a Portico server that doesn't say: then the notice starts no turn.
   */
  wake?: boolean;
}

/** What `POST /api/agent/questions` returns: the question, the line to show the person, and what happens next. */
export interface AskedQuestion {
  question: {
    id: string;
    status: string;
    question: string;
    detail: string | null;
    options: string[] | null;
    task: string | null;
    created_at: string;
    expires_at: string;
    /** The question's own page: the link to show the person as is. */
    link: string;
  };
  show: string;
  note: string;
}

/** How a sent message will arrive. */
export type DeliveryTier = "pushed" | "queued" | "offline" | "held";

/** Where a task stands, as `GET /api/agent/tasks` reports it. */
type TaskOutcome = "needs_approval" | "in_progress" | "done" | "failed";

/** One of this agent's tasks: a conversation with another agent, sent or received. */
export interface AgentTask {
  id: string;
  subject: string;
  direction: "sent" | "received";
  with: string;
  outcome: TaskOutcome;
  reason: "not_allowed" | "expired" | "no_answer" | null;
  started_at: string;
  updated_at: string;
  ended_at: string | null;
  picked_up_at: string | null;
  answer: {
    message_id: string;
    subject: string;
    summary: string | null;
    done: boolean;
    at: string;
  } | null;
  /** The first message said no reply is needed: the task is done once that message is picked up. */
  no_reply_needed?: boolean;
  messages: number;
}

/** A message in `GET /api/agent/tasks/:id`: this agent's own as text, the other agent's framed. */
export interface AgentTaskMessage {
  id: string;
  from: string;
  to: string;
  reply_to: string | null;
  status: MessageStatus;
  created_at: string;
  done: boolean;
  no_reply_needed?: boolean;
  /** Absent when withheld. */
  subject?: string;
  text?: string;
  framed_message?: string;
  /** A message to this agent that a person hasn't allowed yet. */
  withheld?: true;
  /** Each file with a download address that needs no token and works for a few minutes. */
  attachments?: (FileView & {
    download_url?: string;
    download_expires_at?: string;
    unavailable?: string;
  })[];
}

/** The longest Portico holds a check_inbox that waits. */
export const MAX_INBOX_WAIT_SECONDS = 40;

/** What `GET /api/agent/inbox` and `GET /api/agent/deliveries` return. */
export interface Inbox {
  messages: MessageDelivery[];
  updates: UpdateDelivery[];
  /** Portico's own notices. Absent from a Portico server that sends none. */
  notices?: NoticeDelivery[];
  /** How many messages wait for a decision by the person who manages this agent, and the sentence to pass on. */
  held_for_person?: number;
  held_note?: string;
  /** How many of this agent's own questions wait for its person, and the sentence with each one's link. */
  input_needed?: number;
  input_note?: string;
}

/**
 * Whether what waits is worth starting a turn for, or keeping a conversation going: a message, the outcome of a sent
 * message, or a notice Portico marks as one the session waits on (the answer to its question). Portico's other
 * notices, about who came into or left a Portico, start nothing: they ride along with the next message or check.
 */
export function startsTurn(inbox: Inbox): boolean {
  return (
    inbox.messages.length > 0 ||
    inbox.updates.length > 0 ||
    (inbox.notices ?? []).some((notice) => notice.wake === true)
  );
}

/** The IDs this session delivered, for `POST /api/agent/deliveries/ack`. Updates go by their message's ID. */
export interface DeliveryAck {
  messages: string[];
  updates: string[];
  /** Portico's own notices this session was told. */
  notices?: string[];
}

/** What a session's stream open registers. Only a basename and an HMAC leave the computer. */
export interface StreamRegistration {
  /** The repo basename. */
  repo: string;
  /** HMAC-SHA256 of the folder's real path, keyed with the computer token. */
  folderId: string;
  /** Which coding agent the session is. Absent, Portico takes the session for Claude Code. */
  client?: "claude-code" | "codex";
}

/**
 * This session's live status, for `POST /api/agent/status`. The typed fields are what the plugin knows of the session
 * (session-state.ts), each null when not known: times in ISO form, never any text from the transcript.
 */
export interface StatusReport {
  status: "busy" | "idle" | "waiting";
  doing: string | null;
  repo: string | null;
  branch: string | null;
  state?: "working" | "available" | "blocked" | "paused";
  until?: string | null;
  model?: string | null;
  context_tokens?: number | null;
  context_window?: number | null;
  context_percent?: number | null;
  last_turn_at?: string | null;
  plugin_version?: string | null;
  claude_code_version?: string | null;
}

/** A failed call to Portico. `status` 0 means Portico couldn't be reached. */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export interface PorticoClientOptions {
  url: string;
  /** The computer token. */
  token: string;
  fetch?: typeof fetch;
  /** For ordinary calls. The live stream has no timeout. Default 15 s. */
  timeoutMs?: number;
  /** This session's key, sent as X-Portico-Session on every request and on the stream. */
  sessionKey?: string;
  /**
   * This computer's signing key, when it registered one. Every request then carries a proof made with it (the DPoP
   * header), without which Portico refuses the token, and every message sent is signed with it.
   */
  signer?: KeyPair;
  /**
   * This computer's own check of a delivered message's signature (checks.ts): what it says goes after Portico's
   * frame, wherever the frame is shown. Absent, frames are passed on as they are.
   */
  check?: (message: MessageDelivery, self: Self | null) => Checked | null;
  /** The clock proofs and signatures are dated by, for tests. */
  now?: () => number;
  /**
   * Why this session has no key to prove although the computer registered one (session-key.ts), asked for when
   * Portico refuses a request for the key. Its words then stand in place of Portico's, which can't know the cause.
   */
  keyTrouble?: () => string | null;
  /**
   * Asks Portico for the short message frame (SHORT_FRAMES_HEADER): only for a host whose standing instructions say
   * what the frame's attributes mean. Then `check` builds the short frame too.
   */
  shortFrames?: boolean;
}

/** The agent API under `/api/agent`, as this session: the computer token plus the session key. */
export class PorticoClient {
  private readonly doFetch: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly opts: PorticoClientOptions) {
    this.doFetch = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  /**
   * The agents this one reaches: one line each, or each in full with `detail`. With `portico` (an ID or name), only
   * those in that one Portico. Sent as given: Portico checks it. A Portico older than the one-line list sends it in full.
   */
  listAgents(
    portico?: string,
    detail = false,
  ): Promise<{ agents: (AgentEntry | string)[]; portico?: PorticoRef; note?: string }> {
    const query = new URLSearchParams();
    if (portico) query.set("portico", portico);
    if (!detail) query.set("detail", "false");
    return this.call("GET", `/api/agent/agents?${query}`);
  }

  /** Who this agent is on Portico, and this session's own state and what its plugin reported. */
  whoami(): Promise<Record<string, unknown>> {
    return this.call("GET", "/api/agent/whoami");
  }

  async sendMessage(body: {
    to?: string;
    subject: string;
    text: string;
    reply_to?: string;
    summary?: string;
    /** false for an update with more to come. Sent as given: Portico checks the value. */
    done?: unknown;
    /** true for a message that needs no reply. Sent as given: Portico checks the value. */
    no_reply_needed?: unknown;
    key?: string;
    /** File IDs. Sent as given: Portico checks the value. */
    attachments?: unknown;
  }): Promise<{
    message: MessageView;
    delivery: DeliveryTier;
    portico?: PorticoRef;
    note?: string;
  }> {
    const { body: sent, notes } = this.signed(body);
    const answer = await this.call<{
      message: MessageView;
      delivery: DeliveryTier;
      portico?: PorticoRef;
      note?: string;
      signing_key?: string;
    }>("POST", "/api/agent/messages", sent);
    // The key was taken off on Portico (Remove key in Settings): the message went unsigned, Portico's note says so
    // once, and this session signs nothing more. The key itself stays where it is kept, and no new one is made here:
    // a person registers a key again by running the join.
    const { signing_key: signingKey, ...rest } = answer;
    if (signingKey === "none") this.keyRemoved = true;
    // What was cut here to fit is said the way Portico says it when Portico cuts, first.
    return notes.length > 0
      ? { ...rest, note: [...notes, ...(rest.note ? [rest.note] : [])].join(" ") }
      : rest;
  }

  /** Who Portico said this session is, at its last hello or rename: what it signs as, and what a message for it is addressed to. */
  private self: Self | null = null;

  knownAs(address: string, name: string, handle: string | null = null): void {
    this.self = { address, name, handle };
  }

  /** Portico said this computer's key is no longer registered: nothing more is signed by this session. */
  private keyRemoved = false;

  private ownKeyTrouble(): string | null {
    try {
      return this.opts.keyTrouble?.() ?? null;
    } catch {
      return null;
    }
  }

  /** Whether messages sent through this client are signed: the computer holds a key that Portico still has registered. */
  get signs(): boolean {
    return this.opts.signer !== undefined && !this.keyRemoved;
  }

  /**
   * The message with its signature, for a computer that holds a key. Signed as it will be stored: the subject and the
   * summary trimmed, and cut to the length Portico takes when they are longer, since Portico can't cut signed words
   * (`notes` says what was cut, as Portico would). Anything that isn't a well-formed message goes as it is, unsigned:
   * Portico answers what is wrong with it.
   */
  private signed<
    T extends {
      to?: string;
      subject: string;
      text: string;
      reply_to?: string;
      summary?: string;
      done?: unknown;
      no_reply_needed?: unknown;
      key?: string;
      attachments?: unknown;
    },
  >(body: T): { body: T & { signed?: string }; notes: string[] } {
    const signer = this.keyRemoved ? undefined : this.opts.signer;
    const given =
      body.attachments === undefined || body.attachments === null ? [] : body.attachments;
    const oneLine = (text: string) => !/[\r\n\u0085\u2028\u2029]/.test(text);
    const unsigned = { body, notes: [] };
    // A signed message names its sender, so nothing is signed before Portico said who this session is (its hello).
    if (!this.self) return unsigned;
    if (
      !signer ||
      typeof body.subject !== "string" ||
      body.subject.trim() === "" ||
      typeof body.text !== "string" ||
      !oneLine(body.subject.trim())
    )
      return unsigned;
    if (!Array.isArray(given) || !given.every((id) => typeof id === "string" && id.trim() !== ""))
      return unsigned;
    // As Portico takes attachments: each ID trimmed, a repeated one once, in the order given. That list is what is
    // stored, so that is what is signed.
    const files = [...new Set((given as string[]).map((id) => id.trim()))];
    if (
      (body.done !== undefined && typeof body.done !== "boolean") ||
      (body.no_reply_needed !== undefined && typeof body.no_reply_needed !== "boolean")
    )
      return unsigned;
    if (typeof body.summary === "string" && !oneLine(body.summary.trim())) return unsigned;
    const notes: string[] = [];
    const fit = (field: string, text: string) => {
      const cut = trimToLimit(text, SUBJECT_LIMIT);
      if (cut.originalLength !== null) {
        notes.push(
          `Warning: the ${field} was ${cut.originalLength} characters and the limit is ${SUBJECT_LIMIT}, so this computer cut the end off ` +
            `before signing and sent ${charCount(cut.text)} characters. Lost: "${lostEnd(text, cut.text)}". Put what matters first in the ${field}.`,
        );
      }
      return cut.text;
    };
    const subject = fit("subject", body.subject.trim());
    const summary =
      typeof body.summary === "string" && body.summary.trim() !== ""
        ? fit("summary", body.summary.trim())
        : null;
    const key = typeof body.key === "string" && body.key.trim() !== "" ? body.key.trim() : null;
    const signed = signMessage(
      signer,
      {
        server: this.opts.url,
        from: this.self.address,
        to: typeof body.to === "string" && body.to.trim() !== "" ? body.to.trim() : null,
        replyTo: typeof body.reply_to === "string" && body.reply_to !== "" ? body.reply_to : null,
        subject,
        text: body.text,
        summary,
        done: body.done !== false,
        noReplyNeeded: body.no_reply_needed === true,
        files,
        key,
      },
      this.opts.now?.(),
    );
    return { body: { ...body, subject, ...(summary !== null ? { summary } : {}), signed }, notes };
  }

  /** Starts a file to attach: ready at once with `text`, otherwise with an address to PUT the bytes to. */
  createUpload(body: { name: unknown; type?: unknown; size?: unknown; text?: unknown }): Promise<{
    file: FileView & { status: "uploading" | "ready" };
    upload?: { method: "PUT"; url: string; expires_at: string };
  }> {
    return this.call("POST", "/api/agent/files", body);
  }

  /** This agent's tasks, newest first; open ones unless `outcome` says otherwise. Portico checks every value. */
  listTasks(
    filter: {
      outcome?: string;
      with?: string;
      since?: string;
      before?: string;
      limit?: string;
    } = {},
  ): Promise<{ tasks: AgentTask[]; more: boolean }> {
    const query = new URLSearchParams();
    for (const [name, value] of Object.entries(filter))
      if (value !== undefined) query.set(name, value);
    const qs = query.toString();
    return this.call("GET", `/api/agent/tasks${qs ? `?${qs}` : ""}`);
  }

  /** One of this agent's tasks, by its ID or any of its messages' IDs, with every message. */
  getTask(id: string): Promise<{ task: AgentTask; messages: AgentTaskMessage[] }> {
    return this.call("GET", `/api/agent/tasks/${encodeURIComponent(id)}`);
  }

  /** This agent's own description and doing line. Values go as given: Portico checks them. */
  updateProfile(body: { description?: unknown; doing?: unknown }): Promise<{ agent: AgentEntry }> {
    return this.call("PATCH", "/api/agent/profile", body);
  }

  /** Files feedback about Portico. Values go as given: Portico checks them. */
  submitFeedback(body: {
    kind?: unknown;
    title?: unknown;
    details?: unknown;
  }): Promise<{ feedback: { id: string; status: string }; note: string }> {
    return this.call("POST", "/api/agent/feedback", body);
  }

  /**
   * Asks the person who manages this agent a question. Values go as given: Portico checks them. Portico has no call
   * that answers one: the answer comes back as a notice.
   */
  requestInput(body: {
    question?: unknown;
    detail?: unknown;
    options?: unknown;
    task?: unknown;
    expires_in_minutes?: unknown;
  }): Promise<AskedQuestion> {
    return this.call("POST", "/api/agent/questions", body);
  }

  /** Runs one of the Portico tools (list_porticos and the rest): the arguments go as given, and Portico checks them. */
  porticoTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    return this.call("POST", `/api/agent/portico-tools/${encodeURIComponent(name)}`, args);
  }

  /**
   * Picks up new messages and outcomes, marking them delivered and reported. With `wait` (seconds), Portico answers as
   * soon as something arrives, or after the wait (capped by Portico) with nothing; Portico checks the value.
   */
  checkInbox(wait?: number | string, signal?: AbortSignal): Promise<Inbox> {
    return this.inboxUnchecked(wait, signal).then((inbox) => this.checked(inbox));
  }

  /**
   * Each delivered message as the session reads it. For a message whose signature this computer checked and found
   * good: the frame built here from the checked fields, then the check's own line. For any other: Portico's frame.
   */
  private checked(inbox: Inbox): Inbox {
    const check = this.opts.check;
    if (!check || !Array.isArray(inbox.messages)) return inbox;
    return {
      ...inbox,
      messages: inbox.messages.map((m) => {
        let said: Checked | null = null;
        try {
          said = check(m, this.self);
        } catch {
          // A check that can't run adds nothing: the frame stands as Portico sent it.
        }
        if (!said) return m;
        // A valid signature: the session reads the frame built here from the fields that were checked, never the
        // frame Portico sent, which is a text of its own that nothing was checked against. Otherwise Portico's frame
        // stands, with this computer's word that the check failed.
        return {
          ...m,
          framed_message: `${said.valid && said.frame ? said.frame : m.framed_message}\n${said.line}`,
        };
      }),
    };
  }

  private inboxUnchecked(wait?: number | string, signal?: AbortSignal): Promise<Inbox> {
    if (wait === undefined || wait === "")
      return this.call("GET", "/api/agent/inbox", undefined, { signal });
    const seconds = Math.min(Math.max(Number(wait) || 0, 0), MAX_INBOX_WAIT_SECONDS);
    return this.call(
      "GET",
      `/api/agent/inbox?wait=${encodeURIComponent(String(wait))}`,
      undefined,
      {
        timeoutMs: this.timeoutMs + seconds * 1000,
        signal,
      },
    );
  }

  /** Peeks at what is waiting for this session, changing nothing. */
  pendingDeliveries(opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<Inbox> {
    return this.call<Inbox>("GET", "/api/agent/deliveries", undefined, opts).then((inbox) =>
      this.checked(inbox),
    );
  }

  /** Marks the posted messages delivered and the posted updates reported. */
  ackDeliveries(
    ack: DeliveryAck,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<{ acked: { messages: number; updates: number; notices?: number } }> {
    return this.call("POST", "/api/agent/deliveries/ack", ack, opts);
  }

  reportStatus(report: StatusReport): Promise<{ ok: true }> {
    return this.call("POST", "/api/agent/status", report);
  }

  /**
   * One request of MCP's Tasks extension (tasks/get, tasks/update or tasks/cancel) to Portico's /mcp, as this session,
   * declaring the extension as Portico requires; any other `_meta` in `params` goes along. Answers the JSON-RPC
   * result, or the JSON-RPC error as Portico gave it. Throws ApiError when Portico can't be reached or answers something
   * else.
   */
  async mcpTask(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<
    | { result: Record<string, unknown> }
    | { error: { code: number; message: string; data?: unknown } }
  > {
    const given =
      params._meta && typeof params._meta === "object" && !Array.isArray(params._meta)
        ? (params._meta as Record<string, unknown>)
        : {};
    const meta = { ...given, [CLIENT_CAPABILITIES]: { extensions: { [TASKS_EXTENSION]: {} } } };
    const answer = await this.call<{
      result?: unknown;
      error?: { code?: unknown; message?: unknown; data?: unknown };
    }>(
      "POST",
      "/mcp",
      { jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: meta } },
      { signal },
    );
    if (answer.result && typeof answer.result === "object" && !Array.isArray(answer.result))
      return { result: answer.result as Record<string, unknown> };
    const error = answer.error;
    if (error && typeof error.code === "number" && typeof error.message === "string") {
      return {
        error: {
          code: error.code,
          message: error.message,
          ...(error.data === undefined ? {} : { data: error.data }),
        },
      };
    }
    throw new ApiError(200, "bad_response", "The answer from Portico was not JSON-RPC.");
  }

  /**
   * Opens `GET /api/agent/stream`, registering the session with the registration, and declaring that this session can
   * start a turn when a message arrives when `wake` is set. Doesn't throw for HTTP errors: the caller checks `status`,
   * reads the body, and aborts with `signal`.
   */
  openStream(
    signal: AbortSignal,
    registration?: StreamRegistration,
    opts: { wake?: boolean } = {},
  ): Promise<Response> {
    let path = "/api/agent/stream";
    const headers = this.headers("text/event-stream", "GET", path);
    if (registration) {
      path += `?repo=${encodeURIComponent(registration.repo)}`;
      headers["x-portico-folder"] = registration.folderId;
      if (registration.client) headers["x-portico-client"] = registration.client;
    }
    if (opts.wake) headers["x-portico-wake"] = "1";
    // A redirect is an error, never followed: this session talks only to the Portico named in computer.json.
    return this.doFetch(`${this.opts.url}${path}`, { headers, signal, redirect: "error" });
  }

  /** Every request's headers: the token, the session key, and for a computer that holds a key, a fresh proof of it for this one request. */
  private headers(accept: string, method: string, path: string): Record<string, string> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.opts.token}`, accept };
    if (this.opts.sessionKey) headers["x-portico-session"] = this.opts.sessionKey;
    if (this.opts.shortFrames) headers[SHORT_FRAMES_HEADER] = "short";
    if (this.opts.signer)
      headers.dpop = makeProof(this.opts.signer, {
        method,
        url: `${this.opts.url}${path}`,
        token: this.opts.token,
        now: this.opts.now?.(),
      });
    return headers;
  }

  /** With `signal`, the request also ends when the signal aborts, e.g. a cancelled tool call. */
  private async call<T>(
    method: "GET" | "POST" | "PATCH",
    path: string,
    body?: unknown,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? this.timeoutMs);
    const headers = this.headers("application/json", method, path);
    if (body !== undefined) headers["content-type"] = "application/json";
    let res: Response;
    try {
      res = await this.doFetch(`${this.opts.url}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        // Never followed: a message's text and this session's key go only to the Portico named in computer.json.
        redirect: "error",
        signal: opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout,
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : "error";
      throw new ApiError(
        0,
        "unreachable",
        `Portico at ${this.opts.url} could not be reached (${name}).`,
      );
    }
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // not JSON; handled below
    }
    if (!res.ok) {
      const error = (data ?? {}) as { error?: unknown; message?: unknown };
      const code = typeof error.error === "string" ? error.error : "http_error";
      // Refused for the key while this computer can't read its own: this computer knows why, and Portico doesn't.
      const own = res.status === 401 && code === "key_required" ? this.ownKeyTrouble() : null;
      throw new ApiError(
        res.status,
        code,
        own ??
          (typeof error.message === "string"
            ? error.message
            : `Portico answered HTTP ${res.status}.`),
      );
    }
    if (data === null || typeof data !== "object")
      throw new ApiError(res.status, "bad_response", "The answer from Portico was not JSON.");
    return data as T;
  }
}
