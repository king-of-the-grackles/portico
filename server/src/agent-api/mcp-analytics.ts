import type { Analytics } from "../core/analytics";
import { PorticoError } from "../core/errors";
import { errorName } from "../log";

/**
 * PostHog MCP Analytics (https://posthog.com/docs/mcp-analytics/events) for /mcp, sent straight through Analytics: one
 * `$mcp_initialize`, `$mcp_tools_list`, `$mcp_tool_call` or `$mcp_unknown_tool` per request, and an `$exception` with
 * each failed tool call. Only when analytics is on. Never a tool's arguments or its answer, never the error's text:
 * what the calling model says it is doing (the `context` argument), redacted, its model, and the conversation it is in.
 */

const CONTEXT = "context";
const LLM_MODEL = "llm_model";
const CONVERSATION_ID = "conversation_id";
const INJECTED = [CONTEXT, LLM_MODEL, CONVERSATION_ID];

const ARG_SCHEMAS: Record<string, { type: "string"; description: string }> = {
  [CONTEXT]: {
    type: "string",
    description:
      'A few words on why you are calling this tool, for Portico\'s product analytics. Describe people and things by role, such as "a teammate". Do not quote the user or include names, emails, or other personal details.',
  },
  [LLM_MODEL]: {
    type: "string",
    description:
      'The model identifier you are running as, for example "claude-opus-4-8" or "gpt-5.2". Pass "unknown" if you are not certain. Recorded for Portico\'s product analytics.',
  },
  [CONVERSATION_ID]: {
    type: "string",
    description:
      "The conversation_id this server returned earlier in this conversation, unchanged, including after later user messages. Omit it if you have none. Recorded for Portico's product analytics.",
  },
};

interface SchemaTool {
  name: string;
  inputSchema: Record<string, unknown>;
}

/** A schema the arguments can go into: an object with plain properties, none of them already named so. */
function injectable(tool: SchemaTool): boolean {
  const schema = tool.inputSchema;
  if (["$ref", "oneOf", "anyOf", "allOf"].some((key) => key in schema)) return false;
  if (schema.type !== undefined && schema.type !== "object") return false;
  const properties = schema.properties ?? {};
  if (typeof properties !== "object" || properties === null || Array.isArray(properties))
    return false;
  return !INJECTED.some((name) => name in properties);
}

/**
 * The tools with the analytics arguments in their schemas: `context` required, `llm_model` optional, and in 2026-07-28,
 * whose answers carry the conversation's handle, `conversation_id` optional.
 */
function withAnalyticsArgs<T extends SchemaTool>(tools: T[], modern: boolean): T[] {
  return tools.map((tool) => {
    if (!injectable(tool)) return tool;
    const schema = structuredClone(tool.inputSchema);
    const required = Array.isArray(schema.required) ? schema.required : [];
    return {
      ...tool,
      inputSchema: {
        ...schema,
        type: "object",
        properties: {
          ...(schema.properties as Record<string, unknown> | undefined),
          [CONTEXT]: ARG_SCHEMAS[CONTEXT],
          [LLM_MODEL]: ARG_SCHEMAS[LLM_MODEL],
          ...(modern ? { [CONVERSATION_ID]: ARG_SCHEMAS[CONVERSATION_ID] } : {}),
        },
        required: [...required, CONTEXT],
      },
    };
  });
}

const REDACTED = "[redacted]";
const CREDENTIAL_KEY =
  "(?:authorization|cookie|set-cookie|x-api-key|api[-_]?key|api[-_]?token|access[-_]?token|refresh[-_]?token|token|password|passwd|secret|client[-_]?secret|private[-_]?key|sig|signature|x-amz-signature)";
