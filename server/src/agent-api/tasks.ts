// Tasks as agents see them, for list_tasks and get_task over MCP and REST: the four outcomes the pages show, and the
// messages, with other agents' text framed as untrusted. An agent sees only the tasks it's in, and nothing a person
// hasn't let through to it yet: a held message stays the person's to decide on, as check_inbox keeps it.
import type { Agents } from "../core/agents";
import type { Files } from "../core/files";
import { PorticoError } from "../core/errors";
import type { Messages } from "../core/messages";
import {
  letThrough,
  neverSent,
  TASK_OUTCOMES,
  type Task,
  type TaskOutcome,
  type TaskReason,
  type Tasks,
} from "../core/tasks";
import type { Agent, Message } from "../core/types";
import type { AgentViews, FileOutView, MessageOutView } from "./views";

/** What list_tasks filters by: open (needs approval or in progress, the default), all, or one outcome. */
export const TASK_FILTERS = ["open", "all", ...TASK_OUTCOMES] as const;
type TaskFilterName = (typeof TASK_FILTERS)[number];

const OPEN: readonly TaskOutcome[] = ["needs_approval", "in_progress"];

/** The most tasks one list_tasks answer holds. */
const AGENT_TASKS_MAX = 100;

export interface AgentTaskView {
  id: string;
  subject: string;
  /** sent: this agent asked. received: this agent was asked. */
  direction: "sent" | "received";
  /** The other agent, by the name to address it. */
  with: string;
  outcome: TaskOutcome;
  /** For failed: not_allowed, expired or no_answer. */
  reason: TaskReason | null;
  started_at: string;
  updated_at: string;
  ended_at: string | null;
  /** When the agent asked picked the first message up. */
  picked_up_at: string | null;
  /** The latest answer. done is false when the agent asked said more is coming. */
  answer: {
    message_id: string;
    subject: string;
    summary: string | null;
    done: boolean;
    at: string;
  } | null;
  /** The first message said no reply is needed: the task is done once that message is picked up. */
  no_reply_needed: boolean;
  messages: number;
  /** For needs_approval: whose decision the task waits on, in one sentence, with the page when it is this agent's own person. */
  waiting_on?: string;
}

/**
 * A message in get_task: the agent's own text as written, the other agent's framed like a delivery. A message to this
 * agent that a person hasn't let through comes withheld, with no subject, text or files. Each file comes with a
 * download address that needs no token and works for a few minutes; reading the task again gives fresh ones.
 */
type AgentTaskFileView = FileOutView & {
  download_url?: string;
  download_expires_at?: string;
  unavailable?: string;
};

export type AgentTaskMessageView = Omit<
  MessageOutView,
  "text" | "subject" | "thread_id" | "expires_at" | "attachments"
> & {
  attachments?: AgentTaskFileView[];
  subject?: string;
  done: boolean;
  text?: string;
  framed_message?: string;
  withheld?: true;
};

export interface AgentTaskDeps {
  agents: Agents;
  messages: Messages;
  tasks: Tasks;
  files: Files;
  views: AgentViews;
}

/**
 * Whom a held task waits on, as its agent is told: one sentence, the same in list_tasks, get_task and a task handle's
 * status. `own` when this agent's own person decides: the sentence then ends with the one page where that person
 * allows the message or turns it down. Null for a task with nothing held.
 */
export function heldWait(
  deps: Pick<AgentTaskDeps, "agents" | "messages" | "views">,
  agent: Agent,
  t: Task,
): { own: boolean; text: string } | null {
  if (t.outcome !== "needs_approval" || !t.heldMessageId || !t.heldDecider) return null;
  const held = deps.messages.get({ agent: agent.id, workspace: t.workspaceId }, t.heldMessageId);
  const own = deps.agents.get(t.heldDecider)?.ownerId === agent.ownerId;
  const name = `\`${deps.views.nameOf(t.fromId === agent.id ? t.toId : t.fromId, agent)}\``;
  const who = own ? "the person who manages this agent" : `the person who manages ${name}`;
  const page = own ? deps.messages.heldPage(t.heldMessageId) : null;
  // An answer from the other agent this side sees held waits for this agent's person.
  const text =
    held && held.fromId !== agent.id
      ? `Held: an answer from ${name} waits for ${who} to allow it on Portico, and this agent gets it once allowed.`
      : `Held: the message waits for ${who} to allow the message on Portico, and ${name} gets it once allowed.`;
  return { own, text: page ? `${text} That person decides on this one page: ${page}` : text };
}

