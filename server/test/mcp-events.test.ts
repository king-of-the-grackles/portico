import { describe, expect, test } from "bun:test";
import { EVENTS_EXTENSION, MODERN_PROTOCOL_VERSION } from "../src/agent-api/mcp";
import { ENDED_KEPT_MS, NO_END } from "../src/core/events";
import { endWakeUps } from "../src/core/wake-setup";
import { verifyWebhook, type WebhookRequest } from "../src/core/webhooks";
import { captureLogs } from "../src/log";
import {
  addAppAgent,
  addComputer,
  addOwner,
  addSession,
  callAs,
  callPerson,
  DAY,
  fakeWebhooks,
  flush,
  HOUR,
  makePortico,
  MINUTE,
  signIn,
} from "./helpers";

const SECRET = `whsec_${Buffer.alloc(32, 1).toString("base64")}`;
const SECRET_2 = `whsec_${Buffer.alloc(32, 2).toString("base64")}`;
const CALLBACK = "https://chatgpt.com/mcp-events/callback_123";

type Rpc = {
  jsonrpc: string;
  id: unknown;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
};

const modernMeta = (caps: Record<string, unknown> = {}) => ({
  "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": caps,
  "io.modelcontextprotocol/clientInfo": { name: "ChatGPT", version: "1" },
});

/** Answers the verification challenge the way ChatGPT does: echoes it back. */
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
  const dot = addAppAgent(p, chris, "dot", { kind: "dots" });
  const muse = addAppAgent(p, chris, "muse");
  return { p, hooks, chris, dot, muse, cookie: signIn(p, chris) };
}

/** A POST to /mcp with the given body and headers; modern requests get their MCP headers unless `headers` says otherwise. */
async function post(
  p: ReturnType<typeof makePortico>,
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

function modern(
  method: string,
  params: Record<string, unknown> = {},
  caps: Record<string, unknown> = {},
) {
  const body = { jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: modernMeta(caps) } };
  const headers: Record<string, string> = {
    "mcp-protocol-version": MODERN_PROTOCOL_VERSION,
    "mcp-method": method,
  };
  if (typeof params.name === "string") headers["mcp-name"] = params.name;
  return { body, headers };
}

const call = (
  p: ReturnType<typeof makePortico>,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  caps = {},
) => {
  const { body, headers } = modern(method, params, caps);
  return post(p, token, body, headers);
};

const subscribeParams = (over: Record<string, unknown> = {}) => ({
  name: "message.received",
  arguments: {},
  delivery: { mode: "webhook", url: CALLBACK, secret: SECRET },
  cursor: null,
  ...over,
});

const send = (p: ReturnType<typeof makePortico>, from: { agent: { id: string } }, to: string) =>
  p.messages.send(p.agents.require(from.agent.id), {
    to,
    subject: "Book the review",
    text: "Secret details",
  });

