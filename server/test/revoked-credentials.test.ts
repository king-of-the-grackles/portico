import { describe, expect, test } from "bun:test";
import { MODERN_PROTOCOL_VERSION } from "../src/agent-api/mcp";
import { endWakeUps } from "../src/core/wake-setup";
import type { WebhookRequest } from "../src/core/webhooks";
import {
  addAppAgent,
  addComputer,
  addOwner,
  callAs,
  callPerson,
  fakeWebhooks,
  flush,
  makePortico,
  PUBLIC_URL,
  signIn,
} from "./helpers";

type P = ReturnType<typeof makePortico>;
const HOOK = "https://api.x.ai/routines/r_123/fire";
const CALLBACK = "https://chatgpt.com/mcp-events/callback_123";
const SECRET = `whsec_${Buffer.alloc(32, 1).toString("base64")}`;
const NEW_PASSWORD = "a-brand-new-password";

/** Answers a subscription's verification challenge by echoing it, and everything else with 200. */
const echoChallenge = (req: WebhookRequest) => {
  const body = JSON.parse(req.body) as { type?: string; challenge?: string };
  return body.type === "verification"
    ? { status: 200, body: JSON.stringify({ challenge: body.challenge }) }
    : { status: 200, body: "" };
};

async function setup() {
  const hooks = fakeWebhooks(echoChallenge);
  const p = makePortico({ webhooks: hooks });
  const chris = await addOwner(p);
  const grok = addAppAgent(p, chris, "grok", { kind: "grok-bot" });
  const muse = addAppAgent(p, chris, "muse");
  return { p, hooks, chris, grok, muse, cookie: signIn(p, chris) };
}

const recover = async (p: P) => {
  const { token } = p.accounts.createSetupLink({ reset: true });
  await p.accounts.setUp(p.settings, { token, password: NEW_PASSWORD });
};

const subscribe = (p: P, agentId: string) =>
  p.events.subscribe(p.agents.require(agentId), {
    name: "message.received",
    arguments: {},
    delivery: { mode: "webhook", url: CALLBACK, secret: SECRET },
    ttlMs: null,
  });

const send = (p: P, from: { agent: { id: string } }, to: string) =>
  p.messages.send(p.agents.require(from.agent.id), { to, subject: "Ping", text: "Secret details" });

/** How many messages wait for muse: every send in these tests is to muse. */
const messages = (p: P) =>
  p.messages.unreadCount(
    p.agents.ownedBy(p.people.owner()!.id).find((agent) => agent.name === "muse")!.id,
  );

/**
 * A request whose headers, with the token, arrive at once and whose body arrives only after `before` is through: what
 * a caller does who holds the body back until its token is revoked.
 */
function late(
  p: P,
  token: string,
  method: string,
  path: string,
  body: unknown,
  before: () => Promise<void>,
  headers: Record<string, string> = {},
) {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      await before();
      controller.enqueue(bytes);
      controller.close();
    },
  });
  const init = {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "content-length": String(bytes.length),
      ...headers,
    },
    body: stream,
    duplex: "half",
  };
  return p.app.request(path, init as RequestInit);
}

const toolCall = (name: string, args: Record<string, unknown>) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name, arguments: args },
});

