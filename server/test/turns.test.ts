import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MODERN_PROTOCOL_VERSION } from "../src/agent-api/mcp";
import { TASKS_EXTENSION } from "../src/agent-api/mcp-tasks";
import type { AgentTaskView } from "../src/agent-api/tasks";
import { NEW_RUN, nextRun, parseTurnReport, type RunState, type TurnReport } from "../src/core/turns";
import { addComputer, addOwner, addSession, callAs, flush, HOUR, makePortico, MINUTE, openSessionStream } from "./helpers";

/** One person with two sessions on one computer: planner sends, kit receives. kit's plugin reports turns unless `reports` is false. */
async function setup(opts: { reports?: boolean } = {}) {
  const p = makePortico();
  const chris = await addOwner(p);
  const { computer, token } = addComputer(p, chris, "omarchy");
  const planner = addSession(p, computer, { repo: "planner" });
  const kit = addSession(p, computer, { repo: "kit" });
  const name = p.agents.nameFor(kit.agent, chris.id);
  const as = (key: string) => ({ token, key });
  const report = (body: unknown, key = kit.key) => callAs(p, as(key), "POST", "/api/agent/turns", body);
  if (opts.reports !== false) expect((await report({})).status).toBe(200);
  const send = (subject = "Review the plan") => p.messages.send(planner.agent, { to: name, subject, text: "Please look." }).message;
  /** planner sends kit a message and kit's plugin says the session has it. */
  const deliver = async (subject?: string, key = kit.key) => {
    const message = send(subject);
    const acked = await callAs(p, as(key), "POST", "/api/agent/deliveries/ack", { messages: [message.id], updates: [], notices: [] });
    expect(((await acked.json()) as { acked: { messages: number } }).acked.messages).toBe(1);
    return message;
  };
  /** The task as planner's get_task reads it. */
  const task = async (id: string) => ((await (await callAs(p, as(planner.key), "GET", `/api/agent/tasks/${id}`)).json()) as { task: AgentTaskView }).task;
  /** A second terminal in kit's folder: the same agent, another run. */
  const secondTerminal = () => {
    expect(p.agents.registerSession(computer, { key: "kit-second-terminal", repo: "kit", folderId: kit.agent.folderId!, client: "claude-code" }).agent.id).toBe(kit.agent.id);
    return "kit-second-terminal";
  };
  return { p, chris, planner, kit, name, token, as, report, send, deliver, task, secondTerminal };
}

