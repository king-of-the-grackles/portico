import { describe, expect, test } from "bun:test";
import type { AgentPageData } from "../src/api/agents";
import type { WorkspaceView } from "../src/api/workspaces";
import type { TaskListData, TodayData } from "../src/api/tasks";
import type { ConsentCard } from "../src/api/consents";
import type {
  ActivityView,
  AgentView,
  HeldCard,
  MessageView,
  PersonView,
  TaskView,
} from "../src/api/views";
import {
  agentState,
  clock,
  dayHeading,
  duration,
  esc,
  expiresIn,
  longDate,
  porticoHeading,
  renderAddSheet,
} from "../src/web/client/render/common";
import { homeState, renderHome } from "../src/web/client/render/home";
import { eventText } from "../src/web/client/render/activity";
import { renderTaskRow, taskLine } from "../src/web/client/render/tasks";
import type { AddState, HomeState } from "../src/web/client/render/types";
import {
  addAppAgent,
  addComputer,
  addMember,
  addOwner,
  addSession,
  copyProblems,
  makePortico,
  signIn,
  together,
  visibleCopy,
} from "./helpers";

// ---- fixtures shaped like the person API's views ----

/** Local times, so clock labels read the same in any time zone. Tuesday, October 27, 2026 at noon. */
const NOW = new Date(2026, 9, 27, 12, 0).getTime();
const at = (h: number, m: number, daysAgo = 0) =>
  new Date(2026, 9, 27 - daysAgo, h, m).toISOString();

const CHRIS = { id: "p-chris", name: "Chris" };
const MAYA = { id: "p-maya", name: "Maya Okafor" };
const ME: PersonView = { ...CHRIS, role: "owner", status: "active", isMe: true, agentCount: 3 };

function agent(o: Partial<AgentView> & { id: string; name: string }): AgentView {
  return {
    address: o.name,
    display: o.name,
    label: o.name,
    liveRuns: 0,
    signingKey: null,
    wake: null,
    kind: "muse",
    type: "app",
    description: "",
    owner: CHRIS,
    mine: true,
    computer: null,
    folder: null,
    joinFromFolder: null,
    status: null,
    state: null,
    reported: [],
    stateRecheckAt: null,
    doing: null,
    site: null,
    app: null,
    repo: null,
    branch: null,
    lastSeen: at(11, 56),
    checkInMinutes: null,
    approvalRequired: false,
    outboundHold: false,
    revokedAt: null,
    createdAt: at(9, 0, 5),
    ...o,
  };
}

const grok = agent({
  id: "a-grok",
  name: "chris-grokbot",
  label: "Grok Bot",
  runsIn: "Grok Bot",
  kind: "grok-bot",
  type: "connector",
});
const codex = agent({ id: "a-codex", name: "codex", label: "Codex", kind: "codex" });
const claude = agent({
  id: "a-claude",
  name: "portico-claude",
  label: "Claude Code (portico)",
  runsIn: "Claude Code on macbook",
  kind: "claude-code",
  type: "session",
  computer: { id: "c1", name: "macbook" },
  folder: "portico",
  repo: "portico",
  branch: "main",
  joinFromFolder: true,
  status: "busy",
  state: "working",
  doing: "Running the tests",
  liveRuns: 2,
});
const asking = agent({
  id: "a-ask",
  name: "portico-codex",
  label: "Codex (portico)",
  kind: "codex",
  type: "session",
  computer: { id: "c1", name: "macbook" },
  folder: "portico",
  status: "waiting",
  state: "blocked",
  doing: "Which migration path",
});
const gone = agent({
  id: "a-gone",
  name: "api-claude",
  label: "Claude Code (api)",
  kind: "claude-code",
  type: "session",
  status: "offline",
  state: "not_running",
  lastSeen: at(18, 4, 1),
});
const mayaDot = agent({
  id: "a-dot",
  name: "maya-dot",
  label: "Dots",
  kind: "dots",
  owner: MAYA,
  mine: false,
});
const AGENTS = [claude, asking, grok, codex, gone, mayaDot];

const ref = (a: AgentView) => ({
  id: a.id,
  display: a.display,
  label: a.label,
  runsIn: a.runsIn,
  kind: a.kind,
});

function message(
  o: Partial<MessageView> & { id: string; from: AgentView; to: AgentView },
): MessageView {
  return {
    files: [],
    threadId: "t1",
    subject: "A subject",
    text: "The text",
    replyTo: null,
    status: "delivered",
    createdAt: at(11, 0),
    expiresAt: at(11, 0, -1),
    deliveredAt: at(11, 1),
    decision: null,
    decidedAt: null,
    decidedBy: null,
    noReplyNeeded: false,
    ...o,
    from: ref(o.from),
    to: ref(o.to),
  };
}

/** A person as a Portico lists one: adding agents alone, and not yet allowed as a sender. */
const inPortico = (p: { id: string; name: string }) => ({
  ...p,
  agents: "self" as const,
  allowed: false,
});

const HELD: HeldCard = {
  ...message({
    id: "m-held",
    from: grok,
    to: claude,
    subject: "Deploy the People export to staging",
    status: "held",
    deliveredAt: null,
    createdAt: at(11, 58),
    expiresAt: at(18, 0),
  }),
  facts: {
    managedBy: CHRIS,
    heldFor: "approval",
    newSender: false,
    replyToRecipient: false,
    earlier: [],
  },
};
const ASKED: ConsentCard = {
  id: "s1",
  kind: "share",
  title: "Share a Portico",
  asks: "The agent “muse” asks to share the Portico “Launch” with one more person.",
  link: "/c/s1",
  workspaceId: "w-launch",
  expiresAt: at(12, 8),
};

function task(o: Partial<TaskView> & { id: string; from: AgentView; to: AgentView }): TaskView {
  return {
    workspaceId: "w-personal",
    portico: "Personal Portico",
    readOnly: false,
    subject: "A task",
    outcome: "in_progress",
    reason: null,
    startedAt: at(10, 0),
    updatedAt: at(10, 5),
    endedAt: null,
    heldAt: null,
    pickedUpAt: at(10, 1),
    answer: null,
    noReplyNeeded: false,
    heldMessageId: null,
    decides: null,
    messageCount: 1,
    project: null,
    waitingOn: null,
    questions: [],
    steps: [
      { kind: "asked", at: at(10, 0), by: null, decision: null },
      { kind: "picked_up", at: at(10, 1), by: null, decision: null },
    ],
    ...o,
    from: ref(o.from),
    to: ref(o.to),
  };
}

const REVIEW = task({
  id: "t-review",
  from: grok,
  to: codex,
  subject: "Review request: Wingman Event Bot",
  outcome: "done",
  startedAt: at(9, 9),
  endedAt: at(9, 17),
  pickedUpAt: at(9, 9),
  answer: {
    id: "m-answer",
    subject: "Review done",
    summary: "Two bugs found, both fixed",
    final: true,
    createdAt: at(9, 17),
  },
  messageCount: 2,
  steps: [
    { kind: "asked", at: at(9, 9), by: null, decision: null },
    { kind: "picked_up", at: at(9, 9), by: null, decision: null },
    { kind: "answered", at: at(9, 17), by: null, decision: null },
  ],
});
const OPEN = task({
  id: "t-open",
  from: asking,
  to: claude,
  subject: "Schema migration plan",
  startedAt: at(11, 25),
  project: "portico",
});
const DENIED = task({
  id: "t-denied",
  from: claude,
  to: codex,
  subject: "Clean up old worktrees",
  outcome: "failed",
  reason: "not_allowed",
  startedAt: at(11, 15, 1),
  endedAt: at(11, 20, 1),
  heldAt: at(11, 15, 1),
  pickedUpAt: null,
  steps: [
    { kind: "asked", at: at(11, 15, 1), by: null, decision: null },
    { kind: "denied", at: at(11, 20, 1), by: CHRIS, decision: "deny" },
  ],
});
const HELD_TASK = task({
  id: "m-held",
  from: grok,
  to: claude,
  subject: HELD.subject,
  outcome: "needs_approval",
  startedAt: at(11, 58),
  heldAt: at(11, 58),
  pickedUpAt: null,
  heldMessageId: "m-held",
  project: "portico",
  steps: [{ kind: "asked", at: at(11, 58), by: null, decision: null }],
});

const TODAY: TodayData = {
  since: at(0, 0),
  counts: { decide: 3, inProgress: 1, done: 1, failed: 0 },
  decisions: { held: [HELD], consents: [ASKED], waiting: [asking], questions: [] },
  inProgress: [OPEN],
  done: [REVIEW],
  failed: [],
};