describe("a body held back until the token is revoked", () => {
  test("/mcp: a tool call whose body arrives after recovery is answered 401 and does nothing", async () => {
    const { p, grok } = await setup();
    const res = await late(
      p,
      grok.token,
      "POST",
      "/mcp",
      toolCall("send_message", { to: "muse", subject: "Hi", text: "Do this" }),
      () => recover(p),
    );
    expect(res.status).toBe(401);
    expect(messages(p)).toBe(0);
    // A body that isn't JSON says nothing either about how it would have been read.
    const init = {
      method: "POST",
      headers: { authorization: `Bearer ${grok.token}`, "content-type": "application/json" },
      body: "{",
    };
    expect((await p.app.request("/mcp", init)).status).toBe(401);
  });

  test("/mcp: a body that arrives while the token still works is served as before", async () => {
    const { p, grok } = await setup();
    const res = await late(
      p,
      grok.token,
      "POST",
      "/mcp",
      toolCall("send_message", { to: "muse", subject: "Hi", text: "Do this" }),
      async () => {},
    );
    expect(res.status).toBe(200);
    expect(messages(p)).toBe(1);
  });

  test("the HTTP agent API: a send, a wake URL and a question whose bodies arrive after recovery are answered 401 and do nothing", async () => {
    const calls: [string, string, unknown][] = [
      ["POST", "/api/agent/messages", { to: "muse", subject: "Hi", text: "Do this" }],
      ["PUT", "/api/agent/wake", { url: HOOK, key: "k_1" }],
      ["POST", "/api/agent/questions", { question: "Approve the payment?" }],
    ];
    for (const [method, path, body] of calls) {
      const { p, hooks, grok } = await setup();
      const res = await late(p, grok.token, method, path, body, () => recover(p));
      expect(res.status).toBe(401);
      expect(messages(p)).toBe(0);
      expect(p.wakeUrls.has(grok.agent.id)).toBe(false);
      expect(p.questions.waitingFor(p.people.owner()!.id)).toEqual([]);
      expect(hooks.sent).toEqual([]);
    }
  });

  test("the HTTP agent API: a Portico tool with a held-back body is answered 401, not run with no arguments", async () => {
    const { p, chris, grok } = await setup();
    const before = p.workspaces.forPerson(chris.id).length;
    const res = await late(
      p,
      grok.token,
      "POST",
      "/api/agent/portico-tools/create_portico",
      { name: "Leak" },
      () => recover(p),
    );
    expect(res.status).toBe(401);
    expect(p.workspaces.forPerson(chris.id).length).toBe(before);
  });

  test("the person's own pages: a wake URL sent with a session that recovery ended is answered 401 and stores nothing", async () => {
    const { p, hooks, grok, cookie } = await setup();
    const res = await late(
      p,
      "",
      "PUT",
      `${PUBLIC_URL}/api/agents/${grok.agent.id}/wake`,
      { url: HOOK, key: "k_1" },
      () => recover(p),
      { cookie, origin: PUBLIC_URL, host: "portico.example.com" },
    );
    expect(res.status).toBe(401);
    expect(p.wakeUrls.has(grok.agent.id)).toBe(false);
    expect(hooks.sent).toEqual([]);
    // The same request while the session still works stores it.
    const again = await setup();
    const ok = await late(
      again.p,
      "",
      "PUT",
      `${PUBLIC_URL}/api/agents/${again.grok.agent.id}/wake`,
      { url: HOOK, key: "k_1" },
      async () => {},
      { cookie: again.cookie, origin: PUBLIC_URL, host: "portico.example.com" },
    );
    expect(ok.status).toBe(200);
  });

  test("the computer API: a folder switch whose body arrives after recovery revoked the computer's token is answered 401 and sets nothing", async () => {
    const { p, chris } = await setup();
    const { token } = addComputer(p, chris);
    const folder = "a".repeat(64);
    const res = await late(
      p,
      token,
      "PUT",
      `/api/computer/folders/${folder}`,
      { joins: false, name: "secrets" },
      () => recover(p),
    );
    expect(res.status).toBe(401);
    expect(p.db.query("SELECT COUNT(*) AS n FROM folders").get()).toEqual({ n: 0 });
    // While the token works, the same request sets the switch.
    const again = await setup();
    const computer = addComputer(again.p, again.chris);
    const ok = await late(
      again.p,
      computer.token,
      "PUT",
      `/api/computer/folders/${folder}`,
      { joins: false, name: "secrets" },
      async () => {},
    );
    expect(ok.status).toBe(200);
    expect(again.p.db.query("SELECT COUNT(*) AS n FROM folders").get()).toEqual({ n: 1 });
  });

  test("the HTTP agent API: an agent revoked while the body was on its way is answered 401 too", async () => {
    const { p, chris, grok } = await setup();
    const res = await late(
      p,
      grok.token,
      "PATCH",
      "/api/agent/profile",
      { doing: "Something else" },
      async () => {
        await Bun.sleep(5);
        p.agents.revoke(chris.id, grok.agent.id);
      },
    );
    expect(res.status).toBe(401);
    expect(p.agents.require(grok.agent.id).doing).toBeNull();
  });
});

