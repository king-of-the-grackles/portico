import { describe, expect, test } from "bun:test";
import { SERVER_VERSION } from "../src/agent-api/mcp";
import { SHORT_LIST_NOTE, UNTRUSTED_PROFILES } from "../src/agent-api/views";
import { addAppAgent, addOwner, callAs, makePortico } from "./helpers";

async function setup() {
  const p = makePortico();
  const chris = p.people.setHandle((await addOwner(p)).id, "chris");
  const grok = addAppAgent(p, chris, "grok", { kind: "grok-bot" });
  const muse = addAppAgent(p, chris, "muse");
  return { p, chris, grok, muse };
}

const rpc = (name: string, args: unknown = {}) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name, arguments: args },
});
async function mcp(
  p: ReturnType<typeof makePortico>,
  token: string,
  name: string,
  args: unknown = {},
): Promise<string[]> {
  const body = (await (await callAs(p, { token }, "POST", "/mcp", rpc(name, args))).json()) as {
    result: { isError: boolean; content: { text: string }[] };
  };
  expect(body.result.isError).toBe(false);
  return body.result.content.map((c) => c.text);
}

const TEXT = "The nightly build is green, and the report is attached. ".repeat(20);

describe("send_message answers with IDs, never the message's words", () => {
  test("over MCP and REST: the message's IDs, who it went to, the Portico and the delivery, and no subject, text or summary", async () => {
    const { p, grok } = await setup();
    const [answer] = await mcp(p, grok.token, "send_message", {
      to: "muse",
      subject: "Nightly build",
      text: TEXT,
      summary: "Green",
    });
    const sent = JSON.parse(answer!);
    const stored = p.messages.get({ agent: grok.agent.id }, sent.message.id)!;
    expect(sent).toEqual({
      message: {
        id: stored.id,
        task: stored.rootId,
        thread_id: stored.threadId,
        to: "muse",
        reply_to: null,
        no_reply_needed: false,
        status: stored.status,
        attachments: [],
      },
      delivery: stored.status === "held" ? "held" : "queued",
      portico: { id: stored.workspaceId, name: "Chris's Portico" },
    });
    expect(answer).not.toContain("nightly build");
    const rest = (await (
      await callAs(p, { token: grok.token }, "POST", "/api/agent/messages", {
        to: "muse",
        subject: "Again",
        text: TEXT,
      })
    ).json()) as Record<string, any>;
    expect(Object.keys(rest.message).sort()).toEqual([
      "attachments",
      "id",
      "no_reply_needed",
      "reply_to",
      "status",
      "task",
      "thread_id",
      "to",
    ]);
    expect(JSON.stringify(rest)).not.toContain("nightly build");
  });
});

describe("a message that says no reply is needed, without no_reply_needed, is sent with a warning first", () => {
  test("over MCP the warning is the first line; with the flag, or on a reply, there is none", async () => {
    const { p, grok, muse } = await setup();
    const [first, data] = await mcp(p, grok.token, "send_message", {
      to: "muse",
      subject: "Deploy done",
      text: "Shipped 0.17. FYI only, no reply needed.",
    });
    expect(first).toStartWith(
      'Warning: the message says "FYI only", but no_reply_needed isn\'t set, so the task waits for a reply from `muse`',
    );
    expect(first).toContain("with no_reply_needed: true");
    expect(JSON.parse(data!).message.no_reply_needed).toBe(false);
    const flagged = await mcp(p, grok.token, "send_message", {
      to: "muse",
      subject: "Deploy done",
      text: "No need to reply.",
      no_reply_needed: true,
    });
    expect(flagged.join("\n")).not.toContain("Warning");
    const ask = p.messages.send(muse.agent, { to: "grok", subject: "Q", text: "?" }).message;
    const reply = await mcp(p, grok.token, "send_message", {
      reply_to: ask.id,
      subject: "A",
      text: "Done. No reply needed.",
    });
    expect(reply.join("\n")).not.toContain("Warning");
  });

  test("over REST the warning opens the note, which the plugin passes on, and a retry with the key says it again", async () => {
    const { p, grok } = await setup();
    const body = {
      to: "muse",
      subject: "FYI",
      text: "Don't reply, just a heads-up.",
      key: "fyi-1",
    };
    for (let i = 0; i < 2; i++) {
      const sent = (await (
        await callAs(p, { token: grok.token }, "POST", "/api/agent/messages", body)
      ).json()) as { note: string };
      expect(sent.note).toStartWith('Warning: the message says "Don\'t reply"');
    }
  });
});

describe("whoami", () => {
  test("names this agent, its computer, the person who manages it with handle and ID, the Porticos it is in and the server's version", async () => {
    const { p, chris, grok } = await setup();
    const me = JSON.parse((await mcp(p, grok.token, "whoami"))[0]!);
    expect(me).toEqual({
      name: "grok",
      address: "grok",
      kind: "grok-bot",
      type: "app",
      computer: null,
      person: { name: chris.name, handle: "chris", id: chris.id },
      porticos: [{ id: p.workspaces.personal(chris.id).id, name: "Chris's Portico" }],
      server_version: SERVER_VERSION,
    });
    expect(
      await (await callAs(p, { token: grok.token }, "GET", "/api/agent/whoami")).json(),
    ).toEqual(me);
  });
});

describe("list_agents is one line per agent unless detail: true", () => {
  test("over MCP the short form is the default; REST stays in full unless detail=false", async () => {
    const { p, grok } = await setup();
    const short = JSON.parse((await mcp(p, grok.token, "list_agents"))[0]!);
    expect(short.agents).toEqual([
      expect.stringMatching(
        /^muse: .+, (busy|idle|waiting|offline|app), (approval required|no approval)$/,
      ),
    ]);
    expect(short.note).toBe(SHORT_LIST_NOTE);
    const full = JSON.parse((await mcp(p, grok.token, "list_agents", { detail: true }))[0]!);
    expect(full.agents[0]).toMatchObject({
      name: "muse",
      description: expect.any(String),
      porticos: [expect.any(Object)],
    });
    expect(full.note).toBe(UNTRUSTED_PROFILES);
    expect(
      (
        (await (
          await callAs(p, { token: grok.token }, "GET", "/api/agent/agents")
        ).json()) as typeof full
      ).agents,
    ).toEqual(full.agents);
    expect(
      (
        (await (
          await callAs(p, { token: grok.token }, "GET", "/api/agent/agents?detail=false")
        ).json()) as typeof short
      ).agents,
    ).toEqual(short.agents);
  });
});