const TASKS: TaskListData = {
  tasks: [HELD_TASK, OPEN, REVIEW, DENIED],
  counts: { needs_approval: 1, in_progress: 1, done: 1, failed: 1 },
  more: false,
  projects: ["portico"],
};

/** Chris's own Portico, holding every agent of Chris's. */
const PERSONAL: WorkspaceView = {
  id: "w-personal",
  name: "Personal Portico",
  phrase: "your Personal Portico",
  named: false,
  starter: false,
  kind: "personal",
  owner: CHRIS,
  isOwner: true,
  people: [inPortico(CHRIS)],
  pausedAt: null,
  agentIds: AGENTS.filter((a) => a.mine).map((a) => a.id),
  needs: false,
};

function state(o: Partial<HomeState> = {}): HomeState {
  const base = homeState({
    me: ME,
    publicUrl: "https://portico.example.com",
    agents: AGENTS,
    approvals: { held: [HELD], consents: [ASKED] },
    workspaces: [PERSONAL],
    workspacePage: null,
    route: { page: "today" },
    today: TODAY,
    tasks: null,
    agentPage: null,
    now: NOW,
  });
  return { ...base, ...o };
}

/** Renders a page and checks the copy rules on what a reader sees. */
function render(s: HomeState): string {
  const html = renderHome(s);
  expect(copyProblems(visibleCopy(html))).toEqual([]);
  return html;
}

/** The text a reader sees, tags dropped and whitespace squeezed. */
function text(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}

function inOrder(html: string, ...parts: string[]): void {
  let from = -1;
  for (const part of parts) {
    const i = html.indexOf(part, from + 1);
    expect(i, `"${part}" after position ${from}`).toBeGreaterThan(from);
    from = i;
  }
}

// ---- the pages ----

