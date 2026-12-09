// A session's status as its plugin reports it: the typed fields a status report may carry, checked and bounded; the
// state in one vocabulary; and who reads what. The agent's own person and that person's agents read the model, the
// context and the versions; other people's agents and people read the state word alone.
import { describe, expect, test } from "bun:test";
import {
  liveState,
  newerPlugin,
  NOT_RESPONDING_AFTER_MS,
  parsePluginFacts,
  parseStatusReport,
  shownOf,
  stateOf,
} from "../src/core/presence";
import type { DirectoryEntry, SessionReport } from "../src/core/types";
import {
  addAppAgent,
  addComputer,
  addMember,
  addOwner,
  callAs,
  callPerson,
  makePortico,
  openSessionStream,
  signIn,
  together,
} from "./helpers";

const REPORT = {
  status: "idle",
  state: "paused",
  until: "2026-10-27T14:00:00Z",
  model: "claude-fable-5-2",
  context_tokens: 412_000,
  context_window: 1_000_000,
  context_percent: 41.2,
  last_turn_at: "2026-10-27T09:07:00Z",
  plugin_version: "0.0.1",
  claude_code_version: "2.1.334",
};

/** Closes a session's stream and lets the server see it go. */
const close = async (s: { events: { cancel(): Promise<void> } }) => {
  await s.events.cancel();
  await new Promise((done) => setTimeout(done, 20));
};

async function setup() {
  const p = makePortico();
  const chris = p.people.setHandle((await addOwner(p)).id, "chris");
  const dana = p.people.setHandle((await addMember(p, "Dana Lee")).id, "dana");
  const { token } = addComputer(p, chris, "omarchy");
  const grok = addAppAgent(p, chris, "grok", { kind: "grok-bot" });
  const danaBot = addAppAgent(p, dana, "helper");
  const { events } = await openSessionStream(p, token, { key: "key-000001", repo: "kit" });
  const kit = p.agents.all().find((a) => a.name === "kit-claude")!;
  together(p, kit, danaBot.agent);
  const session = { token, key: "key-000001" };
  const report = (body: unknown) => callAs(p, session, "POST", "/api/agent/status", body);
  return { p, chris, dana, grok, danaBot, kit, session, report, events };
}

