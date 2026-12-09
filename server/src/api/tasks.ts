import { Hono } from "hono";
import type { Core } from "../core/core";
import { PorticoError } from "../core/errors";
import { type Task, TASK_OUTCOMES, type TaskOutcome } from "../core/tasks";
import type { Person } from "../core/types";
import { type PersonEnv, currentPerson } from "./context";
import { type ConsentCard, consentCards } from "./consents";
import { questionCards } from "./questions";
import {
  type ActivityView,
  type AgentView,
  agentsInOrder,
  type HeldCard,
  personViews,
  type QuestionCard,
  type TaskView,
} from "./views";

/**
 * The agents whose tasks and activity the person sees: the person's own, whatever the person's role. A conversation is
 * read by the people whose agents are in it, and by nobody else.
 */
export function visibleAgents(core: Core, me: Person): string[] {
  return core.agents.ownedBy(me.id).map((a) => a.id);
}

function sees(visible: string[] | null, task: Task): boolean {
  return visible === null || visible.includes(task.fromId) || visible.includes(task.toId);
}

/** An ISO time from a query string, or null when it's missing or not a time. */
function timeParam(value: string | undefined): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/** The session folders on Portico, sorted: the Project filter's choices. */
function projects(core: Core, visible: string[] | null): string[] {
  const folders = core.agents
    .all()
    .filter((a) => a.type === "session" && a.folder && (visible === null || visible.includes(a.id)))
    .map((a) => a.folder!);
  return [...new Set(folders)].sort((a, b) => a.localeCompare(b));
}

/** What GET /api/today answers. */
export interface TodayData {
  since: string;
  counts: { decide: number; inProgress: number; done: number; failed: number };
  /** `questions` is "Input needed": what the person's own agents asked the person. */
  decisions: {
    held: HeldCard[];
    consents: ConsentCard[];
    waiting: AgentView[];
    questions: QuestionCard[];
  };
  inProgress: TaskView[];
  done: TaskView[];
  failed: TaskView[];
}

/** The start of the server's day: Today's default when the page doesn't send its own. */
export function serverMidnight(now: Date): string {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  return midnight.toISOString();
}

/** Today: what needs the person's decision, what's in progress, and what ended since `since`. */
export function todayData(core: Core, me: Person, since: string): TodayData {
  const views = personViews(core, me);
  const tasks = core.tasks.all({ person: me.id }, { visible: visibleAgents(core, me) });
  const held = core.approvals.heldFor(me.id).map(views.held);
  const consents = consentCards(core, me);
  const questions = questionCards(core, me);
  const waiting = agentsInOrder(core.agents, me)
    .filter((a) => a.ownerId === me.id && core.agents.entry(a).state === "blocked")
    .map(views.agent);
  // A task held for the reader's own decision is a card above; one that waits on someone else is listed, saying on whom.
  const inProgress = tasks.filter(
    (t) =>
      t.outcome === "in_progress" ||
      (t.outcome === "needs_approval" && !held.some((card) => card.id === t.heldMessageId)),
  );
  const ended = (outcome: TaskOutcome) =>
    tasks.filter((t) => t.outcome === outcome && t.endedAt !== null && t.endedAt >= since);
  const done = ended("done");
  const failed = ended("failed");
  return {
    since,
    counts: {
      decide: held.length + consents.length + waiting.length + questions.length,
      inProgress: inProgress.length,
      done: done.length,
      failed: failed.length,
    },
    decisions: { held, consents, waiting, questions },
    inProgress: inProgress.slice(0, 20).map(views.task),
    done: done.slice(0, 20).map(views.task),
    failed: failed.slice(0, 20).map(views.task),
  };
}

/** What GET /api/tasks answers. */
export interface TaskListData {
  tasks: TaskView[];
  counts: Record<TaskOutcome, number>;
  more: boolean;
  projects: string[];
}

export interface TaskQuery {
  agent?: string | null;
  project?: string | null;
  outcome?: string | null;
  before?: string | null;
  limit?: number;
  /** Only conversations that run through this workspace. */
  workspace?: string | null;
}

