// The MCP Tasks extension (io.modelcontextprotocol/tasks, SEP-2663) on /mcp. A send_message that starts a conversation
// and expects a reply can answer with a task handle instead of the usual result, and the client polls tasks/get until
// the other agent's final answer arrives. The handle's ID is the Portico task's own ID, so there is nothing new to
// store: every answer is worked out from the messages, as list_tasks and get_task do. One difference: Portico's view of
// a task follows the conversation, which can open again, while an MCP task that ended never changes, so a handle reads
// the first end the task reached (firstEnd). Only a request that declares the extension in its own _meta gets a handle
// or may call tasks/*; every other client gets what it got before.
import { PorticoError } from "../core/errors";
import { DAY_MS, HOUR_MS, LIMITS } from "../core/limits";
import { letThrough, NO_ANSWER_AFTER_MS, type Task, type TaskReason } from "../core/tasks";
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
 * How long a task stays readable: Portico keeps a conversation for this long after its newest message was sent
 * (Messages.prune), and no longer. The TTL counts from the task's start to that, so it grows with each new message
 * while the task is open: a long task with updates stays readable to the end. Once the task ended, it counts from the
 * newest message the end rests on, and stays.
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

/**
 * How a handle's task ended, and when: completed by the other agent's final answer, or failed for a reason. `newest`
 * is when the newest message the end rests on was sent: the conversation is kept at least TASK_KEEP_MS after it.
 */
export type TaskEnd = ({ status: "completed"; answer: Message } | { status: "failed"; reason: TaskReason }) & { at: string; newest: string };

