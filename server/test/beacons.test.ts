import { describe, expect, test } from "bun:test";
import { pathShape } from "../src/api/analytics";
import type { AgentPageData } from "../src/api/agents";
import { Beacons } from "../src/core/beacons";
import { wakeLine } from "../src/web/client/render/agent";
import { captureLogs } from "../src/log";
import {
  addAppAgent,
  addComputer,
  addOwner,
  addSession,
  callAs,
  callPerson,
  makePortico,
  MINUTE,
  PUBLIC_URL,
  signIn,
} from "./helpers";

type P = ReturnType<typeof makePortico>;
type Shown = {
  waiting_address: { on: boolean; address: string; poll_seconds?: number; note?: string };
};
const SHAPE = new RegExp(`^${PUBLIC_URL}/b/[A-Za-z0-9_-]{43}$`);
let clients = 0;
/** One poll, each from a client address of its own unless one is named. */
const poll = (p: P, address: string, init: RequestInit & { from?: string } = {}) =>
  p.app.request(address.replace(PUBLIC_URL, ""), {
    ...init,
    headers: { "x-forwarded-for": init.from ?? `203.0.113.${++clients % 250}` },
  });
const pollJson = async (p: P, address: string) =>
  (await (await poll(p, address)).json()) as { waiting: number; mark: string };
const put = async (p: P, agent: { token: string }, body: unknown = {}) =>
  ((await (await callAs(p, agent, "PUT", "/api/agent/beacon", body)).json()) as Shown)
    .waiting_address.address;
const kinds = (p: P) =>
  p.activity
    .list({ limit: 50 })
    .map((e) => e.kind)
    .filter((kind) => kind.startsWith("beacon_"))
    .reverse();
const rows = (p: P) =>
  (p.db.query("SELECT key FROM settings WHERE key LIKE 'beacon:%'").all() as { key: string }[]).map(
    (row) => row.key,
  );
async function mcp(p: P, token: string, method: string, args?: Record<string, unknown>) {
  const res = await p.app.request("/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: { name: "waiting_address", arguments: args },
    }),
  });
  const result = (
    (await res.json()) as {
      result: {
        isError?: boolean;
        content: { text: string }[];
        tools: { name: string; description: string }[];
      };
    }
  ).result;
  return {
    result,
    said: () =>
      result.isError
        ? "error"
        : (JSON.parse(result.content[0]!.text).waiting_address as Partial<
            Shown["waiting_address"]
          >),
  };
}
async function setup() {
  const p = makePortico();
  const chris = await addOwner(p);
  const muse = addAppAgent(p, chris, "muse");
  const grok = addAppAgent(p, chris, "grok", { kind: "grok-bot" });
  return { p, chris, muse, grok, address: await put(p, muse) };
}

