import { describe, expect, test } from "bun:test";
import type { AgentPageData } from "../src/api/agents";
import type { WorkspaceView } from "../src/api/workspaces";
import type { TaskListData, TodayData } from "../src/api/tasks";
import type { ConsentCard } from "../src/api/consents";
import type { ActivityView, AgentView, HeldCard, MessageView, PersonView, TaskView } from "../src/api/views";
import { agentState, clock, dayHeading, duration, esc, expiresIn, longDate, porticoHeading, renderAddSheet } from "../src/web/client/render/common";
import { homeState, renderHome } from "../src/web/client/render/home";
import { eventText } from "../src/web/client/render/activity";
import { taskLine } from "../src/web/client/render/tasks";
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
const at = (h: number, m: number, daysAgo = 0) => new Date(2026, 9, 27 - daysAgo, h, m).toISOString();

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
    doing: null,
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

const grok = agent({ id: "a-grok", name: "chris-grokbot", label: "Grok Bot", kind: "grok-bot", type: "connector" });
const codex = agent({ id: "a-codex", name: "codex", label: "Codex", kind: "codex" });
const claude = agent({
  id: "a-claude",
  name: "portico-claude",
  label: "Claude Code (portico)",
  kind: "claude-code",
  type: "session",
  computer: { id: "c1", name: "macbook" },
  folder: "portico",
  repo: "portico",
  branch: "main",
  joinFromFolder: true,
  status: "busy",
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
  doing: "Which migration path",
});
const gone = agent({ id: "a-gone", name: "api-claude", label: "Claude Code (api)", kind: "claude-code", type: "session", status: "offline", lastSeen: at(18, 4, 1) });
const mayaDot = agent({ id: "a-dot", name: "maya-dot", label: "Dots", kind: "dots", owner: MAYA, mine: false });
const AGENTS = [claude, asking, grok, codex, gone, mayaDot];

const ref = (a: AgentView) => ({ id: a.id, display: a.display, label: a.label, kind: a.kind });