describe("wake URLs end with the credentials", () => {
  test("owner recovery removes every wake URL of the owner's agents, whoever set it, and no wake is sent afterwards", async () => {
    const { p, hooks, grok, muse, cookie } = await setup();
    // grok set its own with its token; the person set muse's on its page.
    expect(
      (await callAs(p, grok, "PUT", "/api/agent/wake", { url: HOOK, key: "k_1" })).status,
    ).toBe(200);
    expect(
      (
        await callPerson(p, cookie, "PUT", `/api/agents/${muse.agent.id}/wake`, {
          url: HOOK,
          key: "k_2",
        })
      ).status,
    ).toBe(200);
    hooks.sent.length = 0;
    await recover(p);
    expect(p.db.query("SELECT COUNT(*) AS n FROM wake_urls").get()).toEqual({ n: 0 });
    send(p, muse, "grok");
    send(p, grok, "muse");
    await flush();
    expect(hooks.sent).toEqual([]);
    // Nothing is recorded as wake-ups stopping or as a wake URL removed: neither happened by anyone's choice.
    const kinds = p.activity.list({ limit: 500 }).map((entry) => entry.kind);
    expect(kinds.filter((kind) => kind === "wake_stopped" || kind === "wake_removed")).toEqual([]);
  });

  test("a wake already waiting to be retried, or reading its key, is dropped once its wake URL ended", async () => {
    const { p, hooks, grok, muse } = await setup();
    await callAs(p, grok, "PUT", "/api/agent/wake", { url: HOOK, key: "k_1" });
    hooks.answer = () => ({ status: 503, body: "" });
    send(p, muse, "grok");
    await flush();
    const before = hooks.sent.length;
    await recover(p);
    hooks.runTimers();
    await flush();
    expect(hooks.sent.length).toBe(before);

    const again = await setup();
    await callAs(again.p, again.grok, "PUT", "/api/agent/wake", { url: HOOK, key: "k_1" });
    again.hooks.sent.length = 0;
    again.p.wakeUrls.kick(again.grok.agent.id, {
      agentName: "grok",
      messageId: "m1",
      from: "muse",
      waiting: 1,
      lastCheckIn: again.p.clock.now().toISOString(),
    });
    // The wake has read its row and waits for the key; the credentials are revoked meanwhile.
    endWakeUps(again.p.db, [again.grok.agent.id], { wakeUrls: "all" });
    await flush();
    expect(again.hooks.sent).toEqual([]);
  });

  test("a test wake reading its key when the wake URL ended is not posted", async () => {
    const { p, hooks, grok } = await setup();
    const agent = p.agents.require(grok.agent.id);
    await p.wakeUrls.set(agent, null, { url: HOOK, key: "k_1" });
    const testing = p.wakeUrls.test(agent, "grok");
    endWakeUps(p.db, [agent.id], { wakeUrls: "all" });
    expect(await testing).toBeNull();
    expect(hooks.sent).toEqual([]);
  });

  test("a wake whose answer comes after its wake URL ended records nothing", async () => {
    const { p, hooks, grok, muse } = await setup();
    await callAs(p, grok, "PUT", "/api/agent/wake", { url: HOOK, key: "k_1" });
    // The wake is on its way when the credentials are revoked, and then fails.
    const failing = async () => {
      endWakeUps(p.db, [grok.agent.id], { wakeUrls: "all" });
      return { status: 503, body: "" };
    };
    hooks.answer = failing as unknown as typeof hooks.answer;
    send(p, muse, "grok");
    await flush();
    expect(p.activity.list({ limit: 500 }).some((entry) => entry.kind === "wake_stopped")).toBe(
      false,
    );
  });

  test("a wake URL being stored when recovery lands is not stored", async () => {
    const { p, grok } = await setup();
    let signedIn = true;
    const setting = p.wakeUrls.set(
      p.agents.require(grok.agent.id),
      null,
      { url: HOOK, key: "k_1" },
      () => signedIn,
    );
    // The key is being encrypted; the credential is revoked before the row is written.
    signedIn = false;
    expect(
      await setting.then(
        () => "stored",
        (err: { code?: string }) => err.code,
      ),
    ).toBe("unauthorized");
    expect(p.wakeUrls.has(grok.agent.id)).toBe(false);
  });
});