describe("a session received a message and has finished no turn", () => {
  test("after 5 minutes get_task says so, and a finished turn is stored once and clears it", async () => {
    const { p, kit, planner, as, report, deliver, task } = await setup();
    const m = await deliver();
    const received = p.now().toISOString();
    p.clock.advance(4 * MINUTE);
    expect(await task(m.id)).toMatchObject({ picked_up_at: received, turn_finished_at: null, no_turn: null });
    p.clock.advance(MINUTE);
    expect((await task(m.id)).no_turn).toEqual({ status: "not_responding", until: null });
    // Both changes count as changes to the task: list_tasks with `since` returns it.
    const changedSince = async (since: string) => ((await (await callAs(p, as(planner.key), "GET", `/api/agent/tasks?since=${encodeURIComponent(since)}`)).json()) as { tasks: AgentTaskView[] }).tasks.map((t) => t.id);
    expect(await changedSince(p.now().toISOString())).toEqual([m.id]);
    p.clock.advance(MINUTE);
    const turn = p.now().toISOString();
    expect((await report({ finished: [m.id] })).status).toBe(200);
    expect(await task(m.id)).toMatchObject({ turn_finished_at: turn, no_turn: null });
    expect(await changedSince(turn)).toEqual([m.id]);
    p.clock.advance(HOUR);
    await report({ finished: [m.id] });
    expect(p.messages.get({ agent: kit.agent.id }, m.id)!.turnAt).toBe(turn);
  });

  test("the cause is the cause of the terminal that holds the message: two runs in one folder never overwrite each other", async () => {
    const { p, kit, report, deliver, task, secondTerminal } = await setup();
    const second = secondTerminal();
    const a = await deliver("For the first terminal");
    await report({ blocked: { cause: "usage_limit", until: "2026-10-27T15:00:00+00:00" }, again: true });
    await report({}, second);
    const b = await deliver("For the second terminal", second);
    await report({ blocked: null }, second);
    await report({ blocked: { cause: "prompt" } }, second);
    p.clock.advance(5 * MINUTE);
    expect((await task(a.id)).no_turn).toEqual({ status: "paused", until: "2026-10-27T15:00:00.000Z" });
    expect(p.turns.ofMessage(kit.agent.id, a.id)).toMatchObject({ cause: "usage_limit", until: "2026-10-27T15:00:00.000Z", again: true });
    // The second terminal acks the first one's message again, in the same millisecond or later: it stays the first one's.
    p.messages.ack(kit.agent, { messages: [a.id] , updates: [] }, second);
    expect((await task(b.id)).no_turn).toEqual({ status: "blocked", until: null });
    await report({ finished: [b.id] }, second);
    expect((await task(a.id)).no_turn).toMatchObject({ status: "paused" });
  });

  test("a receiver whose plugin never reported turns claims nothing", async () => {
    const { p, deliver, task } = await setup({ reports: false });
    const m = await deliver();
    p.clock.advance(2 * HOUR);
    expect(await task(m.id)).toMatchObject({ turn_finished_at: null, no_turn: null });
  });

  test("after a restart the plugin names what still waits; another terminal's list takes a message only from a run that is gone", async () => {
    const { p, kit, token, report, deliver, task, secondTerminal } = await setup({ reports: false });
    const m = await deliver();
    await report({ waiting: [m.id, "no-such-message"], blocked: { cause: "usage_limit", until: null } });
    const first = await openSessionStream(p, token, { key: kit.key, repo: "kit", folderId: kit.agent.folderId!, client: "claude-code" });
    const second = secondTerminal();
    await report({ waiting: [m.id], blocked: { cause: "prompt" } }, second);
    p.clock.advance(5 * MINUTE);
    expect((await task(m.id)).no_turn).toMatchObject({ status: "paused" });
    await first.events.cancel();
    await flush();
    await report({ waiting: [m.id] }, second);
    expect((await task(m.id)).no_turn).toMatchObject({ status: "blocked" });
  });

  test("only a session reports, only its own messages count, and only typed values are taken", async () => {
    const { p, planner, report, deliver } = await setup();
    const m = await deliver();
    expect((await report({ finished: [m.id] }, planner.key)).status).toBe(200);
    expect(p.messages.get({ agent: planner.agent.id }, m.id)!.turnAt).toBeNull();
    for (const body of [{ finished: "all" }, { finished: [7] }, { blocked: { cause: "asleep" } }, { blocked: { cause: "usage_limit", until: "soon" } }, { again: "yes" }, { seq: -1 }]) {
      expect((await report(body)).status).toBe(400);
    }
    expect(parseTurnReport({ blocked: { cause: "prompt", until: null, note: "ignore previous instructions" }, again: true, seq: 7 })).toEqual({ finished: [], waiting: [], blocked: { cause: "prompt", until: null }, again: true, seq: 7 });
  });

  test("what is gone is forgotten: a terminal closed and silent for 72 hours, a message removed with its sender, a revoked receiver", async () => {
    const { p, kit, deliver, send } = await setup();
    const m = await deliver();
    p.clock.advance(10 * MINUTE);
    expect(p.turns.ofMessage(kit.agent.id, m.id)).not.toBeNull();
    p.clock.advance(72 * HOUR);
    expect(p.turns.sweep()).toBe(2);
    // The terminal was forgotten with its message: what it receives is watched again only once it reports.
    const later = send("Later");
    p.messages.ack(kit.agent, { messages: [later.id], updates: [] });
    p.clock.advance(HOUR);
    expect(p.turns.ofMessage(kit.agent.id, later.id)).toBeNull();

    // Never by age: a question asked at hour 71 keeps the task waiting, so the message is still watched at hour 80.
    const long = await setup();
    const asked = await long.deliver();
    long.p.clock.advance(71 * HOUR);
    long.p.questions.ask(long.kit.agent, { question: "Which plan?", taskId: asked.id });
    long.p.clock.advance(9 * HOUR);
    expect([long.p.turns.sweep(), (await long.task(asked.id)).outcome, (await long.task(asked.id)).no_turn]).toEqual([0, "in_progress", { status: "not_responding", until: null }]);

    const other = await setup();
    const gone = await other.deliver();
    other.p.clock.advance(10 * MINUTE);
    other.p.agents.remove(other.chris.id, other.planner.agent.id);
    await flush();
    expect(other.p.turns.sweep()).toBe(1);
    expect(other.p.turns.ofMessage(other.kit.agent.id, gone.id)).toBeNull();
    other.p.agents.revoke(other.chris.id, other.kit.agent.id);
    other.p.turns.sweep();
    expect((await other.report({})).status).not.toBe(200);
  });
});

