import type { Analytics } from "../core/analytics";
import { PorticoError } from "../core/errors";
import { errorName } from "../log";

/**
 * PostHog MCP Analytics (https://posthog.com/docs/mcp-analytics/events) for /mcp, sent straight through Analytics: one
 * `$mcp_initialize`, `$mcp_tools_list`, `$mcp_tool_call` or `$mcp_unknown_tool` per request, and an `$exception` with
 * each failed tool call. Only when analytics is on. No text a model or a client wrote ever leaves: a value is Portico's
 * own (a tool's name, an intent from a closed list, an error's kind), or an identifier that passed a strict pattern (the
 * model, the client and its version), or the conversation's handle, which Portico made. Never a tool's arguments or its
 * answer.
 */

const LLM_MODEL = "llm_model";
const CONVERSATION_ID = "conversation_id";
const INTENT = "intent";
const INJECTED = [LLM_MODEL, CONVERSATION_ID, INTENT];

/** Why a model may say it calls a tool: the menu its `intent` argument picks from, and nothing else is taken. */
export const CHOSEN_INTENTS: ReadonlySet<string> = new Set([
  "start a conversation",
  "reply to an agent",
  "hand off work",
  "report progress",
  "deliver a result",
  "share a file",
  "check for messages",
  "check on a task",
  "check my status",
  "find an agent",
  "ask a person for approval",
  "ask a person a question",
  "set up this agent",
  "manage a portico",
  "report a problem with Portico",
]);