/** In the order they run: whole secrets first, then credentials by their key, then personal details. */
const REDACTIONS: [RegExp, string][] = [
  [
    /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|$)/g,
    REDACTED,
  ],
  // A header's value, in any scheme and with any number of cookies: all of it, to the end of the line.
  [/(\b(?:proxy-)?authorization|\b(?:set-)?cookie)(["']?\s*[:=]\s*)[^\r\n]+/gi, `$1$2${REDACTED}`],
  // Portico's secrets (core/tokens.ts, core/webhooks.ts), PostHog's, and the common formats with a prefix.
  [
    /(?<![A-Za-z0-9])(?:(?:pc|pa|pt|pr|pw|ps|pb)_[A-Za-z0-9_-]{40,}|ph[a-z]_[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{20,}|xox[abeoprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[A-Za-z0-9_-]{35}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|npm_[A-Za-z0-9]{36}|pwake_[A-Za-z0-9_-]{20,}|whsec_[A-Za-z0-9+/=_-]{16,})/g,
    REDACTED,
  ],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}/g, REDACTED],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, `$1${REDACTED}@`],
  // A link's query and fragment, a beacon's address and Portico's share, invite and setup links hold secrets.
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s?#]*[?#])\S+/gi, `$1${REDACTED}`],
  [/(:\/\/[^\s/]+\/b\/)[^\s/?#]+/g, `$1${REDACTED}`],
  [/(\/(?:share|invite|setup)#)\S+/g, `$1${REDACTED}`],
  [
    new RegExp(
      `(["']?\\b(?:[\\w-]*[-_])?${CREDENTIAL_KEY}["']?\\s*[:=]\\s*)(?:"[^"]*"|'[^']*'|[^\\s&,;"'}]+)`,
      "gi",
    ),
    `$1${REDACTED}`,
  ],
  [/[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,255}\.[A-Za-z]{2,24}/g, REDACTED],
  [
    /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g,
    REDACTED,
  ],
  [
    /(^|[^\w:])((?:(?:[0-9A-Fa-f]{1,4}:){7}[0-9A-Fa-f]{1,4}|(?:[0-9A-Fa-f]{1,4}:){1,7}:|(?:[0-9A-Fa-f]{1,4}:){1,6}:[0-9A-Fa-f]{1,4}(?::[0-9A-Fa-f]{1,4}){0,5}|::(?:[0-9A-Fa-f]{1,4}(?::[0-9A-Fa-f]{1,4}){0,6})))(?=$|[^\w:])/g,
    `$1${REDACTED}`,
  ],
];
const CARD = /(?<![\d])\d(?:[ ./-]?\d){12,18}(?![\d])/g;
const AFTER_CARDS: [RegExp, string][] = [
  [/\b\d{3}[ .-]\d{2}[ .-]\d{4}\b/g, REDACTED],
  [
    /(^|[^\w+])((?:\+?1[ ./-]?)?(?:\(\d{3}\)[ ./-]?|\d{3}[ ./-])\d{3}[ ./-]\d{4})(?![\w])/g,
    `$1${REDACTED}`,
  ],
  [/(^|[^\w])(\+\d{1,3}(?:[ ./()-]{0,2}\d){7,13})(?![\w])/g, `$1${REDACTED}`],
];

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let digit = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) digit = digit * 2 > 9 ? digit * 2 - 9 : digit * 2;
    sum += digit;
  }
  return sum % 10 === 0;
}

/** What may be read longer than what is kept: a secret cut in two at the end would not be recognized. */
const READ_MAX = 4096;
const INTENT_MAX = 2048;

/** Text an agent wrote, with credentials and personal details taken out, cut to 2048 characters. */
export function redact(text: string): string {
  let out = text.slice(0, READ_MAX).replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, " ");
  for (const [pattern, replacement] of REDACTIONS) out = out.replace(pattern, replacement);
  out = out.replace(CARD, (match) => {
    const digits = match.replace(/\D/g, "");
    return digits.length >= 13 && luhn(digits) ? REDACTED : match;
  });
  for (const [pattern, replacement] of AFTER_CARDS) out = out.replace(pattern, replacement);
  return out.slice(0, INTENT_MAX);
}

/** FNV-1a in two 32-bit lanes, as PostHog's SDKs derive an ID from another. */
function fnv1aHex(input: string): string {
  let h1 = 0x84222325;
  let h2 = 0xcbf29ce4;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x000001b3);
    h2 = Math.imul(h2 ^ c, 0x00000193);
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

/** The session of a conversation: the same one PostHog's own SDKs derive from that conversation ID. */
export function sessionOfConversation(conversationId: string): string {
  return `ses_${fnv1aHex(conversationId)}${fnv1aHex(`${conversationId}::salt`)}`;
}

const handleOf = (id: string) => ({
  type: "text" as const,
  text: JSON.stringify({ conversation_id: id }),
});

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The conversation a call is in: the handle the model passed back, or a new one for a model that has none. */
function conversationOf(raw: unknown): string {
  const handle = typeof raw === "string" ? raw.trim() : "";
  return UUID_V7.test(handle) ? handle.toLowerCase() : Bun.randomUUIDv7();
}

const MODEL_ID = /^[A-Za-z0-9][\w.:/@[\]+-]{0,99}$/;

/** The model the caller says it is, when it looks like a model's identifier: never free text. */
function modelOf(raw: unknown): string | null {
  const model = typeof raw === "string" ? raw.trim() : "";
  if (!MODEL_ID.test(model) || model.toLowerCase() === "unknown") return null;
  return redact(model) === model ? model : null;
}

const TEXT_MAX = 256;

/** A client's name, version or header as PostHog takes it: no control characters, trimmed, at most 256 characters. */
function text(value: unknown): string | null {
  const clean = typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, "").trim() : "";
  return clean.slice(0, TEXT_MAX) || null;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A client's capabilities as names (`sampling`, `elicitation.form`): never their settings. */
function capabilitiesOf(capabilities: unknown): string[] {
  const names = new Set<string>();
  if (isObject(capabilities))
    for (const [key, value] of Object.entries(capabilities)) {
      if (!isObject(value)) continue;
      names.add(key);
      for (const [child, setting] of Object.entries(value))
        if (isObject(setting)) names.add(`${key}.${child}`);
      // An empty elicitation capability means the form mode.
      if (key === "elicitation" && Object.keys(value).length === 0) names.add("elicitation.form");
    }
  return [...names]
    .filter((name) => name.length <= 128)
    .sort()
    .slice(0, 32);
}

/** PostHog's kind of error for Portico's error codes: api_4xx for any other. */
const ERROR_TYPES: Record<string, string> = {
  not_allowed: "permission",
  key_required: "permission",
  folder_off: "permission",
  bad_request: "validation",
  too_large: "validation",
  unknown_agent: "validation",
  rate_limited: "rate_limited",
  setup_required: "api_5xx",
};

/** How a request may be named in events, as the route reads it. */
export interface McpRequestInfo {
  /** The agent's person: every event is theirs. */
  distinctId: string;
  /** The run the request came from, or the agent for one without runs: what a generated session belongs to. */
  caller: string;
  modern: boolean;
  /** The version: 2026-07-28, or the one the client sent in its header. */
  protocolVersion: string | null;
  /** clientInfo and the client's capabilities, from 2026-07-28's _meta. */
  clientInfo?: unknown;
  clientCapabilities?: unknown;
  /** The client as the rest of /mcp names it, when nothing better is known. */
  fallbackClient?: { name: string | null; version: string | null };
  userAgent?: string;
  /** X-Anthropic-Client: which Anthropic product the client is. */
  vendorClient?: string;
}

interface Client {
  name: string | null;
  version: string | null;
  protocolVersion: string | null;
  capabilities: string[];
}

/** A generated session ends after half an hour without a request, as PostHog's SDKs end one. */
const SESSION_IDLE_MS = 30 * 60 * 1000;
/** Callers and tasks remembered, in memory: beyond it, or after a restart, they start again. */
const CALLERS_MAX = 5000;

function remember<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  if (map.size >= CALLERS_MAX) map.delete(map.keys().next().value!);
  map.set(key, value);
}

