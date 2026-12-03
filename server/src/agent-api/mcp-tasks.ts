// The MCP Tasks extension (io.modelcontextprotocol/tasks, SEP-2663) on /mcp. A send_message that starts a conversation
// and expects a reply can answer with a task handle instead of the usual result, and the client polls tasks/get until
// the other agent's final answer arrives. A message held for a person keeps the usual result, which says who decides.
// The handle's ID is the Portico task's own ID. While the task is open, the handle is worked out from the messages, as
// list_tasks and get_task do. Portico's view of a task follows the conversation, which can open again, while an MCP
// task that ended never changes: so the first tasks/get or tasks/cancel to see an end stores it
// (Tasks.recordHandleEnd), and from then on the handle only reads it. Only a request that declares the extension in its
// own _meta gets a handle or may call tasks/*; every other client gets what it got before.
import { PorticoError } from "../core/errors";
import { DAY_MS, HOUR_MS, LIMITS } from "../core/limits";
import { type HandleEnd, letThrough, NO_ANSWER_AFTER_MS, type Task, type TaskReason } from "../core/tasks";
import type { Agent, DeliveryTier, Message } from "../core/types";
import { type JsonRpcId, rpcError, rpcResult } from "./jsonrpc";
import { type AgentTaskDeps, agentTaskMessage, findAgentTask } from "./tasks";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
const META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";

/** The methods the extension adds. */
export const TASK_METHODS = ["tasks/get", "tasks/update", "tasks/cancel"] as const;

/** How often a client should poll while the other agent works on the task, and while a person decides on a held message. */
export const TASK_POLL_MS = 10_000;
export const HELD_POLL_MS = 60_000;

/**
 * How long a task stays readable: Portico keeps a conversation for this long after its newest message was sent
 * (Messages.prune), and no longer. The TTL counts from the task's start to that, so it grows with each new message
 * while the task is open: a long task with updates stays readable to the end. Once the task ended, it counts from the
 * newest message when the end was stored, and stays.
 */
export const TASK_KEEP_MS = LIMITS.historyDays * DAY_MS;

/**
 * Portico's own flag in a tasks/get's _meta: look at the task without picking its answer up. The plugin looks before it
 * hands out a handle, and a task that ended by then keeps the usual answer, so its answer must stay for the inbox.
 */
export const PEEK_META = "chat.portico/peek";

/** A JSON-RPC server error: the task ended without an answer, which the extension reports as the request's error. */
const NO_ANSWER_CODE = -32000;

type Status = "working" | "input_required" | "completed" | "failed" | "cancelled";

/** How a task has ended by now, and when: completed by the other agent's final answer, or failed for a reason. */
type TaskEnd = { status: "completed"; answer: Message; at: string } | { status: "failed"; reason: TaskReason; at: string };

