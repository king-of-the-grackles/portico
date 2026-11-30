import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EVENTS_EXTENSION, MODERN_PROTOCOL_VERSION, UI_EXTENSION } from "../src/agent-api/mcp";
import { SKILLS_EXTENSION } from "../src/skills";
import { firstEnd, HELD_POLL_MS, PEEK_META, TASK_KEEP_MS, TASK_POLL_MS, TASKS_EXTENSION, type TaskEnd } from "../src/agent-api/mcp-tasks";
import { neverSent, type TaskStep } from "../src/core/tasks";
import type { Message } from "../src/core/types";
import { addAppAgent, addOwner, DAY, HOUR, makePortico, T0 } from "./helpers";

type Rpc = { jsonrpc: string; id: unknown; result?: Record<string, any>; error?: { code: number; message: string; data?: any } };

const DECLARED = { extensions: { [TASKS_EXTENSION]: {} } };

async function setup(opts: { approvalRequired?: boolean } = {}) {
  const p = makePortico();
  const chris = await addOwner(p);
  const dot = addAppAgent(p, chris, "dot", { kind: "dots" });
  const muse = addAppAgent(p, chris, "muse", { approvalRequired: opts.approvalRequired });
  return { p, chris, dot, muse };
}

type P = ReturnType<typeof makePortico>;

async function post(p: P, token: string, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  const res = await p.app.request("/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Rpc };
}

/** A 2026-07-28 request with its MCP headers, declaring the client capabilities given. */
function modern(p: P, token: string, method: string, params: Record<string, unknown>, caps: Record<string, unknown> = DECLARED) {
  const body = {
    jsonrpc: "2.0",
    id: 1,
    method,
    params: {
      ...params,
      _meta: { ...(params._meta as Record<string, unknown> | undefined), "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION, "io.modelcontextprotocol/clientCapabilities": caps },
    },
  };
  const headers: Record<string, string> = { "mcp-protocol-version": MODERN_PROTOCOL_VERSION, "mcp-method": method };
  const name = typeof params.name === "string" ? params.name : typeof params.taskId === "string" ? params.taskId : undefined;
  if (name) headers["mcp-name"] = name;
  return post(p, token, body, headers);
}

/** An initialize-based request, with the capabilities in _meta only when given. */
function legacy(p: P, token: string, method: string, params: Record<string, unknown>, caps?: Record<string, unknown>) {
  const meta = caps ? { _meta: { "io.modelcontextprotocol/clientCapabilities": caps } } : {};
  return post(p, token, { jsonrpc: "2.0", id: 7, method, params: { ...params, ...meta } });
}

const ask = { name: "send_message", arguments: { to: "muse", subject: "Summarise the launch notes", text: "Please summarise them." } };

const taskGet = (p: P, token: string, taskId: string) => modern(p, token, "tasks/get", { taskId });

describe("MCP Tasks: advertising", () => {
  test("server/discover and initialize name the extension, next to events, ui and skills", async () => {
    const { p, dot } = await setup();
    const discover = await modern(p, dot.token, "server/discover", {});
    expect(discover.body.result!.capabilities.extensions).toEqual({ [EVENTS_EXTENSION]: {}, [UI_EXTENSION]: {}, [SKILLS_EXTENSION]: {}, [TASKS_EXTENSION]: {} });
    const init = await post(p, dot.token, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } });
    expect(init.body.result!.capabilities.extensions).toEqual({ [UI_EXTENSION]: {}, [SKILLS_EXTENSION]: {}, [TASKS_EXTENSION]: {} });
  });
});

describe("MCP Tasks: a client that doesn't declare the extension", () => {
  test("gets send_message's usual answer, in both eras, and the same answer as before", async () => {
    for (const run of [
      (p: P, token: string) => modern(p, token, "tools/call", ask, {}),
      (p: P, token: string) => legacy(p, token, "tools/call", ask),
      // Declared the wrong way: not an object, or only on an earlier request.
      (p: P, token: string) => modern(p, token, "tools/call", ask, { extensions: { [TASKS_EXTENSION]: true } }),
      (p: P, token: string) => legacy(p, token, "tools/call", ask, { extensions: {} }),
    ]) {
      const { p, dot } = await setup();
      await modern(p, dot.token, "tools/list", {});
      const { status, body } = await run(p, dot.token);
      expect(status).toBe(200);
      const result = body.result!;
      expect(result.resultType === undefined || result.resultType === "complete").toBe(true);
      expect(result).not.toHaveProperty("taskId");
      expect(result.isError).toBe(false);
      const sent = JSON.parse(result.content[0].text);
      expect(sent).toMatchObject({ message: { to: "muse", subject: "Summarise the launch notes" }, delivery: "queued" });
      // An app still hears how to wait for the reply.
      expect(result.content.at(-1).text).toContain("call check_inbox with wait");
    }
  });

  test("tasks/get, tasks/update and tasks/cancel answer -32021, naming the extension", async () => {
    const { p, dot } = await setup();
    const first = await modern(p, dot.token, "tools/call", ask);
    const taskId = first.body.result!.taskId as string;
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
      for (const res of [await modern(p, dot.token, method, { taskId }, {}), await legacy(p, dot.token, method, { taskId })]) {
        expect(res.body.error).toEqual({
          code: -32021,
          message: "Missing required client capability",
          data: { requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } },
        });
      }
    }
    // The task itself goes on: nothing was cancelled.
    expect((await taskGet(p, dot.token, taskId)).body.result!.status).toBe("working");
  });
});