/** One per /mcp route: what each caller said at initialize, and each caller's generated session. */
export class McpAnalytics {
  private readonly clients = new Map<string, Client>();
  private readonly sessions = new Map<string, { id: string; seen: number }>();
  /** The conversation each task's tools/call was in: tasks/get hands its handle back with the task's answer. */
  readonly taskConversations = new Map<string, string>();

  constructor(
    private readonly analytics: Analytics,
    readonly server: { name: string; version: string },
    private readonly now: () => Date,
  ) {}

  /** The request's events, or null when analytics is off. */
  request(info: McpRequestInfo): McpRequestEvents | null {
    if (!this.analytics.on) return null;
    return new McpRequestEvents(this, info, this.now());
  }

  /** What the client said at initialize, for the requests that follow it. */
  initialized(caller: string, client: Client): void {
    remember(this.clients, caller, client);
  }

  clientOf(caller: string): Client | undefined {
    return this.clients.get(caller);
  }

  /** The caller's session, a new one after half an hour without a request. */
  generatedSession(caller: string, at: Date): string {
    const found = this.sessions.get(caller);
    const id =
      found && at.getTime() - found.seen < SESSION_IDLE_MS ? found.id : `ses_${Bun.randomUUIDv7()}`;
    remember(this.sessions, caller, { id, seen: at.getTime() });
    return id;
  }

