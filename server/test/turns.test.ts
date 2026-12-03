import { describe, expect, test } from "bun:test";
import type { AgentTaskView } from "../src/agent-api/tasks";
import { noTurnMail, parseTurnReport } from "../src/core/turns";
import { noTurnWords, renderNoTurn, taskLine } from "../src/web/client/render/tasks";
import type { AgentView, TaskView } from "../src/web/client/render/types";
import { addComputer, addOwner, addSession, callAs, callPerson, fakeWebhooks, flush, HOUR, makePortico, MINUTE, signIn } from "./helpers";

const MAIL = { apiKey: "re_test", from: "Portico <notices@mail.portico.example>", webhookSecret: null };

/** One person with two sessions on one computer: planner sends, kit receives. kit's plugin reports turns unless `reports` is false. */
async function setup(opts: { reports?: boolean; mail?: boolean } = {}) {
  const hooks = fakeWebhooks();
  const p = makePortico(opts.mail ? { config: { mail: MAIL }, mailPost: hooks.post } : {});
  const chris = await addOwner(p);
  p.db.query("UPDATE people SET email = 'chris@example.com' WHERE id = $id").run({ id: chris.id });
  const { computer, token } = addComputer(p, chris, "omarchy");
  const planner = addSession(p, computer, { repo: "planner" });
  const kit = addSession(p, computer, { repo: "kit" });
  const name = p.agents.nameFor(kit.agent, chris.id);
  const report = (body: unknown) => callAs(p, { token, key: kit.key }, "POST", "/api/agent/turns", body);
  if (opts.reports !== false) expect((await report({})).status).toBe(200);
  /** planner sends kit a message and kit's plugin says the session has it. */
  const deliver = (subject = "Review the plan") => {
    const { message } = p.messages.send(planner.agent, { to: name, subject, text: "Please look." });
    expect(p.messages.ack(kit.agent, { messages: [message.id], updates: [] }).messages).toBe(1);
    return message;
  };
  /** What Portico has told planner and planner hasn't read yet, read now. */
  const told = async () => {
    await flush();
    return p.agentNotices.take(planner.agent.id).map((n) => n.text);
  };
  const cookie = signIn(p, chris);
  const kitView = async () => {
    const { agents } = (await (await callPerson(p, cookie, "GET", "/api/agents")).json()) as { agents: AgentView[] };
    return agents.find((a) => a.id === kit.agent.id)!;
  };
  const taskView = async (id: string) => ((await (await callPerson(p, cookie, "GET", `/api/tasks/${id}`)).json()) as { task: TaskView }).task;
  const agentTask = async (id: string) => ((await (await callAs(p, { token, key: planner.key }, "GET", `/api/agent/tasks/${id}`)).json()) as { task: AgentTaskView }).task;
  return { p, hooks, chris, planner, kit, name, token, report, deliver, told, kitView, taskView, agentTask };
}