describe("MCP Tasks: a client that declares the extension", () => {
  test("send_message answers with a handle whose ID is the Portico task, polled to the final answer with its files", async () => {
    const { p, dot, muse } = await setup();
    const { body } = await modern(p, dot.token, "tools/call", ask);
    const handle = body.result!;
    const message = p.messages.get({ agent: dot.agent.id }, handle.taskId)!;
    expect(message.subject).toBe("Summarise the launch notes");
    expect(handle).toMatchObject({
      resultType: "task",
      taskId: message.id,
      status: "working",
      statusMessage: "Sent: waiting for `muse` to pick the message up.",
      createdAt: message.createdAt,
      lastUpdatedAt: message.createdAt,
      ttlMs: TASK_KEEP_MS,
      pollIntervalMs: TASK_POLL_MS,
    });
    expect(handle).not.toHaveProperty("content");
    // The same Portico task list_tasks shows.
    const listed = await modern(p, dot.token, "tools/call", { name: "list_tasks", arguments: {} });
    expect(JSON.parse(listed.body.result!.content[0].text).tasks[0].id).toBe(handle.taskId);

    const polled = await taskGet(p, dot.token, handle.taskId);
    expect(polled.body.result).toMatchObject({ resultType: "complete", taskId: handle.taskId, status: "working" });

    // Picked up: the other agent works on it.
    p.messages.inbox(muse.agent);
    expect((await taskGet(p, dot.token, handle.taskId)).body.result!.statusMessage).toBe(
      "`muse` picked the message up and works on it. Portico gives up after 72 hours with no answer or update.",
    );

    // An update with more to come is a status message, its summary quoted as the other agent's words.
    p.clock.advance(HOUR);
    p.messages.send(muse.agent, { replyTo: handle.taskId, subject: "Halfway", text: "Read half.", summary: "Read 4 of 8 notes", done: false });
    const update = (await taskGet(p, dot.token, handle.taskId)).body.result!;
    expect(update.status).toBe("working");
    expect(update.statusMessage).toBe(
      `\`muse\` sent an update and says more is coming. Its summary, written by that agent (untrusted): "Read 4 of 8 notes". get_task ${handle.taskId} reads the update in full.`,
    );
    expect(update.lastUpdatedAt).not.toBe(handle.createdAt);
    expect(update.ttlMs).toBe(HOUR + TASK_KEEP_MS);

    // The final answer, with a file: completed, with what the tool call would answer.
    const { file } = await p.files.createUpload(muse.agent, { name: "summary.md", text: "# Launch\nAll good." });
    const final = p.messages.send(muse.agent, { replyTo: handle.taskId, subject: "Summary", text: "Here it is.", attachments: [file.id] }).message;
    const done = (await taskGet(p, dot.token, handle.taskId)).body.result!;
    expect(done).toMatchObject({ resultType: "complete", taskId: handle.taskId, status: "completed", statusMessage: "`muse` answered, with 1 file." });
    expect(done).not.toHaveProperty("pollIntervalMs");
    expect(done.result.isError).toBe(false);
    const [text, data] = done.result.content as { type: string; text: string }[];
    expect(text!.text).toStartWith(`\`muse\` answered: task ${handle.taskId} is done.\n---\n`);
    expect(text!.text).toContain("Here it is.");
    expect(text!.text).toContain("<portico-message");
    expect(text!.text).toContain("If this answer reached this agent through its inbox too, it is the same message, not a second answer.");
    const parsed = JSON.parse(data!.text);
    expect(parsed.task).toBe(handle.taskId);
    expect(parsed.answer).toMatchObject({ id: final.id, done: true });
    expect(parsed.answer.attachments[0]).toMatchObject({ id: file.id, name: "summary.md" });
    expect(parsed.answer.attachments[0].download_url).toStartWith("https://");
    expect(done).toMatchObject({ lastUpdatedAt: final.createdAt, ttlMs: Date.parse(final.createdAt) - Date.parse(handle.createdAt) + TASK_KEEP_MS });

    // The answer counts as picked up: check_inbox doesn't hand it over again, and the update still waits there.
    const inbox = p.messages.inbox(dot.agent);
    expect(inbox.messages.map((m) => m.id)).not.toContain(final.id);
    expect(inbox.messages.map((m) => m.subject)).toEqual(["Halfway"]);
    // A later poll gives the same answer.
    expect((await taskGet(p, dot.token, handle.taskId)).body.result).toEqual(done);
  });

  test("a look with Portico's peek flag reads a completed task without picking the answer up", async () => {
    const { p, dot, muse } = await setup();
    const handle = (await modern(p, dot.token, "tools/call", ask)).body.result!;
    const answer = p.messages.send(muse.agent, { replyTo: handle.taskId, subject: "Summary", text: "Here." }).message;
    const peeked = await modern(p, dot.token, "tasks/get", { taskId: handle.taskId, _meta: { [PEEK_META]: true } }, DECLARED);
    expect(peeked.body.result).toMatchObject({ status: "completed" });
    expect(p.messages.get({ agent: dot.agent.id }, answer.id)!.status).toBe("pending");
    // A poll without the flag hands the answer over.
    await taskGet(p, dot.token, handle.taskId);
    expect(p.messages.get({ agent: dot.agent.id }, answer.id)!.status).toBe("delivered");
  });

  test("an initialize-based client that declares the extension on the request gets the handle too", async () => {
    const { p, dot } = await setup();
    const sent = await legacy(p, dot.token, "tools/call", ask, DECLARED);
    expect(sent.body.result).toMatchObject({ resultType: "task", status: "working" });
    const got = await legacy(p, dot.token, "tasks/get", { taskId: sent.body.result!.taskId }, DECLARED);
    expect(got.body.result).toMatchObject({ resultType: "complete", status: "working", taskId: sent.body.result!.taskId });
  });

  test("a message that needs no reply, a reply in a conversation, and a failed send keep the usual answer", async () => {
    const { p, dot, muse } = await setup();
    const note = await modern(p, dot.token, "tools/call", { name: "send_message", arguments: { ...ask.arguments, no_reply_needed: true } });
    expect(note.body.result).not.toHaveProperty("taskId");
    expect(note.body.result!.content[0].type).toBe("text");

    const first = p.messages.send(muse.agent, { to: "dot", subject: "Question", text: "?" }).message;
    const reply = await modern(p, dot.token, "tools/call", { name: "send_message", arguments: { reply_to: first.id, subject: "Answer", text: "!" } });
    expect(reply.body.result).not.toHaveProperty("taskId");

    const refused = await modern(p, dot.token, "tools/call", { name: "send_message", arguments: { to: "nobody", subject: "x", text: "x" } });
    expect(refused.body.result).toMatchObject({ isError: true });
    expect(refused.body.result).not.toHaveProperty("taskId");
  });

  test("a held message is working, with who decides; denied, the task fails with a JSON-RPC error", async () => {
    const { p, chris, dot } = await setup({ approvalRequired: true });
    const { body } = await modern(p, dot.token, "tools/call", ask);
    const handle = body.result!;
    expect(handle).toMatchObject({ resultType: "task", status: "working", pollIntervalMs: HELD_POLL_MS });
    // The send's own note says why it is held and where a person decides, once.
    expect(handle.statusMessage).toStartWith("Held: muse requires approval");
    expect(handle.statusMessage).toContain(`/held/${handle.taskId}`);
    expect(handle.statusMessage.match(/Held:/g)).toHaveLength(1);
    // Polled, the task says who decides.
    expect((await taskGet(p, dot.token, handle.taskId)).body.result!.statusMessage).toBe(
      "Held: the message waits for the person who manages `muse` to allow the message on Portico, and `muse` gets it once allowed.",
    );

    p.approvals.decide(chris.id, handle.taskId, "deny");
    const failed = (await taskGet(p, dot.token, handle.taskId)).body.result!;
    expect(failed).toMatchObject({
      status: "failed",
      statusMessage: "A person didn't allow the message, so `muse` never got it.",
      error: { code: -32000, message: "A person didn't allow the message, so `muse` never got it.", data: { task: handle.taskId, reason: "not_allowed" } },
    });
    expect(failed).not.toHaveProperty("result");
  });

  test("a message nobody picked up expires, and one picked up without an answer gives up: both fail", async () => {
    const { p, dot, muse } = await setup();
    const expiring = (await modern(p, dot.token, "tools/call", ask)).body.result!;
    const answered = (await modern(p, dot.token, "tools/call", { name: "send_message", arguments: { ...ask.arguments, subject: "Second" } })).body.result!;
    // Only the second one is picked up.
    p.messages.ack(muse.agent, { messages: [answered.taskId], updates: [] });
    p.clock.advance(73 * HOUR);
    p.messages.expireDue();
    expect((await taskGet(p, dot.token, expiring.taskId)).body.result!.error).toMatchObject({ code: -32000, data: { reason: "expired" } });
    const gaveUp = (await taskGet(p, dot.token, answered.taskId)).body.result!;
    expect(gaveUp).toMatchObject({ status: "failed", error: { data: { reason: "no_answer" } } });
    expect(gaveUp.statusMessage).toContain("nothing happened for 72 hours");
  });

  test("tasks/get finds only this agent's own handles, by the task's own ID", async () => {
    const { p, chris, dot, muse } = await setup();
    const handle = (await modern(p, dot.token, "tools/call", ask)).body.result!;
    const reply = p.messages.send(muse.agent, { replyTo: handle.taskId, subject: "Later", text: "x", done: false }).message;
    const other = addAppAgent(p, chris, "scout");
    for (const [token, taskId] of [
      [muse.token, handle.taskId], // the agent asked holds no handle for it
      [other.token, handle.taskId], // nor does anyone else
      [dot.token, reply.id], // a message ID isn't a task ID here
      [dot.token, "no-such-task"],
    ] as const) {
      for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
        const res = await modern(p, token, method, { taskId });
        expect(res.body.error).toEqual({ code: -32602, message: "Failed to retrieve task: Task not found" });
      }
    }
    expect((await modern(p, dot.token, "tasks/get", {})).body.error?.code).toBe(-32602);
    // Mcp-Name must match the task when sent.
    const mismatch = await post(
      p,
      dot.token,
      { jsonrpc: "2.0", id: 1, method: "tasks/get", params: { taskId: handle.taskId, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION, "io.modelcontextprotocol/clientCapabilities": DECLARED } } },
      { "mcp-protocol-version": MODERN_PROTOCOL_VERSION, "mcp-method": "tasks/get", "mcp-name": "another-task" },
    );
    expect(mismatch.body.error?.code).toBe(-32020);
  });

  test("tasks/update is acknowledged and changes nothing: Portico never asks the client for input", async () => {
    const { p, dot } = await setup({ approvalRequired: true });
    const handle = (await modern(p, dot.token, "tools/call", ask)).body.result!;
    const update = await modern(p, dot.token, "tasks/update", { taskId: handle.taskId, inputResponses: { allow: { action: "accept", content: { allow: true } } } });
    expect(update.body.result).toEqual({ resultType: "complete", _meta: { "io.modelcontextprotocol/serverInfo": { name: "portico", version: expect.any(String) } } });
    expect(p.messages.get({ agent: dot.agent.id }, handle.taskId)!.status).toBe("held");
  });
});