type Found = { task: Task; messageIds: string[] };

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
    if (!found || this.cancelledAt(agent, found.task)) return null;
    const chain = this.chain(agent, found);
    if (firstEnd(found.task, chain, this.now())) return null;
    const task = this.open(agent, found.task, newestOf(found.task, chain));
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
        this.cancel(agent, found);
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

  private key(agent: Agent, task: Task): string {
    return `${agent.id} ${task.id}`;
  }

  private cancelledAt(agent: Agent, task: Task): string | null {
    return this.cancelled.get(this.key(agent, task)) ?? null;
  }

  /** Cancels the handle while the task is open. One that ended stays as it ended: a task's last status never changes. */
  private cancel(agent: Agent, found: Found): void {
    if (this.cancelledAt(agent, found.task) || this.ended(agent, found)) return;
    if (this.cancelled.size >= CANCELLED_MAX) this.cancelled.delete(this.cancelled.keys().next().value!);
    this.cancelled.set(this.key(agent, found.task), this.now().toISOString());
  }

  /** The task's messages, as this agent's side sees them. */
  private chain(agent: Agent, found: Found): Message[] {
    const scope = { agent: agent.id, workspace: found.task.workspaceId };
    return found.messageIds.map((id) => this.deps.messages.get(scope, id)).filter((m): m is Message => m !== null);
  }

  /** The first end the task reached, as this agent's side sees its messages, or null while it's open. */
  private ended(agent: Agent, found: Found): TaskEnd | null {
    return firstEnd(found.task, this.chain(agent, found), this.now());
  }

  /**
   * The task as tasks/get answers it: an ended task with its answer or its error, the same on every poll however the
   * conversation goes on. With `peek`, nothing is picked up.
   */
  private async detailed(agent: Agent, found: Found, peek: boolean): Promise<McpTask> {
    const { task } = found;
    const name = this.deps.views.nameOf(task.toId, agent);
    const chain = this.chain(agent, found);
    const cancelledAt = this.cancelledAt(agent, task);
    if (cancelledAt) {
      return {
        ...this.times(task, newestOf(task, chain)),
        lastUpdatedAt: cancelledAt,
        status: "cancelled",
        statusMessage:
          "Cancelled: this tool call stopped waiting for the answer. The message wasn't taken back: if " +
          `\`${name}\` answers, the answer reaches this agent like any message, and get_task ${task.id} reads the task.`,
      };
    }
    const end = firstEnd(task, chain, this.now());
    if (end?.status === "completed") return this.completed(agent, task, end, name, peek);
    if (end?.status === "failed") {
      const message = failedText(end.reason, name);
      return { ...this.times(task, end.newest, end.at), status: "failed", statusMessage: message, error: { code: NO_ANSWER_CODE, message, data: { task: task.id, reason: end.reason } } };
    }
    return this.open(agent, task, newestOf(task, chain));
  }

  /**
   * The task's times: an ended task's last update is its end, so its times stay as they were when it ended. The TTL
   * runs to when Portico may delete the conversation: TASK_KEEP_MS after `newest`, when the newest message was sent.
   */
  private times(task: Task, newest: string, endedAt?: string): Pick<McpTask, "taskId" | "createdAt" | "lastUpdatedAt" | "ttlMs"> {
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
   */
  private async completed(agent: Agent, task: Task, end: Extract<TaskEnd, { status: "completed" }>, name: string, peek: boolean): Promise<McpTask> {
    if (!peek) this.deps.messages.ack(agent, { messages: [end.answer.id], updates: [] });
    const answer = (await getAgentTask(this.deps, agent, task.id)).messages.find((m) => m.id === end.answer.id) ?? null;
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
      ...this.times(task, end.newest, end.at),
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
 * The first end a task reached, or null while it's open. Portico's own view of a task (taskOf) follows the
 * conversation, which can open again: an update after the final answer, or a late answer to a task Portico gave up on.
 * An MCP task that ended never changes, so a handle reads the first end instead, decided as taskOf decides an end but
 * in the order things reached this agent's side:
 *
 * - the first of the other agent's final answers to reach this side completes the task. An answer held for this
 *   agent's person reaches it when that person allows it, so a later answer allowed first is the one that counts;
 * - the first message turned down, expired or withdrawn fails it;
 * - once the message was picked up, 72 hours with no answer, update or question fail it. While an answer waits for
 *   this agent's person, Portico doesn't give up (its own view says a decision is needed); an answer turned down or
 *   expired leaves the clock where it was, so the task fails when the wait ends if the 72 hours have passed by then.
 *
 * Only what doesn't change once set is used: when each message was sent and held, a person's decision and when, and
 * whether an answer was final. Something that reached this side counts however its status moves later (an update that
 * expired unread, say), and anything not there yet can only reach this side later than now. So once ended, the end
 * never moves; nothing is stored, and a restart reads the same end.
 */
export function firstEnd(task: Pick<Task, "id" | "toId" | "steps">, chain: readonly Message[], now: Date): TaskEnd | null {
  const root = chain.find((m) => m.id === task.id) ?? chain[0];
  if (!root) return null;
  const moves: Move[] = [];
  if (root.deliveredAt) moves.push({ at: root.deliveredAt, kind: "pickup" });
  for (const m of chain) {
    if (m.fromId !== task.toId || m.id === root.id) continue;
    // Held for this agent's person: this side sees it waiting from then. Held on its way out, it isn't on this side at all.
    const waited = m.heldAt !== null && m.heldFor !== "outbound";
    if (waited) moves.push({ at: m.heldAt!, kind: "held", message: m });
    if (letThrough(m)) moves.push({ at: m.heldAt === null ? m.createdAt : (m.decidedAt ?? m.createdAt), kind: "reached", message: m, waited });
    else if (waited && m.status !== "held") {
      // Turned down, or ended still held: it never reached this side.
      const at = m.status === "declined" ? m.decidedAt : m.status === "withdrawn" ? m.withdrawnAt : m.expiresAt;
      moves.push({ at: at ?? m.createdAt, kind: "dropped", message: m });
    }
  }
  for (const step of task.steps) if (step.kind === "input_asked") moves.push({ at: step.at, kind: "asked" });
  if (root.status === "declined") moves.push({ at: root.decidedAt ?? root.createdAt, kind: "ended", reason: "not_allowed" });
  if (root.status === "expired") moves.push({ at: root.expiresAt, kind: "ended", reason: "expired" });
  if (root.status === "withdrawn") moves.push({ at: root.withdrawnAt ?? root.createdAt, kind: "ended", reason: "withdrawn" });
  // At the same moment: a wait starts before anything else, and an answer counts before a wait ends or the task fails.
  moves.sort((a, b) => a.at.localeCompare(b.at) || MOVE_ORDER[a.kind] - MOVE_ORDER[b.kind]);

  let clock: number | null = null; // the no-answer clock, from pickup
  let latest: number | null = null; // the latest answer or question before pickup
  let waiting = 0; // answers waiting for this agent's person
  let waitEnded = Number.NEGATIVE_INFINITY;
  // The newest message gone through: the end rests on it, and what comes later never moves it.
  let newest = root.createdAt;
  const giveUp = () => (clock === null || waiting > 0 ? null : Math.max(clock + NO_ANSWER_AFTER_MS, waitEnded));
  const gaveUp = (at: number): TaskEnd => ({ status: "failed", reason: "no_answer", at: new Date(at).toISOString(), newest });
  for (const move of moves) {
    const at = Date.parse(move.at);
    const due = giveUp();
    if (due !== null && at >= due) return gaveUp(due);
    if ("message" in move && move.message.createdAt > newest) newest = move.message.createdAt;
    if (move.kind === "ended") return { status: "failed", reason: move.reason, at: move.at, newest };
    if (move.kind === "pickup") {
      clock = Math.max(at, latest ?? at);
      continue;
    }
    if (move.kind === "held") {
      waiting++;
      continue;
    }
    if (move.kind === "dropped" || (move.kind === "reached" && move.waited)) {
      waiting--;
      if (waiting === 0) waitEnded = at;
    }
    if (move.kind === "dropped") continue;
    if (move.kind === "reached" && move.message.final) return { status: "completed", at: move.at, answer: move.message, newest };
    // An update or a question: the clock starts again.
    latest = Math.max(latest ?? at, at);
    if (clock !== null) clock = Math.max(clock, at);
  }
  const due = giveUp();
  return due !== null && due <= now.getTime() ? gaveUp(due) : null;
}

type Move =
  | { at: string; kind: "pickup" | "asked" }
  | { at: string; kind: "held" | "dropped"; message: Message }
  | { at: string; kind: "reached"; message: Message; waited: boolean }
  | { at: string; kind: "ended"; reason: TaskReason };

const MOVE_ORDER: Record<Move["kind"], number> = { held: 0, pickup: 1, reached: 2, asked: 3, dropped: 4, ended: 5 };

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
      return (
        `\`${name}\` picked the message up but sent no answer, and nothing happened for ${NO_ANSWER_AFTER_MS / HOUR_MS} hours, so Portico gave up on the task. ` +
        "An answer sent later reaches this agent like any message."
      );
  }
}
