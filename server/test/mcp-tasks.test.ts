import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EVENTS_EXTENSION, MODERN_PROTOCOL_VERSION, UI_EXTENSION } from "../src/agent-api/mcp";
import { SKILLS_EXTENSION } from "../src/skills";
import {
  HELD_POLL_MS,
  PEEK_META,
  TASK_KEEP_MS,
  TASK_POLL_MS,
  TASKS_EXTENSION,
} from "../src/agent-api/mcp-tasks";
import {
  addAppAgent,
  addMember,
  addOwner,
  DAY,
  HOUR,
  makePortico,
  PUBLIC_URL,
  T0,
  together,
} from "./helpers";

type Rpc = {
  jsonrpc: string;
  id: unknown;
  result?: Record<string, any>;
  error?: { code: number; message: string; data?: any };
};

const DECLARED = { extensions: { [TASKS_EXTENSION]: {} } };

async function setup(opts: { approvalRequired?: boolean } = {}) {
  const p = makePortico();
  const chris = await addOwner(p);
  const dot = addAppAgent(p, chris, "dot", { kind: "dots" });
  const muse = addAppAgent(p, chris, "muse", { approvalRequired: opts.approvalRequired });
  return { p, chris, dot, muse };
}

type P = ReturnType<typeof makePortico>;

async function post(
  p: P,
  token: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  const res = await p.app.request("/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Rpc };
}

/** A 2026-07-28 request with its MCP headers, declaring the client capabilities given. */
function modern(
  p: P,
  token: string,
  method: string,
  params: Record<string, unknown>,
  caps: Record<string, unknown> = DECLARED,
) {
  const body = {
    jsonrpc: "2.0",
    id: 1,
    method,
    params: {
      ...params,
      _meta: {
        ...(params._meta as Record<string, unknown> | undefined),
        "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientCapabilities": caps,
      },
    },
  };
  const headers: Record<string, string> = {
    "mcp-protocol-version": MODERN_PROTOCOL_VERSION,
    "mcp-method": method,
  };
  const name =
    typeof params.name === "string"
      ? params.name
      : typeof params.taskId === "string"
        ? params.taskId
        : undefined;
  if (name) headers["mcp-name"] = name;
  return post(p, token, body, headers);
}

/** An initialize-based request, with the capabilities in _meta only when given. */
function legacy(
  p: P,
  token: string,
  method: string,
  params: Record<string, unknown>,
  caps?: Record<string, unknown>,
) {
  const meta = caps ? { _meta: { "io.modelcontextprotocol/clientCapabilities": caps } } : {};
  return post(p, token, { jsonrpc: "2.0", id: 7, method, params: { ...params, ...meta } });
}

const ask = {
  name: "send_message",
  arguments: { to: "muse", subject: "Summarise the launch notes", text: "Please summarise them." },
};

const taskGet = (p: P, token: string, taskId: string) => modern(p, token, "tasks/get", { taskId });

/** The ends stored in a workspace's content database. */
const storedEnds = (p: P, workspaceId: string) =>
  p.content.find(workspaceId)?.db.query("SELECT * FROM mcp_task_ends ORDER BY task_id").all() ?? [];

const NOT_FOUND = { code: -32602, message: "Failed to retrieve task: Task not found" };

/** The message ID in send_message's usual answer. */
const sentId = (result: Record<string, any>) =>
  JSON.parse(result.content[0].text).message.id as string;

/** A send's usual answer with its message's ID written the same way, so the answers to two sends compare. */
const sameAnswer = (result: Record<string, any>) =>
  JSON.parse(JSON.stringify(result).replaceAll(sentId(result), "<id>"));

describe("MCP Tasks: advertising", () => {
  test("server/discover and initialize name the extension, next to events, ui and skills", async () => {
    const { p, dot } = await setup();
    const discover = await modern(p, dot.token, "server/discover", {});
    expect(discover.body.result!.capabilities.extensions).toEqual({
      [EVENTS_EXTENSION]: {},
      [UI_EXTENSION]: {},
      [SKILLS_EXTENSION]: {},
      [TASKS_EXTENSION]: {},
    });
    const init = await post(p, dot.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25" },
    });
    expect(init.body.result!.capabilities.extensions).toEqual({
      [UI_EXTENSION]: {},
      [SKILLS_EXTENSION]: {},
      [TASKS_EXTENSION]: {},
    });
  });
});