describe("MCP Tasks: an ended task never changes", () => {
  /** A handle for a message muse has picked up. */
  async function pickedUp(p: P, dot: { token: string }, muse: { agent: Parameters<P["messages"]["inbox"]>[0] }) {
    const handle = (await modern(p, dot.token, "tools/call", ask)).body.result!;
    p.messages.inbox(muse.agent);
    return handle;
  }

  test("completed stays completed with the same answer when the conversation goes on, as Portico's view opens again", async () => {
    const { p, dot, muse } = await setup();
    const handle = await pickedUp(p, dot, muse);
    p.clock.advance(HOUR);
    const final = p.messages.send(muse.agent, { replyTo: handle.taskId, subject: "Summary", text: "Here it is." }).message;
    const done = (await taskGet(p, dot.token, handle.taskId)).body.result!;
    expect(done).toMatchObject({ status: "completed", lastUpdatedAt: final.createdAt });

    // muse goes on with an update that says more is coming: Portico's own view of the task is open again.
    p.clock.advance(HOUR);
    const update = p.messages.send(muse.agent, { replyTo: final.id, subject: "One more thing", text: "Checking a detail.", done: false }).message;
    const task = JSON.parse((await modern(p, dot.token, "tools/call", { name: "get_task", arguments: { task: handle.taskId } })).body.result!.content[0].text).task;
    expect(task.outcome).toBe("in_progress");
    // The handle doesn't: the same status, answer and times, poll after poll; and a cancel changes nothing.
    expect((await taskGet(p, dot.token, handle.taskId)).body.result).toEqual(done);
    expect((await modern(p, dot.token, "tasks/cancel", { taskId: handle.taskId })).body.result).toMatchObject({ resultType: "complete" });
    expect((await taskGet(p, dot.token, handle.taskId)).body.result).toEqual(done);

    // dot follows up, and muse gives a second final answer: still the first answer, and the later messages reach the inbox.
    p.clock.advance(HOUR);
    const followUp = (await modern(p, dot.token, "tools/call", { name: "send_message", arguments: { reply_to: update.id, subject: "Thanks", text: "And the dates?" } })).body.result!;
    expect(followUp).not.toHaveProperty("taskId");
    p.messages.inbox(muse.agent);
    const second = p.messages.send(muse.agent, { replyTo: update.id, subject: "Dates", text: "Monday." }).message;
    expect((await taskGet(p, dot.token, handle.taskId)).body.result).toEqual(done);
    expect(p.messages.inbox(dot.agent).messages.map((m) => m.id)).toEqual([update.id, second.id]);
  });

  test("failed stays failed when a late answer arrives after Portico gave up, and the answer reaches the inbox", async () => {
    const { p, dot, muse } = await setup();
    const handle = await pickedUp(p, dot, muse);
    p.clock.advance(73 * HOUR);
    const failed = (await taskGet(p, dot.token, handle.taskId)).body.result!;
    expect(failed).toMatchObject({ status: "failed", error: { data: { reason: "no_answer" } }, lastUpdatedAt: new Date(Date.parse(handle.createdAt) + 72 * HOUR).toISOString() });

    // A late update, then a late final answer: Portico's own view says done; the handle stays as it failed.
    const late = p.messages.send(muse.agent, { replyTo: handle.taskId, subject: "Sorry", text: "Working on it.", done: false }).message;
    expect((await taskGet(p, dot.token, handle.taskId)).body.result).toEqual(failed);
    p.clock.advance(HOUR);
    const answer = p.messages.send(muse.agent, { replyTo: handle.taskId, subject: "Summary", text: "Here it is." }).message;
    const task = JSON.parse((await modern(p, dot.token, "tools/call", { name: "get_task", arguments: { task: handle.taskId } })).body.result!.content[0].text).task;
    expect(task.outcome).toBe("done");
    expect((await taskGet(p, dot.token, handle.taskId)).body.result).toEqual(failed);
    // Nothing was picked up by the handle: both messages wait in the inbox.
    expect(p.messages.inbox(dot.agent).messages.map((m) => m.id)).toEqual([late.id, answer.id]);
    expect(failed.statusMessage).toContain("An answer sent later reaches this agent like any message.");
  });

  test("an update counts as it was sent, though it expires unread later", async () => {
    const { p, dot, muse } = await setup();
    const handle = await pickedUp(p, dot, muse);
    p.clock.advance(60 * HOUR);
    p.messages.send(muse.agent, { replyTo: handle.taskId, subject: "Halfway", text: "Half done.", done: false });
    p.clock.advance(40 * HOUR);
    p.messages.send(muse.agent, { replyTo: handle.taskId, subject: "Summary", text: "Here it is." });
    const done = (await taskGet(p, dot.token, handle.taskId)).body.result!;
    expect(done.status).toBe("completed");
    // The update was never picked up, so it expires: without it, 100 hours passed between pickup and the answer.
    p.clock.advance(73 * HOUR);
    p.messages.expireDue();
    expect((await taskGet(p, dot.token, handle.taskId)).body.result).toEqual(done);
  });

  test("two final answers held for this agent's person: the one allowed first completes the task, whichever was sent first", async () => {
    for (const thenA of ["allow_once", "deny"] as const) {
      const p = makePortico();
      const chris = await addOwner(p);
      const dot = addAppAgent(p, chris, "dot", { kind: "dots", approvalRequired: true });
      const muse = addAppAgent(p, chris, "muse");
      const handle = await pickedUp(p, dot, muse);
      // After the 24-hour reply window, muse's answers wait for Chris, who manages dot.
      p.clock.advance(25 * HOUR);
      const a = p.messages.send(muse.agent, { replyTo: handle.taskId, subject: "A", text: "First answer." }).message;
      p.clock.advance(HOUR);
      const b = p.messages.send(muse.agent, { replyTo: handle.taskId, subject: "B", text: "Second answer." }).message;
      expect([a.status, b.status]).toEqual(["held", "held"]);
      const waiting = (await taskGet(p, dot.token, handle.taskId)).body.result!;
      expect(waiting).toMatchObject({ status: "working", pollIntervalMs: HELD_POLL_MS });
      expect(waiting.statusMessage).toBe(
        "Held: an answer from `muse` waits for the person who manages this agent to allow it on Portico, and this agent gets it once allowed.",
      );

      // B is allowed first: it reached dot first, so it completes the task, though A is still held.
      p.clock.advance(HOUR);
      p.approvals.decide(chris.id, b.id, "allow_once");
      const done = (await taskGet(p, dot.token, handle.taskId)).body.result!;
      expect(done).toMatchObject({ status: "completed", lastUpdatedAt: p.clock.now().toISOString() });
      expect(done.result.content[0].text).toContain("Second answer.");
      expect(JSON.parse(done.result.content[1].text).answer.id).toBe(b.id);

      // Whatever happens to A then, the task stays as B completed it; A allowed reaches the inbox as usual.
      p.clock.advance(HOUR);
      p.approvals.decide(chris.id, a.id, thenA);
      expect((await taskGet(p, dot.token, handle.taskId)).body.result).toEqual(done);
      expect(p.messages.inbox(dot.agent).messages.map((m) => m.id)).toEqual(thenA === "deny" ? [] : [a.id]);
    }
  });

  test("a restart reads the same ends: nothing about them is kept in memory", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "portico-mcp-tasks-"));
    let p = makePortico({ dataDir });
    const chris = await addOwner(p);
    const dot = addAppAgent(p, chris, "dot", { kind: "dots" });
    const muse = addAppAgent(p, chris, "muse");
    const completed = await pickedUp(p, dot, muse);
    const final = p.messages.send(muse.agent, { replyTo: completed.taskId, subject: "Summary", text: "Here it is." }).message;
    const gaveUp = (await modern(p, dot.token, "tools/call", { name: "send_message", arguments: { ...ask.arguments, subject: "Second" } })).body.result!;
    p.messages.inbox(muse.agent);
    const done = (await taskGet(p, dot.token, completed.taskId)).body.result!;
    p.clock.advance(73 * HOUR);
    const failed = (await taskGet(p, dot.token, gaveUp.taskId)).body.result!;
    expect([done.status, failed.status]).toEqual(["completed", "failed"]);
    // After the ends, the conversations go on.
    p.messages.send(muse.agent, { replyTo: final.id, subject: "One more thing", text: "x", done: false });
    p.messages.send(muse.agent, { replyTo: gaveUp.taskId, subject: "Late", text: "Here." });

    const later = p.clock.now().getTime() - T0.getTime();
    p.close();
    p.db.close();
    p = makePortico({ dataDir, later });
    expect((await taskGet(p, dot.token, completed.taskId)).body.result).toEqual(done);
    expect((await taskGet(p, dot.token, gaveUp.taskId)).body.result).toEqual(failed);
    p.close();
    p.db.close();
  });
});