describe("MCP 2026-07-28", () => {
  test("server/discover names the versions, the events capability both ways, and who answered", async () => {
    const { p, dot } = await setup();
    const { status, body } = await call(p, dot.token, "server/discover");
    expect(status).toBe(200);
    expect(body.result).toMatchObject({
      resultType: "complete",
      supportedVersions: [
        MODERN_PROTOCOL_VERSION,
        "2025-11-25",
        "2025-06-18",
        "2025-03-26",
        "2024-11-05",
      ],
      capabilities: { tools: {}, events: {}, extensions: { [EVENTS_EXTENSION]: {} } },
      ttlMs: HOUR,
      cacheScope: "public",
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "portico" } },
    });
    expect(body.result!.instructions).toContain("message.received");
  });

  test("tools work statelessly, with resultType on every result and freshness on the list", async () => {
    const { p, dot } = await setup();
    const list = await call(p, dot.token, "tools/list");
    expect(list.body.result).toMatchObject({
      resultType: "complete",
      ttlMs: HOUR,
      cacheScope: "public",
    });
    const sent = await call(p, dot.token, "tools/call", {
      name: "send_message",
      arguments: { to: "muse", subject: "Hi", text: "t" },
    });
    expect(sent.body.result).toMatchObject({ resultType: "complete", isError: false });
  });

  test("a session's tool list leaves set_wake_url out, as its calls do", async () => {
    const { p, chris, dot } = await setup();
    const { computer, token } = addComputer(p, chris);
    const session = addSession(p, computer);
    const { body, headers } = modern("tools/list");
    const names = (res: { body: Rpc }) =>
      (res.body.result!.tools as { name: string }[]).map((tool) => tool.name);
    expect(
      names(await post(p, token, body, { ...headers, "x-portico-session": session.key })),
    ).not.toContain("set_wake_url");
    expect(names(await call(p, dot.token, "tools/list"))).toContain("set_wake_url");
  });

  test("initialize-based clients are served exactly as before", async () => {
    const { p, dot } = await setup();
    const init = await post(p, dot.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    });
    expect(init.body.result).toMatchObject({
      protocolVersion: "2025-06-18",
      capabilities: { tools: { listChanged: false } },
    });
    expect(init.body.result).not.toHaveProperty("resultType");
    const list = await post(
      p,
      dot.token,
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { "mcp-protocol-version": "2025-06-18" },
    );
    expect(list.body.result).not.toHaveProperty("resultType");
    const ping = await post(p, dot.token, { jsonrpc: "2.0", id: 3, method: "ping" });
    expect(ping.body.result).toEqual({});
    // The events methods belong to 2026-07-28.
    const events = await post(p, dot.token, { jsonrpc: "2.0", id: 4, method: "events/list" });
    expect(events.body.error?.code).toBe(-32601);
  });

  test("refuses an unknown version, mismatched headers, and a modern header without _meta, with 400s; unknown methods 404", async () => {
    const { p, dot } = await setup();
    const future = await post(p, dot.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2099-01-01",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    });
    expect(future.status).toBe(400);
    expect(future.body.error).toMatchObject({ code: -32022, data: { requested: "2099-01-01" } });
    expect((future.body.error!.data as { supported: string[] }).supported[0]).toBe(
      MODERN_PROTOCOL_VERSION,
    );

    const { body } = modern("tools/list");
    const mismatch = await post(p, dot.token, body, {
      "mcp-protocol-version": MODERN_PROTOCOL_VERSION,
      "mcp-method": "tools/call",
    });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.error?.code).toBe(-32020);

    const named = modern("tools/call", { name: "list_agents" });
    const wrongName = await post(p, dot.token, named.body, {
      ...named.headers,
      "mcp-name": "send_message",
    });
    expect(wrongName.body.error?.code).toBe(-32020);
    const encoded = `=?base64?${Buffer.from("list_agents").toString("base64")}?=`;
    expect(
      (await post(p, dot.token, named.body, { ...named.headers, "mcp-name": encoded })).status,
    ).toBe(200);

    const bare = await post(
      p,
      dot.token,
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { "mcp-protocol-version": MODERN_PROTOCOL_VERSION },
    );
    expect(bare.status).toBe(400);
    expect(bare.body.error?.code).toBe(-32602);

    const unknown = await call(p, dot.token, "prompts/list");
    expect(unknown.status).toBe(404);
    expect(unknown.body.error?.code).toBe(-32601);
    // Gone from 2026-07-28, but still answered for clients that check the server is there.
    expect((await call(p, dot.token, "ping")).body.result).toMatchObject({
      resultType: "complete",
    });
  });

  test("still needs a token, and points to the sign-in when there isn't one", async () => {
    const { p } = await setup();
    const res = await p.app.request("/mcp", {
      method: "POST",
      body: JSON.stringify(modern("server/discover").body),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("oauth-protected-resource");
  });
});

