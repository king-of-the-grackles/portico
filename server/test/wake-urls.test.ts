import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_WAKES_PER_HOUR,
  REWAKE_MS,
  WAKE_NOT_CONFIRMED,
  WAKE_SECRET_NEXT,
} from "../src/core/wake-urls";
import { verifyWake, WAKE_SECRET_PREFIX, WAKE_SIGNATURE_HEADER } from "../src/core/webhooks";
import { captureLogs } from "../src/log";
import {
  addAppAgent,
  addComputer,
  addMember,
  addOwner,
  addSession,
  callAs,
  callPerson,
  fakeWebhooks,
  flush,
  makePortico,
  MINUTE,
  signIn,
  together,
} from "./helpers";

const HOOK = "https://api.x.ai/routines/r_123/fire";

async function setup() {
  const hooks = fakeWebhooks();
  const p = makePortico({ webhooks: hooks });
  const chris = await addOwner(p);
  const grok = addAppAgent(p, chris, "grok", { kind: "grok-bot" });
  const muse = addAppAgent(p, chris, "muse");
  return { p, hooks, chris, grok, muse, cookie: signIn(p, chris) };
}

const send = (
  p: ReturnType<typeof makePortico>,
  from: { agent: { id: string } },
  to: string,
  subject = "Ping",
) => p.messages.send(p.agents.require(from.agent.id), { to, subject, text: "Secret details" });