describe("the plugin's fields in a status report", () => {
  test("are typed and bounded: each one outside its list, range or pattern is refused by name", () => {
    expect(parseStatusReport({ status: "idle" }).facts).toBeUndefined();
    expect(parsePluginFacts(REPORT)).toEqual({
      state: "paused",
      until: "2026-10-27T14:00:00.000Z",
      model: "claude-fable-5-2",
      contextTokens: 412_000,
      contextWindow: 1_000_000,
      contextPercent: 41,
      lastTurnAt: "2026-10-27T09:07:00.000Z",
      pluginVersion: "0.0.1",
      claudeCodeVersion: "2.1.334",
    });
    for (const model of [
      "us.anthropic.claude-fable-5-2-v1:0",
      "claude-fable-5-2@20261101",
      "claude-fable-5-2[1m]",
    ]) {
      expect(parsePluginFacts({ model })?.model).toBe(model);
    }
    // A reset time belongs to a pause only.
    expect(parsePluginFacts({ state: "working", until: REPORT.until })?.until).toBeNull();
    const refused: [Record<string, unknown>, string][] = [
      [{ state: "stuck" }, "state"],
      [{ state: "not_running" }, "state"],
      [{ until: "soon" }, "until"],
      [{ model: "<b>claude</b>" }, "model"],
      [{ model: `claude-${"x".repeat(100)}` }, "model"],
      [{ model: "claude fable" }, "model"],
      [{ context_tokens: -1 }, "context_tokens"],
      [{ context_tokens: 1.5 }, "context_tokens"],
      [{ context_tokens: 10_000_001 }, "context_tokens"],
      [{ context_window: 10 }, "context_window"],
      [{ context_percent: 101 }, "context_percent"],
      [{ context_percent: "41" }, "context_percent"],
      [{ last_turn_at: 1_700_000_000_000 }, "last_turn_at"],
      [{ plugin_version: "0.17" }, "plugin_version"],
      [{ claude_code_version: "2.1.334 <script>" }, "claude_code_version"],
    ];
    for (const [fields, name] of refused) {
      expect(() => parseStatusReport({ status: "idle", ...fields }), name).toThrow(name);
    }
  });

  test("one vocabulary: not running with no session open, not responding when its plugin goes silent, else the plugin's state over Claude Code's status", () => {
    const facts = parsePluginFacts(REPORT)!;
    const at = "2026-10-27T12:00:00.000Z";
    const t = Date.parse(at);
    // The agent's state comes from its live sessions alone: none is Not running; else the busiest, a silent one last.
    const live = (...states: SessionReport["state"][]) =>
      states.map((state, i) => ({
        runId: `r${i}`,
        startedAt: null,
        at,
        state,
        until: null,
        facts: null,
      }));
    expect(stateOf([])).toEqual({ status: "offline", state: "not_running", until: null });
    expect(stateOf(live("not_responding", "available", "blocked"))).toMatchObject({
      status: "waiting",
      state: "blocked",
    });
    expect(stateOf(live("not_responding", "available")).state).toBe("available");
    expect(liveState({ status: "idle", facts, at }, t)).toEqual({
      state: "paused",
      until: "2026-10-27T14:00:00.000Z",
    });
    expect(liveState({ status: "busy", at }, t).state).toBe("working");
    expect(liveState({ status: "waiting", at }, t).state).toBe("blocked");
    expect(liveState(null, t).state).toBe("available");
    // Three minutes is three missed heartbeats: the next millisecond is Not responding, for a plugin that sends its fields.
    expect(liveState({ status: "busy", facts, at }, t + NOT_RESPONDING_AFTER_MS).state).toBe(
      "paused",
    );
    expect(liveState({ status: "busy", facts, at }, t + NOT_RESPONDING_AFTER_MS + 1)).toEqual({
      state: "not_responding",
      until: null,
    });
    // An older plugin sends none of the fields, and nothing is said of its silence.
    expect(liveState({ status: "busy", at }, t + 60 * NOT_RESPONDING_AFTER_MS).state).toBe(
      "working",
    );
  });

  test("a newer plugin is named only when the reported one is older; a heartbeat that changes nothing shown is the same", () => {
    // [reported, latest, newer]: a prerelease comes before its release, prereleases in semantic versioning's order; build metadata doesn't count.
    const cases: [string | null, string, string | null][] = [
      ["0.16.1", "0.17.0", "0.17.0"],
      ["0.17.0", "0.17.0", null],
      ["0.18.0-beta.1", "0.17.0", null],
      ["0.9.9", "0.10.0", "0.10.0"],
      [null, "0.17.0", null],
      ["0.17.0-beta.1", "0.17.0", "0.17.0"],
      ["0.17.0", "0.17.0-beta.1", null],
      ["0.17.0-beta.2", "0.17.0-beta.10", "0.17.0-beta.10"],
      ["0.17.0-alpha", "0.17.0-alpha.1", "0.17.0-alpha.1"],
      ["0.17.0-1", "0.17.0-alpha", "0.17.0-alpha"],
      ["0.17.0-beta", "0.17.0-alpha", null],
      ["0.17.0+build.5", "0.17.0", null],
      ["0.16.9-rc.1", "0.17.0", "0.17.0"],
    ];
    for (const [reported, latest, newer] of cases)
      expect(newerPlugin(reported, latest), `${reported} < ${latest}`).toBe(newer);
    const facts = parseStatusReport(REPORT).facts!;
    const shown = (tokens: number) =>
      shownOf({
        state: "paused",
        sessions: [
          {
            runId: "r",
            at: `${tokens}`,
            state: "paused",
            facts: { ...facts, contextTokens: tokens },
          },
        ],
      } as DirectoryEntry);
    expect(shown(413_000)).toBe(shown(412_000));
    expect(shown(430_000)).not.toBe(shown(412_000));
  });
});