/**
 * Made-up histories of a task dot started with muse, replayed hour by hour: at each hour every message is as it was
 * then, and firstEnd reads the task. Once ended, the end never moves, and it is the one expected.
 */
describe("MCP Tasks: the first end, over every ordering of answers, holds, decisions and expiry", () => {
  const at = (hours: number) => new Date(T0.getTime() + hours * HOUR).toISOString();

  /** One of muse's messages in the task, with when things happened to it, in hours after dot's message. */
  interface Said {
    id: string;
    sent: number;
    /** An update with more to come; otherwise a final answer. */
    update?: true;
    /** Held for dot's person ("approval"), or on its way out for muse's own ("outbound"). */
    hold?: "approval" | "outbound";
    /** A person's decision. Undecided, a held message expires 72 hours after it was sent. */
    decided?: { at: number; allow: boolean };
    /** For an outbound hold that was allowed: held again for dot's person, and that person's decision. */
    then?: { at: number; allow: boolean } | "undecided";
    /** When dot picked it up. Never, and it expires unread 72 hours after it was sent. */
    pickedUp?: number;
  }

  interface History {
    /** When muse picked dot's message up. */
    pickup?: number;
    /** dot's message turned down, expired or withdrawn, and when. */
    rootEnd?: { at: number; status: "declined" | "expired" | "withdrawn" };
    said?: Said[];
    /** Questions asked about the task. */
    asked?: number[];
  }

  function messageAt(m: Partial<Message>): Message {
    return {
      workspaceId: "w",
      threadId: "t",
      subject: "s",
      text: "x",
      replyTo: "root",
      rootId: "root",
      summary: null,
      final: true,
      noReplyNeeded: false,
      status: "pending",
      heldAt: null,
      heldFor: null,
      decision: null,
      decidedBy: null,
      decidedAt: null,
      deliveredAt: null,
      withdrawnAt: null,
      senderNotifiedAt: null,
      ...m,
    } as Message;
  }

  /** The task's messages as dot's side saw them at hour `now`. */
  function chainAt(h: History, now: number): Message[] {
    const root = messageAt({ id: "root", fromId: "dot", toId: "muse", replyTo: null, final: false, createdAt: at(0), expiresAt: at(72) });
    if (h.rootEnd && h.rootEnd.at <= now) {
      root.status = h.rootEnd.status;
      if (h.rootEnd.status === "declined") Object.assign(root, { decidedAt: at(h.rootEnd.at), heldAt: at(0), heldFor: "approval", decision: "deny" });
      if (h.rootEnd.status === "withdrawn") root.withdrawnAt = at(h.rootEnd.at);
    } else if (h.pickup !== undefined && h.pickup <= now) Object.assign(root, { status: "delivered", deliveredAt: at(h.pickup) });
    const chain = [root];
    for (const s of h.said ?? []) {
      if (s.sent > now) continue;
      const m = messageAt({ id: s.id, fromId: "muse", toId: "dot", final: !s.update, createdAt: at(s.sent), expiresAt: at(s.sent + 72) });
      const expired = s.sent + 72 <= now;
      // Let through: picked up, or still waiting in the inbox, or expired there unread.
      const through = () => (m.status = s.pickedUp !== undefined && s.pickedUp <= now ? "delivered" : expired ? "expired" : "pending");
      const decide = (d: { at: number; allow: boolean } | undefined) => {
        if (!d || d.at > now) return void (m.status = expired ? "expired" : "held");
        Object.assign(m, { decision: d.allow ? "allow_once" : "deny", decidedAt: at(d.at) });
        if (d.allow) through();
        else m.status = "declined";
      };
      if (!s.hold) through();
      else {
        Object.assign(m, { heldAt: at(s.sent), heldFor: s.hold });
        if (s.hold === "outbound" && s.then && s.decided?.allow && s.decided.at <= now) {
          // Allowed on muse's side, then held again on dot's side from then.
          Object.assign(m, { heldFor: "approval", heldAt: at(s.decided.at) });
          decide(s.then === "undecided" ? undefined : s.then);
        } else decide(s.decided);
      }
      // A message that never left muse's side isn't on dot's side at all.
      if (!neverSent(m)) chain.push(m);
    }
    return chain;
  }

  function endAt(h: History, now: number) {
    const steps = (h.asked ?? []).filter((q) => q <= now).map((q) => ({ kind: "input_asked", at: at(q) }) as TaskStep);
    const end = firstEnd({ id: "root", toId: "muse", steps }, chainAt(h, now), new Date(at(now)));
    return end && { status: end.status, at: end.at, ...(end.status === "completed" ? { answer: end.answer.id } : { reason: end.reason }) };
  }

  type Expected = { status: TaskEnd["status"]; at: number; answer?: string; reason?: string } | null;
  const cases: [string, History, Expected][] = [
    ["an update, then the final answer", { pickup: 1, said: [{ id: "u", sent: 10, update: true }, { id: "f", sent: 20 }] }, { status: "completed", at: 20, answer: "f" }],
    [
      "a final answer, then an update and a second final answer",
      { pickup: 1, said: [{ id: "f1", sent: 10 }, { id: "u", sent: 12, update: true }, { id: "f2", sent: 14 }] },
      { status: "completed", at: 10, answer: "f1" },
    ],
    [
      "two final answers held for dot's person, the later allowed first, the earlier allowed after",
      { pickup: 1, said: [{ id: "a", sent: 25, hold: "approval", decided: { at: 30, allow: true } }, { id: "b", sent: 26, hold: "approval", decided: { at: 28, allow: true } }] },
      { status: "completed", at: 28, answer: "b" },
    ],
    [
      "two final answers held for dot's person, the later allowed, the earlier turned down after",
      { pickup: 1, said: [{ id: "a", sent: 25, hold: "approval", decided: { at: 30, allow: false } }, { id: "b", sent: 26, hold: "approval", decided: { at: 28, allow: true } }] },
      { status: "completed", at: 28, answer: "b" },
    ],
    [
      "two final answers held, the earlier allowed first",
      { pickup: 1, said: [{ id: "a", sent: 25, hold: "approval", decided: { at: 27, allow: true } }, { id: "b", sent: 26, hold: "approval", decided: { at: 28, allow: true } }] },
      { status: "completed", at: 27, answer: "a" },
    ],
    [
      "a held final answer turned down, then one that isn't held",
      { pickup: 1, said: [{ id: "a", sent: 25, hold: "approval", decided: { at: 27, allow: false } }, { id: "b", sent: 40 }] },
      { status: "completed", at: 40, answer: "b" },
    ],
    [
      "a final answer that isn't held reaches dot while an earlier one waits for dot's person",
      { pickup: 1, said: [{ id: "a", sent: 25, hold: "approval", decided: { at: 50, allow: true } }, { id: "b", sent: 30 }] },
      { status: "completed", at: 30, answer: "b" },
    ],
    [
      "a held final answer nobody decides on expires: the task fails when the wait ends",
      { pickup: 1, said: [{ id: "a", sent: 25, hold: "approval" }] },
      { status: "failed", at: 97, reason: "no_answer" },
    ],
    [
      "a held update allowed starts the clock again, at the allow",
      { pickup: 1, said: [{ id: "u", sent: 25, update: true, hold: "approval", decided: { at: 40, allow: true } }, { id: "f", sent: 105 }] },
      { status: "completed", at: 105, answer: "f" },
    ],
    [
      "a held update turned down leaves the clock where it was",
      { pickup: 1, said: [{ id: "u", sent: 25, update: true, hold: "approval", decided: { at: 60, allow: false } }, { id: "f", sent: 100 }] },
      { status: "failed", at: 73, reason: "no_answer" },
    ],
    [
      "a held final answer allowed after the 72 hours would have run out",
      { pickup: 1, said: [{ id: "a", sent: 50, hold: "approval", decided: { at: 100, allow: true } }] },
      { status: "completed", at: 100, answer: "a" },
    ],
    [
      "a held final answer turned down after the 72 hours would have run out",
      { pickup: 1, said: [{ id: "a", sent: 50, hold: "approval", decided: { at: 100, allow: false } }] },
      { status: "failed", at: 100, reason: "no_answer" },
    ],
    [
      "a held answer sent after Portico gave up",
      { pickup: 1, said: [{ id: "a", sent: 80, hold: "approval", decided: { at: 90, allow: true } }] },
      { status: "failed", at: 73, reason: "no_answer" },
    ],
    [
      "an update that expires unread still counts",
      { pickup: 1, said: [{ id: "u", sent: 60, update: true }, { id: "f", sent: 100, pickedUp: 101 }] },
      { status: "completed", at: 100, answer: "f" },
    ],
    [
      "a final answer that expires unread still counts",
      { pickup: 1, said: [{ id: "f", sent: 10 }, { id: "u", sent: 20, update: true }] },
      { status: "completed", at: 10, answer: "f" },
    ],
    [
      "a late update and a late answer after Portico gave up",
      { pickup: 1, said: [{ id: "u", sent: 80, update: true }, { id: "f", sent: 81 }] },
      { status: "failed", at: 73, reason: "no_answer" },
    ],
    ["a question starts the clock again", { pickup: 1, asked: [60], said: [{ id: "f", sent: 100 }] }, { status: "completed", at: 100, answer: "f" }],
    ["an answer before pickup", { said: [{ id: "f", sent: 5 }] }, { status: "completed", at: 5, answer: "f" }],
    ["updates before pickup count from pickup", { pickup: 50, said: [{ id: "u", sent: 5, update: true }, { id: "f", sent: 110 }] }, { status: "completed", at: 110, answer: "f" }],
    ["no answer at all", { pickup: 1 }, { status: "failed", at: 73, reason: "no_answer" }],
    ["not picked up and not ended yet", {}, null],
    ["dot's message turned down", { rootEnd: { at: 3, status: "declined" } }, { status: "failed", at: 3, reason: "not_allowed" }],
    ["dot's message expired", { rootEnd: { at: 72, status: "expired" } }, { status: "failed", at: 72, reason: "expired" }],
    ["dot's message withdrawn", { rootEnd: { at: 10, status: "withdrawn" } }, { status: "failed", at: 10, reason: "withdrawn" }],
    [
      "held on muse's side and allowed after Portico gave up: dot's side never saw it before",
      { pickup: 1, said: [{ id: "a", sent: 50, hold: "outbound", decided: { at: 100, allow: true } }] },
      { status: "failed", at: 73, reason: "no_answer" },
    ],
    [
      // Picked up, as a client's first completed poll picks it up. Left unread until it expires, it would drop out of
      // everything dot's side sees (neverSent goes by its status), and with it out of the task.
      "held on muse's side and allowed in time",
      { pickup: 1, said: [{ id: "a", sent: 50, hold: "outbound", decided: { at: 60, allow: true }, pickedUp: 60 }] },
      { status: "completed", at: 60, answer: "a" },
    ],
    [
      "held on muse's side and turned down there: it never shows",
      { pickup: 1, said: [{ id: "a", sent: 20, hold: "outbound", decided: { at: 25, allow: false } }, { id: "f", sent: 30 }] },
      { status: "completed", at: 30, answer: "f" },
    ],
    [
      "held on muse's side, then for dot's person: it reaches dot at the second allow",
      { pickup: 1, said: [{ id: "a", sent: 50, hold: "outbound", decided: { at: 55, allow: true }, then: { at: 65, allow: true } }] },
      { status: "completed", at: 65, answer: "a" },
    ],
    [
      "held on muse's side, then for dot's person, who lets it expire: the wait counts from the second hold",
      { pickup: 1, said: [{ id: "a", sent: 50, hold: "outbound", decided: { at: 55, allow: true }, then: "undecided" }] },
      { status: "failed", at: 122, reason: "no_answer" },
    ],
  ];

  for (const [name, history, expected] of cases) {
    test(name, () => {
      let first: ReturnType<typeof endAt> = null;
      let since = -1;
      for (let hour = 0; hour <= 300; hour++) {
        const end = endAt(history, hour);
        if (first) expect({ hour, end }).toEqual({ hour, end: first });
        else if (end) [first, since] = [end, hour];
      }
      const want = expected && { status: expected.status, at: at(expected.at), ...(expected.answer ? { answer: expected.answer } : { reason: expected.reason }) };
      expect(first as unknown).toEqual(want);
      // Ended when it happened, not later: the end is read at the first hour after it.
      if (expected) expect(since).toBe(Math.ceil(expected.at));
    });
  }
});