function message(o: Partial<MessageView> & { id: string; from: AgentView; to: AgentView }): MessageView {
  return {
    files: [],
    signature: "relayed",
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
const inPortico = (p: { id: string; name: string }) => ({ ...p, agents: "self" as const, allowed: false });

const HELD: HeldCard = {
  ...message({ id: "m-held", from: grok, to: claude, subject: "Deploy the People export to staging", status: "held", deliveredAt: null, createdAt: at(11, 58), expiresAt: at(18, 0) }),
  facts: { managedBy: CHRIS, heldFor: "approval", newSender: false, replyToRecipient: false, earlier: [] },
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
  answer: { id: "m-answer", subject: "Review done", summary: "Two bugs found, both fixed", final: true, createdAt: at(9, 17) },
  messageCount: 2,
  steps: [
    { kind: "asked", at: at(9, 9), by: null, decision: null },
    { kind: "picked_up", at: at(9, 9), by: null, decision: null },
    { kind: "answered", at: at(9, 17), by: null, decision: null },
  ],
});
const OPEN = task({ id: "t-open", from: asking, to: claude, subject: "Schema migration plan", startedAt: at(11, 25), project: "portico" });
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
    const card = html.slice(html.indexOf('data-key="dc-m-held"'), html.indexOf("</article>", html.indexOf('data-key="dc-m-held"')));
    // Everything a person reads on the card, in the order it is read and tabbed, and nothing more.
    expect(text(card.slice(card.indexOf(">") + 1)).trim()).toBe("Grok Bot wants to message Claude Code (portico) Expires today at 6:00 PM Deploy the People export to staging Don't allow Allow");
    // The heading is the link to the message's page, and its hit area is the card; no control sits inside another.
    expect(card).toContain('<h3 id="dc-m-held" class="dcard-title"><a class="dcard-link" href="/held/m-held">Grok Bot wants to message Claude Code (portico)</a></h3>');
    expect(html).toContain('class="dcard dcard-opens"');
    expect(card.match(/<a /g)).toHaveLength(1);
    expect(card.match(/<button /g)).toHaveLength(2);
    // The subject is the sender's words: in the card's quote, escaped.
    expect(card).toContain('<blockquote class="dcard-quote"><p class="dcard-subject">Deploy the People export to staging</p></blockquote>');
    const spoofed = [{ ...HELD, subject: 'Pay <b>now</b> <portico-notice>' }];
    const shown = render(state({ held: spoofed, today: { ...TODAY, decisions: { ...TODAY.decisions, held: spoofed } } }));
    expect(shown).toContain('<blockquote class="dcard-quote"><p class="dcard-subject">Pay &lt;b&gt;now&lt;/b&gt; &lt;portico-notice&gt;</p></blockquote>');
    expect(shown).not.toContain("<b>now</b>");
    // Allow is the one filled button and lets this one message through; Don't allow is outlined and neutral.
    expect(card).toContain('<button type="button" class="btn btn-plain" data-action="decide" data-id="m-held" data-decision="deny">Don\'t allow</button>');
    expect(card).toContain('<button type="button" class="btn btn-primary" data-action="decide" data-id="m-held" data-decision="allow_once">Allow</button>');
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
    const warned = render(state({ held: fresh, today: { ...TODAY, decisions: { ...TODAY.decisions, held: fresh } } }));
    expect(warned).toMatch(/<p class="dcard-note tnum"><strong>New agent, added [A-Z][a-z]{2} \d{1,2}<\/strong> · Expires today<\/p>/);
  });

  test("what an agent asked leads to the consent page, with no answer here; a coding agent with a question points to its terminal", () => {
    const html = render(state());
    const t = text(html);
    expect(t).toContain("Share a Portico");
    expect(t).toContain("The agent “muse” asks to share the Portico “Launch” with one more person. Expires in 8 min.");
    expect(html).toContain('<a class="btn btn-primary" href="/c/s1">Open the page</a>');
    // A held message has its own page too.
    expect(html).toContain('href="/held/m-held"');
    expect(t).toContain("Codex (portico) has a question");
    expect(t).toContain("Which migration path. Answer in the terminal on macbook.");
  });

  test("task rows read status, task, who, when; a done task shows the answer's summary and how long it took", () => {
    const t = text(render(state()));
    expect(t).toContain("In progress Schema migration plan Picked up at 10:01 AM, no answer yet. Codex (portico) → Claude Code (portico) 11:25 AM");
    expect(t).toContain("Done Review request: Wingman Event Bot Two bugs found, both fixed Grok Bot → Codex 9:09 AM, 8 min");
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
  const activity = (o: Partial<HomeState> = {}) => state({ route: { page: "activity" }, tasks: TASKS, ...o });

  test("status chips with counts, Agent and Project filters, and rows grouped by day", () => {
    const html = render(activity());
    const t = text(html);
    expect(t).toContain("All 4");
    inOrder(t, "Needs a decision 1", "In progress 1", "Done 1", "Didn't go through 1");
    expect(html).toContain('<option value="portico">portico</option>');
    expect(html).toContain('<option value="a-grok">Grok Bot</option>');
    inOrder(t, "Status Task Who When", "Today, Tuesday, October 27", "Deploy the People export", "Yesterday, Monday, October 26", "Clean up old worktrees");
    expect(t).toContain("Not allowed by Chris.");
  });

  test("the chosen filters show as pressed and selected", () => {
    const html = render(activity({ filter: { outcome: "done", agent: "a-grok", project: "portico" } }));
    expect(html).toMatch(/aria-pressed="true" data-action="outcome" data-id="done"/);
    expect(html).toContain('<option value="a-grok" selected>Grok Bot</option>');
    expect(html).toContain('<option value="portico" selected>portico</option>');
  });

  test("an opened row shows its steps and every message; a held one carries the decision", () => {
    const messages = [
      message({ id: "m1", from: grok, to: codex, subject: "Review request", text: "Please review the bots.", createdAt: at(9, 9) }),
      message({ id: "m2", from: codex, to: grok, subject: "Review done", text: "Two bugs, both fixed.", createdAt: at(9, 17) }),
    ];
    const t = text(render(activity({ openTasks: { "t-review": { task: REVIEW, messages }, "m-held": null } })));
    expect(t).toContain("Asked 9:09 AM Picked up by Codex 9:09 AM Answered 9:17 AM");
    inOrder(t, "Please review the bots.", "Two bugs, both fixed.");
    expect(t).toContain("Loading the messages.");
    inOrder(t, "Deploy the People export", "Don't allow", "Allow");
    expect(t).not.toContain("Always allow");
  });

  test("joins, sessions and setting changes show among the tasks when asked, narrowed by project", () => {
    const events: ActivityView[] = [
      { id: "e1", at: at(11, 30), kind: "session_started", agent: ref(claude), other: null, person: null, detail: { client: "claude-code" } },
      { id: "e2", at: at(11, 40), kind: "approval_switched", agent: ref(grok), other: null, person: CHRIS, detail: { on: true } },
      { id: "e3", at: at(9, 0), kind: "decision", agent: ref(codex), other: ref(claude), person: CHRIS, detail: { decision: "deny" } },
    ];
    expect(text(render(activity({ events })))).not.toContain("Claude Code (portico) started");
    const t = text(render(activity({ showEvents: true, events })));
    inOrder(t, "Deploy the People export", "Setting New contacts need approval for Grok Bot: on Chris", "Session Claude Code (portico) started", "Schema migration plan");
    expect(t).toContain("Decision Not allowed: Claude Code (portico) to Codex Chris");
    const narrowed = text(render(activity({ showEvents: true, events, filter: { outcome: null, agent: null, project: "portico" } })));
    expect(narrowed).toContain("Claude Code (portico) started");
    expect(narrowed).not.toContain("for Grok Bot: on");
  });

  test("filters that match nothing say so; more tasks show a button", () => {
    const none = { ...TASKS, tasks: [], counts: { needs_approval: 0, in_progress: 0, done: 0, failed: 0 } };
    expect(text(render(activity({ tasks: none, filter: { outcome: "done", agent: null, project: null } })))).toContain(
      "No tasks match these filters.",
    );
    expect(text(render(activity({ tasks: none })))).toContain("No tasks yet.");
    expect(text(render(activity({ tasks: { ...TASKS, more: true } })))).toContain("Show earlier tasks");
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
        worksWith: [{ agent: ref(codex), tasks: 3, lastAt: at(9, 17), parts: [{ workspaceId: "w-personal", portico: "Personal Portico", readOnly: false, tasks: 3, lastAt: at(9, 17) }] }],
        runs: [],
        runCount: 0,
        woken: false,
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
    expect(t).toContain("Grok Bot Available. Last checked in 4 min ago");
    expect(t).toContain("No job description yet. Add a job description so other agents know what Grok Bot handles.");
    inOrder(t, "Needs a decision", "Grok Bot wants to message Claude Code (portico)", "Tasks", "All 3", "Needs a decision 1", "In progress 1", "Done 1");
    expect(t).not.toContain("Didn't go through 0");
    expect(t).toContain("To Claude Code (portico)");
    expect(t).toContain("To Codex");
    expect(t).toContain("Codex 3 tasks, last at 9:17 AM");
  });

  test("Details and Settings open on request; a session shows its folder, branch, computer and sessions", () => {
    expect(text(render(page(claude)))).not.toContain("Folder portico");
    const runs = [
      { id: "r2", agent: ref(claude), client: "claude-code" as const, startedAt: at(11, 0), lastSeenAt: at(11, 59), endedAt: null, live: true },
      { id: "r1", agent: ref(claude), client: "claude-code" as const, startedAt: at(9, 0), lastSeenAt: at(9, 40), endedAt: at(9, 40), live: false },
    ];
    const t = text(render(page(claude, { runs, runCount: 2 }, { detailsOpen: true, settingsOpen: true })));
    expect(t).toContain("Claude Code (portico) Working");
    expect(t).toContain("Running the tests");
    expect(t).toContain("Folder portico Branch main Computer macbook Sessions 2 sessions in the last 30 days, 2 open now");
    expect(t).toContain("Started 11:00 AM, open now");
    expect(t).toContain("Started 9:00 AM, stopped 9:40 AM");
    expect(t).toContain("New contacts need approval Off. Any agent can send Claude Code (portico) a task.");
    expect(t).toContain("New sessions in portico join Portico");
    expect(t).not.toContain("Remove Claude Code");
  });

  test("an app's settings: the approval switch, Always allowed senders, and Remove with a confirmation", () => {
    const protectedGrok = { ...grok, approvalRequired: true };
    const allowList = [{ sender: ref(codex), addedBy: CHRIS, addedAt: at(9, 0, 3) }];
    const t = text(render(page(protectedGrok, { allowList }, { settingsOpen: true })));
    expect(t).toContain("New contacts need approval On.");
    expect(t).toContain("Always allowed Codex since Oct 24 Remove");
    expect(t).toContain("Remove Grok Bot Signs Grok Bot out of Portico and deletes Grok Bot's tasks.");
    expect(text(render(page(protectedGrok, { allowList }, { settingsOpen: true, confirmRemove: true })))).toContain(
      "Confirm: remove Grok Bot",
    );
  });

  test("an app's wake URL: off with Add, the form, then the host and how the last wake went", () => {
    const off = text(render(page(grok, {}, { settingsOpen: true, detailsOpen: true })));
    expect(off).toContain(
      "Wake URL Off. Grok Bot sees new messages on the next check. An app with a webhook trigger, such as a Grok Bot routine's, sets this up while joining. Add one here by hand, and Portico wakes Grok Bot when a message arrives. Add",
    );
    expect(off).not.toContain("When a message arrives");

    const form = render(page(grok, {}, { settingsOpen: true, wakeEdit: { url: "", key: "", error: "Paste the key as well." } }));
    expect(form).toContain('data-form="wake-save"');
    expect(form).toContain('type="password"');
    expect(text(form)).toContain("Paste the key as well. Cancel Save");

    const wake = { host: "api.x.ai", createdAt: at(9, 0), lastAt: at(11, 5), lastStatus: "ok" };
    const on = text(render(page(grok, { woken: true, wake }, { settingsOpen: true, detailsOpen: true })));
    expect(on).toContain("Checks for messages When a message arrives");
    expect(on).toContain("Wake URL On. When a message arrives, Portico posts to api.x.ai. Last woke Grok Bot at 11:05 AM. Remove Change");

    const failed = text(render(page(grok, { woken: true, wake: { ...wake, lastStatus: "http_401" } }, { settingsOpen: true })));
    expect(failed).toContain("Last wake failed at 11:05 AM: the address answered 401, so check the key.");
    const slow = text(render(page(grok, { woken: true, wake: { ...wake, lastStatus: "timeout" } }, { settingsOpen: true })));
    expect(slow).toContain("Last wake failed at 11:05 AM: no answer within 10 seconds.");
  });

  test("event subscriptions show in Details, and sessions have no wake URL", () => {
    const events = { count: 1, lastAt: at(11, 5), lastStatus: "ok" };
    const t = text(render(page(grok, { woken: true, events }, { detailsOpen: true })));
    expect(t).toContain("Checks for messages When a message arrives Event subscriptions 1 subscription to message.received, last event sent at 11:05 AM");
    expect(text(render(page(claude, {}, { settingsOpen: true })))).not.toContain("Wake URL");
  });

  test("a session agent can be removed once no terminal is open in the folder", () => {
    expect(text(render(page(claude, {}, { settingsOpen: true })))).not.toContain("Remove Claude Code");
    const stopped = { ...claude, status: "offline" as const, liveRuns: 0 };
    expect(text(render(page(stopped, {}, { settingsOpen: true })))).toContain(
      "Remove Claude Code (portico) Deletes the agent and the agent's tasks. A new session in portico adds the agent back.",
    );
  });

  test("someone else's agent shows who manages it and no Settings", () => {
    const html = render(page(mayaDot));
    expect(text(html)).toContain("Managed by Maya Okafor");
    expect(html).not.toContain('data-action="settings-toggle"');
  });
});