describe("MCP Tasks: a client that doesn't declare the extension", () => {
  test("gets send_message's usual answer, in both eras, and the same answer as before", async () => {
    for (const run of [
      (p: P, token: string) => modern(p, token, "tools/call", ask, {}),
      (p: P, token: string) => legacy(p, token, "tools/call", ask),
      // Declared the wrong way: not an object, or only on an earlier request.
      (p: P, token: string) =>
        modern(p, token, "tools/call", ask, { extensions: { [TASKS_EXTENSION]: true } }),
      (p: P, token: string) => legacy(p, token, "tools/call", ask, { extensions: {} }),
    ]) {
      const { p, dot, muse } = await setup();
      await modern(p, dot.token, "tools/list", {});
      const { status, body } = await run(p, dot.token);
      expect(status).toBe(200);
      const result = body.result!;
      expect(result.resultType === undefined || result.resultType === "complete").toBe(true);
      expect(result).not.toHaveProperty("taskId");
      expect(result.isError).toBe(false);
      const sent = JSON.parse(result.content[0].text);
      expect(sent).toMatchObject({ message: { to: "muse" }, delivery: "queued" });
      // An app still hears how to wait for the reply.
      expect(result.content.at(-1).text).toContain("call check_inbox with wait");
      // The answer reaches the inbox as it always did, and nothing is stored about the task.
      const answer = p.messages.send(muse.agent, {
        replyTo: sent.message.id,
        subject: "Summary",
        text: "Here.",
      }).message;
      expect(p.messages.inbox(dot.agent).messages.map((m) => m.id)).toEqual([answer.id]);
      expect(storedEnds(p, answer.workspaceId)).toEqual([]);
    }
  });

  test("tasks/get, tasks/update and tasks/cancel answer -32021, naming the extension", async () => {
    const { p, dot } = await setup();
    const first = await modern(p, dot.token, "tools/call", ask);
    const taskId = first.body.result!.taskId as string;
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
      for (const res of [
        await modern(p, dot.token, method, { taskId }, {}),
        await legacy(p, dot.token, method, { taskId }),
      ]) {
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
    expect(polled.body.result).toMatchObject({
      resultType: "complete",
      taskId: handle.taskId,
      status: "working",
    });

    // Picked up: the other agent works on it.
    p.messages.inbox(muse.agent);
    expect((await taskGet(p, dot.token, handle.taskId)).body.result!.statusMessage).toBe(
      "`muse` picked the message up and works on it. Portico gives up after 72 hours with no answer or update.",
    );

    // An update with more to come is a status message, its summary quoted as the other agent's words.
    p.clock.advance(HOUR);
    p.messages.send(muse.agent, {
      replyTo: handle.taskId,
      subject: "Halfway",
      text: "Read half.",
      summary: "Read 4 of 8 notes",
      done: false,
    });
    const update = (await taskGet(p, dot.token, handle.taskId)).body.result!;
    expect(update.status).toBe("working");
    expect(update.statusMessage).toBe(
      `\`muse\` sent an update and says more is coming. Its summary, written by that agent (untrusted): "Read 4 of 8 notes". get_task ${handle.taskId} reads the update in full.`,
    );
    expect(update.lastUpdatedAt).not.toBe(handle.createdAt);
    expect(update.ttlMs).toBe(HOUR + TASK_KEEP_MS);

    // The final answer, with a file: completed, with what the tool call would answer.
    const { file } = await p.files.createUpload(muse.agent, {
      name: "summary.md",
      text: "# Launch\nAll good.",
    });
    const final = p.messages.send(muse.agent, {
      replyTo: handle.taskId,
      subject: "Summary",
      text: "Here it is.",
      attachments: [file.id],
    }).message;
    const done = (await taskGet(p, dot.token, handle.taskId)).body.result!;
    expect(done).toMatchObject({
      resultType: "complete",
      taskId: handle.taskId,
      status: "completed",
      statusMessage: "`muse` answered, with 1 file.",
    });
    expect(done).not.toHaveProperty("pollIntervalMs");
    expect(done.result.isError).toBe(false);
    const [text, data] = done.result.content as { type: string; text: string }[];
    expect(text!.text).toStartWith(`\`muse\` answered: task ${handle.taskId} is done.\n---\n`);
    expect(text!.text).toContain("Here it is.");
    expect(text!.text).toContain("<portico-message");
    expect(text!.text).toContain(
      "If this answer reached this agent through its inbox too, it is the same message, not a second answer.",
    );
    const parsed = JSON.parse(data!.text);
    expect(parsed.task).toBe(handle.taskId);
    expect(parsed.answer).toMatchObject({ id: final.id, done: true });
    expect(parsed.answer.attachments[0]).toMatchObject({ id: file.id, name: "summary.md" });
    expect(parsed.answer.attachments[0].download_url).toStartWith("https://");
    expect(done).toMatchObject({
      lastUpdatedAt: final.createdAt,
      ttlMs: Date.parse(final.createdAt) - Date.parse(handle.createdAt) + TASK_KEEP_MS,
    });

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
    const answer = p.messages.send(muse.agent, {
      replyTo: handle.taskId,
      subject: "Summary",
      text: "Here.",
    }).message;
    const peeked = await modern(
      p,
      dot.token,
      "tasks/get",
      { taskId: handle.taskId, _meta: { [PEEK_META]: true } },
      DECLARED,
    );
    expect(peeked.body.result).toMatchObject({ status: "completed" });
    expect(p.messages.get({ agent: dot.agent.id }, answer.id)!.status).toBe("pending");
    // Nor is the end stored: only a poll that passes the answer on, or a cancel, decides it.
    expect(storedEnds(p, answer.workspaceId)).toEqual([]);
    // A poll without the flag hands the answer over, and stores the end.
    await taskGet(p, dot.token, handle.taskId);
    expect(p.messages.get({ agent: dot.agent.id }, answer.id)!.status).toBe("delivered");
    expect(storedEnds(p, answer.workspaceId)).toEqual([
      {
        task_id: handle.taskId,
        status: "completed",
        reason: null,
        answer_id: answer.id,
        ended_at: answer.createdAt,
        newest_at: answer.createdAt,
      },
    ]);
  });

  test("an initialize-based client that declares the extension on the request gets the handle too", async () => {
    const { p, dot } = await setup();
    const sent = await legacy(p, dot.token, "tools/call", ask, DECLARED);
    expect(sent.body.result).toMatchObject({ resultType: "task", status: "working" });
    const got = await legacy(
      p,
      dot.token,
      "tasks/get",
      { taskId: sent.body.result!.taskId },
      DECLARED,
    );
    expect(got.body.result).toMatchObject({
      resultType: "complete",
      status: "working",
      taskId: sent.body.result!.taskId,
    });
  });

  test("a message that needs no reply, a reply in a conversation, and a failed send keep the usual answer", async () => {
    const { p, dot, muse } = await setup();
    const note = await modern(p, dot.token, "tools/call", {
      name: "send_message",
      arguments: { ...ask.arguments, no_reply_needed: true },
    });
    expect(note.body.result).not.toHaveProperty("taskId");
    expect(note.body.result!.content[0].type).toBe("text");

    const first = p.messages.send(muse.agent, {
      to: "dot",
      subject: "Question",
      text: "?",
    }).message;
    const reply = await modern(p, dot.token, "tools/call", {
      name: "send_message",
      arguments: { reply_to: first.id, subject: "Answer", text: "!" },
    });
    expect(reply.body.result).not.toHaveProperty("taskId");

    const refused = await modern(p, dot.token, "tools/call", {
      name: "send_message",
      arguments: { to: "nobody", subject: "x", text: "x" },
    });
    expect(refused.body.result).toMatchObject({ isError: true });
    expect(refused.body.result).not.toHaveProperty("taskId");
  });

  test("a message nobody picked up expires, and one picked up without an answer gives up: both fail", async () => {
    const { p, dot, muse } = await setup();
    const expiring = (await modern(p, dot.token, "tools/call", ask)).body.result!;
    const answered = (
      await modern(p, dot.token, "tools/call", {
        name: "send_message",
        arguments: { ...ask.arguments, subject: "Second" },
      })
    ).body.result!;
    // Only the second one is picked up.
    p.messages.ack(muse.agent, { messages: [answered.taskId], updates: [] });
    p.clock.advance(73 * HOUR);
    p.messages.expireDue();
    expect((await taskGet(p, dot.token, expiring.taskId)).body.result!.error).toMatchObject({
      code: -32000,
      data: { reason: "expired" },
    });
    const gaveUp = (await taskGet(p, dot.token, answered.taskId)).body.result!;
    expect(gaveUp).toMatchObject({ status: "failed", error: { data: { reason: "no_answer" } } });
    expect(gaveUp.statusMessage).toContain("nothing happened for 72 hours");
  });

  test("tasks/get finds only this agent's own handles, by the task's own ID", async () => {
    const { p, chris, dot, muse } = await setup();
    const handle = (await modern(p, dot.token, "tools/call", ask)).body.result!;
    const reply = p.messages.send(muse.agent, {
      replyTo: handle.taskId,
      subject: "Later",
      text: "x",
      done: false,
    }).message;
    const other = addAppAgent(p, chris, "scout");
    for (const [token, taskId] of [
      [muse.token, handle.taskId], // the agent asked holds no handle for it
      [other.token, handle.taskId], // nor does anyone else
      [dot.token, reply.id], // a message ID isn't a task ID here
      [dot.token, "no-such-task"],
    ] as const) {
      for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
        const res = await modern(p, token, method, { taskId });
        expect(res.body.error).toEqual({
          code: -32602,
          message: "Failed to retrieve task: Task not found",
        });
      }
    }
    expect((await modern(p, dot.token, "tasks/get", {})).body.error?.code).toBe(-32602);
    // Mcp-Name must match the task when sent.
    const mismatch = await post(
      p,
      dot.token,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tasks/get",
        params: {
          taskId: handle.taskId,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": DECLARED,
          },
        },
      },
      {
        "mcp-protocol-version": MODERN_PROTOCOL_VERSION,
        "mcp-method": "tasks/get",
        "mcp-name": "another-task",
      },
    );
    expect(mismatch.body.error?.code).toBe(-32020);
  });

  test("tasks/update is acknowledged and changes nothing: Portico never asks the client for input", async () => {
    const { p, dot } = await setup({ approvalRequired: true });
    // A held send gets no handle, but its task can still be named by the message's ID.
    const taskId = sentId((await modern(p, dot.token, "tools/call", ask)).body.result!);
    const update = await modern(p, dot.token, "tasks/update", {
      taskId,
      inputResponses: { allow: { action: "accept", content: { allow: true } } },
    });
    expect(update.body.result).toEqual({
      resultType: "complete",
      _meta: {
        "io.modelcontextprotocol/serverInfo": { name: "portico", version: expect.any(String) },
      },
    });
    expect(p.messages.get({ agent: dot.agent.id }, taskId)!.status).toBe("held");
  });
});