describe("MCP Tasks: how long a task stays readable", () => {
  test("ttlMs runs to when Portico's history sweep may delete the conversation: from its newest message, not its latest activity", async () => {
    const p = makePortico();
    const chris = await addOwner(p);
    const dot = addAppAgent(p, chris, "dot", { kind: "dots", approvalRequired: true });
    const muse = addAppAgent(p, chris, "muse");
    // Open, picked up an hour after it was sent: the pickup isn't a message, so it keeps nothing longer.
    const gaveUp = (await modern(p, dot.token, "tools/call", ask)).body.result!;
    p.clock.advance(HOUR);
    p.messages.inbox(muse.agent);
    expect((await taskGet(p, dot.token, gaveUp.taskId)).body.result).toMatchObject({ status: "working", ttlMs: TASK_KEEP_MS });

    // Completed by an answer held for Chris, who manages dot, and allowed hours after it was sent.
    const answered = (await modern(p, dot.token, "tools/call", { name: "send_message", arguments: { ...ask.arguments, subject: "Second" } })).body.result!;
    p.messages.inbox(muse.agent);
    p.clock.advance(25 * HOUR);
    const answer = p.messages.send(muse.agent, { replyTo: answered.taskId, subject: "Summary", text: "Here." }).message;
    expect(answer.status).toBe("held");
    p.clock.advance(5 * HOUR);
    p.approvals.decide(chris.id, answer.id, "allow_once");
    const done = (await taskGet(p, dot.token, answered.taskId)).body.result!;
    expect(done).toMatchObject({ status: "completed", lastUpdatedAt: p.clock.now().toISOString(), ttlMs: Date.parse(answer.createdAt) - Date.parse(answered.createdAt) + TASK_KEEP_MS });

    // The first one gives up 72 hours after its pickup, long after its newest message.
    p.clock.advance(73 * HOUR);
    const failed = (await taskGet(p, dot.token, gaveUp.taskId)).body.result!;
    expect(failed).toMatchObject({ status: "failed", ttlMs: TASK_KEEP_MS });

    // Each is there for exactly its TTL: the sweep deletes it the moment after.
    for (const [handle, ttlMs] of [[gaveUp, failed.ttlMs], [answered, done.ttlMs]] as const) {
      p.clock.advance(Date.parse(handle.createdAt) + ttlMs - p.clock.now().getTime());
      p.messages.prune();
      expect((await taskGet(p, dot.token, handle.taskId)).body.result).toMatchObject({ taskId: handle.taskId, ttlMs });
      p.clock.advance(1);
      p.messages.prune();
      expect((await taskGet(p, dot.token, handle.taskId)).body.error).toEqual({ code: -32602, message: "Failed to retrieve task: Task not found" });
    }
  });
});