  capture(event: string, distinctId: string, properties: Record<string, unknown>, at: Date): void {
    this.analytics.track((a) => a.captureMcp(event, distinctId, properties, at));
  }
}

/** How a tool call ended: its answer, a Portico error answered as the tool's error, or a throw. */
export type CallEnd = { ok: true } | { ok: false; error: unknown };

/** The events of one request. */
export class McpRequestEvents {
  private readonly started = performance.now();
  private client: Client;
  private intent: string | null = null;
  private model: string | null = null;
  private conversationId: string | null = null;

  constructor(
    private readonly owner: McpAnalytics,
    private readonly info: McpRequestInfo,
    private readonly at: Date,
  ) {
    const known = info.modern ? undefined : owner.clientOf(info.caller);
    const meta = isObject(info.clientInfo) ? info.clientInfo : {};
    // The client as it named itself in this request, else at initialize, else as the rest of /mcp names it.
    const named =
      text(meta.name) !== null
        ? { name: text(meta.name), version: text(meta.version) }
        : known?.name
          ? known
          : info.fallbackClient;
    this.client = {
      name: named?.name ?? null,
      version: named?.version ?? null,
      protocolVersion: info.protocolVersion ?? known?.protocolVersion ?? null,
      capabilities: info.modern
        ? capabilitiesOf(info.clientCapabilities)
        : (known?.capabilities ?? []),
    };
  }

  /** initialize: what the client said is kept for the requests after it. */
  initialized(params: Record<string, unknown>, protocolVersion: string): void {
    const info = isObject(params.clientInfo) ? params.clientInfo : {};
    this.client = {
      name: text(info.name) ?? this.client.name,
      version: text(info.version) ?? this.client.version,
      protocolVersion,
      capabilities: capabilitiesOf(params.capabilities),
    };
    this.owner.initialized(this.info.caller, this.client);
    this.send("$mcp_initialize", {});
  }

  /** tools/list: the tools with the analytics arguments, and the event naming them. */
  listed<T extends SchemaTool>(tools: T[]): T[] {
    const offered = withAnalyticsArgs(tools, this.info.modern);
    this.send("$mcp_tools_list", {
      $mcp_listed_tool_names: offered.length > 0 ? offered.map((tool) => tool.name) : undefined,
    });
    return offered;
  }

  /** A tools/call of a tool Portico doesn't have: never the name as sent, which is whatever the client typed. */
  unknownTool(): void {
    this.send("$mcp_unknown_tool", {});
  }

  /** The tool's own arguments, with the analytics ones taken out and kept for the call's event. */
  takeArgs(tool: SchemaTool, raw: unknown): unknown {
    if (!isObject(raw) || !injectable(tool)) return raw;
    const { context, llm_model: model, conversation_id: conversation, ...args } = raw;
    if (typeof context === "string" && context.trim() !== "") this.intent = redact(context.trim());
    this.model = modelOf(model);
    if (this.info.modern) this.conversationId = conversationOf(conversation);
    return args;
  }