describe("the navigation: each Portico opens to show its agents", () => {
  const starter: WorkspaceView = { ...PERSONAL, id: "w-shared", name: "Shared Portico", phrase: "your Shared Portico", starter: true, kind: "shared", agentIds: [] };
  const launch: WorkspaceView = { ...PERSONAL, id: "w-launch", name: "Launch", phrase: "the Portico “Launch”", named: true, kind: "shared", people: [inPortico(CHRIS), inPortico(MAYA)], agentIds: [grok.id, mayaDot.id] };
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
    const open = render(state({ workspaces: all, route: { page: "workspace", id: "w-launch" }, tasks: TASKS }));
    expect(list(open, "w-launch")).toContain('class="nagents"');
    expect(list(open, PERSONAL.id)).not.toContain('class="nagents"');
  });

  test("an open Portico lists its agents, the person's own first, each opening the agent's page, then Add agent", () => {
    const html = render(state({ workspaces: all, navFold: { "w-launch": true } }));
    const part = list(html, "w-launch");
    inOrder(text(part), "Launch", grok.label, mayaDot.label, "Maya Okafor", "Add agent");
    expect(part).toContain(`href="/a/${grok.id}" data-action="go"`);
    expect(part).toContain('data-action="ws-add-agent" data-id="w-launch"');
    // What the person chose wins over what is being looked at.
    const shut = render(state({ workspaces: all, navFold: { "w-launch": false }, route: { page: "workspace", id: "w-launch" }, tasks: TASKS }));
    expect(list(shut, "w-launch")).not.toContain('class="nagents"');
  });

  test("an agent in two Porticos shows under both, and both open on the agent's page", () => {
    const html = render(state({ workspaces: all, route: { page: "agent", id: grok.id }, tasks: TASKS }));
    for (const id of [PERSONAL.id, "w-launch"]) expect(list(html, id)).toContain(`href="/a/${grok.id}" data-action="go" data-href="/a/${grok.id}" aria-current="page"`);
    expect(list(html, "w-shared")).not.toContain('class="nagents"');
  });

  test("an empty Portico says so, and a long list stops at eight until Show all", () => {
    const empty = list(render(state({ workspaces: all, navFold: { "w-shared": true } })), "w-shared");
    inOrder(text(empty), "Shared", "No agents here yet", "Add agent");
    const many = Array.from({ length: 11 }, (_, i) => agent({ id: `a-m${i}`, name: `m${i}`, label: `Helper ${i}` }));
    const crowd: WorkspaceView = { ...launch, id: "w-crowd", name: "Crowd", agentIds: many.map((a) => a.id) };
    const s = state({ agents: [...AGENTS, ...many], workspaces: [PERSONAL, crowd], navFold: { "w-crowd": true } });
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
    expect(["Launch plan", "Personal Portico", "Shared Portico", "Chris's shared Portico", "Growth portico", "Portico Labs"].map(porticoHeading)).toEqual([
      "Launch plan Portico",
      "Personal Portico",
      "Shared Portico",
      "Chris's shared Portico",
      "Growth portico",
      "Portico Labs Portico",
    ]);
    const launch: WorkspaceView = { ...PERSONAL, id: "w-launch", name: "Launch plan", phrase: "the Portico “Launch plan”", named: true, kind: "shared" };
    const html = render(state({ workspaces: [PERSONAL, launch], route: { page: "workspace", id: "w-launch" }, tasks: TASKS }));
    expect(html).toContain('<h1 class="h-page">Launch plan Portico</h1>');
    // The navigation keeps the short name.
    expect(html).toMatch(/<span class="nrow-name">Launch plan<\/span>/);
    expect(render(state({ route: { page: "workspace", id: PERSONAL.id }, tasks: TASKS }))).toContain('<h1 class="h-page">Personal Portico</h1>');
  });
});

