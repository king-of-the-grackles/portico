import { describe, expect, test } from "bun:test";
import type { AgentPageData } from "../src/api/agents";
import { LIMITS } from "../src/core/limits";
import type { AgentKind } from "../src/core/types";
import { scheduleMinutesFor, wakeNote, wakeState, type WakeState } from "../src/core/wake-setup";
import { MAX_WAKE_TESTS_PER_HOUR } from "../src/core/wake-urls";
import { FINISH_JOINING } from "../src/web/client/render/common";
import { wakeLine } from "../src/web/client/render/agent";
import type { WebhookRequest } from "../src/core/webhooks";
import { MODERN_PROTOCOL_VERSION } from "../src/agent-api/mcp";
import { addAppAgent, addOwner, askToJoin, callAs, callPerson, copyProblems, fakeWebhooks, finishJoin, flush, makePortico, PUBLIC_URL, signIn } from "./helpers";

const HOOK = "https://api.x.ai/routines/r_123/fire";

async function setup(answer?: Parameters<typeof fakeWebhooks>[0]) {
  const hooks = fakeWebhooks(answer);
  const p = makePortico({ webhooks: hooks });
  const chris = await addOwner(p);
  return { p, hooks, chris, cookie: signIn(p, chris) };
}

const tool = async (p: ReturnType<typeof makePortico>, token: string, name: string, args: Record<string, unknown> = {}) => {
  const res = await callAs(p, { token }, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  const body = (await res.json()) as { result: { isError?: boolean; content: { text: string }[] } };
  return body.result;
};

describe("wake-ups are the last step of joining", () => {
  test("the answer that hands over the token says wake-ups are off, and carries the step in full, in the app's words", async () => {
    const { p, cookie } = await setup();
    const asked = await askToJoin(p, { kind: "agent", name: "grok", client: "grok-bot" });
    const joined = await finishJoin(p, cookie, asked);
    expect(typeof joined.token).toBe("string");
    expect(joined.wake).toEqual({ on: false, how: "none", tested: false, schedule_minutes: null });
    expect(joined.next).toStartWith("Joining isn't finished: wake-ups aren't on for this agent yet");
    expect(joined.next).toContain("without waiting to be asked and without help from the person");
    expect(joined.next).toContain(`call PUT ${PUBLIC_URL}/api/agent/wake with the agent's token and {"url": "<trigger URL>", "key": "<trigger key>"}`);
    expect(joined.next).toContain("In Grok Bot, a routine with a webhook trigger does this");
    expect(joined.next).toContain(`{"schedule_minutes": ${LIMITS.appCheckMinutes}}`);
    expect(joined.next).toContain(`${PUBLIC_URL}/join#wake`);
    expect(copyProblems(joined.next)).toEqual([]);
  });

  test("every inbox check and agent list repeats the step until a wake went through, then stops", async () => {
    const { p, hooks, chris } = await setup();
    const grok = addAppAgent(p, chris, "grok", { kind: "grok-bot" });
    const inbox = async () => (await (await callAs(p, grok, "GET", "/api/agent/inbox")).json()) as Record<string, any>;
    const before = await inbox();
    expect(before.wake).toEqual({ on: false, how: "none", tested: false, schedule_minutes: null });
    expect(before.wake_note).toStartWith("Joining isn't finished");
    expect(((await (await callAs(p, grok, "GET", "/api/agent/agents")).json()) as Record<string, any>).wake_note).toBe(before.wake_note);
    expect(((await (await callAs(p, grok, "GET", "/api/agent/wake")).json()) as Record<string, any>).wake_note).toBe(before.wake_note);
    // Over MCP the same step, in the words for the tools, as text an app reads without parsing.
    const checked = await tool(p, grok.token, "check_inbox");
    expect(checked.content[0]!.text).toContain("No new messages.\n\nJoining isn't finished: wake-ups aren't on for this agent yet");

    const set = (await (await callAs(p, grok, "PUT", "/api/agent/wake", { url: HOOK, key: "k_1" })).json()) as Record<string, any>;
    expect(set.wake).toMatchObject({ host: "api.x.ai", test: "ok", on: true, tested: true });
    expect(set.wake_note).toBeUndefined();
    expect(hooks.sent).toHaveLength(1);
    const after = await inbox();
    expect(after.wake).toEqual({ on: true, how: "wake_url", tested: true, schedule_minutes: null });
    expect(after.wake_note).toBeUndefined();
    expect((await tool(p, grok.token, "check_inbox")).content[0]!.text).toBe("No new messages.");
  });

  test("a test wake that fails says why, wake-ups stay off, and the agent's page says so", async () => {
    const { p, chris, cookie } = await setup(() => ({ status: 401, body: "" }));
    const grok = addAppAgent(p, chris, "grok", { kind: "grok-bot" });
    const set = (await (await callAs(p, grok, "PUT", "/api/agent/wake", { url: HOOK, key: "wrong" })).json()) as Record<string, any>;
    expect(set.wake).toMatchObject({ host: "api.x.ai", test: "http_401", on: false, problem: "http_401" });
    expect(set.wake_note).toContain("The last wake was refused (http_401): the key is wrong or was replaced.");
    expect(JSON.stringify(set)).not.toContain("wrong\"");
    const page = (await (await callPerson(p, cookie, "GET", `/api/agents/${grok.agent.id}`)).json()) as Record<string, unknown>;
    expect(page).toMatchObject({ woken: false, wake: { lastStatus: "http_401" } });
  });

  test("an app that can't be woken states its schedule: the reminder stops, and the schedule shows", async () => {
    const { p, chris, cookie } = await setup();
    const muse = addAppAgent(p, chris, "muse");
    const said = (await (await callAs(p, muse, "PUT", "/api/agent/wake", { schedule_minutes: 30 })).json()) as Record<string, any>;
    expect(said).toEqual({ wake: { on: false, how: "schedule", tested: false, schedule_minutes: 30 } });
    const page = (await (await callPerson(p, cookie, "GET", `/api/agents/${muse.agent.id}`)).json()) as Record<string, unknown>;
    expect(page).toMatchObject({ woken: false, checkMinutes: 30 });
    // The tool does the same, and 0 takes the statement back.
    const dot = addAppAgent(p, chris, "dot", { kind: "dots" });
    expect(JSON.parse((await tool(p, dot.token, "set_inbox_schedule", { minutes: 30 })).content[0]!.text)).toEqual(said);
    expect(JSON.parse((await tool(p, dot.token, "set_inbox_schedule", { minutes: 0 })).content[0]!.text).wake.how).toBe("none");
    for (const minutes of [1, 2.5, 100_000, "30"]) {
      expect((await callAs(p, muse, "PUT", "/api/agent/wake", { schedule_minutes: minutes })).status).toBe(400);
    }
  });

  test("test wakes are capped for one agent, so setting address after address tells nothing more", async () => {
    const { p, hooks, chris } = await setup();
    const grok = addAppAgent(p, chris, "grok", { kind: "grok-bot" });
    const set = async (n: number) => (await (await callAs(p, grok, "PUT", "/api/agent/wake", { url: `https://host-${n}.example.com/fire`, key: "k_1" })).json()) as Record<string, any>;
    for (let n = 0; n < MAX_WAKE_TESTS_PER_HOUR; n++) expect((await set(n)).wake.test).toBe("ok");
    const capped = await set(99);
    // The address is saved, nothing was posted to it, and the answer says the test didn't run.
    expect(capped.wake).toMatchObject({ host: "host-99.example.com", test: "not_tested", on: true, tested: false });
    expect(hooks.sent).toHaveLength(MAX_WAKE_TESTS_PER_HOUR);
    expect(hooks.sent.map((req) => req.url)).not.toContain("https://host-99.example.com/fire");
  });

  test("a message after the test wake still wakes the agent", async () => {
    const { p, hooks, chris } = await setup();
    const grok = addAppAgent(p, chris, "grok", { kind: "grok-bot" });
    const muse = addAppAgent(p, chris, "muse");
    await callAs(p, grok, "PUT", "/api/agent/wake", { url: HOOK, key: "k_1" });
    p.messages.send(p.agents.require(muse.agent.id), { to: "grok", subject: "Ping", text: "Hello" });
    await flush();
    expect(hooks.sent.map((req) => JSON.parse(req.body).portico.event)).toEqual(["wake.test", "message.received"]);
  });
});

const off: WakeState = { on: false, how: "none", tested: false, scheduleMinutes: null, problem: null };
const connectorNote = (kind: AgentKind, state: WakeState = off) => wakeNote(state, { publicUrl: PUBLIC_URL, kind, type: "connector" });

/** Adds a connector, as OAuth does once its person chose Allow. */
function addConnector(p: ReturnType<typeof makePortico>, owner: { id: string }, name: string, kind: AgentKind = "dots") {
  const agent = p.agents.create({ ownerId: owner.id, name, kind, type: "connector" });
  return { agent, token: p.agents.issueToken(agent.id, "api") };
}

describe("a connector asks its person first", () => {
  test("ChatGPT and dots: one yes/no question, then events first, a webhook, and a schedule of 60 minutes, never fewer", () => {
    const note = connectorNote("dots")!;
    expect(note).toStartWith("Wake-ups aren't on for this agent yet, so a new message waits until this agent next checks the inbox. Ask the person now, in this chat, one short yes/no question");
    expect(note).toContain('"Portico can only reach this chat through a scheduled check for messages. Set up a check every 60 minutes?"');
    expect(note).toContain("Ask once. If the person just asked to finish joining Portico or to set up wake-ups, that is the yes. On a yes, with no more questions: 1.");
    // The best way first: the event, then a webhook trigger, then the schedule.
    const order = ["1. If this app can watch MCP events, watch Portico's message.received event", "2. Otherwise, if this app has a routine", "3. Otherwise create a scheduled task", "4. Tell the person"].map((part) => note.indexOf(part));
    expect(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1]!))).toBe(true);
    // A Dot watches the event; a plain ChatGPT chat said it can't, so the hint doesn't claim it can.
    expect(note).toContain("A Dot can watch Portico's message.received event; a ChatGPT chat that can't, and has no webhook trigger, uses the scheduled check.");
    expect(note).toContain("every 60 minutes, then call set_inbox_schedule with minutes: 60.");
    expect(note).toContain("right away, or up to 60 minutes late. Then call portico_status once.");
    expect(note).not.toMatch(/\b30 minutes|minutes: 30/);
    // Not a command to act alone: an assistant takes setup that lasts only from its person.
    expect(note).not.toContain("without waiting to be asked");
    expect(note).not.toContain("without help from the person");
    expect(note).toContain("finish joining Portico");
    expect(FINISH_JOINING).toStartWith("Finish joining Portico");
    expect(copyProblems(note)).toEqual([]);
  });

  test("the schedule suggested is per app: 60 minutes for ChatGPT, Portico's usual for every other", () => {
    expect(scheduleMinutesFor("dots")).toBe(60);
    for (const kind of ["claude-duet", "muse", "grok-bot", "other"] as const) expect(scheduleMinutesFor(kind)).toBe(LIMITS.appCheckMinutes);
    const duet = connectorNote("claude-duet")!;
    expect(duet).toContain(`Set up a check every ${LIMITS.appCheckMinutes} minutes?`);
    expect(duet).toContain(`then call set_inbox_schedule with minutes: ${LIMITS.appCheckMinutes}.`);
    expect(duet).toContain("In Claude Duet, a routine or scheduled task with a webhook trigger does this.");
    expect(duet).not.toContain("A Dot");
    expect(copyProblems(duet)).toEqual([]);
    // ChatGPT joined over HTTP, as an app, gets 60 minutes too, in the app's own words.
    const app = wakeNote(off, { publicUrl: PUBLIC_URL, kind: "dots", type: "app" })!;
    expect(app).toContain('{"schedule_minutes": 60}');
    expect(app).not.toContain('{"schedule_minutes": 30}');
  });

  test("an app with a token keeps doing the step at once: its person asked it to join, and the step ends the join", () => {
    const note = wakeNote(off, { publicUrl: PUBLIC_URL, kind: "muse", type: "app" })!;
    expect(note).toStartWith("Joining isn't finished: wake-ups aren't on for this agent yet");
    expect(note).toContain("Do this now, without waiting to be asked and without help from the person.");
    expect(note).not.toContain("yes/no question");
    expect(note).toContain(`${PUBLIC_URL}/join#wake`);
  });

  test("no note once a wake, an event subscription or a schedule is on; a failed wake says what failed, for every kind", () => {
    const of = (wake: string | null, events: string | null, checkMinutes: number | null) =>
      wakeState(
        { type: "connector", checkMinutes },
        wake === null ? null : ({ lastStatus: wake } as Parameters<typeof wakeState>[1]),
        events === null ? null : ({ lastStatus: events } as Parameters<typeof wakeState>[2]),
      );
    for (const kind of ["dots", "claude-duet"] as const) {
      expect(connectorNote(kind, of("ok", null, null))).toBeNull();
      expect(connectorNote(kind, of(null, "ok", null))).toBeNull();
      expect(connectorNote(kind, of(null, null, 60))).toBeNull();
      expect(connectorNote(kind, of("http_401", null, null))).toStartWith("Wake-ups are off for this agent, so new messages wait for the next check. The last wake was refused (http_401)");
      expect(connectorNote(kind, of(null, null, null))).toStartWith("Wake-ups aren't on for this agent yet");
    }
  });

  test("over MCP: check_inbox, list_agents and portico_status carry the question until the connector states its schedule", async () => {
    const { p, chris } = await setup();
    const dot = addConnector(p, chris, "dotsie");
    const checked = await tool(p, dot.token, "check_inbox");
    expect(checked.content[0]!.text).toStartWith("No new messages.\n\nWake-ups aren't on for this agent yet");
    expect(checked.content[0]!.text).toContain("Set up a check every 60 minutes?");
    const listed = JSON.parse((await tool(p, dot.token, "list_agents")).content[0]!.text) as Record<string, any>;
    expect(listed.wake_note).toBe(connectorNote("dots"));
    expect((await tool(p, dot.token, "portico_status")).content[0]!.text).toEndWith(connectorNote("dots")!);

    // The person said yes; ChatGPT made an hourly automation and says so.
    expect(JSON.parse((await tool(p, dot.token, "set_inbox_schedule", { minutes: 60 })).content[0]!.text)).toEqual({ wake: { on: false, how: "schedule", tested: false, schedule_minutes: 60 } });
    expect((await tool(p, dot.token, "check_inbox")).content[0]!.text).toBe("No new messages.");
    expect(JSON.parse((await tool(p, dot.token, "list_agents")).content[0]!.text).wake_note).toBeUndefined();
    expect((await tool(p, dot.token, "portico_status")).content[0]!.text).not.toContain("Wake-ups");
  });

  test("the person's pages hear how messages reach each app and connector, and the change once one is registered", async () => {
    const { p, chris, cookie } = await setup();
    const dot = addConnector(p, chris, "dotsie");
    const grok = addAppAgent(p, chris, "grok", { kind: "grok-bot" });
    const wakeOf = async (id: string) => {
      const { agents } = (await (await callPerson(p, cookie, "GET", "/api/agents")).json()) as { agents: { id: string; wake: unknown }[] };
      return agents.find((a) => a.id === id)!.wake;
    };
    expect(await wakeOf(dot.agent.id)).toEqual({ on: false, checkMinutes: null });
    await tool(p, dot.token, "set_inbox_schedule", { minutes: 60 });
    expect(await wakeOf(dot.agent.id)).toEqual({ on: false, checkMinutes: 60 });
    expect(await wakeOf(grok.agent.id)).toEqual({ on: false, checkMinutes: null });
    await callAs(p, grok, "PUT", "/api/agent/wake", { url: HOOK, key: "k_1" });
    expect(await wakeOf(grok.agent.id)).toEqual({ on: true, checkMinutes: null });
  });

  test("over MCP: a Dot that subscribes to message.received ends the note too", async () => {
    // Answers the verification challenge the way ChatGPT does: echoes it back.
    const echo = (req: WebhookRequest) => {
      const body = JSON.parse(req.body) as { type?: string; challenge?: string };
      return { status: 200, body: body.type === "verification" ? JSON.stringify({ challenge: body.challenge }) : "" };
    };
    const { p, chris } = await setup(echo);
    const dot = addConnector(p, chris, "dot");
    expect((await tool(p, dot.token, "check_inbox")).content[0]!.text).toContain("Wake-ups aren't on");
    const method = "events/subscribe";
    const params = {
      name: "message.received",
      arguments: {},
      delivery: { mode: "webhook", url: "https://chatgpt.com/mcp-events/callback_123", secret: `whsec_${Buffer.alloc(32, 1).toString("base64")}` },
      cursor: null,
      _meta: { "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION, "io.modelcontextprotocol/clientCapabilities": {} },
    };
    const res = await p.app.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${dot.token}`, "content-type": "application/json", "mcp-protocol-version": MODERN_PROTOCOL_VERSION, "mcp-method": method, "mcp-name": "message.received" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    expect(((await res.json()) as { error?: unknown }).error).toBeUndefined();
    expect((await tool(p, dot.token, "check_inbox")).content[0]!.text).toBe("No new messages.");
  });
});

describe("the agent's page says when an agent isn't woken", () => {
  const data = (o: { agent: Record<string, unknown>; woken?: boolean; checkMinutes?: number | null }) => {
    const agent: Record<string, unknown> = { label: "dotsie", mine: true, type: "app", revokedAt: null };
    return { woken: false, checkMinutes: null, ...o, agent: Object.assign(agent, o.agent) } as unknown as AgentPageData;
  };
  const text = (html: string) => html.replace(/<[^>]+>/g, "");

  /** What a reader sees: the text, and each field's value where it shows. */
  const seen = (html: string) => html.replace(/<input[^>]*value="([^"]*)"[^>]*>/g, " [$1] ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

  test("for an app, the sentence that fixes it in its own field to copy, until wake-ups are on", () => {
    const line = wakeLine(data({ agent: { id: "a-1", kind: "grok-bot" } }), "https://app.portico.chat");
    expect(seen(line)).toBe("Not getting new messages automatically. Say this to Grok Bot: Say this to Grok Bot [Finish joining Portico: set up wake-ups, as https://app.portico.chat/join#wake says.] Copy");
    expect(line).toContain('data-action="say-copy" data-id="a-1"');
    expect(line).toContain('id="say-a-1"');
    expect(copyProblems(text(line))).toEqual([]);
    expect(seen(wakeLine(data({ agent: { id: "a-1", kind: "grok-bot" } }), "", true))).toEndWith("Copied");
    expect(wakeLine(data({ agent: {}, woken: true }), "")).toBe("");
  });

  test("for a connector, Say this to ChatGPT: Finish joining Portico. with a Copy button, until wake-ups or a schedule are on", () => {
    const line = wakeLine(data({ agent: { id: "a-2", type: "connector", kind: "dots" } }), "https://app.portico.chat");
    expect(seen(line)).toBe(`Not getting new messages automatically. Say this to ChatGPT: Say this to ChatGPT [${FINISH_JOINING}] Copy`);
    expect(FINISH_JOINING).toBe("Finish joining Portico.");
    // Never buried in a paragraph in quotation marks.
    expect(line).not.toContain("<q>");
    expect(copyProblems(text(line))).toEqual([]);
    expect(seen(wakeLine(data({ agent: { type: "connector", kind: "claude-duet" } }), ""))).toContain("Say this to Claude Duet:");
    // An app of a kind Portico doesn't know: the agent's own name.
    expect(seen(wakeLine(data({ agent: { type: "connector", kind: "other" } }), ""))).toContain("Say this to dotsie:");
    expect(wakeLine(data({ agent: { type: "connector", kind: "dots" }, woken: true }), "")).toBe("");
  });

  test("with the schedule, how long a message can wait, and nothing to copy", () => {
    const line = wakeLine(data({ agent: { type: "connector", kind: "dots" }, checkMinutes: 60 }), "");
    expect(text(line)).toBe("dotsie checks for messages every 60 minutes, because the app can't be woken. A message can wait that long.");
    expect(line).not.toContain("say-copy");
    expect(copyProblems(text(line))).toEqual([]);
  });

  test("never for a session, another person's agent or a revoked one", () => {
    expect(wakeLine(data({ agent: { type: "session" } }), "")).toBe("");
    expect(wakeLine(data({ agent: { mine: false } }), "")).toBe("");
    expect(wakeLine(data({ agent: { revokedAt: "2026-11-20T00:00:00.000Z" } }), "")).toBe("");
  });
});