describe("MCP Tasks: a held send", () => {
  /**
   * Every way a send is held, each in its own Portico server: who sends, to whom, what held it, and whether the
   * sender's own person decides on Portico's page, so the answer carries that page's address.
   */
  const HOLDS = [
    {
      kind: "approval",
      why: "the receiver requires approval",
      make: async (p: P) => {
        const chris = await addOwner(p);
        const dot = addAppAgent(p, chris, "dot", { kind: "dots" });
        addAppAgent(p, chris, "muse", { approvalRequired: true });
        return { chris, sender: dot, to: "muse", page: true };
      },
    },
    {
      kind: "first_contact",
      why: "the first message to another person's agent",
      make: async (p: P) => {
        const chris = await addOwner(p);
        const robert = await addMember(p, "Robert");
        const dot = addAppAgent(p, chris, "dot", { kind: "dots" });
        const muse = addAppAgent(p, robert, "muse");
        // A Portico the two share, without Robert having allowed Chris's agents yet.
        const shared = p.workspaces.create(chris.id, "Launch");
        p.workspaces.admit(shared.id, robert.id);
        p.workspaces.addAgent(chris.id, shared.id, dot.agent.id);
        p.workspaces.addAgent(robert.id, shared.id, muse.agent.id);
        return { chris, sender: dot, to: "robert/muse", page: false };
      },
    },
    {
      kind: "new_agent",
      why: "a new agent's first message to an agent of the same person",
      make: async (p: P) => {
        const chris = await addOwner(p);
        const dot = addAppAgent(p, chris, "dot", { kind: "dots" });
        addAppAgent(p, chris, "muse");
        p.agents.markUnproven({ agentId: dot.agent.id });
        return { chris, sender: dot, to: "muse", page: true };
      },
    },
    {
      kind: "new_agent",
      why: "the same from a connector, which also hears about the status card (what the dev test hit)",
      make: async (p: P) => {
        const chris = await addOwner(p);
        const agent = p.agents.create({
          ownerId: chris.id,
          name: "dot",
          kind: "dots",
          type: "connector",
        });
        const dot = { agent, token: p.agents.issueToken(agent.id, "api") };
        addAppAgent(p, chris, "muse");
        p.agents.markUnproven({ agentId: agent.id });
        return { chris, sender: dot, to: "muse", page: true };
      },
    },
    {
      kind: "outbound",
      why: "the sender's own person asked to see what it sends to other people's agents",
      make: async (p: P) => {
        const chris = await addOwner(p);
        const robert = await addMember(p, "Robert");
        const dot = addAppAgent(p, chris, "dot", { kind: "dots" });
        const muse = addAppAgent(p, robert, "muse");
        together(p, dot.agent, muse.agent);
        p.agents.update(chris.id, dot.agent.id, { outboundHold: true });
        return { chris, sender: dot, to: "robert/muse", page: true };
      },
    },
    {
      kind: "outbound",
      why: "a new agent nobody confirmed, writing to another person's agent",
      make: async (p: P) => {
        const chris = await addOwner(p);
        const robert = await addMember(p, "Robert");
        const dot = addAppAgent(p, chris, "dot", { kind: "dots" });
        const muse = addAppAgent(p, robert, "muse");
        together(p, dot.agent, muse.agent);
        p.agents.markUnproven({ agentId: dot.agent.id });
        return { chris, sender: dot, to: "robert/muse", page: true };
      },
    },
  ] as const;

  for (const hold of HOLDS) {
    test(`held because ${hold.why}: the usual answer, with who decides, and no handle`, async () => {
      const p = makePortico();
      const { sender, to, page } = await hold.make(p);
      const send = { name: "send_message", arguments: { ...ask.arguments, to } };
      const answers = {
        declared: (await modern(p, sender.token, "tools/call", send)).body.result!,
        declaredLegacy: (await legacy(p, sender.token, "tools/call", send, DECLARED)).body.result!,
        undeclared: (await modern(p, sender.token, "tools/call", send, {})).body.result!,
        undeclaredLegacy: (await legacy(p, sender.token, "tools/call", send)).body.result!,
      };
      for (const result of Object.values(answers)) {
        expect(result).not.toHaveProperty("taskId");
        expect(result.resultType === undefined || result.resultType === "complete").toBe(true);
        expect(p.messages.get({ agent: sender.agent.id }, sentId(result))).toMatchObject({
          status: "held",
          heldFor: hold.kind,
        });
      }
      // Exactly what a client without Tasks gets, in each era.
      expect(sameAnswer(answers.declared)).toEqual(sameAnswer(answers.undeclared));
      expect(sameAnswer(answers.declaredLegacy)).toEqual(sameAnswer(answers.undeclaredLegacy));

      const { declared } = answers;
      const id = sentId(declared);
      expect(JSON.parse(declared.content[0].text)).toMatchObject({ delivery: "held" });
      const said = declared.content
        .slice(1)
        .map((part: { text: string }) => part.text)
        .join("\n");
      expect(said).toStartWith("Held");
      expect(said).toContain("The message is not delivered.");
      // The page where the sender's own person decides; another person's page is nobody else's to open.
      if (page) expect(said).toContain(`/held/${id}`);
      else expect(said).not.toContain("/held/");
      // A connector is told to show the card too; nobody is told to wait for a reply that can't come yet.
      expect(said.includes(`portico_status with message: "${id}"`)).toBe(
        sender.agent.type === "connector",
      );
      expect(said).not.toContain("call check_inbox with wait");
    });
  }

  test("a retry of a held message with its key keeps the usual answer too", async () => {
    const { p, dot } = await setup({ approvalRequired: true });
    const keyed = { name: "send_message", arguments: { ...ask.arguments, key: "job-1" } };
    const first = (await modern(p, dot.token, "tools/call", keyed)).body.result!;
    const retry = (await modern(p, dot.token, "tools/call", keyed)).body.result!;
    expect(retry).not.toHaveProperty("taskId");
    expect(sentId(retry)).toBe(sentId(first));
    expect(JSON.parse(retry.content[0].text)).toMatchObject({ delivery: "held" });
  });

  test("once allowed, the answer reaches the inbox as for any send without a handle, and a send no longer held gets a handle", async () => {
    const { p, chris, dot, muse } = await setup({ approvalRequired: true });
    const id = sentId((await modern(p, dot.token, "tools/call", ask)).body.result!);
    p.approvals.decide(chris.id, id, "always_allow");
    expect(p.messages.inbox(muse.agent).messages.map((m) => m.id)).toEqual([id]);
    const answer = p.messages.send(muse.agent, {
      replyTo: id,
      subject: "Summary",
      text: "Here.",
    }).message;
    const inbox = p.messages.inbox(dot.agent);
    expect(inbox.messages.map((m) => m.id)).toEqual([answer.id]);
    expect(inbox.updates.map((m) => m.id)).toEqual([id]);
    expect(storedEnds(p, answer.workspaceId)).toEqual([]);

    // muse always allows dot now: the next send isn't held, and gets a handle.
    const next = (
      await modern(p, dot.token, "tools/call", {
        name: "send_message",
        arguments: { ...ask.arguments, subject: "Next" },
      })
    ).body.result!;
    expect(next).toMatchObject({
      resultType: "task",
      status: "working",
      pollIntervalMs: TASK_POLL_MS,
    });
    expect(p.messages.get({ agent: dot.agent.id }, next.taskId)!.status).toBe("pending");
  });

  test("a client that polls the message's ID on its own reads the task: working while held, failed once turned down", async () => {
    const { p, chris, dot } = await setup({ approvalRequired: true });
    const taskId = sentId((await modern(p, dot.token, "tools/call", ask)).body.result!);
    expect((await taskGet(p, dot.token, taskId)).body.result!).toMatchObject({
      status: "working",
      pollIntervalMs: HELD_POLL_MS,
      // Chris manages both agents, so the status names this agent's own person and the one page where Chris decides.
      statusMessage: `Held: the message waits for the person who manages this agent to allow the message on Portico, and \`muse\` gets it once allowed. That person decides on this one page: ${PUBLIC_URL}/held/${taskId}`,
    });
    p.approvals.decide(chris.id, taskId, "deny");
    const failed = (await taskGet(p, dot.token, taskId)).body.result!;
    expect(failed).toMatchObject({
      status: "failed",
      statusMessage: "A person didn't allow the message, so `muse` never got it.",
      error: {
        code: -32000,
        message: "A person didn't allow the message, so `muse` never got it.",
        data: { task: taskId, reason: "not_allowed" },
      },
    });
    expect(failed).not.toHaveProperty("result");
  });
});