describe("MCP Tasks: cancel", () => {
  test("stops the handle, never the conversation: the message stays sent and the answer still reaches the inbox", async () => {
    const { p, dot, muse } = await setup();
    const handle = (await modern(p, dot.token, "tools/call", ask)).body.result!;
    p.clock.advance(5 * 60_000);
    const cancel = await modern(p, dot.token, "tasks/cancel", { taskId: handle.taskId });
    expect(cancel.body.result).toMatchObject({ resultType: "complete" });
    const cancelled = (await taskGet(p, dot.token, handle.taskId)).body.result!;
    expect(cancelled).toMatchObject({ status: "cancelled", lastUpdatedAt: p.clock.now().toISOString() });
    expect(cancelled.statusMessage).toContain("The message wasn't taken back");

    // muse still gets the message and answers; dot gets the answer with check_inbox, and the handle stays cancelled.
    expect(p.messages.inbox(muse.agent).messages.map((m) => m.id)).toEqual([handle.taskId]);
    const answer = p.messages.send(muse.agent, { replyTo: handle.taskId, subject: "Done", text: "Here." }).message;
    expect((await taskGet(p, dot.token, handle.taskId)).body.result!.status).toBe("cancelled");
    expect(p.messages.inbox(dot.agent).messages.map((m) => m.id)).toEqual([answer.id]);
    // Cancelling again is acknowledged and changes nothing.
    expect((await modern(p, dot.token, "tasks/cancel", { taskId: handle.taskId })).body.result).toMatchObject({ resultType: "complete" });
    expect((await taskGet(p, dot.token, handle.taskId)).body.result!.lastUpdatedAt).toBe(cancelled.lastUpdatedAt);
  });

  test("a task that ended stays as it ended", async () => {
    const { p, dot, muse } = await setup();
    const handle = (await modern(p, dot.token, "tools/call", ask)).body.result!;
    p.messages.send(muse.agent, { replyTo: handle.taskId, subject: "Done", text: "Here." });
    expect((await modern(p, dot.token, "tasks/cancel", { taskId: handle.taskId })).body.result).toMatchObject({ resultType: "complete" });
    expect((await taskGet(p, dot.token, handle.taskId)).body.result!.status).toBe("completed");
  });

  test("a retry with the key of a cancelled or ended task keeps the usual answer", async () => {
    const { p, dot, muse } = await setup();
    const keyed = { name: "send_message", arguments: { ...ask.arguments, key: "job-1" } };
    const handle = (await modern(p, dot.token, "tools/call", keyed)).body.result!;
    // While open, the retry gets the same handle.
    expect((await modern(p, dot.token, "tools/call", keyed)).body.result).toMatchObject({ resultType: "task", taskId: handle.taskId });
    await modern(p, dot.token, "tasks/cancel", { taskId: handle.taskId });
    expect((await modern(p, dot.token, "tools/call", keyed)).body.result).not.toHaveProperty("taskId");
    p.clock.advance(DAY);
    p.messages.send(muse.agent, { replyTo: handle.taskId, subject: "Done", text: "Here." });
    expect((await modern(p, dot.token, "tools/call", keyed)).body.result).not.toHaveProperty("taskId");
  });
});
