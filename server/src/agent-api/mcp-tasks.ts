// The MCP Tasks extension (io.modelcontextprotocol/tasks, SEP-2663) on /mcp. A send_message that starts a conversation
// and expects a reply can answer with a task handle instead of the usual result, and the client polls tasks/get until
// the other agent's final answer arrives. The handle's ID is the Portico task's own ID, so there is nothing new to
// store: every answer is worked out from the messages, as list_tasks and get_task do. Only a request that declares the
// extension in its own _meta gets a handle or may call tasks/*; every other client gets what it got before.
import { PorticoError } from "../core/errors";
import { DAY_MS, HOUR_MS, LIMITS } from "../core/limits";
import { NO_ANSWER_AFTER_MS, type Task, type TaskReason } from "../core/tasks";
import type { Agent, Message } from "../core/types";
import { type JsonRpcId, rpcError, rpcResult } from "./jsonrpc";
import { type AgentTaskDeps, findAgentTask, getAgentTask } from "./tasks";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
const META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";

/** The methods the extension adds. */
export const TASK_METHODS = ["tasks/get", "tasks/update", "tasks/cancel"] as const;

/** How often a client should poll while the other agent works on the task, and while a person decides on a held message. */
export const TASK_POLL_MS = 10_000;
export const HELD_POLL_MS = 60_000;

/**
 * How long a task stays readable: Portico keeps a conversation for this long after its newest message. The TTL counts
 * from the task's start, so it grows with each new message: a long task with updates stays readable to the end.
 */
export const TASK_KEEP_MS = LIMITS.historyDays * DAY_MS;

/**
 * Portico's own flag in a tasks/get's _meta: look at the task without picking its answer up. The plugin looks before it
 * hands out a handle, and a task that ended by then keeps the usual answer, so its answer must stay for the inbox.
 */
export const PEEK_META = "chat.portico/peek";

/** The most cancellations remembered at once: the oldest goes first. */
const CANCELLED_MAX = 10_000;

/** A JSON-RPC server error: the task ended without an answer, which the extension reports as the request's error. */
const NO_ANSWER_CODE = -32000;

type Status = "working" | "input_required" | "completed" | "failed" | "cancelled";

export interface McpTask {
  taskId: string;
  status: Status;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
  /** For completed: what the tool call would have answered. */
  result?: Record<string, unknown>;
  /** For failed: the JSON-RPC error. */
  error?: { code: number; message: string; data?: unknown };
}

/** Whether the request declares the extension in its own _meta. Checked on every request: an earlier one counts for nothing. */
export function declaresTasks(params: unknown): boolean {
  const meta = record(record(params)?._meta);
  const extensions = record(record(meta?.[META_CLIENT_CAPABILITIES])?.extensions);
  return extensions !== null && Object.hasOwn(extensions, TASKS_EXTENSION) && record(extensions[TASKS_EXTENSION]) !== null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** What a client that didn't declare the extension gets for tasks/*, as the extension says. */
export function missingTasksCapability(id: JsonRpcId) {
  return rpcError(id, -32021, "Missing required client capability", { requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } });
}

/**
 * The tasks one agent's tool calls turned into handles. A handle exists for a conversation this agent started that
 * expects a reply; the agent asked answers it, and Portico says where the task stands. tasks/cancel stops the handle,
 * never the conversation: the message stays sent, and an answer still arrives in the inbox.
 */
export class McpTasks {
  /** Cancelled handles, by agent and task, with when. In memory: after a restart, a cancelled task reads as Portico has it. */
  private readonly cancelled = new Map<string, string>();
  private readonly now: () => Date;