describe("wake URLs", () => {
  test("only the agent's manager sets one; the key never comes back", async () => {
    const { p, grok, cookie } = await setup();
    const maya = await addMember(p);
    // An agent in none of the person's workspaces answers as one that isn't there; in a shared one, as not the person's.
    expect(
      (
        await callPerson(p, signIn(p, maya), "PUT", `/api/agents/${grok.agent.id}/wake`, {
          url: HOOK,
          key: "k_1",
        })
      ).status,
    ).toBe(404);
    together(p, grok.agent, addAppAgent(p, maya, "maya-dot").agent);
    const other = await callPerson(p, signIn(p, maya), "PUT", `/api/agents/${grok.agent.id}/wake`, {
      url: HOOK,
      key: "k_1",
    });
    expect(other.status).toBe(403);

    const res = await callPerson(p, cookie, "PUT", `/api/agents/${grok.agent.id}/wake`, {
      url: HOOK,
      key: "k_1",
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain("k_1");
    expect(JSON.parse(body)).toMatchObject({
      wake: { host: "api.x.ai", lastAt: null, lastStatus: null },
    });

    const page = (await (
      await callPerson(p, cookie, "GET", `/api/agents/${grok.agent.id}`)
    ).json()) as Record<string, unknown>;
    expect(page).toMatchObject({ woken: true, wake: { host: "api.x.ai" }, events: null });
    expect(JSON.stringify(page)).not.toContain("k_1");
    const asMaya = (await (
      await callPerson(p, signIn(p, maya), "GET", `/api/agents/${grok.agent.id}`)
    ).json()) as Record<string, unknown>;
    expect(asMaya).toMatchObject({ woken: true, wake: null });
  });

  test("an app agent registers and removes its own wake URL; Activity says the agent did", async () => {
    const { p, hooks, grok, muse, cookie } = await setup();
    const res = await callAs(p, grok, "PUT", "/api/agent/wake", { url: HOOK, key: "k_1" });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain("k_1");
    // Portico sends one test wake at once: no message behind it, and the answer says how the test went.
    expect(JSON.parse(body)).toEqual({
      wake: {
        host: "api.x.ai",
        test: "ok",
        on: true,
        how: "wake_url",
        tested: true,
        schedule_minutes: null,
      },
    });
    expect(hooks.sent).toHaveLength(1);
    expect(JSON.parse(hooks.sent[0]!.body)).toEqual({
      portico: { event: "wake.test", agent: "grok", waiting: 0 },
    });
    const page = (await (
      await callPerson(p, cookie, "GET", `/api/agents/${grok.agent.id}`)
    ).json()) as Record<string, unknown>;
    expect(page).toMatchObject({ woken: true, wake: { host: "api.x.ai" } });

    send(p, muse, "grok");
    await flush();
    expect(hooks.sent).toHaveLength(2);
    expect(hooks.sent[1]!.headers.authorization).toBe("Bearer k_1");
    expect(JSON.parse(hooks.sent[1]!.body).portico.event).toBe("message.received");

    expect((await callAs(p, grok, "DELETE", "/api/agent/wake")).status).toBe(204);
    expect(p.wakeUrls.has(grok.agent.id)).toBe(false);
    const changes = p.activity
      .list({ limit: 10 })
      .filter((e) => e.kind === "wake_set" || e.kind === "wake_removed");
    expect(changes.map((e) => [e.kind, e.personId, e.detail.by_agent])).toEqual([
      ["wake_removed", null, true],
      ["wake_set", null, true],
    ]);

    // The same checks as a person's: public https only, and no wake URL for sessions.
    expect(
      (await callAs(p, grok, "PUT", "/api/agent/wake", { url: "http://api.x.ai/fire", key: "k" }))
        .status,
    ).toBe(400);
    expect(
      (await callAs(p, grok, "PUT", "/api/agent/wake", { url: HOOK, key: "two words" })).status,
    ).toBe(400);
    expect((await p.app.request("/api/agent/wake", { method: "PUT" })).status).toBe(401);
  });

  test("a connector registers and removes its own wake URL with the set_wake_url tool", async () => {
    const { p, hooks, grok, muse } = await setup();
    const tool = async (args: Record<string, unknown>) => {
      const res = await p.app.request("/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${grok.token}`, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "set_wake_url", arguments: args },
        }),
      });
      const text = await res.text();
      return {
        text,
        body: JSON.parse(text) as {
          result?: { isError?: boolean; content: { text: string }[] };
          error?: unknown;
        },
      };
    };

    const set = await tool({ url: HOOK, key: "k_1" });
    expect(set.body.result?.isError).not.toBe(true);
    expect(JSON.parse(set.body.result!.content[0]!.text)).toEqual({
      wake: {
        host: "api.x.ai",
        test: "ok",
        on: true,
        how: "wake_url",
        tested: true,
        schedule_minutes: null,
      },
    });
    expect(set.text).not.toContain("k_1");

    send(p, muse, "grok");
    await flush();
    expect(hooks.sent).toHaveLength(2);
    expect(hooks.sent[1]!.headers.authorization).toBe("Bearer k_1");

    // The same checks as a person's: public https only, and a key of one word.
    for (const args of [
      { url: "http://api.x.ai/fire", key: "k" },
      { url: HOOK, key: "two words" },
    ]) {
      const bad = await tool(args);
      expect(bad.body.result?.isError === true || bad.body.error !== undefined).toBe(true);
    }
    expect(p.wakeUrls.view(grok.agent.id)).toMatchObject({ host: "api.x.ai" });

    const removed = await tool({ url: "" });
    expect(JSON.parse(removed.body.result!.content[0]!.text)).toEqual({
      wake: null,
      removed: true,
    });
    expect(p.wakeUrls.has(grok.agent.id)).toBe(false);
    const changes = p.activity
      .list({ limit: 10 })
      .filter((e) => e.kind === "wake_set" || e.kind === "wake_removed");
    expect(changes.map((e) => [e.kind, e.personId, e.detail.by_agent])).toEqual([
      ["wake_removed", null, true],
      ["wake_set", null, true],
    ]);
  });

  test("refuses http, credentials in the URL, a key with spaces, and sessions", async () => {
    const { p, chris, grok, cookie } = await setup();
    for (const body of [
      { url: "http://api.x.ai/fire", key: "k" },
      { url: "https://u:p@api.x.ai/fire", key: "k" },
      { url: HOOK, key: "two words" },
      { url: HOOK, key: "" },
    ]) {
      expect(
        (await callPerson(p, cookie, "PUT", `/api/agents/${grok.agent.id}/wake`, body)).status,
      ).toBe(400);
    }
    const session = addSession(p, addComputer(p, chris).computer);
    expect(
      (
        await callPerson(p, cookie, "PUT", `/api/agents/${session.agent.id}/wake`, {
          url: HOOK,
          key: "k",
        })
      ).status,
    ).toBe(403);
  });

  test("a new message posts the key as a bearer token, with the sender and message ID but never the text", async () => {
    const { p, hooks, chris, grok, muse } = await setup();
    await p.wakeUrls.set(grok.agent, chris.id, { url: HOOK, key: "k_1" });
    const { message } = send(p, muse, "grok", "Book the review");
    await flush();
    expect(hooks.sent).toHaveLength(1);
    const req = hooks.sent[0]!;
    expect(req.url).toBe(HOOK);
    expect(req.headers.authorization).toBe("Bearer k_1");
    expect(JSON.parse(req.body)).toEqual({
      portico: {
        event: "message.received",
        agent: "grok",
        waiting: 1,
        latest: { message_id: message.id, from: "muse" },
      },
    });
    expect(req.body).not.toContain("Secret details");
    expect(req.body).not.toContain("Book the review");
    expect(p.wakeUrls.view(grok.agent.id)).toMatchObject({ lastStatus: "ok" });
  });

  test("one wake covers every message until the agent checks in, or until 10 minutes pass", async () => {
    const { p, hooks, chris, grok, muse } = await setup();
    await p.wakeUrls.set(grok.agent, chris.id, { url: HOOK, key: "k" });
    send(p, muse, "grok", "One");
    await flush();
    send(p, muse, "grok", "Two");
    await flush();
    expect(hooks.sent).toHaveLength(1);

    p.clock.advance(MINUTE);
    await callAs(p, { token: grok.token }, "GET", "/api/agent/inbox");
    p.clock.advance(MINUTE);
    send(p, muse, "grok", "Three");
    await flush();
    expect(hooks.sent).toHaveLength(2);

    p.clock.advance(REWAKE_MS);
    send(p, muse, "grok", "Four");
    await flush();
    expect(hooks.sent).toHaveLength(3);
  });

  test("a restart within 10 minutes of a wake doesn't swallow the next message: Portico can't know the agent hasn't checked in", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "portico-wake-"));
    const before = fakeWebhooks();
    const first = makePortico({ dataDir, webhooks: before });
    const chris = await addOwner(first);
    const grok = addAppAgent(first, chris, "grok", { kind: "grok-bot" });
    const muse = addAppAgent(first, chris, "muse");
    await first.wakeUrls.set(grok.agent, chris.id, { url: HOOK, key: "k" });
    send(first, muse, "grok", "One");
    await flush();
    expect(before.sent).toHaveLength(1);
    expect(first.wakeUrls.view(grok.agent.id)).toMatchObject({ lastStatus: "ok" });
    first.close();
    first.db.close();

    // A deploy restarts Portico 4 minutes later: the woken run's check-in, if there was one, was only in memory.
    const after = fakeWebhooks();
    const p = makePortico({ dataDir, webhooks: after, later: 4 * MINUTE });
    send(p, muse, "grok", "Two");
    await flush();
    expect(after.sent).toHaveLength(1);
    expect(JSON.parse(after.sent[0]!.body).portico.waiting).toBe(2);

    // The wake this Portico sent covers what comes next, as before, until the agent checks in.
    send(p, muse, "grok", "Three");
    await flush();
    expect(after.sent).toHaveLength(1);
    p.clock.advance(MINUTE);
    await callAs(p, { token: grok.token }, "GET", "/api/agent/inbox");
    p.clock.advance(MINUTE);
    send(p, muse, "grok", "Four");
    await flush();
    expect(after.sent).toHaveLength(2);
    p.close();
    p.db.close();
  });

  test("a check-in while the wake is still on its way counts: the time sent is what's compared", async () => {
    const { p, hooks, chris, grok, muse } = await setup();
    await p.wakeUrls.set(grok.agent, chris.id, { url: HOOK, key: "k" });
    // The routine's run checks the inbox before the trigger's answer comes back.
    hooks.answer = () => {
      p.clock.advance(2000);
      p.agents.checkedIn(p.agents.require(grok.agent.id));
      p.clock.advance(3000);
      return { status: 200, body: "" };
    };
    send(p, muse, "grok", "One");
    await flush();
    hooks.answer = () => ({ status: 200, body: "" });
    p.clock.advance(3 * MINUTE);
    send(p, muse, "grok", "Two");
    await flush();
    expect(hooks.sent).toHaveLength(2);
  });

  test("a message that lands after the run's check, while the wake's answer is still on its way, gets its own wake", async () => {
    const { p, hooks, chris, grok, muse } = await setup();
    await p.wakeUrls.set(grok.agent, chris.id, { url: HOOK, key: "k" });
    const ok = () => ({ status: 200, body: "" });
    let second = "";
    // The trigger starts the run before it answers: the run picks up "One", and "Two" arrives 10 seconds after the
    // wake, before the answer.
    hooks.answer = () => {
      hooks.answer = ok;
      p.clock.advance(5000);
      expect(p.messages.inbox(p.agents.require(grok.agent.id)).messages).toHaveLength(1);
      p.clock.advance(5000);
      second = send(p, muse, "grok", "Two").message.id;
      p.clock.advance(1000);
      return ok();
    };
    send(p, muse, "grok", "One");
    await flush();
    expect(hooks.sent).toHaveLength(2);
    expect(JSON.parse(hooks.sent[1]!.body)).toEqual({
      portico: {
        event: "message.received",
        agent: "grok",
        waiting: 1,
        latest: { message_id: second, from: "muse" },
      },
    });
    // Nothing is left over: the second wake's run picks "Two" up, and no third wake follows.
    expect(p.messages.inbox(p.agents.require(grok.agent.id)).messages).toHaveLength(1);
    await flush();
    expect(hooks.sent).toHaveLength(2);
  });

  test("a message that lands while a wake is on its way and is picked up by that run's check gets no second wake", async () => {
    const { p, hooks, chris, grok, muse } = await setup();
    await p.wakeUrls.set(grok.agent, chris.id, { url: HOOK, key: "k" });
    const ok = () => ({ status: 200, body: "" });
    // "Two" arrives before the run has checked: the wake on its way covers it, whether the check comes before the
    // answer (here) or after it (the next case).
    hooks.answer = () => {
      hooks.answer = ok;
      p.clock.advance(2000);
      send(p, muse, "grok", "Two");
      p.clock.advance(2000);
      expect(p.messages.inbox(p.agents.require(grok.agent.id)).messages).toHaveLength(2);
      return ok();
    };
    send(p, muse, "grok", "One");
    await flush();
    expect(hooks.sent).toHaveLength(1);

    p.clock.advance(REWAKE_MS);
    hooks.answer = () => {
      hooks.answer = ok;
      p.clock.advance(2000);
      send(p, muse, "grok", "Four");
      return ok();
    };
    send(p, muse, "grok", "Three");
    await flush();
    expect(hooks.sent).toHaveLength(2);
    expect(p.messages.inbox(p.agents.require(grok.agent.id)).messages).toHaveLength(2);
  });

  test("a message that lands while a wake that fails is on its way is woken for when that wake ends", async () => {
    const { p, hooks, chris, grok, muse } = await setup();
    await p.wakeUrls.set(grok.agent, chris.id, { url: HOOK, key: "k" });
    // Nothing was picked up, and the wake that was on its way woke nobody: "Two" tries again, for both.
    hooks.answer = () => {
      hooks.answer = () => ({ status: 200, body: "" });
      send(p, muse, "grok", "Two");
      return { status: 401, body: "" };
    };
    send(p, muse, "grok", "One");
    await flush();
    expect(hooks.sent).toHaveLength(2);
    expect(JSON.parse(hooks.sent[1]!.body).portico.waiting).toBe(2);
    expect(p.wakeUrls.view(grok.agent.id)).toMatchObject({ lastStatus: "ok" });
  });

  test("a new wake URL starts over, even while the old one's retries wait", async () => {
    const { p, hooks, chris, grok, muse } = await setup();
    await p.wakeUrls.set(grok.agent, chris.id, { url: HOOK, key: "old" });
    hooks.answer = () => ({ status: 503, body: "" });
    send(p, muse, "grok", "One");
    await flush();
    expect(hooks.timers).toHaveLength(1);

    hooks.answer = () => ({ status: 200, body: "" });
    await p.wakeUrls.set(grok.agent, chris.id, {
      url: "https://hooks.example.com/new",
      key: "new",
    });
    send(p, muse, "grok", "Two");
    await flush();
    expect(hooks.sent.map((r) => r.headers.authorization)).toEqual(["Bearer old", "Bearer new"]);
    // The old chain's retry finds a new wake URL and stops.
    hooks.runTimers();
    await flush();
    expect(hooks.sent).toHaveLength(2);
  });

  test("a failed wake is recorded, retried when worth it, and the next message tries again", async () => {
    const { p, hooks, chris, grok, muse } = await setup();
    await p.wakeUrls.set(grok.agent, chris.id, { url: HOOK, key: "k" });
    hooks.answer = () => ({ status: 503, body: "" });
    send(p, muse, "grok");
    await flush();
    expect(p.wakeUrls.view(grok.agent.id)).toMatchObject({ lastStatus: "http_503" });
    expect(hooks.timers).toHaveLength(1);
    hooks.answer = () => ({ status: 200, body: "" });
    hooks.runTimers();
    await flush();
    expect(hooks.sent).toHaveLength(2);
    expect(p.wakeUrls.view(grok.agent.id)).toMatchObject({ lastStatus: "ok" });

    // A wrong key isn't retried, and doesn't stop a later message from trying.
    hooks.answer = () => ({ status: 401, body: "" });
    p.clock.advance(REWAKE_MS);
    send(p, muse, "grok");
    await flush();
    expect(hooks.timers).toHaveLength(0);
    expect(p.wakeUrls.view(grok.agent.id)).toMatchObject({ lastStatus: "http_401" });
    send(p, muse, "grok");
    await flush();
    expect(hooks.sent).toHaveLength(4);
    // A wake URL that fails doesn't count as waking the agent.
    const page = (await (
      await callPerson(p, signIn(p, chris), "GET", `/api/agents/${grok.agent.id}`)
    ).json()) as Record<string, unknown>;
    expect(page).toMatchObject({ woken: false, wake: { lastStatus: "http_401" } });
  });

  test("held messages wake the agent only once allowed; no wake URL, no post", async () => {
    const { p, hooks, chris, muse } = await setup();
    const guarded = addAppAgent(p, chris, "guarded", { kind: "grok-bot", approvalRequired: true });
    send(p, guarded, "muse");
    await flush();
    expect(hooks.sent).toHaveLength(0);

    await p.wakeUrls.set(guarded.agent, chris.id, { url: HOOK, key: "k" });
    const { message } = send(p, muse, "guarded");
    await flush();
    expect(hooks.sent).toHaveLength(0);
    p.approvals.decide(chris.id, message.id, "allow_once");
    await flush();
    expect(hooks.sent).toHaveLength(1);
  });

  test("at most 30 wakes an hour", async () => {
    const { p, hooks, chris, grok, muse } = await setup();
    await p.wakeUrls.set(grok.agent, chris.id, { url: HOOK, key: "k" });
    // About a minute apart, under the loop guard's 12 messages in 10 minutes, and all within the hour.
    for (let i = 0; i < MAX_WAKES_PER_HOUR + 5; i++) {
      p.clock.advance(30_000);
      p.agents.checkedIn(p.agents.require(grok.agent.id));
      p.clock.advance(31_000);
      send(p, muse, "grok", `N${i}`);
      await flush();
    }
    expect(hooks.sent).toHaveLength(MAX_WAKES_PER_HOUR);
  });

  /** One message a minute, each after a check-in, until `over` messages came over the hourly cap. */
  async function pastTheCap(p: Awaited<ReturnType<typeof setup>>, over: number) {
    for (let i = 0; i < MAX_WAKES_PER_HOUR + over; i++) {
      p.p.clock.advance(30_000);
      p.p.agents.checkedIn(p.p.agents.require(p.grok.agent.id));
      p.p.clock.advance(31_000);
      send(p.p, p.muse, "grok", `N${i}`);
      await flush();
    }
  }

  test("a wake over the cap isn't dropped: it is logged once and sent when the hour allows it", async () => {
    const s = await setup();
    const { p, hooks, chris, grok } = s;
    await p.wakeUrls.set(grok.agent, chris.id, { url: HOOK, key: "k" });
    const logs: string[] = [];
    captureLogs((line) => logs.push(line));
    try {
      await pastTheCap(s, 3);
    } finally {
      captureLogs(null);
    }
    expect(hooks.sent).toHaveLength(MAX_WAKES_PER_HOUR);
    // The first wake went out a minute in, the first capped message came 30 minutes after it.
    const retryIn = 60 * MINUTE - MAX_WAKES_PER_HOUR * 61_000;
    const capped = logs
      .map((line) => JSON.parse(line))
      .filter((line) => line.msg === "wake_capped");
    expect(capped).toEqual([
      expect.objectContaining({ agent_id: grok.agent.id, retry_in_ms: retryIn }),
    ]);
    expect(hooks.timers.map((timer) => timer.ms)).toEqual([retryIn]);
    p.clock.advance(retryIn);
    hooks.runTimers();
    await flush();
    expect(hooks.sent).toHaveLength(MAX_WAKES_PER_HOUR + 1);
    expect(JSON.parse(hooks.sent.at(-1)!.body).portico.waiting).toBe(
      p.messages.unreadCount(grok.agent.id),
    );
  });

  test("a wake put off by the cap isn't sent when nothing waits by then, or after the wake URL changed", async () => {
    const read = await setup();
    await read.p.wakeUrls.set(read.grok.agent, read.chris.id, { url: HOOK, key: "k" });
    await pastTheCap(read, 1);
    await callAs(read.p, { token: read.grok.token }, "GET", "/api/agent/inbox");
    expect(read.p.messages.unreadCount(read.grok.agent.id)).toBe(0);
    read.p.clock.advance(60 * MINUTE);
    read.hooks.runTimers();
    await flush();
    expect(read.hooks.sent).toHaveLength(MAX_WAKES_PER_HOUR);

    const changed = await setup();
    await changed.p.wakeUrls.set(changed.grok.agent, changed.chris.id, { url: HOOK, key: "k" });
    await pastTheCap(changed, 1);
    expect(changed.hooks.timers).toHaveLength(1);
    changed.p.wakeUrls.clear(changed.grok.agent, changed.chris.id);
    await changed.p.wakeUrls.set(changed.grok.agent, changed.chris.id, { url: HOOK, key: "k2" });
    changed.p.clock.advance(60 * MINUTE);
    changed.hooks.runTimers();
    await flush();
    expect(changed.hooks.sent).toHaveLength(MAX_WAKES_PER_HOUR);
  });

  test("a capped wake replayed late, while a newer wake is on its way, never takes the place of what came after it", async () => {
    // The cap's timer runs late. By then the hour allows a wake again: "One" starts one, the run checks the inbox, and
    // something newer comes while the answer is still on its way. The capped message comes back behind it and must
    // not be what that wake's end is judged by: the newer arrival, which the run missed, gets its own wake.
    for (const newer of ["message", "notice"] as const) {
      const s = await setup();
      const { p, hooks, chris, grok, muse } = s;
      await p.wakeUrls.set(grok.agent, chris.id, { url: HOOK, key: "k" });
      await pastTheCap(s, 1);
      expect(hooks.timers).toHaveLength(1);
      p.clock.advance(60 * MINUTE);
      const ok = () => ({ status: 200, body: "" });
      let expected = {};
      const { promise: answered, resolve } = Promise.withResolvers<void>();
      hooks.answer = async () => {
        hooks.answer = ok;
        p.clock.advance(5000);
        p.messages.inbox(p.agents.require(grok.agent.id));
        p.clock.advance(5000);
        const two = send(p, muse, "grok", "Two").message.id;
        await flush(); // its wake is kicked as the write commits, and waits behind the one on its way
        expected = { event: "message.received", latest: { message_id: two, from: "muse" } };
        if (newer === "notice") {
          p.wakeUrls.kick(grok.agent.id, {
            agentName: "grok",
            waiting: p.messages.unreadCount(grok.agent.id),
            noticeId: "n_1",
            kind: "input_answered",
            lastCheckIn: p.presence.lastCheckIn(grok.agent.id),
          });
          expected = { event: "notice.waiting", notice: { id: "n_1", kind: "input_answered" } };
        }
        hooks.runTimers(); // the cap's timer, late
        p.clock.advance(1000);
        resolve();
        return ok();
      };
      send(p, muse, "grok", "One");
      await answered;
      await flush();
      expect(hooks.sent).toHaveLength(MAX_WAKES_PER_HOUR + 2);
      expect(JSON.parse(hooks.sent.at(-1)!.body).portico).toMatchObject(expected);
      await flush();
      expect(hooks.sent).toHaveLength(MAX_WAKES_PER_HOUR + 2);
    }
  });

  test("removing the wake URL or the agent stops the wakes, and Activity says so without the key", async () => {
    const { p, hooks, chris, grok, muse, cookie } = await setup();
    await callPerson(p, cookie, "PUT", `/api/agents/${grok.agent.id}/wake`, {
      url: HOOK,
      key: "k_secret",
    });
    expect(
      (await callPerson(p, cookie, "DELETE", `/api/agents/${grok.agent.id}/wake`)).status,
    ).toBe(204);
    send(p, muse, "grok");
    await flush();
    expect(hooks.sent).toHaveLength(0);
    const kinds = p.activity
      .list({ agentIds: [grok.agent.id] })
      .filter((e) => e.kind.startsWith("wake_"))
      .map((e) => [e.kind, e.detail.host]);
    expect(kinds).toEqual([
      ["wake_removed", "api.x.ai"],
      ["wake_set", "api.x.ai"],
    ]);
    expect(JSON.stringify(p.activity.list())).not.toContain("k_secret");

    await p.wakeUrls.set(grok.agent, chris.id, { url: HOOK, key: "k" });
    p.agents.remove(chris.id, grok.agent.id);
    expect(p.db.query("SELECT COUNT(*) AS n FROM wake_urls").get()).toEqual({ n: 0 });
  });
});