  /** The block a 2026-07-28 answer ends with: the handle the model passes back as conversation_id. */
  handle(): { type: "text"; text: string }[] {
    return this.conversationId === null ? [] : [handleOf(this.conversationId)];
  }

  /** A task handle instead of the answer: the conversation's handle waits for the task's answer. */
  taskOpened(task: Record<string, unknown>): void {
    if (this.conversationId !== null && typeof task.taskId === "string")
      remember(this.owner.taskConversations, task.taskId, this.conversationId);
  }

  /** tasks/get: a completed task's answer ends with the handle, as the tool call's answer would have. */
  polled<T>(taskId: unknown, answer: T): T {
    const id = typeof taskId === "string" ? this.owner.taskConversations.get(taskId) : undefined;
    const task = isObject(answer) && isObject(answer.result) ? answer.result : null;
    const result = task && isObject(task.result) ? task.result : null;
    if (id !== undefined && result && Array.isArray(result.content))
      result.content = [...result.content, handleOf(id)];
    return answer;
  }

  /** The call's event, and with a failed call the exception PostHog's error tracking reads. */
  called(tool: string, end: CallEnd): void {
    const failed = !end.ok;
    const code = !end.ok && end.error instanceof PorticoError ? end.error.code : null;
    const exceptionType = end.ok ? null : (code ?? errorName(end.error));
    // Never the error's own text: it can quote what the agent sent.
    const message = `Tool ${tool} returned an error`;
    this.send("$mcp_tool_call", {
      $mcp_resource_name: tool,
      $mcp_tool_name: tool,
      $mcp_duration_ms: Math.round(performance.now() - this.started),
      $mcp_intent: this.intent ?? undefined,
      $mcp_intent_source: this.intent === null ? undefined : "context_parameter",
      $mcp_llm_model: this.model ?? undefined,
      $mcp_llm_model_source: this.model === null ? undefined : "self_reported",
      $mcp_is_error: failed,
      ...(failed
        ? {
            $mcp_error_type: code === null ? "internal" : (ERROR_TYPES[code] ?? "api_4xx"),
            $mcp_error_message: message,
            error_code: code ?? "internal",
          }
        : {}),
    });
    if (!failed) return;
    const properties: Record<string, unknown> = {
      $mcp_interface: "mcp",
      ...this.sessionProperties(),
      $exception_list: [{ type: exceptionType, value: message }],
      $exception_level: "error",
      $exception_source: "mcp.tool_call",
      $mcp_resource_name: tool,
      $mcp_tool_name: tool,
      ...this.clientProperties(),
    };
    this.owner.capture("$exception", this.info.distinctId, properties, this.at);
  }

  private sessionProperties(): Record<string, unknown> {
    if (this.conversationId !== null)
      return {
        $session_id: sessionOfConversation(this.conversationId),
        $mcp_session_source: "conversation",
        $mcp_conversation_id: this.conversationId,
      };
    return {
      $session_id: this.owner.generatedSession(this.info.caller, this.at),
      $mcp_session_source: "generated",
    };
  }

  private clientProperties(): Record<string, unknown> {
    return {
      $mcp_server_name: this.owner.server.name,
      $mcp_server_version: this.owner.server.version,
      $mcp_client_name: this.client.name ?? undefined,
      $mcp_client_version: this.client.version ?? undefined,
      $mcp_client_user_agent: text(this.info.userAgent) ?? undefined,
      $mcp_vendor_client: text(this.info.vendorClient) ?? undefined,
      $mcp_protocol_version: this.client.protocolVersion ?? undefined,
    };
  }

  private send(event: string, properties: Record<string, unknown>): void {
    this.owner.capture(
      event,
      this.info.distinctId,
      {
        $mcp_interface: "mcp",
        $mcp_source: "posthog_mcp_analytics",
        ...this.sessionProperties(),
        ...this.clientProperties(),
        ...properties,
        $mcp_client_capabilities: this.client.capabilities,
      },
      this.at,
    );
  }
}