describe("MCP Events", () => {
  test("events/list offers message.received, by webhook, with no arguments", async () => {
    const { p, dot } = await setup();
    const { body } = await call(p, dot.token, "events/list");
    const events = body.result!.events as Record<string, unknown>[];
    expect(events.map((e) => [e.name, e.delivery])).toEqual([
      ["message.received", ["webhook"]],
      ["notice.waiting", ["webhook"]],
    ]);
    expect(events[0]!.payloadSchema).toMatchObject({
      required: ["agent", "message_id", "from", "waiting"],
    });
  });

  test("subscribing checks the callback with a signed challenge, then answers with the subscription", async () => {
    const { p, hooks, dot } = await setup();
    const { body } = await call(p, dot.token, "events/subscribe", subscribeParams());
    expect(body.result).toMatchObject({ resultType: "complete", cursor: null, truncated: false });
    const result = body.result as { id: string; refreshBefore: string };
    expect(result.id).toMatch(/^sub_[0-9a-f]{32}$/);
    expect(result.refreshBefore).toBe(new Date(p.clock.now().getTime() + 30 * DAY).toISOString());

    expect(hooks.sent).toHaveLength(1);
    const challenge = hooks.sent[0]!;
    expect(challenge.url).toBe(CALLBACK);
    expect(JSON.parse(challenge.body)).toMatchObject({ type: "verification" });
    expect(challenge.headers["x-mcp-subscription-id"]).toBe(result.id);
    expect(challenge.headers["webhook-id"]).toMatch(/^msg_verification_/);
    const ts = Number(challenge.headers["webhook-timestamp"]);
    expect(
      verifyWebhook(
        SECRET,
        challenge.headers["webhook-id"]!,
        ts,
        challenge.body,
        challenge.headers["webhook-signature"]!,
      ),
    ).toBe(true);
  });

  test("a callback that doesn't echo the challenge is refused with CallbackEndpointError", async () => {
    const { p, hooks, dot } = await setup();
    hooks.answer = () => ({ status: 200, body: JSON.stringify({ challenge: "wrong" }) });
    const sketch = await call(p, dot.token, "events/subscribe", subscribeParams());
    expect(sketch.body.error).toMatchObject({ code: -32015, data: { reason: "challenge_failed" } });

    hooks.answer = () => ({ status: null, error: "unreachable" });
    const sep = await call(p, dot.token, "events/subscribe", subscribeParams(), {
      extensions: { [EVENTS_EXTENSION]: {} },
    });
    expect(sep.body.error).toMatchObject({ code: -32027, data: { reason: "connection_refused" } });

    hooks.answer = () => ({ status: 404, body: "" });
    expect(
      (await call(p, dot.token, "events/subscribe", subscribeParams())).body.error?.data,
    ).toEqual({ reason: "http_4xx" });
    expect(p.events.has(dot.agent.id)).toBe(false);
  });

  test("bad requests are invalid params", async () => {
    const { p, dot } = await setup();
    for (const params of [
      subscribeParams({ name: "comment.created" }),
      subscribeParams({ arguments: { channel: "x" } }),
      subscribeParams({
        delivery: { mode: "webhook", url: "http://chatgpt.com/cb", secret: SECRET },
      }),
      subscribeParams({ delivery: { mode: "webhook", url: CALLBACK, secret: "plain-secret" } }),
      subscribeParams({
        delivery: {
          mode: "webhook",
          url: CALLBACK,
          secret: `whsec_${Buffer.alloc(8).toString("base64")}`,
        },
      }),
      subscribeParams({ delivery: { mode: "poll", url: CALLBACK, secret: SECRET } }),
    ]) {
      expect((await call(p, dot.token, "events/subscribe", params)).body.error?.code).toBe(-32602);
    }
  });

  test("each new message sends one signed event with the sender and message ID, never the text", async () => {
    const { p, hooks, dot, muse } = await setup();
    const sub = (await call(p, dot.token, "events/subscribe", subscribeParams())).body.result as {
      id: string;
    };
    const { message } = send(p, muse, "dot");
    await flush();
    expect(hooks.sent).toHaveLength(2);
    const event = hooks.sent[1]!;
    const body = JSON.parse(event.body) as Record<string, unknown>;
    expect(body).toEqual({
      eventId: `evt_${message.id}`,
      name: "message.received",
      timestamp: p.clock.now().toISOString(),
      data: { agent: "dot", message_id: message.id, from: "muse", waiting: 1 },
      cursor: null,
    });
    expect(event.body).not.toContain("Secret details");
    expect(event.body).not.toContain("Book the review");
    expect(event.headers["webhook-id"]).toBe(`evt_${message.id}`);
    expect(event.headers["x-mcp-subscription-id"]).toBe(sub.id);
    expect(
      verifyWebhook(
        SECRET,
        event.headers["webhook-id"]!,
        Number(event.headers["webhook-timestamp"]),
        event.body,
        event.headers["webhook-signature"]!,
      ),
    ).toBe(true);
    expect(p.events.view(dot.agent.id)).toMatchObject({ count: 1, lastStatus: "ok" });
  });

  test("subscribing again refreshes the same subscription without a new challenge; a new secret signs alongside the old for 10 minutes", async () => {
    const { p, hooks, dot, muse } = await setup();
    const first = (await call(p, dot.token, "events/subscribe", subscribeParams())).body.result as {
      id: string;
    };
    p.clock.advance(HOUR);
    // Key order in arguments doesn't make a second subscription.
    const again = await call(
      p,
      dot.token,
      "events/subscribe",
      subscribeParams({ delivery: { secret: SECRET_2, url: CALLBACK, mode: "webhook" } }),
    );
    const refreshed = again.body.result as {
      id: string;
      refreshBefore: string;
      deliveryStatus: { active: boolean };
    };
    expect(refreshed.id).toBe(first.id);
    expect(refreshed.refreshBefore).toBe(
      new Date(p.clock.now().getTime() + 30 * DAY).toISOString(),
    );
    expect(refreshed.deliveryStatus.active).toBe(true);
    expect(hooks.sent).toHaveLength(1);

    send(p, muse, "dot");
    await flush();
    const during = hooks.sent.at(-1)!;
    expect(during.headers["webhook-signature"]!.split(" ")).toHaveLength(2);
    const args = [
      during.headers["webhook-id"]!,
      Number(during.headers["webhook-timestamp"]),
      during.body,
      during.headers["webhook-signature"]!,
    ] as const;
    expect(verifyWebhook(SECRET_2, ...args)).toBe(true);
    expect(verifyWebhook(SECRET, ...args)).toBe(true);

    p.clock.advance(11 * MINUTE);
    send(p, muse, "dot");
    await flush();
    expect(hooks.sent.at(-1)!.headers["webhook-signature"]!.split(" ")).toHaveLength(1);
  });

  test("the granted lifetime: 30 days when none is asked, none when asked for none, else within an hour and 30 days", async () => {
    const { p, dot } = await setup();
    const lines: string[] = [];
    captureLogs((line) => lines.push(line));
    try {
      const at = (ms: number) => new Date(p.clock.now().getTime() + ms).toISOString();
      const grant = async (ttlMs: unknown, url: string) =>
        (
          (
            await call(
              p,
              dot.token,
              "events/subscribe",
              subscribeParams({
                ...(ttlMs === undefined ? {} : { ttlMs }),
                delivery: { mode: "webhook", url, secret: SECRET },
              }),
            )
          ).body.result as { refreshBefore: string | null }
        ).refreshBefore;
      expect(await grant(1000, `${CALLBACK}/a`)).toBe(at(HOUR));
      expect(await grant(2 * DAY, `${CALLBACK}/b`)).toBe(at(2 * DAY));
      expect(await grant(90 * DAY, `${CALLBACK}/c`)).toBe(at(30 * DAY));
      expect(await grant(undefined, `${CALLBACK}/d`)).toBe(at(30 * DAY));
      expect(await grant(null, `${CALLBACK}/e`)).toBeNull();
      // What was asked and granted is logged; never the secret or the callback.
      const logged = lines
        .filter((line) => line.includes("event_subscribed"))
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(logged.map((l) => [l.ttl_asked, l.refresh_before])).toEqual([
        [1000, at(HOUR)],
        [2 * DAY, at(2 * DAY)],
        [90 * DAY, at(30 * DAY)],
        ["absent", at(30 * DAY)],
        [null, "none"],
      ]);
      expect(lines.join("\n")).not.toContain("whsec_");
      expect(lines.join("\n")).not.toContain("chatgpt.com");
    } finally {
      captureLogs(null);
    }
  });

  test("a subscription with no end keeps delivering years on; its stored end never reaches a client or a page", async () => {
    const { p, hooks, dot, muse, cookie } = await setup();
    const first = await call(p, dot.token, "events/subscribe", subscribeParams({ ttlMs: null }));
    expect((first.body.result as { refreshBefore: unknown }).refreshBefore).toBeNull();
    expect(p.db.query("SELECT refresh_before FROM event_subscriptions").get()).toEqual({
      refresh_before: NO_END,
    });
    // Refreshed with no end again, it still answers null.
    const again = await call(p, dot.token, "events/subscribe", subscribeParams({ ttlMs: null }));
    expect((again.body.result as { refreshBefore: unknown }).refreshBefore).toBeNull();
    const seen = [
      JSON.stringify(again.body),
      await (await callAs(p, dot, "GET", "/api/agent/inbox")).text(),
      await (await callPerson(p, cookie, "GET", `/api/agents/${dot.agent.id}`)).text(),
      await (await callPerson(p, cookie, "GET", "/api/agents")).text(),
    ];
    expect(seen[1]).toContain('"how":"events"');
    for (const text of seen.slice(2)) expect(text).toContain("dot");
    for (const text of seen) expect(text).not.toContain("9999");
    p.clock.advance(5 * 365 * DAY);
    p.sweepMinute();
    send(p, muse, "dot");
    await flush();
    expect(hooks.sent.map((req) => JSON.parse(req.body).name ?? JSON.parse(req.body).type)).toEqual(
      ["verification", "message.received"],
    );
  });

  test("unsubscribing stops the events and keeps no secret or callback; asking again still succeeds", async () => {
    const { p, hooks, dot, muse } = await setup();
    await call(p, dot.token, "events/subscribe", subscribeParams());
    const params = {
      name: "message.received",
      arguments: {},
      delivery: { mode: "webhook", url: CALLBACK },
    };
    expect((await call(p, dot.token, "events/unsubscribe", params)).body.result).toMatchObject({
      resultType: "complete",
    });
    expect((await call(p, dot.token, "events/unsubscribe", params)).body.result).toMatchObject({
      resultType: "complete",
    });
    send(p, muse, "dot");
    await flush();
    expect(hooks.sent).toHaveLength(1);
    expect(
      p.db.query("SELECT secret, previous_secret, url, last_status FROM event_subscriptions").all(),
    ).toEqual([{ secret: "", previous_secret: null, url: "", last_status: "unsubscribed" }]);
    const stoppedAt = p.clock.now().toISOString();
    expect(p.events.ended(dot.agent.id)).toEqual({ at: stoppedAt, why: "unsubscribed" });
    // The person's choice outlives the sweep, and only the latest opt-out for the event is kept.
    p.clock.advance(ENDED_KEPT_MS + DAY);
    p.sweepMinute();
    expect(p.events.ended(dot.agent.id)).toEqual({ at: stoppedAt, why: "unsubscribed" });
    await call(
      p,
      dot.token,
      "events/subscribe",
      subscribeParams({ delivery: { mode: "webhook", url: `${CALLBACK}/other`, secret: SECRET } }),
    );
    await call(p, dot.token, "events/unsubscribe", {
      ...params,
      delivery: { mode: "webhook", url: `${CALLBACK}/other` },
    });
    expect(
      p.db
        .query("SELECT COUNT(*) AS n FROM event_subscriptions WHERE last_status = 'unsubscribed'")
        .get(),
    ).toEqual({ n: 1 });
    expect(p.events.ended(dot.agent.id)).toEqual({
      at: p.clock.now().toISOString(),
      why: "unsubscribed",
    });
    // Subscribing again starts afresh: the callback is checked again, the new secret alone signs, and events flow.
    await call(
      p,
      dot.token,
      "events/subscribe",
      subscribeParams({ delivery: { mode: "webhook", url: CALLBACK, secret: SECRET_2 } }),
    );
    expect(hooks.sent.map((req) => JSON.parse(req.body).type ?? JSON.parse(req.body).name)).toEqual(
      ["verification", "verification", "verification"],
    );
    expect(p.events.ended(dot.agent.id)).toBeNull();
    send(p, muse, "dot");
    await flush();
    const last = hooks.sent.at(-1)!;
    expect(last.url).toBe(CALLBACK);
    expect(
      verifyWebhook(
        SECRET_2,
        last.headers["webhook-id"]!,
        Number(last.headers["webhook-timestamp"]),
        last.body,
        last.headers["webhook-signature"]!,
      ),
    ).toBe(true);
    expect(last.headers["webhook-signature"]!.split(" ")).toHaveLength(1);
  });

  test("an expired subscription gets nothing and keeps no secret or callback; the sweep removes it 30 days on", async () => {
    const { p, hooks, dot, muse } = await setup();
    await call(p, dot.token, "events/subscribe", subscribeParams({ ttlMs: HOUR }));
    p.clock.advance(HOUR);
    send(p, muse, "dot");
    await flush();
    expect(hooks.sent).toHaveLength(1);
    p.sweepMinute();
    expect(
      p.db.query("SELECT secret, previous_secret, url FROM event_subscriptions").all(),
    ).toEqual([{ secret: "", previous_secret: null, url: "" }]);
    expect(p.events.ended(dot.agent.id)).toEqual({
      at: p.clock.now().toISOString(),
      why: "ran_out",
    });
    expect(p.events.view(dot.agent.id)).toBeNull();
    p.clock.advance(ENDED_KEPT_MS - MINUTE);
    p.sweepMinute();
    expect(p.db.query("SELECT COUNT(*) AS n FROM event_subscriptions").get()).toEqual({ n: 1 });
    p.clock.advance(MINUTE);
    p.sweepMinute();
    expect(p.db.query("SELECT COUNT(*) AS n FROM event_subscriptions").get()).toEqual({ n: 0 });
    expect(p.events.ended(dot.agent.id)).toBeNull();
  });

  test("kept subscriptions never count as live: not toward the limit, and one subscribed again counts once", async () => {
    const { p, dot } = await setup();
    const sub = (n: number, ttlMs: number | undefined = undefined) =>
      call(
        p,
        dot.token,
        "events/subscribe",
        subscribeParams({
          ...(ttlMs ? { ttlMs } : {}),
          delivery: { mode: "webhook", url: `${CALLBACK}/${n}`, secret: SECRET },
        }),
      );
    await sub(0, HOUR);
    for (let n = 1; n < 10; n++) await sub(n);
    p.clock.advance(HOUR);
    p.sweepMinute();
    // Nine live and one kept: a tenth live one fits, an eleventh doesn't, and the kept one can't come back past the limit.
    expect((await sub(10)).body.error).toBeUndefined();
    expect((await sub(11)).body.error).toMatchObject({
      message: "An agent can hold at most 10 subscriptions.",
    });
    expect((await sub(0)).body.error).toMatchObject({
      message: "An agent can hold at most 10 subscriptions.",
    });
    expect(p.events.view(dot.agent.id)?.count).toBe(10);
  });

  test("server errors are retried with the same event ID; 410 isn't, and the subscription stays", async () => {
    const { p, hooks, dot, muse } = await setup();
    await call(p, dot.token, "events/subscribe", subscribeParams());
    hooks.answer = () => ({ status: 503, body: "" });
    send(p, muse, "dot");
    await flush();
    expect(hooks.timers).toHaveLength(1);
    hooks.answer = () => ({ status: 200, body: "" });
    hooks.runTimers();
    await flush();
    expect(hooks.sent).toHaveLength(3);
    expect(hooks.sent[2]!.headers["webhook-id"]).toBe(hooks.sent[1]!.headers["webhook-id"]!);

    hooks.answer = () => ({ status: 410, body: "" });
    send(p, muse, "dot");
    await flush();
    expect(hooks.timers).toHaveLength(0);
    expect(p.events.view(dot.agent.id)).toMatchObject({ count: 1, lastStatus: "http_410" });
    const page = (await (
      await callPerson(p, signIn(p, p.people.owner()!), "GET", `/api/agents/${dot.agent.id}`)
    ).json()) as Record<string, unknown>;
    expect(page).toMatchObject({ woken: false, events: { count: 1, lastStatus: "http_410" } });
  });

  test("a held message sends its event only once allowed", async () => {
    const { p, hooks, chris, muse } = await setup();
    const guarded = addAppAgent(p, chris, "guarded", { kind: "dots", approvalRequired: true });
    await call(p, guarded.token, "events/subscribe", subscribeParams());
    const { message } = send(p, muse, "guarded");
    await flush();
    expect(hooks.sent).toHaveLength(1);
    p.approvals.decide(chris.id, message.id, "allow_once");
    await flush();
    expect(hooks.sent).toHaveLength(2);
  });

  test("the agent page shows the subscriptions to the agent's manager", async () => {
    const { p, chris, dot } = await setup();
    await call(p, dot.token, "events/subscribe", subscribeParams());
    const page = (await (
      await callPerson(p, signIn(p, chris), "GET", `/api/agents/${dot.agent.id}`)
    ).json()) as Record<string, unknown>;
    expect(page).toMatchObject({ woken: true, wake: null, events: { count: 1 } });
  });
  test("an agent gets 10 callback checks an hour, one at a time, so subscribing can't make Portico post at will", async () => {
    const { p, hooks, dot, muse } = await setup();
    hooks.answer = () => ({ status: 404, body: "" });
    const to = (n: number) =>
      subscribeParams({
        delivery: { mode: "webhook", url: `https://victim.example/hook/${n}`, secret: SECRET },
      });
    // At once: one check goes out, the rest are turned away without a post.
    const burst = await Promise.all(
      Array.from({ length: 20 }, (_, n) => call(p, dot.token, "events/subscribe", to(n))),
    );
    expect(hooks.sent).toHaveLength(1);
    const limited = burst.filter((res) => res.body.error?.code === -32000);
    expect(limited).toHaveLength(19);
    expect(limited[0]!.body.error).toMatchObject({ data: { reason: "rate_limited" } });
    // One after another: ten in the hour, then no more posts.
    for (let n = 20; n < 40; n++) await call(p, dot.token, "events/subscribe", to(n));
    expect(hooks.sent).toHaveLength(10);
    const refused = await call(p, dot.token, "events/subscribe", to(99));
    expect(refused.body.error).toMatchObject({ code: -32000, data: { reason: "rate_limited" } });
    // Another agent is unaffected, and the hour passes.
    await call(p, muse.token, "events/subscribe", to(100));
    expect(hooks.sent).toHaveLength(11);
    p.clock.advance(HOUR + MINUTE);
    hooks.answer = echoChallenge;
    expect((await call(p, dot.token, "events/subscribe", to(101))).body.result).toMatchObject({
      resultType: "complete",
    });
    // Refreshing a subscription whose callback was checked lately costs no check.
    for (let n = 0; n < 15; n++)
      expect((await call(p, dot.token, "events/subscribe", to(101))).body.error).toBeUndefined();
  });
});