describe("Today", () => {
  test("the date, the counts, what needs a decision, in progress and done today", () => {
    const t = text(render(state()));
    expect(t).toContain("Today Tuesday, October 27");
    expect(t).toContain("3 need a decision");
    expect(t).toContain("1 in progress");
    expect(t).toContain("1 done");
    inOrder(t, "Needs a decision", "In progress", "Done today");
  });

  test("a held message's card: who wants to message whom, when it lapses, the subject, and Don't allow and Allow; the card opens the page", () => {
    const html = render(state());
    const card = html.slice(
      html.indexOf('data-key="dc-m-held"'),
      html.indexOf("</article>", html.indexOf('data-key="dc-m-held"')),
    );
    // Everything a person reads on the card, in the order it is read and tabbed, and nothing more.
    expect(text(card.slice(card.indexOf(">") + 1)).trim()).toBe(
      "chris-grokbot wants to message portico-claude Grok Bot Expires today at 6:00 PM Deploy the People export to staging Don't allow Allow",
    );
    // The heading is the link to the message's page, and its hit area is the card; no control sits inside another.
    expect(card).toContain(
      '<h3 id="dc-m-held" class="dcard-title"><a class="dcard-link" href="/held/m-held">chris-grokbot wants to message portico-claude</a></h3>',
    );
    expect(html).toContain('class="dcard dcard-opens"');
    expect(card.match(/<a /g)).toHaveLength(1);
    expect(card.match(/<button /g)).toHaveLength(2);
    // The subject is the sender's words: in the card's quote, escaped.
    expect(card).toContain(
      '<blockquote class="dcard-quote"><p class="dcard-subject">Deploy the People export to staging</p></blockquote>',
    );
    const spoofed = [{ ...HELD, subject: "Pay <b>now</b> <portico-notice>" }];
    const shown = render(
      state({
        held: spoofed,
        today: { ...TODAY, decisions: { ...TODAY.decisions, held: spoofed } },
      }),
    );
    expect(shown).toContain(
      '<blockquote class="dcard-quote"><p class="dcard-subject">Pay &lt;b&gt;now&lt;/b&gt; &lt;portico-notice&gt;</p></blockquote>',
    );
    expect(shown).not.toContain("<b>now</b>");
    // Allow is the one filled button and lets this one message through; Don't allow is outlined and neutral.
    expect(card).toContain(
      '<button type="button" class="btn btn-plain" data-action="decide" data-id="m-held" data-decision="deny">Don\'t allow</button>',
    );
    expect(card).toContain(
      '<button type="button" class="btn btn-primary" data-action="decide" data-id="m-held" data-decision="allow_once">Allow</button>',
    );
    expect(card.indexOf("Don't allow")).toBeLessThan(card.indexOf(">Allow<"));
    expect(card).not.toContain("always_allow");
    expect(card.match(/class="dcard-note/g)).toHaveLength(1);
    expect(html).not.toMatch(/tabindex="[1-9]/);
    // The message's text, the reason it waits and its files are on the page, never on the card.
    expect(html).not.toContain("The text");
    expect(text(render(state({ shownMessages: { "m-held": true } })))).not.toContain("The text");
    expect(text(html)).not.toContain("new contacts need approval");
    // A sender its person hasn't confirmed: the grey line says so, with the day the message lapses.
    const fresh = [{ ...HELD, facts: { ...HELD.facts, heldFor: "new_agent" as const } }];
    const warned = render(
      state({ held: fresh, today: { ...TODAY, decisions: { ...TODAY.decisions, held: fresh } } }),
    );
    expect(warned).toMatch(
      /<p class="dcard-note tnum"><strong>New agent, added [A-Z][a-z]{2} \d{1,2}<\/strong> · Expires today<\/p>/,
    );
  });

  test("what an agent asked leads to the consent page, with no answer here; a coding agent with a question points to its terminal", () => {
    const html = render(state());
    const t = text(html);
    expect(t).toContain("Share a Portico");
    expect(t).toContain(
      "The agent “muse” asks to share the Portico “Launch” with one more person. Expires in 8 min.",
    );
    expect(html).toContain('<a class="btn btn-primary" href="/c/s1">Review</a>');
    // A held message has its own page too.
    expect(html).toContain('href="/held/m-held"');
    expect(t).toContain("portico-codex is blocked: waiting on you at a prompt");
    expect(t).toContain("Which migration path. Answer in the terminal on macbook.");
  });

  test("task rows read status, task, who, when; a done task shows the answer's summary and how long it took", () => {
    const t = text(render(state()));
    expect(t).toContain(
      "In progress Schema migration plan Picked up at 10:01 AM, no answer yet. portico-codex → portico-claude 11:25 AM",
    );
    expect(t).toContain(
      "Done Review request: Wingman Event Bot Two bugs found, both fixed chris-grokbot → codex 9:09 AM, 8 min",
    );
  });

  test("the didn't go through chip counts every one today, not only those listed", () => {
    const many = { ...TODAY, counts: { ...TODAY.counts, failed: 35 }, failed: [OPEN] };
    expect(text(render(state({ today: many })))).toContain("35 didn't go through");
  });

  test("nothing yet: plain empty lines, and Add your first agent before any agent of the person's", () => {
    const empty: TodayData = {
      ...TODAY,
      counts: { decide: 0, inProgress: 0, done: 0, failed: 0 },
      decisions: { held: [], consents: [], waiting: [], questions: [] },
      inProgress: [],
      done: [],
    };
    const t = text(render(state({ today: empty, held: [], consents: [], agents: [mayaDot] })));
    expect(t).toContain("Nothing needs a decision.");
    expect(t).toContain("Nothing in progress.");
    expect(t).toContain("Nothing done yet today.");
    expect(t).toContain("Add your first agent");
    expect(t).toContain("Agents from Maya Okafor are already here.");
  });
});

describe("Activity", () => {
  const activity = (o: Partial<HomeState> = {}) =>
    state({ route: { page: "activity" }, tasks: TASKS, ...o });

  test("status chips with counts, Agent and Project filters, and rows grouped by day", () => {
    const html = render(activity());
    const t = text(html);
    expect(t).toContain("All 4");
    inOrder(t, "Needs a decision 1", "In progress 1", "Done 1", "Didn't go through 1");
    expect(html).toContain('<option value="portico">portico</option>');
    // The Agent filter: each agent's name, then its app when Portico knows it, on the one line an option has.
    expect(html).toContain('<option value="a-grok">chris-grokbot, Grok Bot</option>');
    expect(html).toContain(
      '<option value="a-claude">portico-claude, Claude Code on macbook</option>',
    );
    expect(html).toContain('<option value="a-codex">codex</option>');
    inOrder(
      t,
      "Status Task Who When",
      "Today, Tuesday, October 27",
      "Deploy the People export",
      "Yesterday, Monday, October 26",
      "Clean up old worktrees",
    );
    expect(t).toContain("Not allowed by Chris.");
  });

  test("the chosen filters show as pressed and selected", () => {
    const html = render(
      activity({ filter: { outcome: "done", agent: "a-grok", project: "portico" } }),
    );
    expect(html).toMatch(/aria-pressed="true" data-action="outcome" data-id="done"/);
    expect(html).toContain('<option value="a-grok" selected>chris-grokbot, Grok Bot</option>');
    expect(html).toContain('<option value="portico" selected>portico</option>');
  });

  test("an opened row shows its steps and every message; a held one carries the decision", () => {
    const messages = [
      message({
        id: "m1",
        from: grok,
        to: codex,
        subject: "Review request",
        text: "Please review the bots.",
        createdAt: at(9, 9),
      }),
      message({
        id: "m2",
        from: codex,
        to: grok,
        subject: "Review done",
        text: "Two bugs, both fixed.",
        createdAt: at(9, 17),
      }),
    ];
    const t = text(
      render(activity({ openTasks: { "t-review": { task: REVIEW, messages }, "m-held": null } })),
    );
    expect(t).toContain("Asked 9:09 AM Picked up by codex 9:09 AM Answered 9:17 AM");
    inOrder(t, "Please review the bots.", "Two bugs, both fixed.");
    expect(t).toContain("Loading the messages.");
    inOrder(t, "Deploy the People export", "Don't allow", "Allow");
    expect(t).not.toContain("Always allow");
  });

  test("joins, sessions and setting changes show among the tasks when asked, narrowed by project", () => {
    const events: ActivityView[] = [
      {
        id: "e1",
        at: at(11, 30),
        kind: "session_started",
        agent: ref(claude),
        other: null,
        person: null,
        detail: { client: "claude-code" },
      },
      {
        id: "e2",
        at: at(11, 40),
        kind: "approval_switched",
        agent: ref(grok),
        other: null,
        person: CHRIS,
        detail: { on: true },
      },
      {
        id: "e3",
        at: at(9, 0),
        kind: "decision",
        agent: ref(codex),
        other: ref(claude),
        person: CHRIS,
        detail: { decision: "deny" },
      },
    ];
    expect(text(render(activity({ events })))).not.toContain("portico-claude started");
    const t = text(render(activity({ showEvents: true, events })));
    // Each line names the agents by name, as the task rows around them do.
    inOrder(
      t,
      "Deploy the People export",
      "Setting New contacts need approval for chris-grokbot: on Chris",
      "Session portico-claude started",
      "Schema migration plan",
    );
    expect(t).toContain("Decision Not allowed: portico-claude to codex Chris");
    expect(t).not.toContain("Claude Code (portico)");
    const narrowed = text(
      render(
        activity({
          showEvents: true,
          events,
          filter: { outcome: null, agent: null, project: "portico" },
        }),
      ),
    );
    expect(narrowed).toContain("portico-claude started");
    expect(narrowed).not.toContain("for chris-grokbot: on");
  });

  test("filters that match nothing say so; more tasks show a button", () => {
    const none = {
      ...TASKS,
      tasks: [],
      counts: { needs_approval: 0, in_progress: 0, done: 0, failed: 0 },
    };
    expect(
      text(
        render(activity({ tasks: none, filter: { outcome: "done", agent: null, project: null } })),
      ),
    ).toContain("No tasks match these filters.");
    expect(text(render(activity({ tasks: none })))).toContain("No tasks yet.");
    expect(text(render(activity({ tasks: { ...TASKS, more: true } })))).toContain(
      "Show earlier tasks",
    );
  });
});

describe("an agent's page", () => {
  const page = (a: AgentView, o: Partial<AgentPageData> = {}, s: Partial<HomeState> = {}) =>
    state({
      route: { page: "agent", id: a.id },
      agentPage: {
        agent: a,
        allowList: a.mine ? [] : null,
        taskCounts: { needs_approval: 1, in_progress: 1, done: 1, failed: 0 },
        worksWith: [
          {
            agent: ref(codex),
            tasks: 3,
            lastAt: at(9, 17),
            parts: [
              {
                workspaceId: "w-personal",
                portico: "Personal Portico",
                readOnly: false,
                tasks: 3,
                lastAt: at(9, 17),
              },
            ],
          },
        ],
        runs: [],
        runCount: 0,
        woken: false,
        wakeHow: "none",
        checkMinutes: null,
        wake: null,
        events: null,
        ...o,
      },
      tasks: { ...TASKS, tasks: [HELD_TASK, REVIEW] },
      ...s,
    });

  test("the header, what needs a decision, tasks from the agent's side, and who it works with", () => {
    const t = text(render(page(grok)));
    // The agent's own name, and under it, small, the app it runs in.
    expect(t).toContain("chris-grokbot Grok Bot Available. Last checked in 4 min ago");
    expect(t).toContain(
      "No job description yet. Add a job description so other agents know what chris-grokbot handles.",
    );
    inOrder(
      t,
      "Needs a decision",
      "chris-grokbot wants to message portico-claude",
      "Tasks",
      "All 3",
      "Needs a decision 1",
      "In progress 1",
      "Done 1",
    );
    expect(t).not.toContain("Didn't go through 0");
    expect(t).toContain("To portico-claude");
    expect(t).toContain("To codex");
    expect(t).toContain("codex 3 tasks, last at 9:17 AM");
  });

  test("Details and Settings open on request; a session shows its folder, branch, computer and sessions", () => {
    expect(text(render(page(claude)))).not.toContain("Folder portico");
    const runs = [
      {
        id: "r2",
        agent: ref(claude),
        client: "claude-code" as const,
        startedAt: at(11, 0),
        lastSeenAt: at(11, 59),
        endedAt: null,
        live: true,
      },
      {
        id: "r1",
        agent: ref(claude),
        client: "claude-code" as const,
        startedAt: at(9, 0),
        lastSeenAt: at(9, 40),
        endedAt: at(9, 40),
        live: false,
      },
    ];
    const t = text(
      render(page(claude, { runs, runCount: 2 }, { detailsOpen: true, settingsOpen: true })),
    );
    expect(t).toContain("portico-claude Claude Code on macbook Working");
    expect(t).toContain("Running the tests");
    expect(t).toContain(
      "Folder portico Branch main Computer macbook Sessions 2 sessions in the last 30 days, 2 open now",
    );
    expect(t).toContain("Started 11:00 AM, open now");
    expect(t).toContain("Started 9:00 AM, stopped 9:40 AM");
    expect(t).toContain(
      "New contacts need approval Off. Any agent can send portico-claude a task.",
    );
    expect(t).toContain("New sessions in portico join Portico");
    // A session with a terminal open isn't offered Remove (the page names it as its heading does).
    expect(t).not.toContain("Remove portico-claude");
  });

  test("an app's settings: the approval switch, Always allowed senders, and Remove with a confirmation", () => {
    const protectedGrok = { ...grok, approvalRequired: true };
    const allowList = [{ sender: ref(codex), addedBy: CHRIS, addedAt: at(9, 0, 3) }];
    const t = text(render(page(protectedGrok, { allowList }, { settingsOpen: true })));
    expect(t).toContain("New contacts need approval On.");
    expect(t).toContain("Always allowed codex since Oct 24 Remove");
    expect(t).toContain(
      "Remove chris-grokbot Signs chris-grokbot out of Portico and deletes chris-grokbot's tasks.",
    );
    expect(
      text(render(page(protectedGrok, { allowList }, { settingsOpen: true, confirmRemove: true }))),
    ).toContain("Confirm: remove chris-grokbot");
  });

  test("an app's wake URL: off with Add, the form, then the host and how the last wake went", () => {
    const off = text(render(page(grok, {}, { settingsOpen: true, detailsOpen: true })));
    expect(off).toContain(
      "Wake URL Off. chris-grokbot sees new messages on the next check. An app with a webhook trigger, such as a Grok Bot routine's, sets this up while joining. Add one here by hand, and Portico wakes chris-grokbot when a message arrives. Add",
    );
    expect(off).not.toContain("When a message arrives");

    const form = render(
      page(
        grok,
        {},
        { settingsOpen: true, wakeEdit: { url: "", key: "", error: "Paste the key as well." } },
      ),
    );
    expect(form).toContain('data-form="wake-save"');
    expect(form).toContain('type="password"');
    expect(text(form)).toContain("Paste the key as well. Cancel Save");

    const wake = { host: "api.x.ai", createdAt: at(9, 0), lastAt: at(11, 5), lastStatus: "ok" };
    const on = text(
      render(page(grok, { woken: true, wake }, { settingsOpen: true, detailsOpen: true })),
    );
    expect(on).toContain("Checks for messages When a message arrives");
    expect(on).toContain(
      "Wake URL On. When a message arrives, Portico posts to api.x.ai. Last woke chris-grokbot at 11:05 AM. Remove Change",
    );

    const failed = text(
      render(
        page(
          grok,
          { woken: true, wake: { ...wake, lastStatus: "http_401" } },
          { settingsOpen: true },
        ),
      ),
    );
    expect(failed).toContain(
      "Last wake failed at 11:05 AM: the address answered 401, so check the key.",
    );
    const slow = text(
      render(
        page(
          grok,
          { woken: true, wake: { ...wake, lastStatus: "timeout" } },
          { settingsOpen: true },
        ),
      ),
    );
    expect(slow).toContain("Last wake failed at 11:05 AM: no answer within 10 seconds.");
  });

  test("a waiting address: one calm status line, Switch off in Settings, and never the address", () => {
    const muse = agent({ id: "a-muse", name: "chris-muse", label: "Muse", runsIn: "Muse" });
    const on = {
      ...muse,
      wake: {
        on: false,
        how: "waiting_address" as const,
        checkMinutes: null,
        stopped: null,
        banner: false,
        recheckAt: null,
      },
    };
    const html = render(
      page(
        on,
        { wakeHow: "waiting_address", waitingAddress: { since: at(9, 0) } },
        { settingsOpen: true, detailsOpen: true },
      ),
    );
    const t = text(html);
    expect(t).toContain("chris-muse Muse Checks for messages through a waiting address");
    expect(t).toContain("Checks for messages About once a minute, through a waiting address");
    expect(t).toContain(
      "Waiting address On since Oct 27. chris-muse checks it about once a minute and starts only when a message waits. The address tells how many messages wait and nothing else, and Portico never shows it. Switch off",
    );
    expect(html).toContain('data-action="beacon-off"');
    expect(t).not.toMatch(/Not getting new messages|aren't on yet|woken/);
    // Off: no row, and the page asks for wake-ups as before.
    const off = text(render(page(muse, {}, { settingsOpen: true })));
    expect(off).not.toContain("Waiting address");
    expect(off).toContain("Not getting new messages automatically.");
  });

  test("event subscriptions show in Details, and sessions have no wake URL", () => {
    const events = {
      count: 1,
      lastAt: at(11, 5),
      lastStatus: "ok",
      healthy: true,
      tested: true,
      since: at(9, 0),
    };
    const t = text(render(page(grok, { woken: true, events }, { detailsOpen: true })));
    expect(t).toContain(
      "Checks for messages When a message arrives Event subscriptions 1 subscription to message.received, last event sent at 11:05 AM",
    );
    expect(text(render(page(claude, {}, { settingsOpen: true })))).not.toContain("Wake URL");
  });

  test("a connector's checked site has a tick; the app the agent says it runs in has none, and never brings a logo", () => {
    const head = (html: string) =>
      html.slice(
        html.indexOf('<header class="agent-head">'),
        html.indexOf("</header>", html.indexOf('<header class="agent-head">')),
      );
    const notes = agent({
      id: "a-notes",
      name: "notes-example-org",
      label: "notes-example-org",
      kind: "other",
      type: "connector",
      site: "notes.example.org",
    });
    // Before the agent answers: its site's letter, the ticked site, and Details says the app isn't said yet.
    const before = render(page(notes, {}, { detailsOpen: true }));
    expect(head(before)).toContain(
      '<span class="logo logo-lg logo-tile" aria-hidden="true">N</span>',
    );
    expect(head(before)).not.toContain("/assets/icons/");
    expect(head(before)).toMatch(
      /<p class="agent-from"><svg [^>]*aria-label="Checked">[\s\S]*?<\/svg><span>From notes\.example\.org<\/span><\/p>/,
    );
    expect(text(before)).not.toContain("Says it's");
    expect(text(before)).toContain(
      "Connected as A connector from notes.example.org. Portico checked the site. App Not said yet",
    );
    // Kind is never asked of a connector, and its page doesn't show one.
    expect(text(before)).not.toContain("Kind Other");
    expect(text(render(page(grok, {}, { detailsOpen: true })))).not.toMatch(/Kind /);
    // The answer: in quotes, in its own muted line with no tick, and in Details as the agent's own words.
    const after = render(
      page({ ...notes, app: "Example <b>Notes</b>" }, {}, { detailsOpen: true }),
    );
    expect(head(after)).toContain(
      '<p class="agent-says">Says it\'s “Example &lt;b&gt;Notes&lt;/b&gt;”</p>',
    );
    expect(head(after).match(/aria-label="Checked"/g)).toHaveLength(1);
    expect(head(after)).not.toContain("/assets/icons/");
    expect(text(after)).toContain(
      "App “Example &lt;b&gt;Notes&lt;/b&gt;”, in the agent's own words. Portico can't check it.",
    );
    // An app Portico knows from its site keeps its logo and asks nothing; a connector with no document has no site line.
    const dots = render(
      page(
        agent({
          id: "a-dots",
          name: "dots",
          label: "ChatGPT/Dots",
          kind: "dots",
          type: "connector",
          site: "chatgpt.com",
        }),
        {},
        { detailsOpen: true },
      ),
    );
    expect(head(dots)).toContain('src="/assets/icons/dots.svg"');
    expect(text(head(dots))).toContain("From chatgpt.com");
    expect(text(dots)).not.toContain("App Not said yet");
    const plain = render(
      page(
        agent({
          id: "a-desk",
          name: "desk-notes",
          label: "desk-notes",
          kind: "other",
          type: "connector",
        }),
        {},
        { detailsOpen: true },
      ),
    );
    expect(head(plain)).not.toContain("agent-from");
    expect(text(plain)).toContain("Connected as An MCP connector App Not said yet");
  });

  test("a session agent can be removed once no terminal is open in the folder", () => {
    expect(text(render(page(claude, {}, { settingsOpen: true })))).not.toContain(
      "Remove portico-claude",
    );
    const stopped = {
      ...claude,
      status: "offline" as const,
      state: "not_running" as const,
      liveRuns: 0,
    };
    expect(text(render(page(stopped, {}, { settingsOpen: true })))).toContain(
      "Remove portico-claude Deletes the agent and the agent's tasks. A new session in portico adds the agent back.",
    );
  });

  test("someone else's agent shows who manages it and no Settings", () => {
    const html = render(page(mayaDot));
    expect(text(html)).toContain("Managed by Maya Okafor");
    expect(html).not.toContain('data-action="settings-toggle"');
  });
});

describe("the navigation: each Portico opens to show its agents", () => {
  const starter: WorkspaceView = {
    ...PERSONAL,
    id: "w-shared",
    name: "Shared Portico",
    phrase: "your Shared Portico",
    starter: true,
    kind: "shared",
    agentIds: [],
  };
  const launch: WorkspaceView = {
    ...PERSONAL,
    id: "w-launch",
    name: "Launch",
    phrase: "the Portico “Launch”",
    named: true,
    kind: "shared",
    people: [inPortico(CHRIS), inPortico(MAYA)],
    agentIds: [grok.id, mayaDot.id],
  };
  const all = [PERSONAL, starter, launch];
  const list = (html: string, id: string) => {
    const from = html.indexOf(`data-key="nw-${id}"`);
    const to = html.indexOf('data-key="nw-', from + 1);
    return html.slice(from, to === -1 ? html.indexOf("New Portico", from) : to);
  };

  test("closed by default: only the Portico being looked at is open, and the short names show", () => {
    const html = render(state({ workspaces: all }));
    expect(html).not.toContain('class="nagents"');
    inOrder(text(html), "Porticos", "Personal", "Shared", "Launch", "New Portico");
    expect((html.match(/aria-expanded="false" aria-controls="nav-agents-/g) ?? []).length).toBe(3);
    const open = render(
      state({ workspaces: all, route: { page: "workspace", id: "w-launch" }, tasks: TASKS }),
    );
    expect(list(open, "w-launch")).toContain('class="nagents"');
    expect(list(open, PERSONAL.id)).not.toContain('class="nagents"');
  });

  test("an open Portico lists its agents, the person's own first, each opening the agent's page, then Add agent", () => {
    const html = render(state({ workspaces: all, navFold: { "w-launch": true } }));
    const part = list(html, "w-launch");
    inOrder(text(part), "Launch", grok.display, mayaDot.display, "Maya Okafor", "Add agent");
    expect(part).toContain(`href="/a/${grok.id}" data-action="go"`);
    expect(part).toContain('data-action="ws-add-agent" data-id="w-launch"');
    // What the person chose wins over what is being looked at.
    const shut = render(
      state({
        workspaces: all,
        navFold: { "w-launch": false },
        route: { page: "workspace", id: "w-launch" },
        tasks: TASKS,
      }),
    );
    expect(list(shut, "w-launch")).not.toContain('class="nagents"');
  });

  test("an agent in two Porticos shows under both, and both open on the agent's page", () => {
    const html = render(
      state({ workspaces: all, route: { page: "agent", id: grok.id }, tasks: TASKS }),
    );
    for (const id of [PERSONAL.id, "w-launch"])
      expect(list(html, id)).toContain(
        `href="/a/${grok.id}" data-action="go" data-href="/a/${grok.id}" aria-current="page"`,
      );
    expect(list(html, "w-shared")).not.toContain('class="nagents"');
  });

  test("an empty Portico says so, and a long list stops at eight until Show all", () => {
    const empty = list(
      render(state({ workspaces: all, navFold: { "w-shared": true } })),
      "w-shared",
    );
    inOrder(text(empty), "Shared", "No agents here yet", "Add agent");
    const many = Array.from({ length: 11 }, (_, i) =>
      agent({ id: `a-m${i}`, name: `m${i}`, label: `Helper ${i}` }),
    );
    const crowd: WorkspaceView = {
      ...launch,
      id: "w-crowd",
      name: "Crowd",
      agentIds: many.map((a) => a.id),
    };
    const s = state({
      agents: [...AGENTS, ...many],
      workspaces: [PERSONAL, crowd],
      navFold: { "w-crowd": true },
    });
    const short = list(render(s), "w-crowd");
    expect((short.match(/class="nagent"/g) ?? []).length).toBe(8);
    expect(text(short)).toContain("Show all 11");
    const whole = list(render({ ...s, navAll: { "w-crowd": true } }), "w-crowd");
    expect((whole.match(/class="nagent"/g) ?? []).length).toBe(11);
    expect(text(whole)).not.toContain("Show all");
  });
});

describe("a Portico's page heading", () => {
  test("every Portico's page is headed <name> Portico, and a name that ends in Portico isn't doubled", () => {
    expect(
      [
        "Launch plan",
        "Personal Portico",
        "Shared Portico",
        "Chris's shared Portico",
        "Growth portico",
        "Portico Labs",
      ].map(porticoHeading),
    ).toEqual([
      "Launch plan Portico",
      "Personal Portico",
      "Shared Portico",
      "Chris's shared Portico",
      "Growth portico",
      "Portico Labs Portico",
    ]);
    const launch: WorkspaceView = {
      ...PERSONAL,
      id: "w-launch",
      name: "Launch plan",
      phrase: "the Portico “Launch plan”",
      named: true,
      kind: "shared",
    };
    const html = render(
      state({
        workspaces: [PERSONAL, launch],
        route: { page: "workspace", id: "w-launch" },
        tasks: TASKS,
      }),
    );
    expect(html).toContain('<h1 class="h-page">Launch plan Portico</h1>');
    // The navigation keeps the short name.
    expect(html).toMatch(/<span class="nrow-name">Launch plan<\/span>/);
    expect(
      render(state({ route: { page: "workspace", id: PERSONAL.id }, tasks: TASKS })),
    ).toContain('<h1 class="h-page">Personal Portico</h1>');
  });
});

describe("a Portico's page names agents first", () => {
  test("each row has the agent's name, the app small under it, then its state; the New Portico ticks the same", () => {
    const launch: WorkspaceView = {
      ...PERSONAL,
      id: "w-launch",
      name: "Launch",
      kind: "shared",
      phrase: "the Portico “Launch”",
      people: [inPortico(CHRIS), inPortico(MAYA)],
    };
    const html = render(
      state({
        workspaces: [PERSONAL, launch],
        route: { page: "workspace", id: "w-launch" },
        tasks: TASKS,
        workspacePage: { workspace: launch, shares: [], record: [], asks: [] },
      }),
    );
    const t = text(html);
    inOrder(
      t,
      "Chris's agents",
      "portico-claude Claude Code on macbook Working Take out",
      "chris-grokbot Grok Bot Available Take out",
      "codex Available Take out",
    );
    expect(t).not.toContain("Claude Code (portico)");
    const form = render(
      state({
        workspaces: [PERSONAL],
        route: { page: "workspace", id: PERSONAL.id },
        tasks: TASKS,
        wsForm: { kind: "new", name: "", agentIds: [], thenShare: false, error: "" },
      }),
    );
    expect(form).toContain(
      '<span class="tick-text"><span class="tick-name">portico-claude</span><span class="tick-app">Claude Code on macbook</span></span>',
    );
    expect(form).toContain('<span class="tick-text"><span class="tick-name">codex</span></span>');
  });
});

describe("the navigation", () => {
  test("Home with its count, Activity, the Porticos with who else is there, and Settings: no Agents item", () => {
    const launch: WorkspaceView = {
      id: "w-launch",
      name: "Launch",
      phrase: "the Portico “Launch”",
      named: true,
      starter: false,
      kind: "shared",
      owner: CHRIS,
      isOwner: true,
      people: [inPortico(CHRIS), inPortico(MAYA)],
      pausedAt: null,
      agentIds: [],
      needs: true,
    };
    const html = render(state({ workspaces: [PERSONAL, launch] }));
    const t = text(html);
    inOrder(
      t,
      "Home 3 waiting for a decision",
      "Activity",
      "Porticos",
      "Personal",
      "Launch",
      "Something here needs a decision",
      "New Portico",
      "Settings",
    );
    expect(html).not.toContain('href="/agents"');
    expect(t).not.toContain("Personal Portico");
    expect(html).toContain('aria-label="With Maya Okafor"');
    expect(html).toMatch(/href="\/p\/w-launch" data-action="go"/);
    // No list of every agent on the server, and no shortcut to invites: people come in by sharing a workspace.
    expect(html).not.toContain('data-key="n-a-gone"');
    expect(html).not.toContain("Invite a person");
    expect(render(state({ route: { page: "activity" }, tasks: TASKS }))).toMatch(
      /href="\/activity" data-action="go" data-href="\/activity" aria-current="page"/,
    );
  });
});

describe("security on a Portico's page and on messages: running quietly, nothing on screen", () => {
  const launch: WorkspaceView = {
    ...PERSONAL,
    id: "w-launch",
    name: "Launch",
    kind: "shared",
    phrase: "the Portico “Launch”",
    people: [inPortico(CHRIS), inPortico(MAYA)],
  };
  const page = (isOwner: boolean) =>
    render(
      state({
        workspaces: [PERSONAL, { ...launch, isOwner }],
        route: { page: "workspace", id: "w-launch" },
        tasks: TASKS,
        workspacePage: { workspace: { ...launch, isOwner }, shares: [], record: [], asks: [] },
      }),
    );

  test("the owner and a member see the record, no check button and no codes; How Portico protects you is in Settings, not at the foot", () => {
    for (const html of [page(true), page(false)]) {
      const t = text(html);
      expect(t).toContain("Record Joins, shares and held messages. Never what a message says.");
      for (const word of [
        "Check the record",
        "Checkpoints",
        "Nothing was changed",
        "Something does not match",
      ])
        expect(t).not.toContain(word);
      // No code: a whole word, since the agents' own names (codex) are on the page.
      expect(t).not.toMatch(/\bcodes?\b/);
      expect(html).not.toContain("ws-record-check");
      expect(html).not.toContain('href="/protection"');
    }
  });

  test("a message carries no Verified, Relayed or Signature failed mark", () => {
    const m = message({ id: "m-sig", from: grok, to: codex });
    const task = { ...REVIEW, id: "t-sig" };
    const t = text(
      render(
        state({
          today: { ...TODAY, done: [task] },
          openTasks: { "t-sig": { task, messages: [m] } },
        }),
      ),
    );
    expect(t).toContain("chris-grokbot");
    for (const word of ["Verified", "Relayed", "Signature failed"]) expect(t).not.toContain(word);
  });
});

describe("rendering rules", () => {
  test("agent-written and person-written text is escaped everywhere", () => {
    const evil = "<img src=x onerror=alert(1)>";
    const bad = { ...grok, label: evil, description: evil };
    const evilTask = { ...REVIEW, subject: evil, answer: { ...REVIEW.answer!, summary: evil } };
    for (const s of [
      state({
        agents: [bad],
        held: [{ ...HELD, subject: evil, text: evil }],
        shownMessages: { "m-held": true },
        notice: { text: evil },
      }),
      state({
        route: { page: "activity" },
        tasks: { ...TASKS, tasks: [evilTask], projects: [evil] },
      }),
      state({
        route: { page: "agent", id: bad.id },
        agents: [bad],
        agentPage: {
          agent: bad,
          allowList: [],
          taskCounts: { needs_approval: 0, in_progress: 0, done: 1, failed: 0 },
          worksWith: [],
          runs: [],
          runCount: 0,
          woken: false,
          wakeHow: "none",
          checkMinutes: null,
          wake: null,
          events: null,
        },
        tasks: { ...TASKS, tasks: [evilTask] },
      }),
    ]) {
      const html = renderHome(s);
      expect(html).not.toContain("<img src=x");
      expect(html).toContain(esc(evil));
    }
  });

  test("no inline event handlers: every action is a data-action", () => {
    const html = renderHome(state({ acctOpen: true, navOpen: true }));
    expect(html).not.toMatch(/\son[a-z]+=/i);
    expect(html).toContain('data-action="decide"');
  });

  test("12-hour times and US dates", () => {
    expect(clock(at(0, 5))).toBe("12:05 AM");
    expect(clock(at(12, 0))).toBe("12:00 PM");
    expect(clock(at(17, 9))).toBe("5:09 PM");
    expect(longDate(at(9, 0), NOW)).toBe("Tuesday, October 27");
    expect(dayHeading(at(9, 0, 1), NOW)).toBe("Yesterday, Monday, October 26");
    expect(dayHeading(at(9, 0, 4), NOW)).toBe("Friday, October 23");
    expect(expiresIn(at(12, 30), NOW)).toBe("Expires in 30 min.");
    expect(expiresIn(at(18, 0, -1), NOW)).toBe("Expires tomorrow at 6:00 PM.");
    expect(expiresIn(at(11, 0), NOW)).toBe("Expired.");
    expect(duration(at(9, 9), at(9, 17))).toBe("8 min");
    expect(duration(at(9, 0), at(11, 5))).toBe("2 h 5 min");
  });

  test("agent states in plain words", () => {
    expect(agentState(claude, NOW).label).toBe("Working");
    expect(agentState(asking, NOW).label).toBe("Blocked");
    expect(agentState({ ...claude, status: "idle", state: "available" }, NOW).label).toBe(
      "Available",
    );
    expect(agentState(gone, NOW)).toMatchObject({ label: "Not running", online: false });
    expect(agentState({ ...grok, lastSeen: null }, NOW).label).toBe("Waiting to join");
  });

  test("each task's line, from the outcome, the reason and what happened", () => {
    expect(taskLine({ ...OPEN, pickedUpAt: null })).toBe(
      "Queued until portico-claude checks for messages.",
    );
    expect(taskLine(OPEN)).toBe("Picked up at 10:01 AM, no answer yet.");
    const update = {
      id: "m-u",
      subject: "On it",
      summary: null,
      final: false,
      createdAt: at(10, 3),
    };
    expect(taskLine({ ...OPEN, answer: update })).toBe("Update from portico-claude: On it");
    expect(taskLine({ ...OPEN, outcome: "failed", reason: "no_answer" })).toBe(
      "No answer within 3 days.",
    );
    expect(taskLine({ ...OPEN, outcome: "failed", reason: "expired", pickedUpAt: null })).toBe(
      "Expired before portico-claude checked for messages.",
    );
    expect(taskLine({ ...HELD_TASK, outcome: "failed", reason: "expired" })).toBe(
      "Expired: no decision within 3 days.",
    );
    expect(taskLine(DENIED)).toBe("Not allowed by Chris.");
    expect(taskLine({ ...REVIEW, answer: { ...REVIEW.answer!, summary: null } })).toBe(
      "Review done",
    );
  });

  test("a task whose first message needed no reply: the line, the Sent step, no duration, and the tag on that message", () => {
    const steps = [
      { kind: "asked" as const, at: at(18, 2), by: null, decision: null },
      { kind: "picked_up" as const, at: at(18, 2), by: null, decision: null },
    ];
    const NOTE = task({
      id: "t-note",
      from: grok,
      to: codex,
      subject: "FYI: deploy window moved to Thursday",
      outcome: "done",
      noReplyNeeded: true,
      startedAt: at(18, 2),
      endedAt: at(18, 2),
      pickedUpAt: at(18, 2),
      steps,
    });
    const QUEUED = task({
      id: "t-queued",
      from: grok,
      to: codex,
      subject: "FYI: standup notes",
      noReplyNeeded: true,
      startedAt: at(18, 3),
      pickedUpAt: null,
      steps: [steps[0]!],
    });
    expect(taskLine(NOTE)).toBe("No reply needed. Picked up at 6:02 PM.");
    expect(taskLine(QUEUED)).toBe("No reply needed. Queued until codex checks for messages.");
    // An answer sent anyway is what the line shows, as on any task; so is an update.
    expect(taskLine({ ...NOTE, answer: REVIEW.answer })).toBe("Two bugs found, both fixed");
    expect(
      taskLine({
        ...QUEUED,
        pickedUpAt: at(18, 4),
        answer: { id: "m-u", subject: "On it", summary: null, final: false, createdAt: at(18, 5) },
      }),
    ).toBe("Update from codex: On it");
    // Held, denied or expired: today's words. Held: the line and the pill say whose decision it waits on, "you" for the reader.
    const heldFor = (you: boolean) => ({
      ...QUEUED,
      outcome: "needs_approval" as const,
      decides: { person: { id: "p-maya", name: "Maya", handle: "maya" }, you },
    });
    expect(taskLine(heldFor(false))).toBe("Held until Maya allows it.");
    expect(taskLine(heldFor(true))).toBe("Held until you allow it.");
    expect(renderTaskRow(state(), heldFor(false))).toContain(
      '<span class="pill pill-waiting">Waiting on Maya</span>',
    );
    expect(taskLine({ ...QUEUED, outcome: "failed", reason: "expired" })).toBe(
      "Expired before codex checked for messages.",
    );
    // A plain task's lines stay as they were.
    expect(taskLine({ ...QUEUED, noReplyNeeded: false })).toBe(
      "Queued until codex checks for messages.",
    );
    expect(taskLine({ ...NOTE, noReplyNeeded: false })).toBe("Answered.");

    const messages = [
      message({
        id: "m-note",
        from: grok,
        to: codex,
        subject: NOTE.subject,
        text: "Thursday 10:00.",
        createdAt: at(18, 2),
        noReplyNeeded: true,
      }),
    ];
    const plain = [
      message({
        id: "m1",
        from: grok,
        to: codex,
        subject: "Review request",
        text: "Please review the bots.",
        createdAt: at(9, 9),
      }),
      message({
        id: "m2",
        from: codex,
        to: grok,
        subject: "Review done",
        text: "Two bugs, both fixed.",
        createdAt: at(9, 17),
        noReplyNeeded: true,
      }),
    ];
    const today: TodayData = {
      ...TODAY,
      counts: { ...TODAY.counts, inProgress: 1, done: 2 },
      inProgress: [QUEUED],
      done: [NOTE, REVIEW],
    };
    const html = render(
      state({
        today,
        openTasks: {
          "t-note": { task: NOTE, messages },
          "t-review": { task: REVIEW, messages: plain },
        },
      }),
    );
    const t = text(html);
    inOrder(
      t,
      "In progress",
      "FYI: standup notes",
      "No reply needed. Queued until codex checks for messages.",
      "Done today",
      "FYI: deploy window moved to Thursday",
      "No reply needed. Picked up at 6:02 PM.",
    );
    // Sent, not Asked, and no Answered step; the plain task keeps Asked.
    expect(t).toContain(
      "Sent 6:02 PM Picked up by codex 6:02 PM chris-grokbot No reply needed 6:02 PM",
    );
    expect(t).toContain("Asked 9:09 AM Picked up by codex 9:09 AM Answered 9:17 AM");
    // The When column: no duration for a task that ended at pickup.
    expect(html).toContain('<span class="trow-when tnum">6:02 PM</span>');
    expect(html).toContain('<span class="trow-when tnum">9:09 AM, 8 min</span>');
    // The tag sits on each message that carried the flag, in an existing pill style, and on no other.
    const tag = '<span class="pill pill-event tmsg-tag">No reply needed</span>';
    expect(html.split(tag)).toHaveLength(3);
    expect(html.indexOf(tag)).toBeGreaterThan(html.indexOf('data-key="tm-m-note"'));
    expect(html.lastIndexOf(tag)).toBeGreaterThan(html.indexOf('data-key="tm-m2"'));
    expect(
      html.slice(html.indexOf('data-key="tm-m1"'), html.indexOf('data-key="tm-m2"')),
    ).not.toContain("No reply needed");
  });

  test("a held message that needs no reply is headed as a note on its card, which says no more about it", () => {
    const held = [{ ...HELD, noReplyNeeded: true }];
    const flagged = text(
      render(state({ held, today: { ...TODAY, decisions: { ...TODAY.decisions, held } } })),
    );
    inOrder(
      flagged,
      "chris-grokbot has a note for portico-claude",
      "Deploy the People export to staging",
      "Don't allow",
      "Allow",
    );
    // A note asks nothing, and the heading says so: the card has no line of its own about it. The page does.
    expect(flagged).not.toContain("wants to message");
    expect(flagged).not.toContain("No reply needed");
    // Any other held message keeps its heading.
    const asking = text(render(state()));
    inOrder(
      asking,
      "chris-grokbot wants to message portico-claude",
      "Deploy the People export to staging",
    );
    expect(asking).not.toContain("has a note for");
    expect(asking).not.toContain("No reply needed");
  });

  test("a description change names who made it: the agent itself, or the person", () => {
    const base = {
      id: "e1",
      at: at(9, 0),
      kind: "description_changed" as const,
      agent: ref(grok),
      other: null,
      person: CHRIS,
    };
    expect(eventText({ ...base, detail: { by: "agent" } })).toEqual({
      tag: "Setting",
      line: "Description of chris-grokbot changed",
      who: "chris-grokbot",
    });
    expect(eventText({ ...base, detail: { by: "person" } }).who).toBe("Chris");
  });

  test("wake-ups stopping is one calm entry by Portico, with no warning", () => {
    const entry = {
      id: "e2",
      at: at(9, 0),
      kind: "wake_stopped" as const,
      agent: ref(grok),
      other: null,
      person: null,
      detail: { via: "events" },
    };
    expect(eventText(entry)).toEqual({
      tag: "Wake-ups",
      line: "Wake-ups stopped for chris-grokbot",
      who: "Portico",
    });
  });
});

// ---- the pages the server sends ----

async function setup() {
  const p = makePortico();
  const chris = await addOwner(p);
  const maya = await addMember(p, "Maya Okafor");
  const grokAgent = addAppAgent(p, chris, "grok", { kind: "grok-bot" }).agent;
  const museAgent = addAppAgent(p, chris, "muse", { approvalRequired: true }).agent;
  const dotAgent = addAppAgent(p, maya, "maya-dot", { kind: "dots" }).agent;
  const { computer } = addComputer(p, chris);
  const dialogSession = addSession(p, computer, { repo: "dialog" }).agent;
  const held = p.messages.send(grokAgent, {
    to: "muse",
    subject: "Flights to Denver",
    text: "Found three flights under $400.",
  }).message;
  const chrisOnly = p.messages.send(dialogSession, {
    to: "grok",
    subject: "Webhook retries",
    text: "Three tries with backoff.",
  }).message;
  // grok and maya-dot share a workspace; Chris's other agents stay in Chris's own.
  together(p, grokAgent, dotAgent);
  const shared = p.messages.send(dotAgent, {
    to: "chris/grok",
    subject: "Weekly status",
    text: "The status page is current.",
  }).message;
  return {
    p,
    chris,
    maya,
    owner: signIn(p, chris),
    member: signIn(p, maya),
    grokAgent,
    museAgent,
    dotAgent,
    held,
    chrisOnly,
    shared,
  };
}

function firstData(html: string): Record<string, any> {
  const match = html.match(/<script type="application\/json" id="first-data">([\s\S]*?)<\/script>/);
  expect(match).not.toBeNull();
  return JSON.parse(match![1]!);
}

describe("the pages", () => {
  test("signed out, each page goes to sign in and comes back", async () => {
    const { p } = await setup();
    for (const path of ["/activity", "/a/a1"]) {
      const res = await p.app.request(path);
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe(`/sign-in?next=${encodeURIComponent(path)}`);
    }
    // The first page is the sign-in page itself, with no redirect. /sign-in answers the same page.
    const first = await p.app.request("/");
    expect(first.status).toBe(200);
    expect(await first.text()).toBe(await (await p.app.request("/sign-in")).text());
  });

  test("a claim still waiting for approval goes to the invite page", async () => {
    const { p } = await setup();
    const priya = await addMember(p, "Priya", "pending");
    const res = await p.app.request("/", { headers: { cookie: signIn(p, priya) } });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/invite");
  });

  test("Today carries its first data in the person API's shapes, and the first render", async () => {
    const { p, owner, held } = await setup();
    const res = await p.app.request("/", { headers: { cookie: owner } });
    expect(res.status).toBe(200);
    const html = await res.text();
    const data = firstData(html);
    const api = async (path: string) =>
      (await p.app.request(path, { headers: { cookie: owner } })).json();
    expect(data.page).toBe("home");
    expect(data.route).toEqual({ page: "today" });
    expect(data.me).toEqual((await api("/api/me")).person);
    expect(data.agents).toEqual((await api("/api/agents")).agents);
    expect(data.approvals).toEqual(await api("/api/approvals"));
    expect(data.today).toEqual(
      await api(`/api/today?since=${encodeURIComponent(data.today.since)}`),
    );
    expect(data.approvals.held.map((m: { id: string }) => m.id)).toEqual([held.id]);
    expect(html).toContain("<title>Today on Portico</title>");
    expect(html).toContain('<script type="module" src="/assets/app.js">');
    expect(html).toContain('href="/assets/app.css"');
    expect(html).toContain("Flights to Denver");
    expect(copyProblems(visibleCopy(html))).toEqual([]);
  });

  test("Activity and an agent's page carry their tasks; an unknown agent goes to Today", async () => {
    const { p, owner, grokAgent } = await setup();
    const api = async (path: string) =>
      (await p.app.request(path, { headers: { cookie: owner } })).json();
    const activityHtml = await (
      await p.app.request("/activity", { headers: { cookie: owner } })
    ).text();
    const activity = firstData(activityHtml);
    expect(activity.route).toEqual({ page: "activity" });
    expect(activity.tasks).toEqual(await api("/api/tasks"));
    expect(activityHtml).toContain("Webhook retries");
    expect(copyProblems(visibleCopy(activityHtml))).toEqual([]);
    const agentHtml = await (
      await p.app.request(`/a/${grokAgent.id}`, { headers: { cookie: owner } })
    ).text();
    const agentPage = firstData(agentHtml);
    expect(agentPage.route).toEqual({ page: "agent", id: grokAgent.id });
    expect(agentPage.agentPage).toEqual(await api(`/api/agents/${grokAgent.id}`));
    expect(agentPage.tasks).toEqual(await api(`/api/tasks?agent=${grokAgent.id}`));
    expect(agentHtml).toContain("<title>grok on Portico</title>");
    expect(copyProblems(visibleCopy(agentHtml))).toEqual([]);
    const unknown = await p.app.request("/a/nobody", { headers: { cookie: owner } });
    expect(unknown.headers.get("location")).toBe("/");
  });

  test("a member sees the agents sharing a workspace, only tasks with the member's agents, and no invite link", async () => {
    const { p, member, shared } = await setup();
    const html = await (await p.app.request("/activity", { headers: { cookie: member } })).text();
    const data = firstData(html);
    expect(data.agents.map((a: { name: string }) => a.name).sort()).toEqual(["grok", "maya-dot"]);
    expect(data.tasks.tasks.map((t: { id: string }) => t.id)).toEqual([shared.id]);
    expect(data.approvals.held).toEqual([]);
    expect(html).not.toContain("Invite a person");
  });

  test("the browser modules, styles and agent icons are served", async () => {
    const p = makePortico();
    const modules = [
      "app.js",
      "render/common.js",
      "render/home.js",
      "render/nav.js",
      "render/today.js",
      "render/activity.js",
    ];
    for (const path of [...modules, "render/agent.js", "render/tasks.js", "render/settings.js"]) {
      const res = await p.app.request(`/assets/${path}`);
      expect(res.headers.get("content-type")).toContain("text/javascript");
      const body = await res.text();
      // Type-only imports are erased, so the browser never asks for render/types.js.
      expect(body).not.toContain("types.js");
    }
    expect((await p.app.request("/assets/app.css")).headers.get("content-type")).toContain(
      "text/css",
    );
    for (const kind of [
      "claude-code",
      "codex",
      "muse",
      "grok-bot",
      "dots",
      "claude-duet",
      "other",
    ]) {
      expect((await p.app.request(`/assets/icons/${kind}.svg`)).headers.get("content-type")).toBe(
        "image/svg+xml",
      );
    }
  });
});

describe("the Add agent sheet", () => {
  const add = (over: Partial<AddState> = {}): AddState => ({
    copied: null,
    stage: "pick",
    joined: null,
    joinedComputer: null,
    ...over,
  });
  const ctx = {
    publicUrl: "https://portico.example.com",
    now: Date.parse("2026-10-27T12:00:00.000Z"),
  };

  test("one link to copy, where it can be pasted, and why only there; no secret", () => {
    const html = renderAddSheet(add(), ctx);
    const t = text(html);
    expect(t).toContain("One link for any agent.");
    expect(t).toContain(
      "Paste this link into the agent you want on Portico. It walks you through the rest.",
    );
    expect(html).toContain('value="https://portico.example.com/join"');
    expect(html.match(/data-action="add-copy/g)).toHaveLength(1);
    inOrder(
      t,
      "Paste it here",
      "ChatGPT",
      "In a Dot, or add it in Settings",
      "Claude",
      "In Claude Duet",
      "Claude Code or Codex",
      "On your computer. Codex in a terminal.",
      "Muse, Grok Bot or another app",
      "In a chat with it",
      "Why only these?",
    );
    expect(html).toContain(
      'href="https://portico.example.com/join#why" target="_blank" rel="noopener"',
    );
    for (const kind of ["claude-code", "codex", "muse", "grok-bot", "dots", "claude-duet"])
      expect(html).toContain(`/assets/icons/${kind}.svg`);
    // Nothing here is a credential: the agent asks, the person allows the join on one page and gives the agent the code the page shows.
    expect(html).not.toMatch(/share#/);
    expect(t).not.toMatch(/works once|expires/i);
    expect(t).not.toContain("Waiting for your agent");
    expect(copyProblems(visibleCopy(html))).toEqual([]);
  });

  test("waits once the link is copied, then says what joined, and the card follows the agent while it is open", () => {
    const copied = renderAddSheet(add({ copied: "link" }), ctx);
    expect(text(copied)).toContain("Waiting for your agent");
    expect(copied.match(/Copied/g)).toHaveLength(1);
    const joined = add({ stage: "joined", joined: { ...grok, lastSeen: null } });
    expect(text(renderAddSheet(joined, ctx))).toContain(`${grok.display} joined.`);
    // The page's own list has the newer word: the card shows it.
    const later = text(
      renderAddSheet(joined, {
        ...ctx,
        agents: [{ ...grok, lastSeen: "2026-10-27T11:59:00.000Z" }],
      }),
    );
    expect(later).toContain(`${grok.display} joined.`);
    expect(later).toContain("Available.");
    const computer = text(renderAddSheet(add({ stage: "joined", joinedComputer: "macbook" }), ctx));
    expect(computer).toContain("The computer macbook joined.");
    expect(computer).toContain("Sessions started there show up as agents.");
    expect(computer).not.toContain("Join Portico at");
    expect(copyProblems(computer)).toEqual([]);
  });
});

describe("a session's status, as its plugin reports it", () => {
  const REPORTED = {
    startedAt: null,
    state: "paused" as const,
    at: at(9, 12),
    until: new Date(2026, 9, 27, 14, 0).toISOString(),
    model: "claude-fable-5-2",
    contextTokens: 412_000,
    contextWindow: 1_000_000,
    contextPercent: 86,
    lastTurnAt: at(9, 7),
    pluginVersion: "0.17.0",
    newerPlugin: "0.17.1",
    claudeCodeVersion: "2.1.334",
  };
  const paused = {
    ...claude,
    status: "idle" as const,
    state: "paused" as const,
    doing: null,
    reported: [REPORTED],
  };

  test("one vocabulary for the states, wherever the agent shows", () => {
    expect(agentState(paused, NOW).label).toBe("Paused on its usage limit");
    expect(agentState({ ...claude, state: "not_responding" }, NOW).label).toBe("Not responding");
    expect(agentState({ ...claude, state: "blocked" }, NOW).label).toBe("Blocked");
    expect(agentState({ ...claude, state: "not_running", status: "offline" }, NOW)).toMatchObject({
      label: "Not running",
      online: false,
    });
  });

  test("the agent's page: a block headed with where it came from, under the status line", () => {
    const t = text(
      render(state({ agents: [paused, grok], route: { page: "agent", id: paused.id } })),
    );
    inOrder(
      t,
      "Paused on its usage limit",
      "Reported by the plugin on macbook",
      "Paused on its usage limit until about 2:00 PM",
      "Model claude-fable-5-2 · Context 412,000 tokens (86% of 1M) · Last turn finished at 9:07 AM",
      "Plugin 0.17.0 (0.17.1 is out: restart the session) · Claude Code 2.1.334",
    );
    // Without the status line add-on: tokens only. With nothing reported: no block.
    const plain = {
      ...paused,
      state: "working" as const,
      reported: [
        {
          ...REPORTED,
          state: "working" as const,
          contextWindow: null,
          contextPercent: null,
          newerPlugin: null,
        },
      ],
    };
    const t2 = text(render(state({ agents: [plain], route: { page: "agent", id: plain.id } })));
    expect(t2).toContain(
      "Model claude-fable-5-2 · Context 412,000 tokens · Last turn finished at 9:07 AM",
    );
    expect(t2).toContain("Plugin 0.17.0 · Claude Code 2.1.334");
    expect(t2).not.toContain("Paused");
    expect(render(state({ route: { page: "agent", id: claude.id } }))).not.toContain(
      "Reported by the plugin",
    );
    // Its plugin went silent with the session still open.
    const silent = {
      ...paused,
      state: "not_responding" as const,
      reported: [{ ...REPORTED, state: "not_responding" as const }],
    };
    inOrder(
      text(render(state({ agents: [silent], route: { page: "agent", id: silent.id } }))),
      "Not responding",
      "Reported by the plugin on macbook",
      "Not responding: nothing from its plugin since 9:12 AM",
    );
  });

  test("two sessions in the folder: a block each on the page, oldest first, told apart by when each started", () => {
    const one = {
      ...REPORTED,
      startedAt: at(8, 2),
      state: "working" as const,
      contextTokens: 100_000,
      contextPercent: 10,
    };
    const two = { ...REPORTED, startedAt: at(9, 2), state: "paused" as const };
    const both = { ...paused, state: "working" as const, reported: [one, two] };
    const t = text(render(state({ agents: [both], route: { page: "agent", id: both.id } })));
    inOrder(
      t,
      "portico-claude, 2 sessions",
      "Session started 8:02 AM, reported by the plugin on macbook",
      "Working",
      "Context 100,000 tokens (10% of 1M)",
      "Session started 9:02 AM, reported by the plugin on macbook",
      "Paused on its usage limit until about 2:00 PM",
      "Context 412,000 tokens (86% of 1M)",
    );
    // Today: any session at 80% or more has its line, naming the session; one below it has none.
    const today = text(render(state({ agents: [both] })));
    expect(today).toContain(
      "portico-claude: Context 86% full in the session started 9:02 AM, reported by the plugin on macbook.",
    );
    expect(today).not.toContain("10% full");
    const full = text(
      render(state({ agents: [{ ...both, reported: [{ ...one, contextPercent: 90 }, two] }] })),
    );
    expect(full).toContain("Context 90% full in the session started 8:02 AM");
    expect(full).toContain("Context 86% full in the session started 9:02 AM");
  });

  test("Today says so only when the context is nearly full; the agent list shows the state alone", () => {
    const html = render(state({ agents: [paused, grok] }));
    expect(text(html)).toContain(
      "portico-claude: Context 86% full, reported by the plugin on macbook.",
    );
    expect(html).not.toContain("claude-fable-5-2");
    expect(
      render(state({ agents: [{ ...paused, reported: [{ ...REPORTED, contextPercent: 41 }] }] })),
    ).not.toContain("full, reported");
  });
});