/** A page of tasks for the person, filtered by agent, project and outcome, with every outcome's count. */
export function taskListData(core: Core, me: Person, query: TaskQuery): TaskListData {
  const views = personViews(core, me);
  const visible = visibleAgents(core, me);
  if (query.outcome && !TASK_OUTCOMES.includes(query.outcome as TaskOutcome)) {
    throw new PorticoError("bad_request", `outcome must be one of: ${TASK_OUTCOMES.join(", ")}.`);
  }
  const anyOf = query.project
    ? core.agents
        .all()
        .filter((a) => a.type === "session" && a.folder === query.project)
        .map((a) => a.id)
    : undefined;
  const page = core.tasks.list(
    { person: me.id },
    {
      visible,
      agentId: query.agent || undefined,
      anyOf,
      workspaceId: query.workspace || undefined,
      outcome: (query.outcome as TaskOutcome | null) || undefined,
      before: timeParam(query.before ?? undefined) ?? undefined,
      limit: query.limit !== undefined && Number.isFinite(query.limit) ? query.limit : 50,
    },
  );
  return {
    tasks: page.tasks.map(views.task),
    counts: page.counts,
    more: page.more,
    projects: projects(core, visible),
  };
}

/**
 * The control plane's reads: /api/today (what needs a decision, what's in progress, what got done), /api/tasks (every
 * task, filtered), /api/tasks/:id (one task's steps and messages) and /api/activity (joins, sessions, decisions and
 * settings changes). Tasks are conversations between agents, worked out from the stored messages.
 */
export function taskRoutes(core: Core): Hono<PersonEnv> {
  const route = new Hono<PersonEnv>();

  route.get("/today", (c) => {
    const me = currentPerson(c);
    // The page sends the start of its own day; without it, the server's.
    return c.json(
      todayData(core, me, timeParam(c.req.query("since")) ?? serverMidnight(core.now())),
    );
  });

  route.get("/tasks", (c) => {
    const me = currentPerson(c);
    const limit = Number(c.req.query("limit") ?? 50);
    return c.json(
      taskListData(core, me, {
        agent: c.req.query("agent"),
        project: c.req.query("project"),
        workspace: c.req.query("workspace"),
        outcome: c.req.query("outcome"),
        before: c.req.query("before"),
        limit,
      }),
    );
  });

  route.get("/tasks/:id", (c) => {
    const me = currentPerson(c);
    const views = personViews(core, me);
    const found = core.tasks.get({ person: me.id }, c.req.param("id"), visibleAgents(core, me));
    if (!found || !sees(visibleAgents(core, me), found.task))
      throw new PorticoError("not_found", "No such task.");
    const within = { person: me.id, workspace: found.task.workspaceId };
    // A task or a reply still held on its way out is the sender's side's alone.
    if (found.task.outboundHeld && !visibleAgents(core, me).includes(found.task.fromId))
      throw new PorticoError("not_found", "No such task.");
    const messages = found.messageIds
      .map((id) => core.messages.get(within, id))
      .filter((m) => m !== null)
      .filter((m) => !views.notYetSent(m));
    return c.json({ task: views.task(found.task), messages: messages.map(views.message) });
  });

  // A file on a message the person can see: sends the browser on to a short-lived download.
  route.get("/files/:id", async (c) => {
    const me = currentPerson(c);
    const file = core.files.forPerson(me, c.req.param("id"));
    if (!file) throw new PorticoError("not_found", "No such file.");
    const link = await core.files.link(file);
    return c.redirect(link.url, 302);
  });

  route.get("/activity", (c) => {
    const me = currentPerson(c);
    const views = personViews(core, me);
    const visible = visibleAgents(core, me);
    const agent = c.req.query("agent") || undefined;
    const agentIds = agent ? [agent] : visible;
    if (agent && visible !== null && !visible.includes(agent)) return c.json({ entries: [] });
    const before = timeParam(c.req.query("before")) ?? undefined;
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 100) || 100, 1), 300);
    const record = core.activity
      .list({
        forPerson: me.id,
        agentIds: agentIds ?? undefined,
        withUnattached: !agent && visible === null,
        ownUnattached: !agent,
        before,
        limit,
      })
      .map(views.activity);
    const sessions: ActivityView[] = core.agents
      .recentRuns(agentIds, { before, limit })
      .flatMap((run) => {
        const view = views.run(run);
        const started: ActivityView = {
          id: `${run.id}-started`,
          at: run.startedAt,
          kind: "session_started",
          agent: view.agent,
          other: null,
          person: null,
          detail: { client: run.client },
        };
        if (run.endedAt === null || (before && run.endedAt >= before)) return [started];
        return [
          { ...started, id: `${run.id}-ended`, at: run.endedAt, kind: "session_ended" as const },
          started,
        ];
      });
    const entries = [...record, ...sessions]
      .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))
      .slice(0, limit);
    return c.json({ entries });
  });

  return route;
}