/**
 * The task a question is asked about, or null for a question about no task. A task that waits for this agent's own
 * person to allow a held message takes no question: the message's page is the one place to allow it, and an answer to
 * a question would allow nothing.
 */
export function taskToAskAbout(
  deps: Pick<AgentTaskDeps, "agents" | "messages" | "tasks" | "views">,
  agent: Agent,
  id: unknown,
): string | null {
  if (id === undefined || id === null || id === "") return null;
  const { task } = findAgentTask(deps, agent, id);
  const wait = heldWait(deps, agent, task);
  if (wait?.own)
    throw new PorticoError(
      "wrong_status",
      `Nothing was asked. ${wait.text} Show the person that page: an answer to a question allows nothing.`,
    );
  return task.id;
}

function agentTaskView(
  deps: Pick<AgentTaskDeps, "agents" | "messages" | "views">,
  agent: Agent,
  t: Task,
): AgentTaskView {
  const { views } = deps;
  const sent = t.fromId === agent.id;
  const wait = heldWait(deps, agent, t);
  return {
    id: t.id,
    subject: t.subject,
    direction: sent ? "sent" : "received",
    with: views.nameOf(sent ? t.toId : t.fromId, agent),
    outcome: t.outcome,
    reason: t.reason,
    started_at: t.startedAt,
    updated_at: t.updatedAt,
    ended_at: t.endedAt,
    picked_up_at: t.pickedUpAt,
    answer: t.answer
      ? {
          message_id: t.answer.id,
          subject: t.answer.subject,
          summary: t.answer.summary,
          done: t.answer.final,
          at: t.answer.createdAt,
        }
      : null,
    no_reply_needed: t.noReplyNeeded,
    messages: t.messageCount,
    ...(wait ? { waiting_on: wait.text } : {}),
  };
}

/** Whether the agent may see the task at all: it asked, or a person let the first message through to it. */
function visibleTo(agent: Agent, t: Task): boolean {
  if (t.fromId === agent.id) return true;
  if (t.outboundHeld) return false;
  return t.toId === agent.id && (t.heldAt === null || t.steps.some((s) => s.kind === "allowed"));
}

function checkTime(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(at))
    throw new PorticoError("bad_request", `${name} must be a time, such as 2026-10-28T09:00:00Z.`);
  return new Date(at).toISOString();
}

/** The agent's own tasks, newest started first: open ones unless `outcome` says otherwise. */
export function listAgentTasks(
  deps: AgentTaskDeps,
  agent: Agent,
  args: { outcome?: unknown; with?: unknown; since?: unknown; before?: unknown; limit?: unknown },
): { tasks: AgentTaskView[]; more: boolean } {
  const filter =
    args.outcome === undefined || args.outcome === null || args.outcome === ""
      ? "open"
      : args.outcome;
  if (typeof filter !== "string" || !TASK_FILTERS.includes(filter as TaskFilterName)) {
    throw new PorticoError("bad_request", `outcome must be one of: ${TASK_FILTERS.join(", ")}.`);
  }
  const other =
    args.with === undefined || args.with === null || args.with === ""
      ? undefined
      : deps.agents.resolve(args.with, agent.id);
  const limit =
    args.limit === undefined || args.limit === null || args.limit === "" ? 50 : Number(args.limit);
  if (!Number.isInteger(limit) || limit < 1)
    throw new PorticoError("bad_request", "limit must be a whole number from 1.");
  const outcomes = filter === "all" ? null : filter === "open" ? OPEN : [filter as TaskOutcome];
  const since = checkTime(args.since, "since");
  const before = checkTime(args.before, "before");
  const tasks = deps.tasks
    .all(
      { agent: agent.id },
      { visible: null, agentId: agent.id, anyOf: other ? [other.id] : undefined },
    )
    .filter(
      (t) =>
        visibleTo(agent, t) &&
        (!outcomes || outcomes.includes(t.outcome)) &&
        (!since || t.updatedAt >= since) &&
        (!before || t.startedAt < before),
    );
  const shown = tasks.slice(0, Math.min(limit, AGENT_TASKS_MAX));
  deps.agents.checkedIn(agent);
  return {
    tasks: shown.map((t) => agentTaskView(deps, agent, t)),
    more: tasks.length > shown.length,
  };
}