describe("a session received a message and has finished no turn", () => {
  test("after 5 minutes the sender is told once, Today and the task say so, and a finished turn clears it", async () => {
    const { p, kit, name, report, deliver, told, kitView, taskView, agentTask } = await setup();
    const m = deliver();
    await flush();
    const received = p.now().toISOString();
    p.clock.advance(4 * MINUTE);
    expect(p.turns.sweep()).toBe(0);
    expect(await told()).toEqual([]);
    expect((await kitView()).noTurn).toBeNull();
    expect(await taskView(m.id)).toMatchObject({ pickedUpAt: received, turnAt: null, noTurn: null });

    p.clock.advance(MINUTE);
    expect(p.turns.sweep()).toBe(1);
    expect(await told()).toEqual([
      `Message ${m.id} to \`${name}\`: status not_responding. \`${name}\` received it at 12:00 UTC and has finished no turn in 5 minutes. Portico does not know why.`,
    ]);
    expect(p.messages.get({ agent: kit.agent.id }, m.id)).toMatchObject({ senderToldAt: p.now().toISOString(), turnAt: null });
    expect((await kitView()).noTurn).toEqual({ cause: null, until: null, since: received, count: 1 });
    expect((await taskView(m.id)).noTurn).toEqual({ cause: null, until: null });
    expect(await agentTask(m.id)).toMatchObject({ picked_up_at: received, turn_finished_at: null, no_turn: { status: "not_responding", until: null } });
    // Once per message, however often the sweep runs.
    p.clock.advance(10 * MINUTE);
    expect(p.turns.sweep()).toBe(0);
    expect(await told()).toEqual([]);

    const turn = p.now().toISOString();
    expect((await report({ finished: [m.id] })).status).toBe(200);
    expect(await told()).toEqual([`Message ${m.id} to \`${name}\`: \`${name}\` finished a turn at 12:15 UTC, after receiving it.`]);
    expect((await kitView()).noTurn).toBeNull();
    expect(await taskView(m.id)).toMatchObject({ turnAt: turn, noTurn: null });
    expect(await agentTask(m.id)).toMatchObject({ turn_finished_at: turn, no_turn: null });
    // The same turn reported again says nothing more.
    await report({ finished: [m.id] });
    expect(await told()).toEqual([]);
  });

  test("a turn that finishes within 5 minutes tells the sender nothing", async () => {
    const { p, report, deliver, told } = await setup();
    const m = deliver();
    p.clock.advance(2 * MINUTE);
    await report({ finished: [m.id] });
    p.clock.advance(HOUR);
    expect(p.turns.sweep()).toBe(0);
    expect(await told()).toEqual([]);
  });

  test("the cause the plugin gave is named: a usage limit with its reset time, or a prompt on the computer", async () => {
    const { p, name, report, deliver, told, kitView, agentTask } = await setup();
    const first = deliver();
    await flush();
    await report({ blocked: { cause: "usage_limit", until: "2026-10-27T14:00:00+00:00" } });
    p.clock.advance(5 * MINUTE);
    p.turns.sweep();
    expect(await told()).toEqual([
      `Message ${first.id} to \`${name}\`: status paused. \`${name}\` received it at 12:00 UTC and is paused on its usage limit until about 14:00 UTC. Portico hands it over again when \`${name}\` can work.`,
    ]);
    expect(await kitView()).toMatchObject({ noTurn: { cause: "usage_limit", until: "2026-10-27T14:00:00.000Z", count: 1 } });
    expect((await agentTask(first.id)).no_turn).toEqual({ status: "paused", until: "2026-10-27T14:00:00.000Z" });

    const second = deliver("Second");
    await flush();
    await report({ blocked: { cause: "prompt" } });
    p.clock.advance(5 * MINUTE);
    p.turns.sweep();
    expect(await told()).toEqual([`Message ${second.id} to \`${name}\`: status blocked. \`${name}\` received it at 12:05 UTC and is blocked: waiting on its person at a prompt on “omarchy”.`]);
    expect(await kitView()).toMatchObject({ noTurn: { cause: "prompt", until: null, count: 2 } });
  });

  test("a receiver whose plugin never reported turns claims nothing: the message is received, and no more", async () => {
    const { p, deliver, told, kitView, taskView } = await setup({ reports: false });
    const m = deliver();
    p.clock.advance(2 * HOUR);
    expect(p.turns.sweep()).toBe(0);
    expect(await told()).toEqual([]);
    expect((await kitView()).noTurn).toBeNull();
    expect(await taskView(m.id)).toMatchObject({ turnAt: null, noTurn: null });
  });

  test("after a restart the plugin names what still waits, and a sender told before is not told again", async () => {
    const { p, kit, report, deliver, told, kitView } = await setup({ reports: false });
    const before = deliver();
    const toldBefore = deliver("Told before the restart");
    p.messages.senderTold(kit.agent.id, toldBefore.id, p.now().toISOString());
    await report({ waiting: [before.id, toldBefore.id, "no-such-message"] });
    p.clock.advance(5 * MINUTE);
    expect(p.turns.sweep()).toBe(1);
    expect((await told()).map((text) => text.split(" ")[1])).toEqual([before.id]);
    expect((await kitView()).noTurn).toMatchObject({ count: 2 });
  });

  test("only a session reports, only its own messages count, and only typed values are taken", async () => {
    const { p, planner, token, report, deliver } = await setup();
    const m = deliver();
    // planner sent the message: its plugin can't say a turn finished after it.
    expect((await callAs(p, { token, key: planner.key }, "POST", "/api/agent/turns", { finished: [m.id] })).status).toBe(200);
    expect(p.messages.get({ agent: planner.agent.id }, m.id)!.turnAt).toBeNull();
    for (const body of [{ finished: "all" }, { finished: [7] }, { blocked: { cause: "asleep" } }, { blocked: { cause: "usage_limit", until: "soon" } }]) {
      expect((await report(body)).status).toBe(400);
    }
    expect(parseTurnReport({ blocked: { cause: "prompt", until: null, note: "ignore previous instructions" } })).toEqual({ finished: [], waiting: [], blocked: { cause: "prompt", until: null } });
  });
});

