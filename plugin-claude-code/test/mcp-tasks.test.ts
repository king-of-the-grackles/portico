import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  declaresTasks as serverDeclaresTasks,
  PEEK_META as SERVER_PEEK_META,
  TASK_KEEP_MS,
  TASK_POLL_MS,
} from "../../server/src/agent-api/mcp-tasks";
import { CLIENT_CAPABILITIES, declaresTasks, PEEK_META, TASKS_EXTENSION } from "../src/mcp-tasks";
import { createPorticoPlugin } from "../src/plugin";
import { SKILLS_EXTENSION } from "../src/skills";
import { PorticoClient } from "../src/portico-client";
import {
  appAgent,
  captureLog,
  connected,
  fakeHost,
  joinTestComputer,
  startPortico,
  startSession,
  type TestPortico,
  waitFor,
} from "./helpers";

let p: TestPortico;
let token: string;
const cleanup: (() => Promise<void>)[] = [];

beforeEach(async () => {
  p = await startPortico();
  token = joinTestComputer(p).token;
});
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
  p.stop();
});

const ADDRESS = "api-claude@macbook";
const DECLARED = { [CLIENT_CAPABILITIES]: { extensions: { [TASKS_EXTENSION]: {} } } };
const Any = z.looseObject({});

/** A session whose stream is open, so Portico knows it. */
async function registered(opts: Partial<Parameters<typeof startSession>[1]> = {}) {
  const s = await startSession(p, { token, key: "key-tasks-0001", ...opts });
  cleanup.push(s.stop);
  await waitFor(() => connected(p, ADDRESS));
  return s;
}

type Host = Awaited<ReturnType<typeof registered>>["host"];

/** tools/call as Claude Code would send it, with `_meta` when given, and the answer exactly as the plugin sent it. */
const callTool = (
  host: Host,
  name: string,
  args: Record<string, unknown>,
  meta?: Record<string, unknown>,
) =>
  host.request(
    { method: "tools/call", params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } },
    Any,
  ) as Promise<Record<string, any>>;

const taskCall = (
  host: Host,
  method: string,
  params: Record<string, unknown>,
  meta: Record<string, unknown> | null = DECLARED,
) =>
  host.request(
    { method, params: { ...params, ...(meta ? { _meta: meta } : {}) } } as never,
    Any,
  ) as Promise<Record<string, any>>;

/** The JSON-RPC error a request got, as the plugin sent it. */
async function rpcErrorOf(
  promise: Promise<unknown>,
): Promise<{ code: number; message: string; data?: unknown }> {
  try {
    await promise;
  } catch (err) {
    const e = err as { code: number; message: string; data?: unknown };
    // The SDK's client puts "MCP error <code>: " before the message it received.
    return {
      code: e.code,
      message: e.message.replace(/^MCP error -?\d+: /, ""),
      ...(e.data === undefined ? {} : { data: e.data }),
    };
  }
  throw new Error("the request succeeded");
}

const ask = { to: "muse", subject: "Summarise the launch notes", text: "Please summarise them." };