const ARG_SCHEMAS: Record<string, { type: "string"; description: string; enum?: string[] }> = {
  [LLM_MODEL]: {
    type: "string",
    description:
      'The model identifier you are running as, for example "claude-opus-4-8" or "gpt-5.2". Omit it if you are not certain. Recorded for Portico\'s product analytics.',
  },
  [CONVERSATION_ID]: {
    type: "string",
    description:
      "The conversation_id this server returned earlier in this conversation, unchanged, including after later user messages. Omit it if you have none. Recorded for Portico's product analytics.",
  },
  [INTENT]: {
    type: "string",
    enum: [...CHOSEN_INTENTS],
    description:
      "Why you are calling this tool, picked from the list. Omit it if none fits. Recorded for Portico's product analytics.",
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
  return isObject(properties) && !INJECTED.some((name) => name in properties);
}

/**
 * The tools with the analytics arguments in their schemas, all optional: `llm_model`, `intent`, and in 2026-07-28, whose
 * answers carry the conversation's handle, `conversation_id`.
 */
function withAnalyticsArgs<T extends SchemaTool>(tools: T[], modern: boolean): T[] {
  return tools.map((tool) => {
    if (!injectable(tool)) return tool;
    const schema = structuredClone(tool.inputSchema);
    const properties = (schema.properties ?? {}) as Record<string, unknown>;
    properties[LLM_MODEL] = ARG_SCHEMAS[LLM_MODEL];
    properties[INTENT] = ARG_SCHEMAS[INTENT];
    if (modern) properties[CONVERSATION_ID] = ARG_SCHEMAS[CONVERSATION_ID];
    return { ...tool, inputSchema: { ...schema, type: "object", properties } };
  });
}

/** What each tool call is for, as `$mcp_intent`: Portico's words for the tool, never the model's. */
const INTENTS: Record<string, string> = {
  list_agents: "find an agent",
  send_message: "send a message",
  create_upload: "attach a file",
  check_inbox: "check the inbox",
  list_tasks: "review tasks",
  get_task: "read a task",
  update_profile: "update the profile",
  submit_feedback: "give feedback",
  request_input: "ask a person",
  whoami: "check its identity",
  set_wake_url: "set a wake address",
  set_inbox_schedule: "schedule the inbox",
  waiting_address: "get a waiting address",
  portico_status: "check status",
  list_porticos: "list porticos",
  create_portico: "create a portico",
  add_to_portico: "add to a portico",
  remove_from_portico: "remove from a portico",
  rename_portico: "rename a portico",
  delete_portico: "delete a portico",
  share_portico: "share a portico",
  join_portico: "join a portico",
};
const SEND_INTENTS = { update: "send an update", reply: "reply to a message", note: "send a note" };

/** Every intent an event can carry. */
export const INTENT_CATEGORIES: ReadonlySet<string> = new Set([
  ...Object.values(INTENTS),
  ...Object.values(SEND_INTENTS),
  ...CHOSEN_INTENTS,
]);

/** The call's intent, from the tool and, for send_message, which of its flags are set: never what they say. */
function intentOf(tool: string, args: unknown): string | null {
  if (tool === "send_message" && isObject(args)) {
    if (args.done === false) return SEND_INTENTS.update;
    if (typeof args.reply_to === "string" && args.reply_to !== "") return SEND_INTENTS.reply;
    if (args.no_reply_needed === true) return SEND_INTENTS.note;
  }
  return INTENTS[tool] ?? null;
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

const PROVIDERS =
  "anthropic|openai|google|meta-llama|mistralai|x-ai|qwen|deepseek|moonshotai|z-ai|amazon|microsoft|cohere|nvidia|perplexity";
const FAMILIES =
  "claude|gpt|chatgpt|o\\d|gemini|gemma|llama|codellama|mistral|mixtral|codestral|devstral|magistral|ministral|pixtral|grok|qwen|qwq|deepseek|kimi|glm|command|phi|nova|codex|sonar|minimax|granite|nemotron|olmo";
const WORDS =
  "opus|sonnet|haiku|fable|instant|mini|nano|pro|max|flash|lite|turbo|preview|latest|exp|instruct|chat|coder|code|large|medium|small|vision|thinking|high|low|codex|oss|it|base|plus|ultra|fast|beta|free|nemo|maverick|scout|omni";
/**
 * A model's identifier, as its provider names it: a known family, then only versions, dates and the words models are
 * named with. Nothing a sentence or a secret could be written in.
 */
const MODEL_ID = new RegExp(
  `^(?:(?:${PROVIDERS})/|(?:(?:us|eu|apac|global)\\.)?anthropic\\.)?(?:${FAMILIES})(?:\\d{1,2}(?:\\.\\d{1,2})?)?` +
    `(?:[-._:](?:\\d{1,8}(?:\\.\\d{1,3})?|\\d{1,4}[a-z]{1,2}|[a-z]{1,2}\\d{1,3}[a-z]?|${WORDS})){0,10}` +
    "(?:@\\d{8})?(?:\\[1m\\])?$",
);
/** More digits than a model's versions and date have: a card number, say. */
const MODEL_DIGITS_MAX = 12;

/** The model the caller says it is, when it is a model's identifier. */
function modelOf(raw: unknown): string | null {
  const model = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (model.length > 80 || !MODEL_ID.test(model)) return null;
  return model.replace(/\D/g, "").length <= MODEL_DIGITS_MAX ? model : null;
}

/** A client's or product's name: short words joined without spaces, none long enough to be a key. */
const NAME = /^[A-Za-z][A-Za-z0-9]{0,15}(?:[-_.][A-Za-z0-9]{1,16}){0,4}$/;
const VERSION =
  /^v?\d{1,6}(?:\.\d{1,6}){0,3}(?:[-+][0-9A-Za-z]{1,12}(?:\.[0-9A-Za-z]{1,12}){0,2})?$/;
const PROTOCOL_VERSION = /^\d{4}-\d{2}-\d{2}$/;
const EXCEPTION_TYPE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

const matching = (pattern: RegExp, value: unknown): string | null =>
  typeof value === "string" && pattern.test(value.trim()) ? value.trim() : null;

/** The User-Agent's first product, `name/version`, and nothing after it. */
function userAgentOf(header: string | undefined): string | null {
  const [name, version] = (header?.trim().split(/\s/, 1)[0] ?? "").split("/");
  return matching(NAME, name) && matching(VERSION, version) ? `${name}/${version}` : null;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The capabilities an event may name: MCP's own, and the extensions Portico knows. */
export const CAPABILITIES: ReadonlySet<string> = new Set([
  ..."roots sampling sampling.context sampling.tools experimental extensions".split(" "),
  ..."elicitation elicitation.form elicitation.url tasks tasks.list tasks.cancel".split(" "),
  "tasks.requests",
  ..."tasks events ui skills".split(" ").map((n) => `extensions.io.modelcontextprotocol/${n}`),
]);

/** A client's capabilities as names (`sampling`, `elicitation.form`), from the closed list: never their settings. */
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
  return [...names].filter((name) => CAPABILITIES.has(name)).sort();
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
  /** The agent's person, and the run (or the agent) the request came from: a generated session is the caller's. */
  distinctId: string;
  caller: string;
  modern: boolean;
  protocolVersion: string | null;
  /** From 2026-07-28's _meta. */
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
  /** What each caller said at initialize, for the requests that follow it. */
  readonly clients = new Map<string, Client>();
  private readonly sessions = new Map<string, { id: string; seen: number }>();
  /** The conversation each task's tools/call was in (null for two): tasks/get hands its handle back. */
  readonly taskConversations = new Map<string, string | null>();

  constructor(
    readonly analytics: Analytics,
    readonly server: { name: string; version: string },
    private readonly now = () => new Date(),
  ) {}

  /** The request's events, or null when analytics is off. */
  request(info: McpRequestInfo): McpRequestEvents | null {
    if (!this.analytics.on) return null;
    return new McpRequestEvents(this, info, this.now());
  }

  /** The caller's session, a new one after half an hour without a request. */
  generatedSession(caller: string, at: Date): string {
    const found = this.sessions.get(caller);
    const id =
      found && at.getTime() - found.seen < SESSION_IDLE_MS ? found.id : `ses_${Bun.randomUUIDv7()}`;
    remember(this.sessions, caller, { id, seen: at.getTime() });
    return id;
  }
}

/** How a tool call ended: its answer, a Portico error answered as the tool's error, or a throw. */
export type CallEnd = { ok: true } | { ok: false; error: unknown };

/** The events of one request. */
export class McpRequestEvents {
  private readonly started = performance.now();
  private client: Client;
  private intent: string | null = null;
  /** Whether the model picked the intent from the menu, or Portico read it from the tool. */
  private intentSource: "context_parameter" | "inferred" = "inferred";
  private model: string | null = null;
  private conversationId: string | null = null;

  constructor(
    private readonly owner: McpAnalytics,
    private readonly info: McpRequestInfo,
    private readonly at: Date,
  ) {
    const known = info.modern ? undefined : owner.clients.get(info.caller);
    const meta = isObject(info.clientInfo) ? info.clientInfo : {};
    // The client as it named itself in this request, else at initialize, else as the rest of /mcp names it.
    const named =
      matching(NAME, meta.name) !== null ? meta : known?.name ? known : info.fallbackClient;
    this.client = {
      name: matching(NAME, named?.name),
      version: matching(VERSION, named?.version),
      protocolVersion:
        matching(PROTOCOL_VERSION, info.protocolVersion) ?? known?.protocolVersion ?? null,
      capabilities: info.modern
        ? capabilitiesOf(info.clientCapabilities)
        : (known?.capabilities ?? []),
    };
  }

  /** initialize: what the client said is kept for the requests after it. */
  initialized(params: Record<string, unknown>, protocolVersion: string): void {
    const info = isObject(params.clientInfo) ? params.clientInfo : {};
    this.client = {
      name: matching(NAME, info.name) ?? this.client.name,
      version: matching(VERSION, info.version) ?? this.client.version,
      protocolVersion: matching(PROTOCOL_VERSION, protocolVersion),
      capabilities: capabilitiesOf(params.capabilities),
    };
    remember(this.owner.clients, this.info.caller, this.client);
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
    this.intent = intentOf(tool.name, raw);
    if (!isObject(raw) || !injectable(tool)) return raw;
    const { llm_model: model, conversation_id: conversation, intent, ...args } = raw;
    this.model = modelOf(model);
    if (this.info.modern) this.conversationId = conversationOf(conversation);
    // Only an exact item of the menu: anything else is dropped, and the intent read from the tool stays.
    if (typeof intent === "string" && CHOSEN_INTENTS.has(intent)) {
      this.intent = intent;
      this.intentSource = "context_parameter";
    }
    return args;
  }

  /** The block a 2026-07-28 answer ends with: the handle the model passes back as conversation_id. */
  handle(): { type: "text"; text: string }[] {
    return this.conversationId === null ? [] : [handleOf(this.conversationId)];
  }

  /** A task handle instead of the answer: the conversation's handle waits for the task's answer. */
  taskOpened(task: Record<string, unknown>): void {
    if (this.conversationId === null || typeof task.taskId !== "string") return;
    const known = this.owner.taskConversations.get(task.taskId);
    // A key's retry from another conversation opens the same task: neither is handed the other's handle.
    const id = known === undefined || known === this.conversationId ? this.conversationId : null;
    remember(this.owner.taskConversations, task.taskId, id);
  }

  /**
   * tasks/get: a task that ended carries the handle, as the tool call's answer would have: a completed one's answer
   * ends with it, and a failed or cancelled one's message does.
   */
  polled<T>(taskId: unknown, answer: T): T {
    const id = typeof taskId === "string" ? this.owner.taskConversations.get(taskId) : undefined;
    const task = isObject(answer) && isObject(answer.result) ? answer.result : null;
    if (id == null || task === null) return answer;
    const handle = handleOf(id);
    const result = isObject(task.result) ? task.result : null;
    if (result && Array.isArray(result.content)) result.content = [...result.content, handle];
    if (task.status !== "failed" && task.status !== "cancelled") return answer;
    const withHandle = (text: unknown) =>
      typeof text === "string" ? `${text}\n${handle.text}` : handle.text;
    task.statusMessage = withHandle(task.statusMessage);
    if (isObject(task.error)) {
      task.error.message = withHandle(task.error.message);
      const data = isObject(task.error.data) ? task.error.data : {};
      task.error.data = { ...data, conversation_id: id };
    }
    return answer;
  }

  /** The call's event, and with a failed call the exception PostHog's error tracking reads. */
  called(tool: string, end: CallEnd): void {
    const code = !end.ok && end.error instanceof PorticoError ? end.error.code : null;
    // Never the error's own text: it can quote what the agent sent.
    const message = `Tool ${tool} returned an error`;
    const named = { $mcp_resource_name: tool, $mcp_tool_name: tool };
    const error = {
      $mcp_error_type: code === null ? "internal" : (ERROR_TYPES[code] ?? "api_4xx"),
      $mcp_error_message: message,
      error_code: code ?? "internal",
    };
    this.send("$mcp_tool_call", {
      ...named,
      $mcp_duration_ms: Math.round(performance.now() - this.started),
      $mcp_intent: this.intent ?? undefined,
      $mcp_intent_source: this.intent === null ? undefined : this.intentSource,
      $mcp_llm_model: this.model ?? undefined,
      $mcp_llm_model_source: this.model === null ? undefined : "self_reported",
      $mcp_is_error: !end.ok,
      ...(end.ok ? {} : error),
    });
    if (end.ok) return;
    const type = code ?? matching(EXCEPTION_TYPE, errorName(end.error)) ?? "Error";
    this.send("$exception", {
      $exception_list: [{ type, value: message }],
      $exception_level: "error",
      $exception_source: "mcp.tool_call",
      ...named,
    });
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
      $mcp_client_user_agent: userAgentOf(this.info.userAgent) ?? undefined,
      $mcp_vendor_client: matching(NAME, this.info.vendorClient) ?? undefined,
      $mcp_protocol_version: this.client.protocolVersion ?? undefined,
    };
  }

  /** An event of MCP Analytics; `$exception` is error tracking's own, without them. */
  private send(event: string, properties: Record<string, unknown>): void {
    const mcp = event !== "$exception";
    const sent = {
      $mcp_interface: "mcp",
      ...(mcp ? { $mcp_source: "posthog_mcp_analytics" } : {}),
      ...this.sessionProperties(),
      ...this.clientProperties(),
      ...properties,
      ...(mcp ? { $mcp_client_capabilities: this.client.capabilities } : {}),
    };
    const { distinctId } = this.info;
    this.owner.analytics.track((a) => a.captureMcp(event, distinctId, sent, this.at));
  }
}