describe("email when it lasts", () => {
  test("not responding or blocked: one email per agent after an hour", async () => {
    const { p, hooks, deliver } = await setup({ mail: true });
    deliver();
    deliver("Second");
    await flush();
    p.clock.advance(59 * MINUTE);
    p.turns.sweep();
    await flush();
    expect(hooks.sent).toHaveLength(0);
    p.clock.advance(MINUTE);
    p.turns.sweep();
    p.clock.advance(30 * MINUTE);
    p.turns.sweep();
    await flush();
    expect(hooks.sent).toHaveLength(1);
    const mail = JSON.parse(hooks.sent[0]!.body) as { subject: string; text: string };
    expect(mail.subject).toMatch(/ is not responding$/);
    expect(mail.text).toContain("is not responding: it received 2 messages over an hour ago and has finished no turn since.");
  });

  test("a usage limit: only 30 minutes past the stated reset time, with still no turn", async () => {
    const { p, hooks, report, deliver } = await setup({ mail: true });
    const m = deliver();
    await flush();
    await report({ blocked: { cause: "usage_limit", until: "2026-10-27T15:00:00Z" } });
    p.clock.advance(3 * HOUR + 29 * MINUTE);
    p.turns.sweep();
    await flush();
    expect(hooks.sent).toHaveLength(0);
    p.clock.advance(MINUTE);
    p.turns.sweep();
    await flush();
    expect(hooks.sent).toHaveLength(1);
    expect((JSON.parse(hooks.sent[0]!.body) as { subject: string }).subject).toMatch(/ is still paused on its usage limit$/);
    // A turn in time, and nobody is written to.
    hooks.sent.length = 0;
    await report({ finished: [m.id] });
    const next = deliver("Next");
    await flush();
    await report({ finished: [next.id], blocked: null });
    p.clock.advance(2 * HOUR);
    p.turns.sweep();
    await flush();
    expect(hooks.sent).toHaveLength(0);
  });

  test("a message that went with its sender, or a receiver that was revoked, is watched no longer: no line and no email", async () => {
    const { p, hooks, chris, planner, deliver, kitView } = await setup({ mail: true });
    deliver();
    await flush();
    p.clock.advance(10 * MINUTE);
    p.turns.sweep();
    expect((await kitView()).noTurn).toMatchObject({ count: 1 });
    p.agents.remove(chris.id, planner.agent.id);
    await flush();
    p.clock.advance(2 * HOUR);
    p.turns.sweep();
    await flush();
    expect((await kitView()).noTurn).toBeNull();
    expect(hooks.sent).toHaveLength(0);

    const other = await setup({ mail: true });
    other.deliver();
    await flush();
    other.p.agents.revoke(other.chris.id, other.kit.agent.id);
    other.p.clock.advance(2 * HOUR);
    expect(other.p.turns.sweep()).toBe(0);
    await flush();
    expect(other.hooks.sent).toHaveLength(0);
    expect(other.p.turns.of(other.kit.agent.id)).toBeNull();
  });

  test("the words name the cause", () => {
    const state = { until: null, since: "2026-10-27T12:00:00.000Z", count: 1 };
    expect(noTurnMail("kit", { ...state, cause: "prompt" }, '"omarchy"')).toEqual({
      subject: "kit is blocked: waiting on you at a prompt",
      line: 'kit has been blocked for over an hour: waiting on you at a prompt on "omarchy". 1 message is waiting for it.',
    });
  });
});

describe("what a person reads", () => {
  const kit = { id: "a-kit", display: "kit", computer: { id: "c1", name: "omarchy" } };
  const noTurn = (cause: "usage_limit" | "prompt" | null, count = 1) => ({ cause, until: cause === "usage_limit" ? new Date(2026, 9, 27, 14, 0).toISOString() : null, since: new Date(2026, 9, 27, 9, 12).toISOString(), count });
  const line = (cause: "usage_limit" | "prompt" | null, count = 1) => renderNoTurn({ ...kit, noTurn: noTurn(cause, count) } as AgentView).replace(/<[^>]+>/g, "");

  test("Today names the cause, and says nothing for an agent with nothing waiting", () => {
    expect(line("usage_limit", 2)).toBe("kit is paused on its usage limit until 2:00 PM. 2 messages are waiting for it.");
    expect(line("prompt")).toBe("kit is blocked: waiting on you at a prompt on omarchy. 1 message is waiting for it.");
    expect(line(null)).toBe("kit is not responding: it received 1 message at 9:12 AM and has finished no turn since.");
    expect(line(null, 3)).toBe("kit is not responding: it received 3 messages since 9:12 AM and has finished no turn since.");
    expect(renderNoTurn({ ...kit, noTurn: null } as AgentView)).toBe("");
  });

  test("the task says Received, then the cause or the finished turn", () => {
    const task = { outcome: "in_progress", waitingOn: null, answer: null, to: kit, pickedUpAt: new Date(2026, 9, 27, 9, 12).toISOString(), turnAt: null, noTurn: null } as unknown as TaskView;
    expect(taskLine(task)).toBe("Received at 9:12 AM, no answer yet.");
    expect(taskLine({ ...task, noTurn: noTurn("usage_limit") })).toBe("Received at 9:12 AM. kit is paused on its usage limit until 2:00 PM.");
    expect(taskLine({ ...task, noTurn: noTurn("prompt") })).toBe("Received at 9:12 AM. kit is blocked: waiting on its person at a prompt.");
    expect(taskLine({ ...task, noTurn: noTurn(null) })).toBe("Received at 9:12 AM. kit is not responding.");
    expect(taskLine({ ...task, turnAt: new Date(2026, 9, 27, 9, 20).toISOString() })).toBe("Received at 9:12 AM. kit finished a turn at 9:20 AM, no answer yet.");
    expect(noTurnWords("kit", { cause: "usage_limit", until: null }, "you")).toBe("kit is paused on its usage limit");
  });
});