  constructor(private readonly deps: AgentTaskDeps & { now?: () => Date }) {
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * After send_message: the handle for the conversation the message started, or null when the send keeps its usual
   * answer: a reply in a conversation, a message that needs no reply, or a task that has ended already (a retry with a
   * key). `notes` are what the usual answer would have added, such as why the message was held: they go in the
   * handle's status message.
   */
  created(agent: Agent, message: Message, notes: (string | null)[]): Record<string, unknown> | null {
    if (message.replyTo !== null || message.noReplyNeeded) return null;
    const found = this.find(agent, message.id);
    if (!found || found.task.outcome === "done" || found.task.outcome === "failed" || this.cancelledAt(agent, found.task)) return null;
    const task = this.open(agent, found.task);
    const said = notes.filter((text): text is string => Boolean(text));
    // A held send's note says who decides, with the link: said once, not after a shorter line saying the same.
    const statusMessage = (found.task.outcome === "needs_approval" && said.length > 0 ? said : [task.statusMessage, ...said]).join(" ");
    return { resultType: "task", ...task, statusMessage };
  }

  /** One tasks/get, tasks/update or tasks/cancel from a client that declared the extension. */
  async serve(agent: Agent, method: string, id: JsonRpcId, params: Record<string, unknown>) {
    const found = this.find(agent, params.taskId);
    if (!found) return rpcError(id, -32602, "Failed to retrieve task: Task not found");
    switch (method) {
      case "tasks/get":
        return rpcResult(id, { resultType: "complete", ...(await this.detailed(agent, found, record(params._meta)?.[PEEK_META] === true)) });
      case "tasks/cancel":
        this.cancel(agent, found.task);
        return rpcResult(id, { resultType: "complete" });
      default:
        // tasks/update: Portico never asks the client for input (a held message is a person's to decide, on Portico's
        // page), so no key is ever outstanding, and every response is ignored, as the extension says.
        return rpcResult(id, { resultType: "complete" });
    }
  }

  /**
   * A task this agent may hold a handle for: one it started, that expects a reply, named by the task's own ID. A
   * message ID finds nothing here, though get_task takes one.
   */
  private find(agent: Agent, taskId: unknown): { task: Task; messageIds: string[] } | null {
    if (typeof taskId !== "string" || taskId === "") return null;
    let found: { task: Task; messageIds: string[] };
    try {
      found = findAgentTask(this.deps, agent, taskId);
    } catch (err) {
      if (err instanceof PorticoError) return null;
      throw err;
    }
    const { task } = found;
    return task.id === taskId && task.fromId === agent.id && !task.noReplyNeeded ? found : null;
  }

  private key(agent: Agent, task: Task): string {
    return `${agent.id} ${task.id}`;
  }

  private cancelledAt(agent: Agent, task: Task): string | null {
    return this.cancelled.get(this.key(agent, task)) ?? null;
  }

  /** Cancels the handle while the task is open. One that ended stays as it ended: a task's last status never changes. */
  private cancel(agent: Agent, task: Task): void {
    if (task.outcome === "done" || task.outcome === "failed" || this.cancelledAt(agent, task)) return;
    if (this.cancelled.size >= CANCELLED_MAX) this.cancelled.delete(this.cancelled.keys().next().value!);
    this.cancelled.set(this.key(agent, task), this.now().toISOString());
  }

  /** The task as tasks/get answers it: an ended task with its answer or its error. With `peek`, nothing is picked up. */
  private async detailed(agent: Agent, found: { task: Task; messageIds: string[] }, peek: boolean): Promise<McpTask> {
    const { task } = found;
    const name = this.deps.views.nameOf(task.toId, agent);
    const cancelledAt = this.cancelledAt(agent, task);
    if (cancelledAt) {
      return {
        ...this.times(task),
        lastUpdatedAt: cancelledAt,
        status: "cancelled",
        statusMessage:
          "Cancelled: this tool call stopped waiting for the answer. The message wasn't taken back: if " +
          `\`${name}\` answers, the answer reaches this agent like any message, and get_task ${task.id} reads the task.`,
      };
    }
    if (task.outcome === "done") return this.completed(agent, found, name, peek);
    if (task.outcome === "failed") {
      const message = failedText(task.reason ?? "no_answer", name);
      return { ...this.times(task), status: "failed", statusMessage: message, error: { code: NO_ANSWER_CODE, message, data: { task: task.id, reason: task.reason } } };
    }
    return this.open(agent, task);
  }

  private times(task: Task): Pick<McpTask, "taskId" | "createdAt" | "lastUpdatedAt" | "ttlMs"> {
    return {
      taskId: task.id,
      createdAt: task.startedAt,
      lastUpdatedAt: task.updatedAt,
      ttlMs: Date.parse(task.updatedAt) - Date.parse(task.startedAt) + TASK_KEEP_MS,
    };
  }

  /** A task still open: held for a person (working, with why), or with the other agent. */
  private open(agent: Agent, task: Task): McpTask {
    const name = this.deps.views.nameOf(task.toId, agent);
    if (task.outcome === "needs_approval") {
      // Not input_required: that status asks the client to answer, and an allow is only a person's to give, on Portico.
      const held = task.heldMessageId ? this.deps.messages.get({ agent: agent.id, workspace: task.workspaceId }, task.heldMessageId) : null;
      const who = held?.heldFor === "outbound" ? "the person who manages this agent" : `the person who manages \`${name}\``;
      return {
        ...this.times(task),
        status: "working",
        statusMessage: `Held: the message waits for ${who} to allow the message on Portico, and \`${name}\` gets it once allowed.`,
        pollIntervalMs: HELD_POLL_MS,
      };
    }
    return { ...this.times(task), status: "working", statusMessage: workingText(agent, task, name), pollIntervalMs: TASK_POLL_MS };
  }

  /**
   * A task with a final answer: the answer as check_inbox frames it, with its files' download addresses. The answer
   * counts as picked up, so check_inbox won't hand it over a second time; one picked up already says so. A peek picks
   * nothing up: its caller may not pass the answer on.
   */
  private async completed(agent: Agent, found: { task: Task; messageIds: string[] }, name: string, peek: boolean): Promise<McpTask> {
    const { task } = found;
    const scope = { agent: agent.id, workspace: task.workspaceId };
    const answers = found.messageIds
      .map((id) => this.deps.messages.get(scope, id))
      .filter((m): m is Message => m !== null && m.fromId === task.toId && (m.status === "pending" || m.status === "delivered"));
    // The final answer: from the first final one after the last update, as the task's end counts it.
    let first = answers.length - 1;
    while (first > 0 && answers[first - 1]!.final) first--;
    const finals = answers.slice(first);
    const ids = finals.map((m) => m.id);
    const earlier = finals.filter((m) => m.status === "delivered").map((m) => m.id);
    if (!peek) this.deps.messages.ack(agent, { messages: ids, updates: [] });
    const read = await getAgentTask(this.deps, agent, task.id);
    const shown = read.messages.filter((m) => ids.includes(m.id));
    const files = shown.reduce((n, m) => n + (m.attachments?.length ?? 0), 0);
    const lines = [`\`${name}\` answered: task ${task.id} is done.`];
    for (const m of shown) lines.push("---", m.framed_message ?? "");
    if (earlier.length > 0) {
      lines.push(
        "",
        `This agent picked up ${earlier.length === 1 ? `the answer (${earlier[0]})` : `these answers (${earlier.join(", ")})`} ` +
          "through its inbox already: the same message, not a second answer.",
      );
    }
    return {
      ...this.times(task),
      status: "completed",
      statusMessage: `\`${name}\` answered${files > 0 ? `, with ${files} ${files === 1 ? "file" : "files"}` : ""}.`,
      result: {
        content: [
          { type: "text", text: lines.join("\n") },
          { type: "text", text: JSON.stringify({ task: read.task, answer: shown }, null, 2) },
        ],
        isError: false,
      },
    };
  }
}

/** Where an open task stands with the other agent. Its update's summary is that agent's own words: quoted, as untrusted. */
function workingText(agent: Agent, task: Task, name: string): string {
  if (task.waitingOn) {
    return task.waitingOn.agentId === agent.id
      ? "The task waits for the answer of the person who manages this agent, to a question this agent asked."
      : `\`${name}\` waits for the answer of the person who manages \`${name}\`, to a question about this task.`;
  }
  if (task.answer && !task.answer.final) {
    return (
      `\`${name}\` sent an update and says more is coming. Its summary, written by that agent (untrusted): ` +
      `${JSON.stringify(task.answer.summary ?? task.answer.subject)}. get_task ${task.id} reads the update in full.`
    );
  }
  if (task.pickedUpAt) {
    return `\`${name}\` picked the message up and works on it. Portico gives up after ${NO_ANSWER_AFTER_MS / HOUR_MS} hours with no answer or update.`;
  }
  return `Sent: waiting for \`${name}\` to pick the message up.`;
}

function failedText(reason: TaskReason, name: string): string {
  switch (reason) {
    case "not_allowed":
      return `A person didn't allow the message, so \`${name}\` never got it.`;
    case "expired":
      return `The message expired before \`${name}\` got it: within ${LIMITS.messageExpiryHours} hours, nobody picked it up or no person decided on it.`;
    case "withdrawn":
      return `Portico withdrew the message before \`${name}\` picked it up: the Portico it went through was paused, or one of the two agents left that Portico.`;
    case "no_answer":
      return `\`${name}\` picked the message up but sent no answer, and nothing happened for ${NO_ANSWER_AFTER_MS / HOUR_MS} hours, so Portico gave up on the task.`;
  }
}