async function mcpTool(
  p: ReturnType<typeof makePortico>,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
) {
  const res = await p.app.request("/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const text = await res.text();
  const body = JSON.parse(text) as { result?: { isError?: boolean; content: { text: string }[] } };
  if (!body.result || body.result.isError) throw new Error(`${name} failed: ${text}`);
  return { text, json: () => JSON.parse(body.result!.content[0]!.text) as Record<string, unknown> };
}

type Issued = {
  wake: {
    signing_secret: string;
    signature_header: string;
    next: string;
    host: string;
    problem: string;
  };
  wake_note: string;
};
type Tested = { wake: { test: string; on: boolean; tested: boolean }; wake_note?: string };
const SECRET_SHAPE = /^pwake_[A-Za-z0-9_-]{43}$/;
const stored = (p: ReturnType<typeof makePortico>) =>
  p.db.query("SELECT key, last_status FROM wake_urls").get() as {
    key: string;
    last_status: string | null;
  };

describe("a wake URL with no key: Portico issues the secret and signs each wake", () => {
  test("the first call answers with the secret and sends no test wake; the same call again is the signed test, and shows no secret", async () => {
    const { p, hooks, grok, muse } = await setup();
    const res = await callAs(p, grok, "PUT", "/api/agent/wake", { url: HOOK });
    expect(res.headers.get("cache-control")).toBe("no-store");
    const issued = (await res.json()) as Issued;
    expect(issued.wake).toMatchObject({
      host: "api.x.ai",
      signature_header: WAKE_SIGNATURE_HEADER,
      next: WAKE_SECRET_NEXT,
      on: false,
      problem: WAKE_NOT_CONFIRMED,
    });
    const secret = issued.wake.signing_secret;
    expect(secret).toMatch(SECRET_SHAPE);
    expect(hooks.sent).toHaveLength(0);
    expect(issued.wake_note).toContain("with the same address only");
    expect(issued.wake_note).not.toMatch(/register|again/i);
    const sealed = stored(p).key;

    const again = await callAs(p, grok, "PUT", "/api/agent/wake", { url: HOOK });
    const text = await again.text();
    expect(text).not.toContain(WAKE_SECRET_PREFIX);
    expect(text).not.toContain("signing_secret");
    expect(JSON.parse(text)).toEqual({
      wake: {
        host: "api.x.ai",
        test: "ok",
        on: true,
        how: "wake_url",
        tested: true,
        schedule_minutes: null,
      },
    });
    expect(stored(p).key).toBe(sealed);
    send(p, muse, "grok");
    await flush();
    expect(hooks.sent.map((req) => JSON.parse(req.body).portico.event)).toEqual([
      "wake.test",
      "message.received",
    ]);
    for (const req of hooks.sent) {
      expect(Object.keys(req.headers)).toEqual([WAKE_SIGNATURE_HEADER]);
      const header = req.headers[WAKE_SIGNATURE_HEADER]!;
      expect(header).toStartWith(`t=${Math.floor(p.clock.now().getTime() / 1000)},v1=`);
      expect(verifyWake(secret, req.body, header)).toBe(true);
      expect(verifyWake(`${WAKE_SECRET_PREFIX}another-fixture-secret`, req.body, header)).toBe(
        false,
      );
    }
    // A credential that ends while the stored secret is read: no test wake, no new secret, nothing changed.
    for (const args of [{ url: HOOK }, { url: HOOK, new_secret: true }])
      await expect(p.wakeUrls.register(grok.agent, args, () => false)).rejects.toThrow(
        "sign-in ended",
      );
    await expect(p.wakeUrls.test(grok.agent, "grok", () => false)).rejects.toThrow("sign-in ended");
    expect(hooks.sent).toHaveLength(2);
    expect(stored(p)).toEqual({ key: sealed, last_status: "ok" });
  });

  test("a refused test leaves the secret as it is and the note calm; message wakes are sent, signed, while not confirmed", async () => {
    const { p, hooks, grok, muse } = await setup();
    const issued = (await mcpTool(p, grok.token, "set_wake_url", { url: HOOK })).json() as Issued;
    const secret = issued.wake.signing_secret;
    const sealed = stored(p).key;
    hooks.answer = () => ({ status: 401, body: "" });
    const tested = (await mcpTool(p, grok.token, "set_wake_url", { url: HOOK })).json() as Tested;
    expect(tested.wake).toMatchObject({ test: "http_401", on: false, problem: WAKE_NOT_CONFIRMED });
    expect(JSON.stringify(tested)).not.toContain(WAKE_SECRET_PREFIX);
    expect(tested.wake_note).toStartWith(
      "Wake-ups aren't on yet, and setup goes on.\nNext: set the secret Portico gave on the routine",
    );
    expect(tested.wake_note).not.toMatch(/register|refused|wrong/i);
    expect(stored(p)).toEqual({ key: sealed, last_status: WAKE_NOT_CONFIRMED });

    send(p, muse, "grok");
    await flush();
    const wake = hooks.sent.at(-1)!;
    expect(verifyWake(secret, wake.body, wake.headers[WAKE_SIGNATURE_HEADER]!)).toBe(true);
    expect(stored(p)).toEqual({ key: sealed, last_status: WAKE_NOT_CONFIRMED });
    expect(p.activity.list({ limit: 20 }).some((e) => e.kind === "wake_stopped")).toBe(false);
    hooks.answer = () => ({ status: 200, body: "" });
    const confirmed = (
      await mcpTool(p, grok.token, "set_wake_url", { url: HOOK })
    ).json() as Tested;
    expect(confirmed.wake).toMatchObject({ test: "ok", on: true, tested: true });
    expect(stored(p).key).toBe(sealed);
    hooks.answer = () => ({ status: 503, body: "" });
    const broken = (await mcpTool(p, grok.token, "set_wake_url", { url: HOOK })).json() as Tested;
    expect(broken.wake).toMatchObject({ test: "http_503", on: false, problem: "http_503" });
    expect(stored(p)).toEqual({ key: sealed, last_status: "http_503" });
  });

  test("a new secret only for another address, after the wake URL was removed, or with new_secret: the old one then signs nothing", async () => {
    const { p, hooks, grok, muse } = await setup();
    const at = { url: "https://hooks.example.com/two-at-once" };
    const both = await Promise.all([
      p.wakeUrls.register(grok.agent, at),
      p.wakeUrls.register(grok.agent, at),
    ]);
    expect(both.map((r) => [r.issued !== null, r.test])).toEqual([
      [true, false],
      [false, true],
    ]);
    const issue = async (args: Record<string, unknown>) =>
      ((await mcpTool(p, grok.token, "set_wake_url", args)).json() as Issued).wake.signing_secret;
    const first = await issue({ url: HOOK });
    const flagged = await issue({ url: HOOK, new_secret: true });
    const moved = await issue({ url: "https://hooks.example.com/other" });
    await mcpTool(p, grok.token, "set_wake_url", { url: "" });
    const afterRemoval = await issue({ url: "https://hooks.example.com/other" });
    const all = [first, flagged, moved, afterRemoval];
    expect(new Set(all).size).toBe(4);
    expect(hooks.sent).toHaveLength(0);
    send(p, muse, "grok");
    await flush();
    const wake = hooks.sent.at(-1)!;
    expect(
      all.map((secret) => verifyWake(secret, wake.body, wake.headers[WAKE_SIGNATURE_HEADER]!)),
    ).toEqual([false, false, false, true]);
  });

  test("the secret is in that one answer and nowhere afterwards: no tool answer, status, page, note, Activity entry, log line or stored row", async () => {
    const { p, hooks, grok, muse, cookie } = await setup();
    const logs: string[] = [];
    captureLogs((line) => logs.push(line));
    const later: Record<string, string> = {};
    let secret: string;
    try {
      secret = (
        (await (await callAs(p, grok, "PUT", "/api/agent/wake", { url: HOOK })).json()) as Issued
      ).wake.signing_secret;
      later["the same call again"] = await (
        await callAs(p, grok, "PUT", "/api/agent/wake", { url: HOOK })
      ).text();
      send(p, muse, "grok", "One");
      await flush();
      hooks.answer = () => ({ status: 401, body: "" });
      p.clock.advance(REWAKE_MS);
      send(p, muse, "grok", "Two");
      await flush();

      for (const path of ["/api/agent/wake", "/api/agent/inbox", "/api/agent/agents"])
        later[`GET ${path}`] = await (await callAs(p, grok, "GET", path)).text();
      for (const name of ["check_inbox", "list_agents", "portico_status", "whoami"])
        later[name] = (await mcpTool(p, grok.token, name)).text;
      for (const path of ["/api/agents", `/api/agents/${grok.agent.id}`, "/api/activity"])
        later[`person ${path}`] = await (await callPerson(p, cookie, "GET", path)).text();
      later.activity = JSON.stringify(p.activity.list({ limit: 100 }));
      later.stored = JSON.stringify(p.db.query("SELECT * FROM wake_urls").all());
      later["set with a key"] = await (
        await callAs(p, grok, "PUT", "/api/agent/wake", { url: HOOK, key: "k_fixture" })
      ).text();
      later["set_wake_url with a key"] = (
        await mcpTool(p, grok.token, "set_wake_url", { url: HOOK, key: "k_fixture" })
      ).text;
    } finally {
      captureLogs(null);
    }
    later.logs = logs.join("\n");
    expect(secret).toMatch(SECRET_SHAPE);
    expect(later.check_inbox).toContain("wake_note");
    expect(later["person /api/agents"]).toContain("http_401");
    expect(later.activity).toContain("wake_set");
    expect(later.logs).toContain("wake_sent");
    // Named one by one, so a failure says where the secret showed. Never the secret itself in the failure's text.
    for (const [where, text] of Object.entries(later)) {
      if (
        text.includes(secret) ||
        text.includes(WAKE_SECRET_PREFIX) ||
        text.includes("signing_secret")
      ) {
        throw new Error(`The wake secret, or a field for one, appears in: ${where}`);
      }
    }
  });

  test("a key from outside is a bearer key exactly as before, from an agent or a person; only a missing key issues a secret", async () => {
    const { p, hooks, grok, muse, cookie } = await setup();
    const own = await callAs(p, grok, "PUT", "/api/agent/wake", { url: HOOK, key: "k_fixture" });
    expect(await own.json()).toEqual({
      wake: {
        host: "api.x.ai",
        test: "ok",
        on: true,
        how: "wake_url",
        tested: true,
        schedule_minutes: null,
      },
    });
    expect(hooks.sent[0]!.headers).toEqual({ authorization: "Bearer k_fixture" });

    // A person's pasted key, whsec_ and all: a bearer token, never a signature.
    const pasted = "whsec_cGFzdGVkLWZpeHR1cmU";
    expect(
      (
        await callPerson(p, cookie, "PUT", `/api/agents/${grok.agent.id}/wake`, {
          url: HOOK,
          key: pasted,
        })
      ).status,
    ).toBe(200);
    send(p, muse, "grok");
    await flush();
    expect(hooks.sent.at(-1)!.headers).toEqual({ authorization: `Bearer ${pasted}` });

    const lookalike = `${WAKE_SECRET_PREFIX}lookalike-fixture`;
    for (const put of [
      () => callAs(p, grok, "PUT", "/api/agent/wake", { url: HOOK, key: lookalike }),
      () =>
        callPerson(p, cookie, "PUT", `/api/agents/${grok.agent.id}/wake`, {
          url: HOOK,
          key: lookalike,
        }),
    ]) {
      expect((await put()).status).toBe(200);
      p.clock.advance(REWAKE_MS);
      send(p, muse, "grok");
      await flush();
      expect(hooks.sent.at(-1)!.headers).toEqual({ authorization: `Bearer ${lookalike}` });
    }

    const before = hooks.sent.length;
    expect(
      (await callPerson(p, cookie, "PUT", `/api/agents/${grok.agent.id}/wake`, { url: HOOK }))
        .status,
    ).toBe(400);
    for (const key of [
      "",
      `signed ${lookalike}`,
      `signed\t${lookalike}`,
      `x signed ${lookalike}`,
    ]) {
      expect((await callAs(p, grok, "PUT", "/api/agent/wake", { url: HOOK, key })).status).toBe(
        400,
      );
      expect(
        (
          await callPerson(p, cookie, "PUT", `/api/agents/${grok.agent.id}/wake`, {
            url: HOOK,
            key,
          })
        ).status,
      ).toBe(400);
      await expect(p.wakeUrls.set(grok.agent, null, { url: HOOK, key })).rejects.toThrow(
        "one word, no spaces",
      );
    }
    expect(hooks.sent).toHaveLength(before);
  });
});