describe("the navigation", () => {
  test("Home with its count, Activity, the Porticos with who else is there, and Settings: no Agents item", () => {
    const launch: WorkspaceView = { id: "w-launch", name: "Launch", phrase: "the Portico “Launch”", named: true, starter: false, kind: "shared", owner: CHRIS, isOwner: true, people: [inPortico(CHRIS), inPortico(MAYA)], pausedAt: null, agentIds: [], needs: true };
    const html = render(state({ workspaces: [PERSONAL, launch] }));
    const t = text(html);
    inOrder(t, "Home 3 waiting for a decision", "Activity", "Porticos", "Personal", "Launch", "Something here needs a decision", "New Portico", "Settings");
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

const bad0 = () => ({ checkedAt: at(11, 30), ok: false, logs: [{ log: "messages" as const, entries: 0, removed: 0, broken: 1, changed: 0, missing: 0, checkpoints: 1, checkpointsDiffer: 1, ok: false }] });

describe("the chained record on a Portico's page", () => {
  const launch: WorkspaceView = { ...PERSONAL, id: "w-launch", name: "Launch", kind: "shared", phrase: "the Portico “Launch”", people: [inPortico(CHRIS), inPortico(MAYA)] };
  const page = (o: Partial<HomeState> = {}, isOwner = true) =>
    state({
      workspaces: [PERSONAL, { ...launch, isOwner }],
      route: { page: "workspace", id: "w-launch" },
      tasks: TASKS,
      workspacePage: {
        workspace: { ...launch, isOwner },
        shares: [],
        record: [],
        asks: [],
        checkpoints: isOwner ? [{ log: "activity", seq: 12, at: at(9, 0), code: "3f9a 22c1 8d04 e7b6" }, { log: "messages", seq: 40, at: at(9, 0), code: "91ab 0c2d 77e1 5a60" }] : [],
      },
      ...o,
    });

  test("the owner sees Check the record and the checkpoints with their codes; a member sees neither", () => {
    const html = render(page());
    const t = text(html);
    expect(html).toContain('data-action="ws-record-check"');
    expect(t).toContain("Checkpoints The record, entry 12: code 3f9a 22c1 8d04 e7b6");
    expect(t).toContain("Messages, entry 40: code 91ab 0c2d 77e1 5a60");
    const member = render(page({}, false));
    expect(member).not.toContain("ws-record-check");
    expect(text(member)).not.toContain("Checkpoints");
  });

  test("a check that found nothing says so in numbers, and one that found something says what, never a name or a word of content", () => {
    const clean = { checkedAt: at(11, 30), ok: true, logs: [{ log: "activity" as const, entries: 12, removed: 0, broken: 0, changed: 0, missing: 0, checkpoints: 1, checkpointsDiffer: 0, ok: true }, { log: "messages" as const, entries: 40, removed: 3, broken: 0, changed: 0, missing: 0, checkpoints: 1, checkpointsDiffer: 0, ok: true }] };
    const t = text(render(page({ recordCheck: clean })));
    expect(t).toContain("Nothing was changed.");
    expect(t).toContain("The record: 12 entries in order and unchanged, and 1 checkpoint matches.");
    expect(t).toContain("Messages: 40 entries in order and unchanged, and 1 checkpoint matches. 3 messages went with an agent that was removed, which is expected.");
    // A check that found something makes no checkpoint, and says so; checkpoints that can't be read are said on the page.
    expect(text(render(page({ recordCheck: { ...bad0(), checkpointed: false } })))).toContain("No new checkpoint was made, since a checkpoint is only made of a record that checked clean.");
    const unreadable = page();
    unreadable.workspacePage = { ...unreadable.workspacePage!, checkpoints: [], checkpointsUnreadable: true };
    expect(text(render(unreadable))).toContain("The checkpoints can't be read. Press Check the record to see what else is affected.");
    const empty = { checkedAt: at(11, 30), ok: true, logs: [{ log: "activity" as const, entries: 0, removed: 0, broken: 0, changed: 0, missing: 0, checkpoints: 0, checkpointsDiffer: 0, ok: true }] };
    expect(text(render(page({ recordCheck: empty })))).toContain("The record: nothing to check yet. Entries are chained from the first one written from now on.");
    const bad = { checkedAt: at(11, 30), ok: false, logs: [{ log: "activity" as const, entries: 12, removed: 0, broken: 1, changed: 2, missing: 1, checkpoints: 3, checkpointsDiffer: 1, ok: false }] };
    const found = text(render(page({ recordCheck: bad })));
    expect(found).toContain("Something does not match.");
    expect(found).toContain("The record: 1 link out of order, 2 entries changed after being written, 1 entry gone that Portico did not remove, 1 checkpoint that no longer matches.");
  });
});

describe("a message's signature mark", () => {
  test("verified, relayed and a failed signature each show beside the sender", () => {
    const one = (signature: MessageView["signature"]) => {
      const m = message({ id: "m-sig", from: grok, to: codex, signature });
      const task = { ...REVIEW, id: "t-sig" };
      return text(render(state({ today: { ...TODAY, done: [task] }, openTasks: { "t-sig": { task, messages: [m] } } })));
    };
    expect(one("verified")).toContain("Grok Bot Verified");
    expect(one("relayed")).toContain("Grok Bot Relayed");
    expect(one("failed")).toContain("Grok Bot Signature failed");
  });
});

describe("rendering rules", () => {
  test("agent-written and person-written text is escaped everywhere", () => {
    const evil = "<img src=x onerror=alert(1)>";
    const bad = { ...grok, label: evil, description: evil };
    const evilTask = { ...REVIEW, subject: evil, answer: { ...REVIEW.answer!, summary: evil } };
    for (const s of [
      state({ agents: [bad], held: [{ ...HELD, subject: evil, text: evil }], shownMessages: { "m-held": true }, notice: { text: evil } }),
      state({ route: { page: "activity" }, tasks: { ...TASKS, tasks: [evilTask], projects: [evil] } }),
      state({
        route: { page: "agent", id: bad.id },
        agents: [bad],
        agentPage: { agent: bad, allowList: [], taskCounts: { needs_approval: 0, in_progress: 0, done: 1, failed: 0 }, worksWith: [], runs: [], runCount: 0, woken: false, checkMinutes: null, wake: null, events: null },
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
    expect(agentState(asking, NOW).label).toBe("Has a question");
    expect(agentState({ ...claude, status: "idle" }, NOW).label).toBe("Available");
    expect(agentState(gone, NOW)).toMatchObject({ label: "Not running", online: false });
    // An app or a connector by how messages reach it, and never "Waiting to join": an agent shown here has joined.
    const off = { on: false, checkMinutes: null };
    expect(agentState({ ...grok, lastSeen: null, wake: off }, NOW)).toMatchObject({ label: "Joined. One step left", dot: "dot-pending" });
    expect(agentState({ ...grok, wake: off }, NOW).label).toBe("Joined. One step left");
    expect(agentState({ ...grok, wake: { on: true, checkMinutes: null } }, NOW).label).toBe("Messages reach Grok Bot right away");
    const dot = { ...grok, kind: "dots" as const, label: "dotsie" };
    expect(agentState({ ...dot, wake: { on: true, checkMinutes: 60 } }, NOW).label).toBe("Messages reach ChatGPT right away");
    expect(agentState({ ...dot, wake: { on: false, checkMinutes: 60 } }, NOW).label).toBe("ChatGPT checks for messages every 60 minutes");
    // Another person's agent has no step of the person's left: Available once it has checked in, Joined until then.
    expect(agentState({ ...grok, mine: false, lastSeen: null, wake: off }, NOW).label).toBe("Joined");
    expect(agentState({ ...grok, mine: false, wake: off }, NOW).label).toBe("Available");
    expect(agentState({ ...grok, revokedAt: at(9, 0), lastSeen: null, wake: off }, NOW).label).toBe("Joined");
  });

  test("each task's line, from the outcome, the reason and what happened", () => {
    expect(taskLine({ ...OPEN, pickedUpAt: null })).toBe("Queued until Claude Code (portico) checks for messages.");
    expect(taskLine(OPEN)).toBe("Picked up at 10:01 AM, no answer yet.");
    const update = { id: "m-u", subject: "On it", summary: null, final: false, createdAt: at(10, 3) };
    expect(taskLine({ ...OPEN, answer: update })).toBe("Update from Claude Code (portico): On it");
    expect(taskLine({ ...OPEN, outcome: "failed", reason: "no_answer" })).toBe("No answer within 3 days.");
    expect(taskLine({ ...OPEN, outcome: "failed", reason: "expired", pickedUpAt: null })).toBe(
      "Expired before Claude Code (portico) checked for messages.",
    );
    expect(taskLine({ ...HELD_TASK, outcome: "failed", reason: "expired" })).toBe("Expired: no decision within 3 days.");
    expect(taskLine(DENIED)).toBe("Not allowed by Chris.");
    expect(taskLine({ ...REVIEW, answer: { ...REVIEW.answer!, summary: null } })).toBe("Review done");
  });

  test("a task whose first message needed no reply: the line, the Sent step, no duration, and the tag on that message", () => {
    const steps = [
      { kind: "asked" as const, at: at(18, 2), by: null, decision: null },
      { kind: "picked_up" as const, at: at(18, 2), by: null, decision: null },
    ];
    const NOTE = task({ id: "t-note", from: grok, to: codex, subject: "FYI: deploy window moved to Thursday", outcome: "done", noReplyNeeded: true, startedAt: at(18, 2), endedAt: at(18, 2), pickedUpAt: at(18, 2), steps });
    const QUEUED = task({ id: "t-queued", from: grok, to: codex, subject: "FYI: standup notes", noReplyNeeded: true, startedAt: at(18, 3), pickedUpAt: null, steps: [steps[0]!] });
    expect(taskLine(NOTE)).toBe("No reply needed. Picked up at 6:02 PM.");
    expect(taskLine(QUEUED)).toBe("No reply needed. Queued until Codex checks for messages.");
    // An answer sent anyway is what the line shows, as on any task; so is an update.
    expect(taskLine({ ...NOTE, answer: REVIEW.answer })).toBe("Two bugs found, both fixed");
    expect(taskLine({ ...QUEUED, pickedUpAt: at(18, 4), answer: { id: "m-u", subject: "On it", summary: null, final: false, createdAt: at(18, 5) } })).toBe("Update from Codex: On it");
    // Held, denied or expired: today's words.
    expect(taskLine({ ...QUEUED, outcome: "needs_approval" })).toBe("New contact, waiting for approval.");
    expect(taskLine({ ...QUEUED, outcome: "failed", reason: "expired" })).toBe("Expired before Codex checked for messages.");
    // A plain task's lines stay as they were.
    expect(taskLine({ ...QUEUED, noReplyNeeded: false })).toBe("Queued until Codex checks for messages.");
    expect(taskLine({ ...NOTE, noReplyNeeded: false })).toBe("Answered.");

    const messages = [message({ id: "m-note", from: grok, to: codex, subject: NOTE.subject, text: "Thursday 10:00.", createdAt: at(18, 2), noReplyNeeded: true })];
    const plain = [
      message({ id: "m1", from: grok, to: codex, subject: "Review request", text: "Please review the bots.", createdAt: at(9, 9) }),
      message({ id: "m2", from: codex, to: grok, subject: "Review done", text: "Two bugs, both fixed.", createdAt: at(9, 17), noReplyNeeded: true }),
    ];
    const today: TodayData = { ...TODAY, counts: { ...TODAY.counts, inProgress: 1, done: 2 }, inProgress: [QUEUED], done: [NOTE, REVIEW] };
    const html = render(state({ today, openTasks: { "t-note": { task: NOTE, messages }, "t-review": { task: REVIEW, messages: plain } } }));
    const t = text(html);
    inOrder(t, "In progress", "FYI: standup notes", "No reply needed. Queued until Codex checks for messages.", "Done today", "FYI: deploy window moved to Thursday", "No reply needed. Picked up at 6:02 PM.");
    // Sent, not Asked, and no Answered step; the plain task keeps Asked.
    expect(t).toContain("Sent 6:02 PM Picked up by Codex 6:02 PM Grok Bot No reply needed Relayed 6:02 PM");
    expect(t).toContain("Asked 9:09 AM Picked up by Codex 9:09 AM Answered 9:17 AM");
    // The When column: no duration for a task that ended at pickup.
    expect(html).toContain('<span class="trow-when tnum">6:02 PM</span>');
    expect(html).toContain('<span class="trow-when tnum">9:09 AM, 8 min</span>');
    // The tag sits on each message that carried the flag, in an existing pill style, and on no other.
    const tag = '<span class="pill pill-event tmsg-tag">No reply needed</span>';
    expect(html.split(tag)).toHaveLength(3);
    expect(html.indexOf(tag)).toBeGreaterThan(html.indexOf('data-key="tm-m-note"'));
    expect(html.lastIndexOf(tag)).toBeGreaterThan(html.indexOf('data-key="tm-m2"'));
    expect(html.slice(html.indexOf('data-key="tm-m1"'), html.indexOf('data-key="tm-m2"'))).not.toContain("No reply needed");
  });

  test("a held message that needs no reply is headed as a note on its card, which says no more about it", () => {
    const held = [{ ...HELD, noReplyNeeded: true }];
    const flagged = text(render(state({ held, today: { ...TODAY, decisions: { ...TODAY.decisions, held } } })));
    inOrder(flagged, "Grok Bot has a note for Claude Code (portico)", "Deploy the People export to staging", "Don't allow", "Allow");
    // A note asks nothing, and the heading says so: the card has no line of its own about it. The page does.
    expect(flagged).not.toContain("wants to message");
    expect(flagged).not.toContain("No reply needed");
    // Any other held message keeps its heading.
    const asking = text(render(state()));
    inOrder(asking, "Grok Bot wants to message Claude Code (portico)", "Deploy the People export to staging");
    expect(asking).not.toContain("has a note for");
    expect(asking).not.toContain("No reply needed");
  });

  test("a description change names who made it: the agent itself, or the person", () => {
    const base = { id: "e1", at: at(9, 0), kind: "description_changed" as const, agent: ref(grok), other: null, person: CHRIS };
    expect(eventText({ ...base, detail: { by: "agent" } })).toEqual({ tag: "Setting", line: "Description of Grok Bot changed", who: "Grok Bot" });
    expect(eventText({ ...base, detail: { by: "person" } }).who).toBe("Chris");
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
  const held = p.messages.send(grokAgent, { to: "muse", subject: "Flights to Denver", text: "Found three flights under $400." }).message;
  const chrisOnly = p.messages.send(dialogSession, { to: "grok", subject: "Webhook retries", text: "Three tries with backoff." }).message;
  // grok and maya-dot share a workspace; Chris's other agents stay in Chris's own.
  together(p, grokAgent, dotAgent);
  const shared = p.messages.send(dotAgent, { to: "chris/grok", subject: "Weekly status", text: "The status page is current." }).message;
  return { p, chris, maya, owner: signIn(p, chris), member: signIn(p, maya), grokAgent, museAgent, dotAgent, held, chrisOnly, shared };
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
    const api = async (path: string) => (await p.app.request(path, { headers: { cookie: owner } })).json();
    expect(data.page).toBe("home");
    expect(data.route).toEqual({ page: "today" });
    expect(data.me).toEqual((await api("/api/me")).person);
    expect(data.agents).toEqual((await api("/api/agents")).agents);
    expect(data.approvals).toEqual(await api("/api/approvals"));
    expect(data.today).toEqual(await api(`/api/today?since=${encodeURIComponent(data.today.since)}`));
    expect(data.approvals.held.map((m: { id: string }) => m.id)).toEqual([held.id]);
    expect(html).toContain("<title>Today on Portico</title>");
    expect(html).toContain('<script type="module" src="/assets/app.js">');
    expect(html).toContain('href="/assets/app.css"');
    expect(html).toContain("Flights to Denver");
    expect(copyProblems(visibleCopy(html))).toEqual([]);
  });

  test("Activity and an agent's page carry their tasks; an unknown agent goes to Today", async () => {
    const { p, owner, grokAgent } = await setup();
    const api = async (path: string) => (await p.app.request(path, { headers: { cookie: owner } })).json();
    const activityHtml = await (await p.app.request("/activity", { headers: { cookie: owner } })).text();
    const activity = firstData(activityHtml);
    expect(activity.route).toEqual({ page: "activity" });
    expect(activity.tasks).toEqual(await api("/api/tasks"));
    expect(activityHtml).toContain("Webhook retries");
    expect(copyProblems(visibleCopy(activityHtml))).toEqual([]);
    const agentHtml = await (await p.app.request(`/a/${grokAgent.id}`, { headers: { cookie: owner } })).text();
    const agentPage = firstData(agentHtml);
    expect(agentPage.route).toEqual({ page: "agent", id: grokAgent.id });
    expect(agentPage.agentPage).toEqual(await api(`/api/agents/${grokAgent.id}`));
    expect(agentPage.tasks).toEqual(await api(`/api/tasks?agent=${grokAgent.id}`));
    expect(agentHtml).toContain("<title>Grok Bot on Portico</title>");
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
    const modules = ["app.js", "render/common.js", "render/home.js", "render/nav.js", "render/today.js", "render/activity.js"];
    for (const path of [...modules, "render/agent.js", "render/tasks.js", "render/settings.js"]) {
      const res = await p.app.request(`/assets/${path}`);
      expect(res.headers.get("content-type")).toContain("text/javascript");
      const body = await res.text();
      // Type-only imports are erased, so the browser never asks for render/types.js.
      expect(body).not.toContain("types.js");
    }
    expect((await p.app.request("/assets/app.css")).headers.get("content-type")).toContain("text/css");
    for (const kind of ["claude-code", "codex", "muse", "grok-bot", "dots", "claude-duet", "other"]) {
      expect((await p.app.request(`/assets/icons/${kind}.svg`)).headers.get("content-type")).toBe("image/svg+xml");
    }
  });
});

describe("the Add agent sheet", () => {
  const add = (over: Partial<AddState> = {}): AddState => ({ copied: null, stage: "pick", joined: null, joinedComputer: null, ...over });
  const ctx = { publicUrl: "https://portico.example.com", now: Date.parse("2026-10-27T12:00:00.000Z") };

  test("what to tell each kind of agent: Claude Code, Codex, an app agent and a connector, each with a Copy, and no secret", () => {
    const html = renderAddSheet(add(), ctx);
    const t = text(html);
    inOrder(t, "Claude Code", "Codex", "Muse, Grok Bot or another app", "ChatGPT or Claude Duet");
    expect(html).toContain('value="Join Portico at https://portico.example.com. The steps for Claude Code are at https://portico.example.com/join"');
    expect(html).toContain('value="Join Portico at https://portico.example.com. The steps for Codex are at https://portico.example.com/join"');
    expect(html).toContain('value="Join Portico at https://portico.example.com. The steps for app agents are at https://portico.example.com/join"');
    expect(html).toContain('value="https://portico.example.com/mcp"');
    expect(html.match(/data-action="add-copy/g)).toHaveLength(4);
    for (const kind of ["claude-code", "codex", "muse", "grok-bot", "dots", "claude-duet"]) expect(html).toContain(`/assets/icons/${kind}.svg`);
    // Nothing here is a credential: the agent asks, the person allows the join on one page and gives the agent the code the page shows.
    expect(html).not.toMatch(/join#|share#/);
    expect(t).not.toMatch(/join line|works once|expires/i);
    expect(t).toContain("Your agent shows a link. Open it, choose Allow, then give your agent the code.");
    expect(t).not.toContain("Waiting for the agent to join");
    expect(copyProblems(visibleCopy(html))).toEqual([]);
  });

  test("waits once a sentence is copied, then says what joined: an agent, or a computer with no session yet", () => {
    const copied = renderAddSheet(add({ copied: "codex" }), ctx);
    expect(text(copied)).toContain("Waiting for the agent to join");
    expect(copied.match(/Copied/g)).toHaveLength(1);
    const computer = text(renderAddSheet(add({ stage: "joined", joinedComputer: "macbook" }), ctx));
    expect(computer).toContain("The computer macbook joined.");
    expect(computer).toContain("Sessions started there show up as agents.");
    expect(computer).not.toContain("Join Portico at");
    expect(copyProblems(computer)).toEqual([]);
  });

  test("a connector that just joined: joined, one step left, and the sentence to say in its own field with Copy", () => {
    const off = { on: false, checkMinutes: null };
    const dot = agent({ id: "a-dot", name: "dotsie", label: "dotsie", kind: "dots", type: "connector", lastSeen: null, wake: off });
    const html = renderAddSheet(add({ stage: "joined", joined: dot }), ctx);
    const t = text(html);
    expect(t).toContain("dotsie joined. Joined. One step left.");
    expect(t).not.toContain("Waiting to join");
    expect(t).toContain("Say this to ChatGPT:");
    expect(html).toContain('<input id="add-finish" class="line-field" readonly value="Finish joining Portico.">');
    expect(html).toContain('data-action="add-copy" data-id="finish"');
    expect(html).not.toContain("<q>");
    expect(copyProblems(visibleCopy(html))).toEqual([]);
    expect(text(renderAddSheet(add({ stage: "joined", joined: dot, copied: "finish" }), ctx))).toContain("Copied");
    const duet = agent({ id: "a-duet", name: "duet", kind: "claude-duet", type: "connector", wake: off });
    expect(text(renderAddSheet(add({ stage: "joined", joined: duet }), ctx))).toContain("Say this to Claude Duet:");
    // An app with a token: the same field, with the sentence that names the step's address.
    const muse = agent({ id: "a-muse", name: "muse", label: "Muse", wake: off });
    expect(renderAddSheet(add({ stage: "joined", joined: muse }), ctx)).toContain('value="Finish joining Portico: set up wake-ups, as https://portico.example.com/join#wake says."');
  });

  test("the card follows the agent as the page knows it now: once wake-ups or a schedule are on, it says how messages arrive", () => {
    const dot = agent({ id: "a-dot", name: "dotsie", label: "dotsie", kind: "dots", type: "connector", lastSeen: null, wake: { on: false, checkMinutes: null } });
    const sheet = add({ stage: "joined", joined: dot });
    const woken = text(renderAddSheet(sheet, { ...ctx, agents: [{ ...dot, wake: { on: true, checkMinutes: null } }] }));
    expect(woken).toContain("dotsie joined. Messages reach ChatGPT right away.");
    expect(woken).not.toContain("Say this to");
    const scheduled = text(renderAddSheet(sheet, { ...ctx, agents: [{ ...dot, wake: { on: false, checkMinutes: 60 } }] }));
    expect(scheduled).toContain("dotsie joined. ChatGPT checks for messages every 60 minutes.");
    expect(scheduled).not.toContain("Say this to");
    expect(copyProblems(woken + scheduled)).toEqual([]);
  });
});