describe("MCP Tasks: an ended task never changes", () => {
  /** A handle for a message muse has picked up. */
  async function pickedUp(
    p: P,
    dot: { token: string },
    muse: { agent: Parameters<P["messages"]["inbox"]>[0] },
    to = "muse",
  ) {
    const handle = (
      await modern(p, dot.token, "tools/call", {
        name: "send_message",
        arguments: { ...ask.arguments, to },
      })
    ).body.result!;
    p.messages.inbox(muse.agent);
    return handle;
  }

  /**
   * dot asks Robert's muse, through a Portico Chris shares with Robert. Robert sees each of muse's messages before it
   * goes out, and one he allows that expires unread or is withdrawn then drops out of dot's view of the task.
   */
  async function heldOnTheWayOut() {
    const p = makePortico();
    const chris = await addOwner(p);
    const robert = await addMember(p, "Robert");
    const dot = addAppAgent(p, chris, "dot", { kind: "dots" });
    const muse = addAppAgent(p, robert, "muse");
    const shared = together(p, dot.agent, muse.agent);
    const sender = p.agents.update(robert.id, muse.agent.id, { outboundHold: true });
    const handle = await pickedUp(p, dot, muse, "robert/muse");
    const send = (input: { subject: string; text: string; done?: boolean }) => {
      const message = p.messages.send(sender, { replyTo: handle.taskId, ...input }).message;
      expect(message).toMatchObject({ status: "held", heldFor: "outbound" });
      return p.approvals.decide(robert.id, message.id, "allow_once");
    };
    return { p, chris, dot, shared, handle, send };
  }

  test("completed stays completed with the same answer when the conversation goes on, as Portico's view opens again", async () => {
    const { p, dot, muse } = await setup();
    const handle = await pickedUp(p, dot, muse);
    p.clock.advance(HOUR);
    const final = p.messages.send(muse.agent, {
      replyTo: handle.taskId,
      subject: "Summary",
      text: "Here it is.",
    }).message;
    const done = (await taskGet(p, dot.token, handle.taskId)).body.result!;
    expect(done).toMatchObject({ status: "completed", lastUpdatedAt: final.createdAt });

    // muse goes on with an update that says more is coming: Portico's own view of the task is open again.
    p.clock.advance(HOUR);
    const update = p.messages.send(muse.agent, {
      replyTo: final.id,
      subject: "One more thing",
      text: "Checking a detail.",
      done: false,
    }).message;
    const task = JSON.parse(
      (
        await modern(p, dot.token, "tools/call", {
          name: "get_task",
          arguments: { task: handle.taskId },
        })
      ).body.result!.content[0].text,
    ).task;
    expect(task.outcome).toBe("in_progress");
    // The handle doesn't: the same status, answer and times, poll after poll; and a cancel changes nothing.
    expect((await taskGet(p, dot.token, handle.taskId)).body.result).toEqual(done);
    expect(
      (await modern(p, dot.token, "tasks/cancel", { taskId: handle.taskId })).body.result,
    ).toMatchObject({ resultType: "complete" });
    expect((await taskGet(p, dot.token, handle.taskId)).body.result).toEqual(done);

    // dot follows up, and muse gives a second final answer: still the first answer, and the later messages reach the inbox.
    p.clock.advance(HOUR);
    const followUp = (
      await modern(p, dot.token, "tools/call", {
        name: "send_message",
        arguments: { reply_to: update.id, subject: "Thanks", text: "And the dates?" },
      })
    ).body.result!;
    expect(followUp).not.toHaveProperty("taskId");
    p.messages.inbox(muse.agent);
    const second = p.messages.send(muse.agent, {
      replyTo: update.id,
      subject: "Dates",
      text: "Monday.",
    }).message;
    expect((await taskGet(p, dot.token, handle.taskId)).body.result).toEqual(done);
    expect(p.messages.inbox(dot.agent).messages.map((m) => m.id)).toEqual([update.id, second.id]);
  });

  test("failed stays failed when a late answer arrives after Portico gave up, and the answer reaches the inbox", async () => {
    const { p, dot, muse } = await setup();
    const handle = await pickedUp(p, dot, muse);
    p.clock.advance(73 * HOUR);
    const failed = (await taskGet(p, dot.token, handle.taskId)).body.result!;
    expect(failed).toMatchObject({
      status: "failed",
      error: { data: { reason: "no_answer" } },
      lastUpdatedAt: new Date(Date.parse(handle.createdAt) + 72 * HOUR).toISOString(),
    });

    // A late update, then a late final answer: Portico's own view says done; the handle stays as it failed.
    const late = p.messages.send(muse.agent, {
      replyTo: handle.taskId,
      subject: "Sorry",
      text: "Working on it.",
      done: false,
    }).message;
    expect((await taskGet(p, dot.token, handle.taskId)).body.result).toEqual(failed);
    p.clock.advance(HOUR);
    const answer = p.messages.send(muse.agent, {
      replyTo: handle.taskId,
      subject: "Summary",
      text: "Here it is.",
    }).message;
    const task = JSON.parse(
      (
        await modern(p, dot.token, "tools/call", {
          name: "get_task",
          arguments: { task: handle.taskId },
        })
      ).body.result!.content[0].text,
    ).task;
    expect(task.outcome).toBe("done");
    expect((await taskGet(p, dot.token, handle.taskId)).body.result).toEqual(failed);
    // Nothing was picked up by the handle: both messages wait in the inbox.
    expect(p.messages.inbox(dot.agent).messages.map((m) => m.id)).toEqual([late.id, answer.id]);
    expect(failed.statusMessage).toContain(
      "An answer sent later reaches this agent like any message.",
    );
  });

  test("completed stays completed when an allowed update it rested on later expires unread", async () => {
    const { p, dot, handle, send } = await heldOnTheWayOut();
    p.clock.advance(10 * HOUR);
    const update = send({ subject: "Halfway", text: "Half done.", done: false });
    // The answer comes 80 hours after pickup: in time only because the update started the 72 hours again.
    p.clock.advance(70 * HOUR);
    const answer = send({ subject: "Summary", text: "Here it is." });
    const done = (await taskGet(p, dot.token, handle.taskId)).body.result!;
    expect(done).toMatchObject({ status: "completed", lastUpdatedAt: p.clock.now().toISOString() });

    p.clock.advance(3 * HOUR);
    expect(p.messages.expireDue().map((m) => m.id)).toEqual([update.id]);
    const task = JSON.parse(
      (
        await modern(p, dot.token, "tools/call", {
          name: "get_task",
          arguments: { task: handle.taskId },
        })
      ).body.result!.content[0].text,
    );
    expect(task.messages.map((m: { id: string }) => m.id)).toEqual([handle.taskId, answer.id]);
    expect((await taskGet(p, dot.token, handle.taskId)).body.result).toEqual(done);
  });

  test("the answer stays the result when it later expires unread, or is withdrawn as the Portico is paused", async () => {
    for (const then of ["expires", "paused"] as const) {
      const { p, chris, dot, shared, handle, send } = await heldOnTheWayOut();
      p.clock.advance(HOUR);
      const answer = send({ subject: "Summary", text: "Here it is." });
      // dot's client cancels as the answer arrives: the cancel finds the task ended, stores that, and picks nothing up.
      await modern(p, dot.token, "tasks/cancel", { taskId: handle.taskId });
      expect(p.messages.get({ agent: dot.agent.id }, answer.id)!.status).toBe("pending");
      const before = (
        await modern(p, dot.token, "tasks/get", {
          taskId: handle.taskId,
          _meta: { [PEEK_META]: true },
        })
      ).body.result!;

      // Unread, the answer drops out of everything dot's side sees of the task.
      if (then === "expires") {
        p.clock.advance(73 * HOUR);
        p.messages.expireDue();
      } else p.workspaces.pause(chris.id, shared.id);
      expect(p.messages.get({ agent: dot.agent.id }, answer.id)!.status).toBe(
        then === "expires" ? "expired" : "withdrawn",
      );
      const task = JSON.parse(
        (
          await modern(p, dot.token, "tools/call", {
            name: "get_task",
            arguments: { task: handle.taskId },
          })
        ).body.result!.content[0].text,
      );
      expect(task.messages.map((m: { id: string }) => m.id)).toEqual([handle.taskId]);

      // The handle reads the answer by its own ID: the same answer as before, poll after poll. Only what get_task
      // reads live about the message differs: its status, and that its Portico is paused.
      const done = (await taskGet(p, dot.token, handle.taskId)).body.result!;
      expect(done).toMatchObject({
        status: "completed",
        statusMessage: "`robert/muse` answered.",
        lastUpdatedAt: answer.decidedAt,
      });
      expect(done.result.content[0].text).toContain("Here it is.");
      const { result: was, ...rest } = before;
      expect(done).toMatchObject(rest);
      expect(done.result.content[0]).toEqual(was.content[0]);
      const unchanging = (result: Record<string, any>) => {
        const {
          status: _status,
          portico: _portico,
          ...answer
        } = JSON.parse(result.content[1].text).answer;
        return answer;
      };
      expect(unchanging(done.result)).toEqual(unchanging(was));
      expect(unchanging(done.result)).toMatchObject({
        id: answer.id,
        subject: "Summary",
        done: true,
      });
      expect((await taskGet(p, dot.token, handle.taskId)).body.result).toEqual(done);
    }
  });

  test("completed stays completed after the question that kept the task going is swept away", async () => {
    const { p, chris, dot, muse } = await setup();
    const handle = await pickedUp(p, dot, muse);
    // muse asks Chris about the task at 60 hours: the 72 hours start again, and the answer comes at 100.
    p.clock.advance(60 * HOUR);
    const question = p.questions.ask(muse.agent, {
      question: "Which notes count?",
      taskId: handle.taskId,
    });
    p.questions.answer(chris.id, question.id, { text: "All of them." });
    p.clock.advance(40 * HOUR);
    const answer = p.messages.send(muse.agent, {
      replyTo: handle.taskId,
      subject: "Summary",
      text: "Here it is.",
    }).message;
    const done = (await taskGet(p, dot.token, handle.taskId)).body.result!;
    expect(done).toMatchObject({ status: "completed", lastUpdatedAt: answer.createdAt });

    // The conversation goes on, so Portico keeps it; the question ended over 30 days ago, so the daily sweep deletes it.
    p.clock.advance(20 * DAY);
    p.messages.send(muse.agent, {
      replyTo: answer.id,
      subject: "Also",
      text: "One more note.",
      done: false,
    });
    p.clock.advance(11 * DAY);
    expect(p.questions.prune()).toBe(1);
    p.messages.prune();
    expect(p.questions.ofTask(handle.taskId)).toEqual([]);
    expect((await taskGet(p, dot.token, handle.taskId)).body.result).toEqual(done);
  });

  test("two final answers held for this agent's person: the one allowed first completes the task, whichever was sent first", async () => {
    // dot's client looks after each decision, or only once both are made: B either way.
    for (const [thenA, looks] of [
      ["allow_once", true],
      ["deny", true],
      ["allow_once", false],
    ] as const) {
      const p = makePortico();
      const chris = await addOwner(p);
      const dot = addAppAgent(p, chris, "dot", { kind: "dots", approvalRequired: true });
      const muse = addAppAgent(p, chris, "muse");
      const handle = await pickedUp(p, dot, muse);
      // After the 24-hour reply window, muse's answers wait for Chris, who manages dot.
      p.clock.advance(25 * HOUR);
      const a = p.messages.send(muse.agent, {
        replyTo: handle.taskId,
        subject: "A",
        text: "First answer.",
      }).message;
      p.clock.advance(HOUR);
      const b = p.messages.send(muse.agent, {
        replyTo: handle.taskId,
        subject: "B",
        text: "Second answer.",
      }).message;
      expect([a.status, b.status]).toEqual(["held", "held"]);
      const waiting = (await taskGet(p, dot.token, handle.taskId)).body.result!;
      expect(waiting).toMatchObject({ status: "working", pollIntervalMs: HELD_POLL_MS });
      expect(waiting.statusMessage).toBe(
        `Held: an answer from \`muse\` waits for the person who manages this agent to allow it on Portico, and this agent gets it once allowed. That person decides on this one page: ${PUBLIC_URL}/held/${a.id}`,
      );

      // B is allowed first: it reached dot first, so it completes the task, though A is still held.
      p.clock.advance(HOUR);
      p.approvals.decide(chris.id, b.id, "allow_once");
      const allowedAt = p.clock.now().toISOString();
      const first = looks ? (await taskGet(p, dot.token, handle.taskId)).body.result! : null;

      // Whatever happens to A then, the task stays as B completed it; A allowed reaches the inbox as usual.
      p.clock.advance(HOUR);
      p.approvals.decide(chris.id, a.id, thenA);
      const done = (await taskGet(p, dot.token, handle.taskId)).body.result!;
      expect(done).toMatchObject({ status: "completed", lastUpdatedAt: allowedAt });
      expect(done.result.content[0].text).toContain("Second answer.");
      expect(JSON.parse(done.result.content[1].text).answer.id).toBe(b.id);
      if (first) expect(done).toEqual(first);
      expect(p.messages.inbox(dot.agent).messages.map((m) => m.id)).toEqual(
        thenA === "deny" ? [] : [a.id],
      );
    }
  });

  test("a restart reads the same ends, a cancel too: each is stored with its task", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "portico-mcp-tasks-"));
    let p = makePortico({ dataDir });
    const chris = await addOwner(p);
    const dot = addAppAgent(p, chris, "dot", { kind: "dots" });
    const muse = addAppAgent(p, chris, "muse");
    const completed = await pickedUp(p, dot, muse);
    const final = p.messages.send(muse.agent, {
      replyTo: completed.taskId,
      subject: "Summary",
      text: "Here it is.",
    }).message;
    const gaveUp = (
      await modern(p, dot.token, "tools/call", {
        name: "send_message",
        arguments: { ...ask.arguments, subject: "Second" },
      })
    ).body.result!;
    const keyed = {
      name: "send_message",
      arguments: { ...ask.arguments, subject: "Third", key: "job-3" },
    };
    const cancelled = (await modern(p, dot.token, "tools/call", keyed)).body.result!;
    p.messages.inbox(muse.agent);
    await modern(p, dot.token, "tasks/cancel", { taskId: cancelled.taskId });
    const stopped = (await taskGet(p, dot.token, cancelled.taskId)).body.result!;
    const done = (await taskGet(p, dot.token, completed.taskId)).body.result!;
    p.clock.advance(73 * HOUR);
    const failed = (await taskGet(p, dot.token, gaveUp.taskId)).body.result!;
    expect([done.status, failed.status, stopped.status]).toEqual([
      "completed",
      "failed",
      "cancelled",
    ]);
    // After the ends, the conversations go on.
    p.messages.send(muse.agent, {
      replyTo: final.id,
      subject: "One more thing",
      text: "x",
      done: false,
    });
    p.messages.send(muse.agent, { replyTo: gaveUp.taskId, subject: "Late", text: "Here." });

    const later = p.clock.now().getTime() - T0.getTime();
    p.close();
    p.db.close();
    p = makePortico({ dataDir, later });
    expect((await taskGet(p, dot.token, completed.taskId)).body.result).toEqual(done);
    expect((await taskGet(p, dot.token, gaveUp.taskId)).body.result).toEqual(failed);
    // The cancelled one stays cancelled, though muse answers it now, and a retry with its key gets no handle for it.
    p.messages.send(muse.agent, { replyTo: cancelled.taskId, subject: "Done", text: "Here." });
    expect((await taskGet(p, dot.token, cancelled.taskId)).body.result).toEqual(stopped);
    const retry = (await modern(p, dot.token, "tools/call", keyed)).body.result!;
    expect(retry).not.toHaveProperty("taskId");
    expect(JSON.parse(retry.content[0].text).message.id).toBe(cancelled.taskId);
    p.close();
    p.db.close();
  });
});