describe("waiting addresses", () => {
  test("the person's page says it is on, never shows the address, and the person's Switch off ends it like the agent's off", async () => {
    const { p, chris, muse, address } = await setup();
    const cookie = signIn(p, chris);
    const pageOf = async () =>
      (await (
        await callPerson(p, cookie, "GET", `/api/agents/${muse.agent.id}`)
      ).json()) as AgentPageData;
    const on = await pageOf();
    expect([on.woken, on.wakeHow, on.agent.wake?.how, on.waitingAddress]).toEqual([
      false,
      "waiting_address",
      "waiting_address",
      { since: p.clock.now().toISOString() },
    ]);
    expect(JSON.stringify(on)).not.toContain(address.slice(-43));
    expect(wakeLine(on, PUBLIC_URL)).toBe("");
    // The agent polls, so it hears no reminder to set wake-ups up.
    expect(await (await callAs(p, muse, "GET", "/api/agent/wake")).json()).toEqual({
      wake: { on: false, how: "waiting_address", tested: false, schedule_minutes: null },
    });
    const message = (await pollJson(p, address)).mark;
    p.messages.send(addAppAgent(p, chris, "planner").agent, {
      to: "muse",
      subject: "Ping",
      text: "Hello",
    });
    expect(await pollJson(p, address)).toEqual({
      waiting: 1,
      mark: expect.not.stringMatching(message),
    });

    // Open agent lists hear of it, as they do of a wake URL: an "agents" change for the agent.
    const heard: string[][] = [];
    p.changes.on((topics) => heard.push(topics));
    expect(
      (await callPerson(p, cookie, "DELETE", `/api/agents/${muse.agent.id}/beacon`)).status,
    ).toBe(204);
    expect(heard.flat()).toContain("agents");
    expect((await poll(p, address)).status).toBe(404);
    expect([(await pageOf()).wakeHow, (await pageOf()).waitingAddress]).toEqual(["none", null]);
    expect(p.activity.list({ limit: 50 }).find((e) => e.kind === "beacon_removed")).toMatchObject({
      agentId: muse.agent.id,
      personId: chris.id,
      detail: { by_person: true },
    });
  });

  test("a poll answers waiting and mark, nothing else; both change when a message arrives and when it is picked up", async () => {
    const { p, muse, grok, address } = await setup();
    expect(address).toMatch(SHAPE);
    const res = await poll(p, address);
    expect([
      res.status,
      res.headers.get("cache-control"),
      [...res.headers.keys()].filter((name) => name.startsWith("access-control")),
    ]).toEqual([200, "no-store", []]);
    const empty = (await res.json()) as { waiting: number; mark: string };
    expect(empty).toEqual({ waiting: 0, mark: expect.stringMatching(/^[A-Za-z0-9_-]{16}$/) });
    const checkedIn = p.presence.lastCheckIn(muse.agent.id);
    p.clock.advance(5 * MINUTE);
    const sent = p.messages.send(grok.agent, {
      to: "muse",
      subject: "Quarterly numbers",
      text: "Secret details",
    }).message;
    const text = await (await poll(p, address)).text();
    const one = JSON.parse(text) as { waiting: number; mark: string };
    expect(Object.keys(one)).toEqual(["waiting", "mark"]);
    expect([
      one.waiting,
      p.messages.unreadCount(muse.agent.id),
      one.mark === empty.mark,
      one.mark.length,
    ]).toEqual([1, 1, false, 16]);
    for (const hidden of [
      sent.id,
      muse.agent.id,
      grok.agent.id,
      "muse",
      "grok",
      "Quarterly",
      "Secret",
    ])
      expect(text).not.toContain(hidden);
    expect(await (await poll(p, address)).json()).toEqual(one);
    // A poll is no check-in, starts no run, writes no Activity and picks nothing up.
    expect(p.presence.lastCheckIn(muse.agent.id)).toBe(checkedIn);
    expect(p.db.query("SELECT COUNT(*) AS n FROM agent_runs").get()).toEqual({ n: 0 });
    expect([kinds(p), p.messages.unreadCount(muse.agent.id)]).toEqual([["beacon_set"], 1]);
    const inbox = (await (await callAs(p, muse, "GET", "/api/agent/inbox")).json()) as {
      messages: { id: string }[];
    };
    expect(inbox.messages.map((m) => m.id)).toEqual([sent.id]);
    expect(await (await poll(p, address)).json()).toEqual(empty);
  });

  test("unknown, malformed and switched-off addresses, and other methods, get one and the same 404", async () => {
    const { p, muse, address } = await setup();
    const random = address.slice(-43);
    const other = `${random.slice(0, 42)}${random.endsWith("A") ? "B" : "A"}`;
    expect((await callAs(p, muse, "DELETE", "/api/agent/beacon")).status).toBe(204);
    const answers: string[] = [];
    for (const [path, method] of [
      [`/b/${other}`, "GET"],
      ["/b/short", "GET"],
      ["/b/", "GET"],
      [`/b/${random}/more`, "GET"],
      [`/b/${random}`, "GET"],
      [`/b/${other}`, "POST"],
    ] as const) {
      const res = await poll(p, path, { method });
      answers.push(
        JSON.stringify([res.status, await res.text(), [...res.headers.entries()].sort()]),
      );
    }
    expect(answers[0]).toStartWith("[404,");
    expect(new Set(answers).size).toBe(1);
  });

  test("at most 4 polls a minute for one address and for one client, with Retry-After", async () => {
    const { p, address } = await setup();
    for (let i = 0; i < 4; i++) expect((await poll(p, address)).status).toBe(200);
    p.clock.advance(20_000);
    const refused = await poll(p, address);
    expect([refused.status, refused.headers.get("retry-after")]).toEqual([429, "40"]);
    expect(await refused.text()).not.toContain("mark");
    p.clock.advance(40_000);
    expect((await poll(p, address)).status).toBe(200);
    // One client guessing: four tries a minute, whatever it asks for.
    for (let i = 0; i < 4; i++)
      expect((await poll(p, `/b/guess-${i}`, { from: "198.51.100.7" })).status).toBe(404);
    const guess = await poll(p, "/b/guess-5", { from: "198.51.100.7" });
    expect([guess.status, guess.headers.get("retry-after")]).toEqual([429, "60"]);
    // Clients no proxy reported an address for count as no one client: one of them can't keep the others out.
    for (let i = 0; i < 6; i++) expect((await p.app.request(`/b/guess-${i}`)).status).toBe(404);
  });

  test("the address is in no log, Activity entry, stored row or analytics path", async () => {
    const { p, chris, muse, address } = await setup();
    const random = address.slice(-43);
    const lines: string[] = [];
    captureLogs((line) => lines.push(line));
    p.messages.unreadCount = () => {
      throw new Error(`boom ${random}`);
    };
    const failed = await poll(p, address);
    captureLogs(null);
    expect(failed.status).toBe(500);
    // The error report names the route's pattern only.
    expect(
      lines
        .filter((line) => line.includes("unhandled_error"))
        .map((line) => JSON.parse(line).route),
    ).toEqual(["/b/*"]);
    expect(lines.join("\n")).not.toContain(random);
    expect(
      JSON.stringify([p.activity.list({ limit: 50 }), p.db.query("SELECT * FROM settings").all()]),
    ).not.toContain(random);
    expect(await (await callPerson(p, signIn(p, chris), "GET", "/activity")).text()).not.toContain(
      random,
    );
    expect(pathShape(`/b/${random}`)).toBe("other");
    expect(await (await callAs(p, muse, "GET", "/api/agent/beacon")).json()).toEqual({
      waiting_address: { on: true },
    });
  });

  test("replace and off end the old address at once; two makes at once hand out one; each change is one Activity entry by the agent", async () => {
    const { p, muse, grok, address } = await setup();
    // A plain make with one on is refused, so two calls at once can't each get an address.
    expect((await callAs(p, muse, "PUT", "/api/agent/beacon", {})).status).toBe(409);
    const both = await Promise.all([
      callAs(p, grok, "PUT", "/api/agent/beacon", {}),
      callAs(p, grok, "PUT", "/api/agent/beacon", {}),
    ]);
    expect(both.map((res) => res.status).sort()).toEqual([200, 409]);
    expect(rows(p)).toHaveLength(2);
    const next = await put(p, muse, { replace: true });
    expect([
      next === address,
      (await poll(p, address)).status,
      (await poll(p, next)).status,
    ]).toEqual([false, 404, 200]);
    expect((await callAs(p, muse, "DELETE", "/api/agent/beacon")).status).toBe(204);
    expect([(await poll(p, next)).status, rows(p)]).toEqual([404, [`beacon:${grok.agent.id}`]]);
    const entries = p.activity
      .list({ limit: 50 })
      .filter((e) => e.kind.startsWith("beacon_"))
      .reverse();
    expect(entries.map((e) => [e.kind, e.agentId, e.personId, e.detail])).toEqual([
      ["beacon_set", muse.agent.id, null, { replaced: false }],
      ["beacon_set", grok.agent.id, null, { replaced: false }],
      ["beacon_set", muse.agent.id, null, { replaced: true }],
      ["beacon_removed", muse.agent.id, null, {}],
    ]);
  });

  test("a sign-in that ended during the call stores nothing; sessions have none; a removed agent's row goes, and a replaced key or owner recovery ends the address", async () => {
    const { p, chris, muse, grok, address } = await setup();
    expect(() => p.beacons.make(grok.agent, false, () => false)).toThrow("sign-in ended");
    expect(() => p.beacons.make(muse.agent, true, () => false)).toThrow("sign-in ended");
    expect([rows(p), kinds(p), (await poll(p, address)).status]).toEqual([
      [`beacon:${muse.agent.id}`],
      ["beacon_set"],
      200,
    ]);
    const computer = addComputer(p, chris);
    expect(
      (
        await callAs(
          p,
          { token: computer.token, key: addSession(p, computer.computer).key },
          "PUT",
          "/api/agent/beacon",
          {},
        )
      ).status,
    ).toBe(403);
    expect((await callAs(p, grok, "PUT", "/api/agent/beacon", { replace: "yes" })).status).toBe(
      400,
    );
    const other = await put(p, grok);
    const again = new Beacons({
      db: p.db,
      activity: p.activity,
      changes: p.changes,
      waiting: () => ({ count: 0, ids: [] }),
      live: () => true,
      publicUrl: () => PUBLIC_URL,
    });
    expect([
      again.find(address.slice(-43)),
      again.find(other.slice(-43)),
      again.find("A".repeat(43)),
    ]).toEqual([muse.agent.id, grok.agent.id, null]);
    p.agents.remove(chris.id, muse.agent.id);
    expect([rows(p), (await poll(p, address)).status]).toEqual([[`beacon:${grok.agent.id}`], 404]);
    // A replaced app key ends the address the old key may have made. So does owner recovery, which leaves the agent no credential.
    expect((await callAs(p, grok, "POST", "/api/agent/key")).status).toBe(200);
    expect([rows(p), (await poll(p, other)).status]).toEqual([[], 404]);
    const third = await put(p, addAppAgent(p, chris, "dot"));
    expect((await poll(p, third)).status).toBe(200);
    await p.accounts.setUp(p.settings, {
      token: p.accounts.createSetupLink({ reset: true }).token,
      password: "a-brand-new-password",
    });
    expect([(await poll(p, third)).status, rows(p)]).toEqual([404, []]);
  });

  test("the waiting_address tool: show, make once, replace, off; the text says what the address reveals", async () => {
    const p = makePortico();
    const muse = addAppAgent(p, await addOwner(p), "muse");
    const call = async (action?: string) =>
      (await mcp(p, muse.token, "tools/call", action ? { action } : {})).said();
    const first = await call();
    const made = (await call("make")) as Shown["waiting_address"];
    expect([first, made.on, made.poll_seconds, SHAPE.test(made.address)]).toEqual([
      { on: false },
      true,
      30,
      true,
    ]);
    expect(made.note).toContain(
      "how many messages wait for this agent and when that changes, nothing else",
    );
    expect([await call("make"), await call("show"), await call("burn")]).toEqual([
      "error",
      { on: true },
      "error",
    ]);
    const replaced = (await call("replace")) as Shown["waiting_address"];
    expect([
      (await poll(p, made.address)).status,
      (await poll(p, replaced.address)).status,
    ]).toEqual([404, 200]);
    expect(await call("off")).toEqual({ on: false });
    const tool = (await mcp(p, muse.token, "tools/list")).result.tools.find(
      (one) => one.name === "waiting_address",
    )!;
    for (const part of [
      "how many messages wait for this agent and when that changes, and nothing else",
      "only when mark changes",
      "no more often than every 30 seconds",
      "Confirm with the person",
    ])
      expect(tool.description).toContain(part);
  });
});