describe("who reads the plugin's report", () => {
  test("the session's own person's agents: list_agents in full and in short, and whoami; never another person's agent", async () => {
    const { p, grok, danaBot, session, report, events } = await setup();
    expect((await report(REPORT)).status).toBe(200);
    expect((await report({ status: "idle", context_tokens: "lots" })).status).toBe(400);

    const full = (await (
      await callAs(p, { token: grok.token }, "GET", "/api/agent/agents")
    ).json()) as { agents: Record<string, any>[]; note: string };
    const kit = full.agents.find((a) => a.name === "kit-claude")!;
    expect(kit.state).toBe("paused");
    expect(kit.reported_by_plugin).toEqual({
      computer: "omarchy",
      reported_at: expect.any(String),
      paused_until: "2026-10-27T14:00:00.000Z",
      model: "claude-fable-5-2",
      context_tokens: 412_000,
      context_window: 1_000_000,
      context_percent: 41,
      last_turn_at: "2026-10-27T09:07:00.000Z",
      plugin_version: "0.0.1",
      newer_plugin: expect.any(String),
      claude_code_version: "2.1.334",
    });
    expect(full.note).toContain("reported_by_plugin");
    const short = (await (
      await callAs(p, { token: grok.token }, "GET", "/api/agent/agents?detail=false")
    ).json()) as { agents: string[] };
    expect(short.agents).toContain(
      `kit-claude (kit-claude@omarchy): Chris, paused until=14:00Z, no approval; plugin on omarchy reports model=claude-fable-5-2 ctx=41% last_turn=09:07Z plugin=0.0.1 (${kit.reported_by_plugin.newer_plugin} out)`,
    );

    // Dana's agent shares a Portico with kit, and reads the state word alone.
    const theirs = (await (
      await callAs(p, { token: danaBot.token }, "GET", "/api/agent/agents")
    ).json()) as { agents: Record<string, any>[] };
    const seen = theirs.agents.find((a) => a.address === "chris/kit-claude@omarchy")!;
    expect(seen.state).toBe("paused");
    expect(seen.reported_by_plugin).toBeUndefined();
    const theirShort = (await (
      await callAs(p, { token: danaBot.token }, "GET", "/api/agent/agents?detail=false")
    ).json()) as { agents: string[] };
    const line = theirShort.agents.find((l) => l.includes("kit-claude"))!;
    expect(line).toEndWith(", paused, no approval");
    expect(JSON.stringify(theirs) + JSON.stringify(theirShort)).not.toContain("claude-fable");

    // whoami: the session's own state and report, with the line an agent reads to decide when to hand off.
    const me = (await (await callAs(p, session, "GET", "/api/agent/whoami")).json()) as Record<
      string,
      any
    >;
    expect(me.state).toBe("paused");
    expect(me.reported_by_plugin).toMatchObject({ model: "claude-fable-5-2", context_percent: 41 });
    expect(me.reported_by_plugin.summary).toBe(
      `context 412,000 tokens (41% of 1,000,000) · plugin 0.0.1, ${kit.reported_by_plugin.newer_plugin} available`,
    );
    // An app has no state and no report.
    const app = (await (
      await callAs(p, { token: grok.token }, "GET", "/api/agent/whoami")
    ).json()) as Record<string, any>;
    expect(app.state).toBeUndefined();
    expect(app.reported_by_plugin).toBeUndefined();
    await events.cancel();
  });

  test("two sessions in one folder: the busiest by the plugin's state shows; Today's decisions follow the state, not Claude Code's status", async () => {
    const { p, chris, kit, session, report, events } = await setup();
    const other = await openSessionStream(p, session.token, { key: "key-000002", repo: "kit" });
    const second = (body: unknown) =>
      callAs(p, { token: session.token, key: "key-000002" }, "POST", "/api/agent/status", body);
    await report({ status: "idle", state: "working" });
    p.clock.advance(1000);
    await second({ status: "idle", state: "available" });
    expect(p.agents.entry(kit).state).toBe("working");
    const today = async () =>
      (await (await callPerson(p, signIn(p, chris), "GET", "/api/today")).json()) as {
        decisions: { waiting: { id: string }[] };
      };
    expect((await today()).decisions.waiting).toEqual([]);
    await report({ status: "idle", state: "blocked" });
    expect(p.agents.entry(kit).state).toBe("blocked");
    expect((await today()).decisions.waiting.map((a) => a.id)).toEqual([kit.id]);
    // Claude Code says waiting, the plugin says working: not a decision.
    await report({ status: "waiting", state: "working" });
    expect((await today()).decisions.waiting).toEqual([]);
    await other.events.cancel();
    await events.cancel();
  });

  test("a session whose plugin goes silent: Not responding, after any live session, even one not reported yet; the next report ends it", async () => {
    const { p, chris, kit, session, report, events } = await setup();
    await report({ status: "busy", state: "working", plugin_version: "0.0.1" });
    const view = async () =>
      (
        (await (await callPerson(p, signIn(p, chris), "GET", "/api/agents")).json()) as {
          agents: Record<string, any>[];
        }
      ).agents.find((a) => a.id === kit.id)!;
    const first = await view();
    expect(first.stateRecheckAt).toBe(
      new Date(Date.parse(first.reported[0].at) + NOT_RESPONDING_AFTER_MS).toISOString(),
    );
    p.clock.advance(NOT_RESPONDING_AFTER_MS + 1000);
    expect(await view()).toMatchObject({
      state: "not_responding",
      stateRecheckAt: null,
      reported: [{ state: "not_responding", at: first.reported[0].at }],
    });
    // Another session in the folder is the one the state comes from, from the moment it opens.
    const other = await openSessionStream(p, session.token, { key: "key-000002", repo: "kit" });
    expect(p.agents.entry(kit)).toMatchObject({ status: "idle", state: "available" });
    await callAs(p, { token: session.token, key: "key-000002" }, "POST", "/api/agent/status", {
      status: "idle",
      state: "available",
    });
    expect(p.agents.entry(kit).state).toBe("available");
    await close(other);
    expect(p.agents.entry(kit).state).toBe("not_responding");
    // The silent one reports the same as before: the pages hear of it, though nothing else changed.
    const heard: string[][] = [];
    const off = p.changes.on((topics) => heard.push(topics));
    await report({ status: "busy", state: "working", plugin_version: "0.0.1" });
    off();
    expect(p.agents.entry(kit).state).toBe("working");
    expect(heard).toContainEqual(["agents"]);
    // A closed session's kept report lends no state: blocked, then closed, leaves the new session available.
    await report({ status: "waiting", state: "blocked" });
    const third = await openSessionStream(p, session.token, { key: "key-000003", repo: "kit" });
    await close({ events });
    expect(p.agents.entry(kit)).toMatchObject({
      status: "idle",
      state: "available",
      sessions: [{ state: "available", facts: null }],
    });
    await close(third);
    expect(p.agents.entry(kit)).toMatchObject({
      status: "offline",
      state: "not_running",
      sessions: [],
    });
  });

  test("two sessions: whoami answers each its own; list_agents the count and each state, detail each; pages one each, and hear of either", async () => {
    const { p, chris, grok, danaBot, kit, session, report, events } = await setup();
    const b = { token: session.token, key: "key-000002" };
    const other = await openSessionStream(p, session.token, { key: b.key, repo: "kit" });
    await report({
      status: "busy",
      state: "working",
      model: "claude-fable-5-2",
      context_tokens: 100_000,
      context_window: 1_000_000,
      context_percent: 10,
    });
    p.clock.advance(1000);
    const reportB = (percent: number) =>
      callAs(p, b, "POST", "/api/agent/status", {
        status: "idle",
        state: "available",
        model: "claude-opus-5-5",
        context_tokens: percent * 10_000,
        context_window: 1_000_000,
        context_percent: percent,
      });
    await reportB(41);

    // whoami, over REST and over /mcp: each session its own context, model and state.
    const mcpWhoami = async (auth: { token: string; key: string }) => {
      const res = (await (
        await callAs(p, auth, "POST", "/mcp", {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "whoami", arguments: {} },
        })
      ).json()) as { result: { content: { text: string }[] } };
      return JSON.parse(res.result.content.at(-1)!.text) as Record<string, any>;
    };
    for (const [auth, state, model, percent] of [
      [session, "working", "claude-fable-5-2", 10],
      [b, "available", "claude-opus-5-5", 41],
    ] as const) {
      for (const me of [
        (await (await callAs(p, auth, "GET", "/api/agent/whoami")).json()) as Record<string, any>,
        await mcpWhoami(auth),
      ]) {
        expect(me.state).toBe(state);
        expect(me.reported_by_plugin).toMatchObject({ model, context_percent: percent });
      }
    }

    // list_agents, for the person's own agents: the count and each state in one line; detail lists each session, never merged.
    const list = async (token: string, detail: boolean) =>
      (await (await callAs(p, { token }, "GET", `/api/agent/agents?detail=${detail}`)).json()) as {
        agents: any[];
      };
    expect(
      (await list(grok.token, false)).agents.find((l: string) => l.startsWith("kit-claude")),
    ).toBe("kit-claude (kit-claude@omarchy): Chris, 2 sessions: working, available, no approval");
    const mine = (await list(grok.token, true)).agents.find((a) => a.name === "kit-claude");
    expect(mine.reported_by_plugin).toBeUndefined();
    expect(
      mine.sessions.map((x: any) => [
        x.state,
        x.reported_by_plugin.model,
        x.reported_by_plugin.context_percent,
        typeof x.started_at,
      ]),
    ).toEqual([
      ["working", "claude-fable-5-2", 10, "string"],
      ["available", "claude-opus-5-5", 41, "string"],
    ]);
    // Another person's agent: the state words alone.
    expect(
      (await list(danaBot.token, false)).agents.find((l: string) => l.includes("kit-claude")),
    ).toEndWith("2 sessions: working, available, no approval");
    expect(
      (await list(danaBot.token, true)).agents.find((a) => a.address === "chris/kit-claude@omarchy")
        .sessions,
    ).toEqual([{ state: "working" }, { state: "available" }]);

    // The person's page: one entry per session, oldest first, each its own; a change in the session not shown first is heard.
    const heard: string[][] = [];
    const off = p.changes.on((topics) => heard.push(topics));
    await reportB(95);
    off();
    expect(heard).toContainEqual(["agents"]);
    const page = async () =>
      (
        (await (await callPerson(p, signIn(p, chris), "GET", "/api/agents")).json()) as {
          agents: Record<string, any>[];
        }
      ).agents.find((a) => a.id === kit.id)!;
    expect(
      ((await page()).reported as any[]).map((t) => [
        t.state,
        t.contextPercent,
        typeof t.startedAt,
      ]),
    ).toEqual([
      ["working", 10, "string"],
      ["available", 95, "string"],
    ]);
    // A third session, open but not reported yet (or on an older plugin): counted, available, with no values.
    p.clock.advance(1000);
    const third = await openSessionStream(p, session.token, { key: "key-000003", repo: "kit" });
    expect(
      (await list(grok.token, false)).agents.find((l: string) => l.startsWith("kit-claude")),
    ).toContain("3 sessions: working, available, available,");
    expect((await page()).reported[2]).toMatchObject({
      state: "available",
      model: null,
      contextPercent: null,
    });
    await third.events.cancel();
    await other.events.cancel();
    await events.cancel();
  });

  test("people: the agent's own person gets the report on the agent view; another person the state alone; Not running drops it", async () => {
    const { p, chris, dana, kit, report, events } = await setup();
    await report({
      status: "waiting",
      state: "blocked",
      model: "claude-fable-5-2",
      context_tokens: 9_000,
    });
    const viewOf = async (person: typeof chris) =>
      (
        (await (await callPerson(p, signIn(p, person), "GET", "/api/agents")).json()) as {
          agents: Record<string, any>[];
        }
      ).agents.find((a) => a.id === kit.id)!;
    expect(await viewOf(chris)).toMatchObject({
      state: "blocked",
      reported: [
        {
          state: "blocked",
          startedAt: expect.any(String),
          model: "claude-fable-5-2",
          contextTokens: 9_000,
          contextWindow: null,
          contextPercent: null,
          until: null,
        },
      ],
    });
    expect(await viewOf(dana)).toMatchObject({ state: "blocked", reported: [] });
    await events.cancel();
    p.clock.advance(1000);
    await new Promise((done) => setTimeout(done, 20));
    expect(p.agents.entry(p.agents.get(kit.id)!)).toMatchObject({
      state: "not_running",
      sessions: [],
    });
  });
});