/** One of the agent's own tasks, found by its ID or any of its messages' IDs. Not found for a task the agent isn't in or may not see yet. */
export function findAgentTask(
  deps: Pick<AgentTaskDeps, "messages" | "tasks">,
  agent: Agent,
  id: unknown,
): { task: Task; messageIds: string[] } {
  if (typeof id !== "string" || id.trim() === "")
    throw new PorticoError("bad_request", "task must be a task or message ID.");
  // Looked for only in the workspaces this agent is or was in.
  const scope = { agent: agent.id };
  // A message that never left the other side names no task for this agent.
  const asked = deps.messages.get(scope, id.trim());
  const root =
    asked && asked.fromId !== agent.id && neverSent(asked)
      ? null
      : deps.tasks.rootOf(scope, id.trim());
  const found = root ? deps.tasks.get(scope, root, [agent.id]) : null;
  if (!found || !visibleTo(agent, found.task))
    throw new PorticoError("not_found", "No such task among this agent's tasks.");
  return found;
}

/**
 * One of the agent's tasks, found by its ID or any of its messages' IDs, with every message. `shortFrames` frames the
 * other agent's messages in the short frame, for a client that asked for it.
 */
export async function getAgentTask(
  deps: AgentTaskDeps,
  agent: Agent,
  id: unknown,
  shortFrames = false,
): Promise<{ task: AgentTaskView; messages: AgentTaskMessageView[] }> {
  const found = findAgentTask(deps, agent, id);
  deps.agents.checkedIn(agent);
  const messages: AgentTaskMessageView[] = [];
  for (const messageId of found.messageIds) {
    const m = deps.messages.get({ agent: agent.id, workspace: found.task.workspaceId }, messageId);
    // A message that never left its sender's side isn't there at all for the other agent.
    if (!m || (m.fromId !== agent.id && neverSent(m))) continue;
    messages.push(await agentTaskMessage(deps, agent, m, shortFrames));
  }
  return { task: agentTaskView(deps, agent, found.task), messages };
}

/**
 * One message of a task as get_task shows it to the agent: its own text as written, the other agent's framed like a
 * delivery, or withheld while a person hasn't let it through. Each file comes with a fresh download address.
 */
export async function agentTaskMessage(
  deps: AgentTaskDeps,
  agent: Agent,
  m: Message,
  shortFrames = false,
): Promise<AgentTaskMessageView> {
  const {
    text,
    subject,
    thread_id: _thread,
    expires_at: _expires,
    attachments: _files,
    ...rest
  } = deps.views.message(m, agent);
  if (m.fromId !== agent.id && !letThrough(m)) return { ...rest, done: m.final, withheld: true };
  // Each file with a fresh download address; a file Portico won't hand out says why instead.
  const files = await Promise.all(
    deps.files.of(m).map(async (file): Promise<AgentTaskFileView> => {
      try {
        const link = await deps.files.link(file);
        return {
          ...deps.views.file(file),
          download_url: link.url,
          download_expires_at: link.expiresAt,
        };
      } catch (err) {
        if (!(err instanceof PorticoError)) throw err;
        return { ...deps.views.file(file), unavailable: err.message };
      }
    }),
  );
  const attachments = files.length > 0 ? { attachments: files } : {};
  if (m.fromId === agent.id) return { ...rest, subject, done: m.final, text, ...attachments };
  return {
    ...rest,
    subject,
    done: m.final,
    framed_message: deps.views.delivery(m, agent, shortFrames).framed_message,
    ...attachments,
  };
}