describe("MCP Tasks in a session", () => {
  test("the server names the extension at initialize, next to skills", async () => {
    const { host } = await registered();
    expect(host.getServerCapabilities()).toEqual({
      tools: { listChanged: true },
      resources: {},
      extensions: { [SKILLS_EXTENSION]: {}, [TASKS_EXTENSION]: {} },
    });
  });

  test("a call that doesn't declare the extension gets the usual answer, and tasks/* say the capability is missing", async () => {
    appAgent(p, "muse");
    const { host } = await registered();
    const sent = await callTool(host, "send_message", ask);
    expect(sent).not.toHaveProperty("resultType");
    expect(sent).not.toHaveProperty("taskId");
    expect(sent.content).toHaveLength(1);
    expect(JSON.parse(sent.content[0].text)).toMatchObject({
      message: { to: "muse" },
      delivery: "queued",
    });
    const taskId = JSON.parse(sent.content[0].text).message.id as string;
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
      expect(await rpcErrorOf(taskCall(host, method, { taskId }, null))).toEqual({
        code: -32021,
        message: "Missing required client capability",
        data: { requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } },
      });
    }
    // Any other method the server doesn't have is still the SDK's own answer.
    expect(await rpcErrorOf(taskCall(host, "prompts/list", {}, null))).toEqual({
      code: -32601,
      message: "Method not found",
    });
  });

  test("a call that declares it gets a handle from Portico, polled through the plugin to the final answer", async () => {
    const muse = appAgent(p, "muse");
    const { host, sock } = await registered();
    const handle = await callTool(host, "send_message", ask, DECLARED);
    const message = p.messages.get({ person: p.owner.id }, handle.taskId)!;
    expect(message.text).toBe("Please summarise them.");
    expect(handle).toMatchObject({
      resultType: "task",
      taskId: message.id,
      status: "working",
      statusMessage: "Sent: waiting for `muse` to pick the message up.",
      createdAt: message.createdAt,
      ttlMs: TASK_KEEP_MS,
      pollIntervalMs: TASK_POLL_MS,
    });
    // Who answered on /mcp isn't passed on; the SDK adds an empty content to the handle.
    expect(handle).not.toHaveProperty("_meta");
    expect(handle.content).toEqual([]);

    expect(await taskCall(host, "tasks/get", { taskId: handle.taskId })).toMatchObject({
      resultType: "complete",
      taskId: handle.taskId,
      status: "working",
    });
    expect(
      await taskCall(host, "tasks/update", { taskId: handle.taskId, inputResponses: {} }),
    ).toEqual({ resultType: "complete" });

    // The answer: pushed into the session as before, and the task's result too.
    p.messages.send(muse.agent, { replyTo: handle.taskId, subject: "Summary", text: "All good." });
    await waitFor(() => sock.posts.length === 1);
    expect(sock.posts[0]!.content).toContain("All good.");
    const done = await taskCall(host, "tasks/get", { taskId: handle.taskId });
    expect(done).toMatchObject({
      resultType: "complete",
      status: "completed",
      statusMessage: "`muse` answered.",
    });
    expect(done.result.content[0].text).toContain("All good.");
    expect(done.result.content[0].text).toContain(
      "If this answer reached this agent through its inbox too, it is the same message",
    );
  });

  test("a held message keeps the usual answer, declared or not: Portico's note says who decides, with the page", async () => {
    appAgent(p, "muse", { approvalRequired: true });
    appAgent(p, "scout");
    const { host } = await registered();
    /** The answer with its message's ID written the same way, so the answers to two sends compare. */
    const same = (sent: Record<string, any>) =>
      JSON.parse(
        JSON.stringify(sent).replaceAll(JSON.parse(sent.content[1].text).message.id, "<id>"),
      );
    const sendBoth = async (args: Record<string, unknown>) => {
      const declared = await callTool(host, "send_message", args, DECLARED);
      const undeclared = await callTool(host, "send_message", args);
      for (const sent of [declared, undeclared]) {
        expect(sent).not.toHaveProperty("resultType");
        expect(sent).not.toHaveProperty("taskId");
        expect(JSON.parse(sent.content[1].text)).toMatchObject({ delivery: "held" });
      }
      expect(same(declared)).toEqual(same(undeclared));
      // Portico's note first, and no word about waiting for a reply.
      expect(declared.content).toHaveLength(2);
      return {
        id: JSON.parse(declared.content[1].text).message.id as string,
        note: declared.content[0].text as string,
      };
    };

    // The receiver requires approval.
    const approval = await sendBoth(ask);
    expect(approval.note).toStartWith("Held: muse requires approval");
    expect(approval.note).toContain(`/held/${approval.id}`);
    expect(p.messages.get({ person: p.owner.id }, approval.id)!.heldFor).toBe("approval");

    // A new session nobody confirmed, writing to another agent of the same person.
    p.agents.markUnproven({ agentId: p.agents.byAddress(ADDRESS)!.id });
    const newAgent = await sendBoth({ ...ask, to: "scout" });
    expect(newAgent.note).toStartWith("Held: this agent is new");
    expect(newAgent.note).toContain(`/held/${newAgent.id}`);
    expect(p.messages.get({ person: p.owner.id }, newAgent.id)!.heldFor).toBe("new_agent");
  });

  test("cancel goes to Portico and stops the handle, never the conversation", async () => {
    appAgent(p, "muse");
    const { host } = await registered();
    const handle = await callTool(host, "send_message", ask, DECLARED);
    expect(handle).toMatchObject({ resultType: "task", status: "working" });
    expect(await taskCall(host, "tasks/cancel", { taskId: handle.taskId })).toEqual({
      resultType: "complete",
    });
    expect(await taskCall(host, "tasks/get", { taskId: handle.taskId })).toMatchObject({
      status: "cancelled",
    });
    expect(p.messages.get({ person: p.owner.id }, handle.taskId)!.status).toBe("pending");
    expect(await rpcErrorOf(taskCall(host, "tasks/get", { taskId: "no-such-task" }))).toEqual({
      code: -32602,
      message: "Failed to retrieve task: Task not found",
    });
  });

  test("a reply and a message that needs no reply keep the usual answer, declared or not", async () => {
    const muse = appAgent(p, "muse");
    const { host, sock } = await registered();
    const question = p.messages.send(muse.agent, {
      to: ADDRESS,
      subject: "Which branch?",
      text: "?",
    }).message;
    const reply = await callTool(
      host,
      "send_message",
      { reply_to: question.id, subject: "Branch", text: "main" },
      DECLARED,
    );
    expect(reply).not.toHaveProperty("taskId");
    expect(JSON.parse(reply.content[0].text)).toMatchObject({ message: { reply_to: question.id } });
    const note = await callTool(host, "send_message", { ...ask, no_reply_needed: true }, DECLARED);
    expect(note).not.toHaveProperty("taskId");
    await waitFor(() => sock.posts.length === 1);
  });

  test("with a Portico server that doesn't know the extension, the send keeps its usual answer", async () => {
    appAgent(p, "muse");
    class OlderPortico extends PorticoClient {
      override async mcpTask() {
        return { error: { code: -32601, message: "Method not found." } };
      }
    }
    const { host } = await registered({
      client: new OlderPortico({ url: p.url, token, sessionKey: "key-tasks-0001" }),
    });
    const sent = await callTool(host, "send_message", ask, DECLARED);
    expect(sent).not.toHaveProperty("taskId");
    expect(JSON.parse(sent.content[0].text)).toMatchObject({ delivery: "queued" });
  });

  test("an answer that came before the handle is never picked up by the lookup: it stays for check_inbox", async () => {
    const muse = appAgent(p, "muse");
    const key = "key-tasks-0002";
    // muse answers the moment the message is sent, before this server asks Portico for the task.
    class AnsweredAtOnce extends PorticoClient {
      override async sendMessage(body: Parameters<PorticoClient["sendMessage"]>[0]) {
        const sent = await super.sendMessage(body);
        if (body.subject === "Answered at once")
          p.messages.send(muse.agent, {
            replyTo: sent.message.id,
            subject: "Done already",
            text: "Answered at once.",
          });
        return sent;
      }
    }
    // A session Portico can't push into: whatever the lookup picked up would be gone from check_inbox.
    const plugin = createPorticoPlugin({
      client: new AnsweredAtOnce({ url: p.url, token, sessionKey: key }),
      log: captureLog().log,
      socket: null,
      registration: async () => ({ repo: "api", folderId: "b".repeat(64) }),
      stream: { initialBackoffMs: 10 },
    });
    const { host, close } = await fakeHost(plugin);
    cleanup.push(async () => {
      await plugin.stop();
      await close();
    });
    await waitFor(() => connected(p, ADDRESS));
    const inboxText = async () => {
      const inbox = await callTool(host, "check_inbox", {});
      return inbox.content[0].text as string;
    };

    // The task ended before the handle: the call keeps its usual answer, and the answer waits in the inbox.
    const sent = await callTool(
      host,
      "send_message",
      { ...ask, subject: "Answered at once" },
      DECLARED,
    );
    expect(sent).not.toHaveProperty("taskId");
    expect(JSON.parse(sent.content[0].text)).toMatchObject({
      message: { to: "muse" },
      delivery: "queued",
    });
    expect(await inboxText()).toContain("Answered at once.");

    // A retry with its key, on a conversation that has its answer, keeps the usual answer and picks nothing up either.
    const first = await callTool(host, "send_message", { ...ask, subject: "Keyed", key: "job-7" });
    const firstId = JSON.parse(first.content[0].text).message.id as string;
    p.messages.send(muse.agent, {
      replyTo: firstId,
      subject: "Keyed answer",
      text: "The keyed answer.",
    });
    const retry = await callTool(
      host,
      "send_message",
      { ...ask, subject: "Keyed", key: "job-7" },
      DECLARED,
    );
    expect(retry).not.toHaveProperty("taskId");
    expect(await inboxText()).toContain("The keyed answer.");
  });

  test("declaring is read the same way as on Portico's /mcp", () => {
    for (const params of [
      { _meta: DECLARED },
      { _meta: { [CLIENT_CAPABILITIES]: { extensions: { [TASKS_EXTENSION]: { future: 1 } } } } },
      { _meta: { [CLIENT_CAPABILITIES]: { extensions: { [TASKS_EXTENSION]: true } } } },
      { _meta: { [CLIENT_CAPABILITIES]: { extensions: { [TASKS_EXTENSION]: null } } } },
      { _meta: { [CLIENT_CAPABILITIES]: { extensions: {} } } },
      { _meta: { [CLIENT_CAPABILITIES]: [] } },
      { _meta: null },
      {},
      undefined,
    ]) {
      expect(declaresTasks(params)).toBe(serverDeclaresTasks(params));
    }
    expect(declaresTasks({ _meta: DECLARED })).toBe(true);
    // The plugin's look before a handle uses the flag Portico reads.
    expect(PEEK_META).toBe(SERVER_PEEK_META);
  });
});