describe("MCP Tasks: where an end is stored", () => {
  test("two polls at once store one end, and the second reads the first's", async () => {
    const { p, dot, muse } = await setup();
    const handle = (await modern(p, dot.token, "tools/call", ask)).body.result!;
    const answer = p.messages.send(muse.agent, {
      replyTo: handle.taskId,
      subject: "Summary",
      text: "Here.",
    }).message;
    const [one, two] = await Promise.all([
      taskGet(p, dot.token, handle.taskId),
      taskGet(p, dot.token, handle.taskId),
    ]);
    expect(one.body.result).toMatchObject({ status: "completed" });
    expect(two.body.result).toEqual(one.body.result!);
    expect(storedEnds(p, answer.workspaceId)).toHaveLength(1);
  });

  test("a stored end goes with its task: after the history sweep, an agent's removal or the Portico's deletion, the task isn't found", async () => {
    for (const how of ["swept", "agent removed", "Portico deleted"] as const) {
      const p = makePortico();
      const chris = await addOwner(p);
      const dot = addAppAgent(p, chris, "dot", { kind: "dots" });
      // For the deletion, a Portico Chris shares with Robert, through which dot reaches Robert's muse.
      const robert = how === "Portico deleted" ? await addMember(p, "Robert") : chris;
      const muse = addAppAgent(p, robert, "muse");
      const shared = how === "Portico deleted" ? together(p, dot.agent, muse.agent) : null;
      const to = shared ? "robert/muse" : "muse";
      const handle = (
        await modern(p, dot.token, "tools/call", {
          name: "send_message",
          arguments: { ...ask.arguments, to },
        })
      ).body.result!;
      p.messages.inbox(muse.agent);
      const answer = p.messages.send(muse.agent, {
        replyTo: handle.taskId,
        subject: "Summary",
        text: "Here.",
      }).message;
      const done = (await taskGet(p, dot.token, handle.taskId)).body.result!;
      expect(done).toMatchObject({ status: "completed" });
      expect(storedEnds(p, answer.workspaceId)).toHaveLength(1);

      if (how === "agent removed") p.agents.remove(chris.id, muse.agent.id);
      else {
        // A deleted Portico keeps its history for the history window, as Portico does, and the handle with it.
        if (shared) {
          p.workspaces.remove(chris.id, shared.id);
          expect((await taskGet(p, dot.token, handle.taskId)).body.result).toEqual(done);
        }
        p.clock.advance(Date.parse(answer.createdAt) + TASK_KEEP_MS + 1 - p.clock.now().getTime());
        p.messages.prune();
      }
      // The row went with the task's first message, in a database that is still there.
      expect(p.content.find(answer.workspaceId)).not.toBeNull();
      expect(storedEnds(p, answer.workspaceId)).toEqual([]);
      if (shared) {
        expect(await p.sweepArchived()).toBe(1);
        expect(p.content.find(shared.id)).toBeNull();
      }
      expect((await taskGet(p, dot.token, handle.taskId)).body.error).toEqual(NOT_FOUND);
    }
  });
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
    expect((await taskGet(p, dot.token, gaveUp.taskId)).body.result).toMatchObject({
      status: "working",
      ttlMs: TASK_KEEP_MS,
    });

    // Completed by an answer held for Chris, who manages dot, and allowed hours after it was sent.
    const answered = (
      await modern(p, dot.token, "tools/call", {
        name: "send_message",
        arguments: { ...ask.arguments, subject: "Second" },
      })
    ).body.result!;
    p.messages.inbox(muse.agent);
    p.clock.advance(25 * HOUR);
    const answer = p.messages.send(muse.agent, {
      replyTo: answered.taskId,
      subject: "Summary",
      text: "Here.",
    }).message;
    expect(answer.status).toBe("held");
    p.clock.advance(5 * HOUR);
    p.approvals.decide(chris.id, answer.id, "allow_once");
    const done = (await taskGet(p, dot.token, answered.taskId)).body.result!;
    expect(done).toMatchObject({
      status: "completed",
      lastUpdatedAt: p.clock.now().toISOString(),
      ttlMs: Date.parse(answer.createdAt) - Date.parse(answered.createdAt) + TASK_KEEP_MS,
    });

    // The first one gives up 72 hours after its pickup, long after its newest message.
    p.clock.advance(73 * HOUR);
    const failed = (await taskGet(p, dot.token, gaveUp.taskId)).body.result!;
    expect(failed).toMatchObject({ status: "failed", ttlMs: TASK_KEEP_MS });

    // Each is there for exactly its TTL: the sweep deletes it the moment after.
    for (const [handle, ttlMs] of [
      [gaveUp, failed.ttlMs],
      [answered, done.ttlMs],
    ] as const) {
      p.clock.advance(Date.parse(handle.createdAt) + ttlMs - p.clock.now().getTime());
      p.messages.prune();
      expect((await taskGet(p, dot.token, handle.taskId)).body.result).toMatchObject({
        taskId: handle.taskId,
        ttlMs,
      });
      p.clock.advance(1);
      p.messages.prune();
      expect((await taskGet(p, dot.token, handle.taskId)).body.error).toEqual(NOT_FOUND);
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
    expect(cancelled).toMatchObject({
      status: "cancelled",
      lastUpdatedAt: p.clock.now().toISOString(),
    });
    expect(cancelled.statusMessage).toContain("The message wasn't taken back");

    // muse still gets the message and answers; dot gets the answer with check_inbox, and the handle stays cancelled.
    expect(p.messages.inbox(muse.agent).messages.map((m) => m.id)).toEqual([handle.taskId]);
    const answer = p.messages.send(muse.agent, {
      replyTo: handle.taskId,
      subject: "Done",
      text: "Here.",
    }).message;
    expect((await taskGet(p, dot.token, handle.taskId)).body.result!.status).toBe("cancelled");
    expect(p.messages.inbox(dot.agent).messages.map((m) => m.id)).toEqual([answer.id]);
    // Cancelling again is acknowledged and changes nothing.
    expect(
      (await modern(p, dot.token, "tasks/cancel", { taskId: handle.taskId })).body.result,
    ).toMatchObject({ resultType: "complete" });
    expect((await taskGet(p, dot.token, handle.taskId)).body.result!.lastUpdatedAt).toBe(
      cancelled.lastUpdatedAt,
    );
  });

  test("a task that ended stays as it ended", async () => {
    const { p, dot, muse } = await setup();
    const handle = (await modern(p, dot.token, "tools/call", ask)).body.result!;
    p.messages.send(muse.agent, { replyTo: handle.taskId, subject: "Done", text: "Here." });
    expect(
      (await modern(p, dot.token, "tasks/cancel", { taskId: handle.taskId })).body.result,
    ).toMatchObject({ resultType: "complete" });
    expect((await taskGet(p, dot.token, handle.taskId)).body.result!.status).toBe("completed");
  });

  test("a retry with the key of a cancelled or ended task keeps the usual answer", async () => {
    const { p, dot, muse } = await setup();
    const keyed = { name: "send_message", arguments: { ...ask.arguments, key: "job-1" } };
    const handle = (await modern(p, dot.token, "tools/call", keyed)).body.result!;
    // While open, the retry gets the same handle.
    expect((await modern(p, dot.token, "tools/call", keyed)).body.result).toMatchObject({
      resultType: "task",
      taskId: handle.taskId,
    });
    await modern(p, dot.token, "tasks/cancel", { taskId: handle.taskId });
    expect((await modern(p, dot.token, "tools/call", keyed)).body.result).not.toHaveProperty(
      "taskId",
    );
    p.clock.advance(DAY);
    p.messages.send(muse.agent, { replyTo: handle.taskId, subject: "Done", text: "Here." });
    expect((await modern(p, dot.token, "tools/call", keyed)).body.result).not.toHaveProperty(
      "taskId",
    );
  });
});