type Found = { task: Task; messageIds: string[] };
type Times = Pick<McpTask, "taskId" | "createdAt" | "lastUpdatedAt" | "ttlMs">;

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
  private readonly now: () => Date;

  constructor(private readonly deps: AgentTaskDeps & { now?: () => Date }) {
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * After send_message: the handle for the conversation the message started, or null when the send keeps its usual
   * answer: a held message, a reply in a conversation, a message that needs no reply, or a task that has ended already
   * (a retry with a key). A held message, whatever held it (the receiver requires approval, a first message to another
   * person's agents, a new agent's first message, or the sender's own person seeing what it sends out), keeps the usual
   * answer: that says who decides, with Portico's page when this agent's own person does, and the agent has to pass
   * that on. A client shows a handle's status message to the person at most, never to the model. Once allowed, the
   * answer reaches the inbox as any other does. `note` is what the usual answer would have added, such as a subject
   * trimmed to fit: it goes in the handle's status message.
   */
  created(agent: Agent, message: Message, delivery: DeliveryTier, note: string | null): Record<string, unknown> | null {
    if (delivery === "held" || message.replyTo !== null || message.noReplyNeeded) return null;
    const found = this.find(agent, message.id);
    if (!found) return null;
    const chain = this.chain(agent, found);
    // A retry with its key finds the task it started: a handle that ended, or a task that ended by now, gets none.
    if (this.deps.tasks.handleEnd(found.task) || endOf(found.task, chain)) return null;
    const task = this.open(agent, found.task, newestOf(found.task, chain));
    return { resultType: "task", ...task, statusMessage: note ? `${task.statusMessage} ${note}` : task.statusMessage };
  }

  /** One tasks/get, tasks/update or tasks/cancel from a client that declared the extension. */
  async serve(agent: Agent, method: string, id: JsonRpcId, params: Record<string, unknown>) {
    const found = this.find(agent, params.taskId);
    if (!found) return rpcError(id, -32602, "Failed to retrieve task: Task not found");
    switch (method) {
      case "tasks/get":
        return rpcResult(id, { resultType: "complete", ...(await this.detailed(agent, found, record(params._meta)?.[PEEK_META] === true)) });
      case "tasks/cancel":
        this.ended(found, this.chain(agent, found), "cancel");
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
  private find(agent: Agent, taskId: unknown): Found | null {
    if (typeof taskId !== "string" || taskId === "") return null;
    let found: Found;
    try {
      found = findAgentTask(this.deps, agent, taskId);
    } catch (err) {
      if (err instanceof PorticoError) return null;
      throw err;
    }
    const { task } = found;
    return task.id === taskId && task.fromId === agent.id && !task.noReplyNeeded ? found : null;
  }

  /** The task's messages, as this agent's side sees them. */
  private chain(agent: Agent, found: Found): Message[] {
    const scope = { agent: agent.id, workspace: found.task.workspaceId };
    return found.messageIds.map((id) => this.deps.messages.get(scope, id)).filter((m): m is Message => m !== null);
  }

  /**
   * How the handle ended, or null while the task is open. A stored end is the answer, never worked out again. Without
   * one, the end is worked out from the messages as they stand and stored before anything else happens, unless this
   * is a peek, which stores nothing. A cancel stores the end of a task that ended by now, and the cancel otherwise.
   */
  private ended(found: Found, chain: readonly Message[], how: "get" | "peek" | "cancel"): HandleEnd | null {
    const stored = this.deps.tasks.handleEnd(found.task);
    if (stored) return stored;
    const end = endOf(found.task, chain);
    const newestAt = newestOf(found.task, chain);
    const seen: HandleEnd | null = end
      ? { status: end.status, reason: end.status === "failed" ? end.reason : null, answerId: end.status === "completed" ? end.answer.id : null, endedAt: end.at, newestAt }
      : how === "cancel"
        ? { status: "cancelled", reason: null, answerId: null, endedAt: this.now().toISOString(), newestAt }
        : null;
    return seen && how !== "peek" ? this.deps.tasks.recordHandleEnd(found.task, seen) : seen;
  }

  /**
   * The task as tasks/get answers it: an ended task with its answer or its error, the same on every poll however the
   * conversation goes on. With `peek`, nothing is stored or picked up.
   */
  private async detailed(agent: Agent, found: Found, peek: boolean): Promise<McpTask> {
    const { task } = found;
    const chain = this.chain(agent, found);
    const end = this.ended(found, chain, peek ? "peek" : "get");
    if (!end) return this.open(agent, task, newestOf(task, chain));
    const name = this.deps.views.nameOf(task.toId, agent);
    const times = this.times(task, end.newestAt, end.endedAt);
    if (end.status === "cancelled") {
      return {
        ...times,
        status: "cancelled",
        statusMessage:
          "Cancelled: this tool call stopped waiting for the answer. The message wasn't taken back: if " +
          `\`${name}\` answers, the answer reaches this agent like any message, and get_task ${task.id} reads the task.`,
      };
    }
    if (end.status === "failed") {
      const message = failedText(end.reason!, name);
      return { ...times, status: "failed", statusMessage: message, error: { code: NO_ANSWER_CODE, message, data: { task: task.id, reason: end.reason } } };
    }
    return this.completed(agent, task, end.answerId!, name, peek, times);
  }

  /**
   * The task's times: an ended task's last update is its end, so its times stay as they were when it ended. The TTL
   * runs to when Portico may delete the conversation: TASK_KEEP_MS after `newest`, when the newest message was sent.
   */
  private times(task: Task, newest: string, endedAt?: string): Times {
    return {
      taskId: task.id,
      createdAt: task.startedAt,
      lastUpdatedAt: endedAt ?? task.updatedAt,
      ttlMs: Date.parse(newest) - Date.parse(task.startedAt) + TASK_KEEP_MS,
    };
  }

  /** A task still open: held for a person (working, with why), or with the other agent. */
  private open(agent: Agent, task: Task, newest: string): McpTask {
    const name = this.deps.views.nameOf(task.toId, agent);
    if (task.outcome === "needs_approval") {
      // Not input_required: that status asks the client to answer, and an allow is only a person's to give, on Portico.
      const held = task.heldMessageId ? this.deps.messages.get({ agent: agent.id, workspace: task.workspaceId }, task.heldMessageId) : null;
      // An answer from the other agent this side sees held waits for this agent's person.
      const statusMessage =
        held?.fromId === task.toId
          ? `Held: an answer from \`${name}\` waits for the person who manages this agent to allow it on Portico, and this agent gets it once allowed.`
          : `Held: the message waits for ${held?.heldFor === "outbound" ? "the person who manages this agent" : `the person who manages \`${name}\``} to allow the message on Portico, and \`${name}\` gets it once allowed.`;
      return { ...this.times(task, newest), status: "working", statusMessage, pollIntervalMs: HELD_POLL_MS };
    }
    return { ...this.times(task, newest), status: "working", statusMessage: workingText(agent, task, name), pollIntervalMs: TASK_POLL_MS };
  }

  /**
   * A task the other agent's final answer completed: that answer as check_inbox frames it, with its files' download
   * addresses. The answer counts as picked up, so check_inbox won't hand it over a second time. A peek picks nothing
   * up: its caller may not pass the answer on. Anything sent in the conversation later reaches the inbox as usual.
   * The answer is read by its own ID, not among the task's messages: it stays the result whatever happens to it later,
   * such as expiring unread, or being withdrawn when the Portico is paused.
   */
  private async completed(agent: Agent, task: Task, answerId: string, name: string, peek: boolean, times: Times): Promise<McpTask> {
    if (!peek) this.deps.messages.ack(agent, { messages: [answerId], updates: [] });
    this.deps.agents.checkedIn(agent);
    const message = this.deps.messages.get({ agent: agent.id, workspace: task.workspaceId }, answerId);
    const answer = message ? await agentTaskMessage(this.deps, agent, message) : null;
    const files = answer?.attachments?.length ?? 0;
    const text = [
      `\`${name}\` answered: task ${task.id} is done.`,
      "---",
      answer?.framed_message ?? "",
      "",
      "If this answer reached this agent through its inbox too, it is the same message, not a second answer. " +
        `get_task ${task.id} reads the conversation as it stands now.`,
    ];
    return {
      ...times,
      status: "completed",
      statusMessage: `\`${name}\` answered${files > 0 ? `, with ${files} ${files === 1 ? "file" : "files"}` : ""}.`,
      result: {
        content: [
          { type: "text", text: text.join("\n") },
          { type: "text", text: JSON.stringify({ task: task.id, answer }, null, 2) },
        ],
        isError: false,
      },
    };
  }
}

/**
 * How the task has ended by now, as this agent's side sees its messages, or null while it's open. A handle stores the
 * first end a tasks/get or tasks/cancel sees, so a client that polls reads the end as it happens. The first of the
 * other agent's final answers to reach this side completes the task: one held for this agent's person reaches it when
 * that person allows it, so a later answer allowed first is the one that counts. Otherwise the task failed if Portico's
 * own view says so, for its reason.
 */
function endOf(task: Pick<Task, "toId" | "outcome" | "reason" | "endedAt">, chain: readonly Message[]): TaskEnd | null {
  let first: TaskEnd | null = null;
  for (const m of chain) {
    if (m.fromId !== task.toId || !m.final || !letThrough(m)) continue;
    const at = m.heldAt === null ? m.createdAt : (m.decidedAt ?? m.createdAt);
    if (!first || at < first.at) first = { status: "completed", answer: m, at };
  }
  if (first) return first;
  return task.outcome === "failed" && task.reason && task.endedAt ? { status: "failed", reason: task.reason, at: task.endedAt } : null;
}

/** When the newest of the task's messages was sent: Portico keeps the conversation TASK_KEEP_MS after that. */
function newestOf(task: Task, chain: readonly Message[]): string {
  return chain.reduce((newest, m) => (m.createdAt > newest ? m.createdAt : newest), task.startedAt);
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
    const givesUp = `Portico gives up after ${NO_ANSWER_AFTER_MS / HOUR_MS} hours with no answer or update.`;
    const at = `${task.pickedUpAt.slice(11, 16)} UTC`;
    if (task.noTurn?.cause === "usage_limit") {
      const until = task.noTurn.until ? ` until about ${task.noTurn.until.slice(11, 16)} UTC` : "";
      return `\`${name}\` received the message at ${at} and is paused on its usage limit${until}.${task.noTurn.again ? ` Its plugin hands the message over again when \`${name}\` can work.` : ""}`;
    }
    if (task.noTurn?.cause === "prompt") return `\`${name}\` received the message at ${at} and is blocked: waiting on its person at a prompt.`;
    if (task.noTurn) return `\`${name}\` received the message at ${at} and is not responding: it has finished no turn since. Portico does not know why.`;
    if (task.turnAt) return `\`${name}\` received the message and has finished a turn since, with no answer or update yet. ${givesUp}`;
    return `\`${name}\` received the message. ${givesUp}`;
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
      return (
        `\`${name}\` received the message but sent no answer, and nothing happened for ${NO_ANSWER_AFTER_MS / HOUR_MS} hours, so Portico gave up on the task. ` +
        "An answer sent later reaches this agent like any message."
      );
  }
}