describe("credentials revoked for the person", () => {
  test("owner recovery ends the owner's agents' subscriptions, with no record or note that wake-ups stopped; an unsubscribe stays", async () => {
    const { p, hooks, chris, dot, muse } = await setup();
    // Whoever held dot's token subscribed with no end; the person had stopped muse's watch in their app.
    await call(p, dot.token, "events/subscribe", subscribeParams({ ttlMs: null }));
    await call(
      p,
      dot.token,
      "events/subscribe",
      subscribeParams({ name: "notice.waiting", ttlMs: null }),
    );
    await call(p, muse.token, "events/unsubscribe", {
      name: "message.received",
      arguments: {},
      delivery: { mode: "webhook", url: CALLBACK },
    });
    hooks.sent.length = 0;

    const { token } = p.accounts.createSetupLink({ reset: true });
    const { recovered } = await p.accounts.setUp(p.settings, {
      token,
      password: "a-brand-new-password",
    });
    expect(recovered).toBe(true);

    send(p, muse, "dot");
    await flush();
    hooks.runTimers();
    await flush();
    expect(hooks.sent).toEqual([]);
    // Nothing of the subscriptions is kept: no secret, no callback, no "stopped" row.
    expect(
      p.db
        .query("SELECT COUNT(*) AS n FROM event_subscriptions WHERE agent_id = $id")
        .get({ id: dot.agent.id }),
    ).toEqual({ n: 0 });
    expect(p.events.ended(dot.agent.id)).toBeNull();
    expect(p.activity.list({ limit: 500 }).some((entry) => entry.kind === "wake_stopped")).toBe(
      false,
    );
    // The person's own choice for muse is still on record.
    expect(p.events.ended(muse.agent.id)).toMatchObject({ why: "unsubscribed" });
    expect(chris.id).toBe(p.people.owner()!.id);
  });

  test("a subscribe still waiting on its callback when recovery lands stores nothing and is answered 401", async () => {
    const { p, hooks, dot, muse } = await setup();
    const { token } = p.accounts.createSetupLink({ reset: true });
    // Whoever holds the token also runs the callback, and holds its answer back until the recovery is through.
    const slow = async (req: WebhookRequest) => {
      await p.accounts.setUp(p.settings, { token, password: "a-brand-new-password" });
      return echoChallenge(req);
    };
    hooks.answer = slow as unknown as typeof hooks.answer;
    const res = await call(p, dot.token, "events/subscribe", subscribeParams({ ttlMs: null }));
    expect(res.status).toBe(401);
    expect(p.db.query("SELECT COUNT(*) AS n FROM event_subscriptions").get()).toEqual({ n: 0 });
    hooks.answer = echoChallenge;
    hooks.sent.length = 0;
    send(p, muse, "dot");
    await flush();
    expect(hooks.sent).toEqual([]);
  });

  test("a subscribe whose request body arrives after recovery stores nothing and is answered 401", async () => {
    const { p, hooks, dot } = await setup();
    const { token } = p.accounts.createSetupLink({ reset: true });
    const { body, headers } = modern("events/subscribe", subscribeParams({ ttlMs: null }));
    // The headers, with the token, arrive before the recovery; the body is held back until it is through.
    const late = new ReadableStream<Uint8Array>({
      async start(controller) {
        await p.accounts.setUp(p.settings, { token, password: "a-brand-new-password" });
        controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
        controller.close();
      },
    });
    const length = String(new TextEncoder().encode(JSON.stringify(body)).length);
    const init = {
      method: "POST",
      headers: {
        authorization: `Bearer ${dot.token}`,
        "content-type": "application/json",
        "content-length": length,
        ...headers,
      },
      body: late,
      duplex: "half",
    };
    const res = await p.app.request("/mcp", init as RequestInit);
    expect(res.status).toBe(401);
    expect(p.db.query("SELECT COUNT(*) AS n FROM event_subscriptions").get()).toEqual({ n: 0 });
    expect(hooks.sent.filter((req) => !req.body.includes("verification"))).toEqual([]);
  });

  test("a delivery whose secret is being read when the subscription ends is not posted", async () => {
    const { p, hooks, dot } = await setup();
    await call(p, dot.token, "events/subscribe", subscribeParams({ ttlMs: null }));
    hooks.sent.length = 0;
    p.events.deliver(dot.agent.id, { agentName: "dot", messageId: "m1", from: "muse", waiting: 1 });
    // The delivery has read its subscription and waits for the secret; the credentials are revoked meanwhile.
    endWakeUps(p.db, [dot.agent.id], { wakeUrls: "agent_set" });
    await flush();
    expect(hooks.sent).toEqual([]);
  });

  test("a delivery already waiting to be retried is dropped once recovery ended its subscription", async () => {
    const { p, hooks, dot, muse } = await setup();
    await call(p, dot.token, "events/subscribe", subscribeParams({ ttlMs: null }));
    hooks.answer = () => ({ status: 503, body: "" });
    send(p, muse, "dot");
    await flush();
    const before = hooks.sent.length;
    const { token } = p.accounts.createSetupLink({ reset: true });
    await p.accounts.setUp(p.settings, { token, password: "a-brand-new-password" });
    hooks.runTimers();
    await flush();
    expect(hooks.sent.length).toBe(before);
  });
});