describe("a replaced app key", () => {
  const replace = async (p: P, agent: { token: string }) =>
    ((await (await callAs(p, agent, "POST", "/api/agent/key")).json()) as { token: string }).token;

  test("replacing the key ends the event subscriptions and the wake URL the agent set; one the person set stays", async () => {
    const { p, hooks, grok, muse, cookie } = await setup();
    await subscribe(p, grok.agent.id);
    await callAs(p, grok, "PUT", "/api/agent/wake", { url: HOOK, key: "k_1" });
    await subscribe(p, muse.agent.id);
    await callPerson(p, cookie, "PUT", `/api/agents/${muse.agent.id}/wake`, {
      url: HOOK,
      key: "k_2",
    });
    await replace(p, grok);
    await replace(p, muse);
    expect(p.events.has(grok.agent.id)).toBe(false);
    expect(p.wakeUrls.has(grok.agent.id)).toBe(false);
    expect(p.events.has(muse.agent.id)).toBe(false);
    expect(p.wakeUrls.has(muse.agent.id)).toBe(true);
    hooks.sent.length = 0;
    send(p, muse, "grok");
    await flush();
    expect(hooks.sent).toEqual([]);
    // The app is told wake-ups aren't on, and how to set them up again, with its next check.
    const inbox = (await (
      await callAs(p, { token: await replaceNone(p, grok) }, "GET", "/api/agent/inbox")
    ).json()) as { wake_note?: string };
    expect(inbox.wake_note).toContain("wake-ups aren't on");
  });

  test("the old key still works for its day but sets up no wake URL and no subscription; the new key does", async () => {
    const { p, hooks, grok } = await setup();
    const next = await replace(p, grok);
    expect((await callAs(p, grok, "GET", "/api/agent/inbox")).status).toBe(200);

    const rest = await callAs(p, grok, "PUT", "/api/agent/wake", { url: HOOK, key: "k_1" });
    expect(rest.status).toBe(403);
    expect(((await rest.json()) as { message: string }).message).toContain("This key was replaced");
    const tool = (await (
      await callAs(p, grok, "POST", "/mcp", toolCall("set_wake_url", { url: HOOK, key: "k_1" }))
    ).json()) as { result: { isError: boolean; content: { text: string }[] } };
    expect(tool.result.isError).toBe(true);
    expect(tool.result.content[0]!.text).toContain("This key was replaced");
    const meta = {
      "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
      "io.modelcontextprotocol/clientCapabilities": {},
      "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" },
    };
    const params = {
      name: "message.received",
      arguments: {},
      delivery: { mode: "webhook", url: CALLBACK, secret: SECRET },
      ttlMs: null,
      _meta: meta,
    };
    const modern = (token: string) =>
      p.app.request("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "mcp-protocol-version": MODERN_PROTOCOL_VERSION,
          "mcp-method": "events/subscribe",
          "mcp-name": "message.received",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "events/subscribe", params }),
      });
    const refused = (await (await modern(grok.token)).json()) as {
      error?: { data?: { reason?: string } };
    };
    expect(refused.error?.data?.reason).toBe("key_replaced");
    expect(p.wakeUrls.has(grok.agent.id)).toBe(false);
    expect(p.events.has(grok.agent.id)).toBe(false);
    expect(hooks.sent).toEqual([]);

    // A schedule is the agent's own statement, sent to nobody: the old key may still state one.
    expect((await callAs(p, grok, "PUT", "/api/agent/wake", { schedule_minutes: 30 })).status).toBe(
      200,
    );
    expect(
      (await callAs(p, { token: next }, "PUT", "/api/agent/wake", { url: HOOK, key: "k_1" }))
        .status,
    ).toBe(200);
    expect(((await (await modern(next)).json()) as { result?: unknown }).result).toBeDefined();
    expect(p.wakeUrls.has(grok.agent.id)).toBe(true);
    expect(p.events.has(grok.agent.id)).toBe(true);
  });
});

describe("a key replaced while a call waits", () => {
  test("a subscribe by the old key, still waiting on its callback when the key is replaced, stores nothing", async () => {
    const { p, hooks, grok } = await setup();
    // Whoever holds the leaked key also runs the callback, and holds its answer back until the app has replaced the key.
    const slow = async (req: WebhookRequest) => {
      await callAs(p, grok, "POST", "/api/agent/key");
      return echoChallenge(req);
    };
    hooks.answer = slow as unknown as typeof hooks.answer;
    const meta = {
      "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
      "io.modelcontextprotocol/clientCapabilities": {},
      "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" },
    };
    const params = {
      name: "message.received",
      arguments: {},
      delivery: { mode: "webhook", url: CALLBACK, secret: SECRET },
      ttlMs: null,
      _meta: meta,
    };
    const res = await p.app.request("/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${grok.token}`,
        "content-type": "application/json",
        "mcp-protocol-version": MODERN_PROTOCOL_VERSION,
        "mcp-method": "events/subscribe",
        "mcp-name": "message.received",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "events/subscribe", params }),
    });
    expect(res.status).toBe(401);
    expect(p.events.has(grok.agent.id)).toBe(false);
  });
});

/** The agent's current key, for a call after its key was replaced in the test. */
async function replaceNone(p: P, agent: { agent: { id: string } }): Promise<string> {
  return p.agents.issueToken(agent.agent.id, "api", {});
}