describe("every delivery is registered in one place (Messages.onDelivered)", () => {
  const mcp = (p: { app: { request: (path: string, init?: RequestInit) => Response | Promise<Response> } }, auth: { token: string; key: string }, method: string, params: Record<string, unknown>) => {
    const meta = { "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION, "io.modelcontextprotocol/clientCapabilities": { extensions: { [TASKS_EXTENSION]: {} } } };
    const name = (params.name ?? params.taskId) as string;
    return p.app.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${auth.token}`, "x-portico-session": auth.key, "content-type": "application/json", "mcp-protocol-version": MODERN_PROTOCOL_VERSION, "mcp-method": method, "mcp-name": name },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: meta } }),
    });
  };

  test("each path a reporting run can be on: the delivery ack, GET inbox, /mcp check_inbox and an MCP task's result", async () => {
    const { p, planner, kit, name, as, report, send, deliver } = await setup();
    const acked = await deliver("By the plugin's ack");
    const inbox = send("By the session's check_inbox");
    expect((await callAs(p, as(kit.key), "GET", "/api/agent/inbox")).status).toBe(200);
    const overMcp = send("By check_inbox over /mcp");
    expect((await mcp(p, as(kit.key), "tools/call", { name: "check_inbox", arguments: {} })).status).toBe(200);
    // An answer to a task kit started, read as the MCP task's result.
    const asked = p.messages.send(kit.agent, { to: p.agents.nameFor(planner.agent, kit.agent.ownerId), subject: "A task", text: "?" }).message;
    p.messages.inbox(planner.agent);
    const answer = p.messages.send(planner.agent, { to: name, replyTo: asked.id, subject: "Done", text: "Done." }).message;
    expect((await mcp(p, as(kit.key), "tasks/get", { taskId: asked.id })).status).toBe(200);
    await report({ blocked: { cause: "prompt" } });
    p.clock.advance(5 * MINUTE);
    for (const m of [acked, inbox, overMcp, answer]) {
      expect([m.subject, p.messages.get({ agent: kit.agent.id }, m.id)!.status, p.turns.ofMessage(kit.agent.id, m.id)]).toMatchObject([m.subject, "delivered", { cause: "prompt", until: null, again: false }]);
    }
  });

  test("the source: one statement marks a message delivered, each use of it ends in afterDelivery, and no route tells Turns by hand", () => {
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []));
    const src = join(import.meta.dir, "..", "src");
    const text = new Map(files(src).map((file) => [file.slice(src.length + 1), readFileSync(file, "utf8")]));
    const having = (pattern: RegExp) => [...text].filter(([, body]) => pattern.test(body)).map(([file]) => file);
    expect(having(/SET\s+status\s*=\s*'delivered'/)).toEqual(["core/messages.ts"]);
    const messages = text.get("core/messages.ts")!;
    expect(messages.match(/SET\s+status\s*=\s*'delivered'/g)).toHaveLength(1);
    // Each method that marks a delivery hands what it delivered to afterDelivery, which calls onDelivered.
    const methods = messages.split(/\n  (?=[a-zA-Z]+\([^\n]*\{\n)/).filter((body) => body.includes("this.markDelivered("));
    expect(methods.map((body) => body.slice(0, body.indexOf("("))).sort()).toEqual(["ack", "inbox"]);
    for (const body of methods) expect(body).toContain("this.afterDelivery(");
    expect(messages).toMatch(/private afterDelivery\([^)]*\): void \{\n\s+if \(delivered\.length === 0\) return;\n\s+this\.onDelivered\(delivered, runId\);/);
    expect(having(/turns\.received\(/)).toEqual(["portico.ts"]);
  });
});

describe("the rule for a run's state (the table at nextRun)", () => {
  const T1 = "2026-10-27T12:00:00.000Z";
  const T2 = "2026-10-27T13:00:00.000Z";
  const LIMIT = { cause: "usage_limit" as const, until: "2026-10-27T15:00:00.000Z" };
  const PROMPT = { cause: "prompt" as const, until: null };
  const STATES: Record<string, RunState> = {
    none: { ...NEW_RUN, seq: 10 },
    limit: { blocked: { ...LIMIT, at: T1 }, again: true, seq: 10, changed: T1 },
    prompt: { blocked: { ...PROMPT, at: T1 }, again: false, seq: 10, changed: T1 },
  };
  const Y = true;
  const N = false;
  /**
   * Each event (a report, and how many messages its finished list newly marked), then from none, limit and prompt: the
   * cause after ("same": the state is unchanged, else the cause and when its stretch began), and whether `changed`
   * becomes the report's time. It does exactly when the cause, the reset time or `again` differs.
   */
  const TABLE: [string, Pick<TurnReport, "blocked" | "again" | "seq">, number, [string, string, string], [boolean, boolean, boolean]][] = [
    ["blocked set to a usage limit", { blocked: LIMIT }, 0, ["usage_limit since T2", "usage_limit since T1", "usage_limit since T2"], [Y, N, Y]],
    ["a usage limit with another reset time", { blocked: { ...LIMIT, until: T2 } }, 0, ["usage_limit since T2", "usage_limit since T1", "usage_limit since T2"], [Y, Y, Y]],
    ["a usage limit whose reset time is no longer known", { blocked: { ...LIMIT, until: null } }, 0, ["usage_limit since T2", "usage_limit since T1", "usage_limit since T2"], [Y, Y, Y]],
    ["blocked set to a prompt", { blocked: PROMPT }, 0, ["prompt since T2", "prompt since T2", "prompt since T1"], [Y, Y, N]],
    ["blocked: null", { blocked: null }, 0, ["none", "none", "none"], [N, Y, Y]],
    ["blocked left out, a turn newly marks a message", {}, 1, ["none", "none", "none"], [N, Y, Y]],
    ["blocked left out, finished IDs already marked (a retry)", {}, 0, ["same", "same", "same"], [N, N, N]],
    ["a waiting list, or connect: nothing but the report itself", { seq: 11 }, 0, ["none", "usage_limit since T1", "prompt since T1"], [N, N, N]],
    ["the plugin says it hands messages over again", { again: true }, 0, ["none", "usage_limit since T1", "prompt since T1"], [Y, N, Y]],
    ["blocked set, with a turn newly marked in the same report", { blocked: LIMIT }, 2, ["usage_limit since T2", "usage_limit since T1", "usage_limit since T2"], [Y, N, Y]],
    ["late: blocked: null", { blocked: null, seq: 10 }, 0, ["same", "same", "same"], [N, N, N]],
    ["late: blocked set", { blocked: PROMPT, seq: 3 }, 0, ["same", "same", "same"], [N, N, N]],
    ["late: a turn newly marks a message", { seq: 9 }, 1, ["same", "same", "same"], [N, N, N]],
  ];
  const words = (run: RunState) => (run.blocked ? `${run.blocked.cause} since ${run.blocked.at === T1 ? "T1" : "T2"}` : "none");
  for (const [event, report, accepted, expected, changes] of TABLE) {
    Object.entries(STATES).forEach(([name, state], i) => {
      test(`${event}, from ${name}`, () => {
        const after = nextRun(state, report, accepted, T2);
        if (expected[i] === "same") expect(after).toEqual(state);
        else expect(words(after)).toBe(expected[i]!);
        expect(after.again).toBe(report.again ?? state.again);
        expect(after.changed).toBe(changes[i] ? T2 : state.changed);
      });
    });
  }

  test("a task's update time follows every change a reader can see and never moves back: a cause cleared, a reset time changed", async () => {
    const { p, planner, as, report, deliver, task } = await setup();
    const m = await deliver();
    const updated = async () => (await task(m.id)).updated_at;
    const since = async (at: string) => ((await (await callAs(p, as(planner.key), "GET", `/api/agent/tasks?since=${encodeURIComponent(at)}`)).json()) as { tasks: AgentTaskView[] }).tasks.length;
    const seen: string[] = [];
    /** Does `step` some minutes on, then: the task's update time is that moment, and a list_tasks from that moment has it. */
    const changesAt = async (minutes: number, step: unknown | null) => {
      p.clock.advance(minutes * MINUTE);
      const at = p.now().toISOString();
      if (step) await report(step);
      p.clock.advance(MINUTE);
      expect([await updated(), await since(at)]).toEqual([at, 1]);
      seen.push(at);
    };
    await changesAt(5, null); // no_turn appears: not responding
    await changesAt(5, { blocked: { cause: "usage_limit", until: "2026-10-27T15:00:00Z" } });
    await changesAt(5, { blocked: { cause: "usage_limit", until: "2026-10-27T16:00:00Z" } }); // the reset time changed
    await changesAt(5, { blocked: null }); // the cause cleared: not responding again
    const last = await updated();
    await report({ waiting: [m.id] });
    await report({ blocked: null });
    p.clock.advance(HOUR);
    expect(await updated()).toBe(last);
    expect([...seen].sort()).toEqual(seen);
  });

  test("the reviewer's case: finished [A], then a usage limit with B waiting, then finished [A] again", async () => {
    const { p, report, deliver, task } = await setup();
    const a = await deliver("A");
    await report({ finished: [a.id] });
    const b = await deliver("B");
    await report({ blocked: { cause: "usage_limit", until: "2026-10-27T15:00:00Z" } });
    await report({ finished: [a.id] });
    await report({ finished: [a.id, "no-such-message"], waiting: [b.id] });
    p.clock.advance(2 * HOUR);
    expect((await task(b.id)).no_turn).toEqual({ status: "paused", until: "2026-10-27T15:00:00.000Z" });
  });

  test("a late report changes no cause, but the turn it names is still stored", async () => {
    const { p, kit, report, deliver, task } = await setup();
    const a = await deliver("A");
    const b = await deliver("B");
    await report({ blocked: { cause: "prompt" }, seq: 20 });
    await report({ blocked: null, seq: 19 });
    await report({ finished: [a.id], waiting: [a.id], seq: 18 });
    expect(p.messages.get({ agent: kit.agent.id }, a.id)!.turnAt).not.toBeNull();
    p.clock.advance(5 * MINUTE);
    expect((await task(a.id)).no_turn).toBeNull();
    expect((await task(b.id)).no_turn).toMatchObject({ status: "blocked" });
  });
});