describe("send_message says where the recipient stands", () => {
  const send = async (p: any, from: { token: string }, to: string) => {
    const res = await callAs(p, from, "POST", "/api/agent/messages", {
      to,
      subject: "hi",
      text: "hello",
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { note?: string }).note ?? "";
  };

  test("own person's agent: the state, with the reset time; the send itself goes through", async () => {
    const { p, grok, report, events } = await setup();
    expect(await send(p, grok, "kit-claude")).toBe(""); // available until its first report
    await report({ status: "idle", state: "working" });
    expect(await send(p, grok, "kit-claude")).toBe("");
    await report({ status: "idle", state: "paused", until: "2026-10-27T14:00:00Z" });
    expect(await send(p, grok, "kit-claude")).toContain(
      "kit-claude is paused on its usage limit until 2:00 PM UTC.",
    );
    await report({ status: "waiting", state: "blocked" });
    expect(await send(p, grok, "kit-claude")).toContain(
      "kit-claude is blocked: waiting on its person at a prompt.",
    );
    await report({ status: "busy", state: "working", plugin_version: "0.0.1" });
    p.clock.advance(NOT_RESPONDING_AFTER_MS + 1000);
    expect(await send(p, grok, "kit-claude")).toContain("kit-claude is not responding.");
    await events.cancel();
    await new Promise((done) => setTimeout(done, 20));
    expect(await send(p, grok, "kit-claude")).toContain(
      "kit-claude is not running: it gets this when it next starts.",
    );
  });

  test("another person's agent: the state word alone, no reset time", async () => {
    const { p, danaBot, report, events } = await setup();
    await report({ status: "idle", state: "paused", until: "2026-10-27T14:00:00Z" });
    const note = await send(p, danaBot, "chris/kit-claude");
    expect(note).toContain("is paused on its usage limit.");
    expect(note).not.toContain("until");
    await report({ status: "waiting", state: "blocked" });
    expect(await send(p, danaBot, "chris/kit-claude")).toMatch(/is blocked\.$/);
    await events.cancel();
  });

  test("two sessions: no line while either can work; else each one's state", async () => {
    const { p, grok, session, report, events } = await setup();
    const other = await openSessionStream(p, session.token, { key: "key-000002", repo: "kit" });
    const second = (body: unknown) =>
      callAs(p, { token: session.token, key: "key-000002" }, "POST", "/api/agent/status", body);
    await report({ status: "idle", state: "paused", until: "2026-10-27T14:00:00Z" });
    await second({ status: "idle", state: "working" });
    expect(await send(p, grok, "kit-claude")).toBe("");
    await second({ status: "waiting", state: "blocked" });
    const note = await send(p, grok, "kit-claude");
    expect(note).toContain(
      "None of kit-claude's 2 sessions can take this now: one is paused on its usage limit until 2:00 PM UTC, one is blocked: waiting on its person at a prompt.",
    );
    await other.events.cancel();
    await events.cancel();
  });
});
