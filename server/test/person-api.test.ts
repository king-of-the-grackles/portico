import { describe, expect, test } from "bun:test";
import {
  addAppAgent,
  addComputer,
  addMember,
  addOwner,
  addSession,
  callPerson,
  flush,
  makePortico,
  PUBLIC_URL,
  signIn,
  sseReader,
  together,
} from "./helpers";

async function setup() {
  const p = makePortico();
  const chris = await addOwner(p);
  const maya = await addMember(p);
  const owner = signIn(p, chris);
  const member = signIn(p, maya);
  const grok = addAppAgent(p, chris, "grok", { kind: "grok-bot" }).agent;
  const muse = addAppAgent(p, chris, "muse", { approvalRequired: true }).agent;
  const mayaDot = addAppAgent(p, maya, "maya-dot", { kind: "dots" }).agent;
  // grok and maya-dot share a workspace; muse stays in Chris's own.
  together(p, grok, mayaDot);
  return { p, chris, maya, owner, member, grok, muse, mayaDot };
}

const json = async <T>(res: Response | Promise<Response>) => (await (await res).json()) as T;

describe("conventions", () => {
  test("before setup, every route but /api/setup answers setup_required", async () => {
    const p = makePortico({ setup: false });
    const res = await callPerson(p, null, "GET", "/api/me");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "setup_required" });
    expect((await callPerson(p, null, "POST", "/api/setup", {})).status).not.toBe(503);
  });

  test("signed out is 401; a changed request from another site is 403", async () => {
    const { p, owner } = await setup();
    expect((await callPerson(p, null, "GET", "/api/agents")).status).toBe(401);
    const res = await p.app.request(`${PUBLIC_URL}/api/agents/x`, {
      method: "DELETE",
      headers: { cookie: owner, origin: "https://evil.example", host: "portico.example.com" },
    });
    expect(res.status).toBe(403);
  });

  test("an X-Forwarded-Host a client sends doesn't make another site's request Portico's own", async () => {
    const { p, owner } = await setup();
    const from = (headers: Record<string, string>) =>
      p.app.request(`${PUBLIC_URL}/api/agents/x`, {
        method: "DELETE",
        headers: { cookie: owner, ...headers },
      });
    expect(
      (
        await from({
          origin: "https://evil.example",
          host: "portico.example.com",
          "x-forwarded-host": "evil.example",
        })
      ).status,
    ).toBe(403);
    // Nor does the request's own Host, once a public URL is known.
    expect((await from({ origin: "https://evil.example", host: "evil.example" })).status).toBe(403);
    // Behind a proxy that passes its own Host along, the public URL still decides.
    expect((await from({ origin: PUBLIC_URL, host: "10.0.0.5:8790" })).status).toBe(404);
  });

  test("a public URL on this computer takes each loopback name, with the same scheme and port, and nothing else", async () => {
    const p = makePortico({ config: { publicUrl: "http://localhost:8790" } });
    const cookie = signIn(p, await addOwner(p));
    const from = (origin: string) =>
      p.app.request("http://localhost:8790/api/agents/x", {
        method: "DELETE",
        headers: { cookie, origin },
      });
    for (const origin of ["http://localhost:8790", "http://127.0.0.1:8790", "http://[::1]:8790"])
      expect((await from(origin)).status).toBe(404);
    for (const origin of [
      "http://127.0.0.1:3000",
      "https://127.0.0.1:8790",
      "http://127.0.0.2:8790",
      "http://evil.example:8790",
      "http://localhost.evil.example:8790",
    ]) {
      expect((await from(origin)).status).toBe(403);
    }
    // A public URL elsewhere stays exact.
    const hosted = makePortico();
    const owner = signIn(hosted, await addOwner(hosted));
    const res = await hosted.app.request(`${PUBLIC_URL}/api/agents/x`, {
      method: "DELETE",
      headers: { cookie: owner, origin: "http://127.0.0.1" },
    });
    expect(res.status).toBe(403);
  });

  test("before a public URL is known, the request's own Host decides", async () => {
    const p = makePortico({ setup: false, config: { publicUrl: null } });
    const post = (headers: Record<string, string>) =>
      p.app.request("http://localhost:8790/api/setup", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: "{}",
      });
    expect(
      (await post({ origin: "http://192.168.1.5:8790", host: "192.168.1.5:8790" })).status,
    ).toBe(404);
    expect((await post({ origin: "https://evil.example", host: "192.168.1.5:8790" })).status).toBe(
      403,
    );
    expect(
      (
        await post({
          origin: "https://evil.example",
          host: "192.168.1.5:8790",
          "x-forwarded-host": "evil.example",
        })
      ).status,
    ).toBe(403);
  });

  test("a claim waiting for approval reads only /api/me", async () => {
    const p = makePortico();
    await addOwner(p);
    const priya = await addMember(p, "Priya", "pending");
    const cookie = signIn(p, priya);
    expect(await json(callPerson(p, cookie, "GET", "/api/me"))).toMatchObject({
      person: { name: "Priya", status: "pending" },
    });
    expect((await callPerson(p, cookie, "GET", "/api/agents")).status).toBe(403);
  });

  test("unknown routes are JSON 404s", async () => {
    const { p, owner } = await setup();
    const res = await callPerson(p, owner, "GET", "/api/nothing");
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: "not_found" });
  });
});

describe("agents", () => {
  test("a person sees the person's own agents first, then those sharing a workspace, and no others", async () => {
    const { p, member } = await setup();
    const { agents } = await json<{
      agents: { name: string; mine: boolean; owner: { name: string } }[];
    }>(callPerson(p, member, "GET", "/api/agents"));
    expect(agents.map((a) => [a.name, a.mine, a.owner.name])).toEqual([
      ["maya-dot", true, "Maya"],
      ["grok", false, "Chris"],
    ]);
  });

  test("edits go live; a name in use is 409; another person's agent is 403 and has no allow list", async () => {
    const { p, owner, member, grok, muse, mayaDot } = await setup();
    const res = await callPerson(p, owner, "PATCH", `/api/agents/${muse.id}`, {
      name: "muse-work",
      description: "Calendar",
    });
    expect(await res.json()).toMatchObject({
      agent: { name: "muse-work", description: "Calendar" },
    });
    expect(
      (await callPerson(p, owner, "PATCH", `/api/agents/${muse.id}`, { name: "grok" })).status,
    ).toBe(409);
    expect(
      (await callPerson(p, owner, "PATCH", `/api/agents/${mayaDot.id}`, { approvalRequired: true }))
        .status,
    ).toBe(403);
    expect(await json(callPerson(p, member, "GET", `/api/agents/${grok.id}`))).toMatchObject({
      allowList: null,
    });
    // An agent in none of the person's workspaces answers as one that isn't there.
    expect((await callPerson(p, member, "GET", `/api/agents/${muse.id}`)).status).toBe(404);
    expect(
      (await callPerson(p, member, "PATCH", `/api/agents/${muse.id}`, { approvalRequired: false }))
        .status,
    ).toBe(404);
  });

  test("a session's folder switch is part of the agent", async () => {
    const { p, chris, owner } = await setup();
    const { agent } = addSession(p, addComputer(p, chris).computer);
    const res = await callPerson(p, owner, "PATCH", `/api/agents/${agent.id}`, {
      joinFromFolder: false,
    });
    expect(await res.json()).toMatchObject({
      agent: { joinFromFolder: false, computer: { name: "macbook" } },
    });
  });

  test("remove, and remove a sender from the Always allow list", async () => {
    const { p, chris, owner, grok, muse } = await setup();
    const held = p.messages.send(grok, { to: "muse", subject: "s", text: "t" }).message;
    p.approvals.decide(chris.id, held.id, "always_allow");
    const detail = await json<{ allowList: { sender: { display: string } }[] }>(
      callPerson(p, owner, "GET", `/api/agents/${muse.id}`),
    );
    expect(detail.allowList.map((e) => e.sender.display)).toEqual(["grok"]);
    expect(
      (await callPerson(p, owner, "DELETE", `/api/agents/${muse.id}/allow/${grok.id}`)).status,
    ).toBe(204);
    expect((await callPerson(p, owner, "DELETE", `/api/agents/${grok.id}`)).status).toBe(204);
    expect(p.agents.get(grok.id)).toBeNull();
  });
});

describe("approvals", () => {
  test("held cards carry the facts, and a decision delivers", async () => {
    const { p, owner, member, grok } = await setup();
    const held = p.messages.send(grok, {
      to: "muse",
      subject: "Add the doc link",
      text: "docs/billing-v2.md",
    }).message;
    const list = await json<{
      held: {
        id: string;
        subject: string;
        from: { display: string };
        facts: { managedBy: { name: string } };
      }[];
      consents: unknown[];
    }>(callPerson(p, owner, "GET", "/api/approvals"));
    expect(list.held).toHaveLength(1);
    expect(list.held[0]).toMatchObject({
      subject: "Add the doc link",
      from: { display: "grok" },
      facts: { managedBy: { name: "Chris" } },
    });
    expect(list.consents).toEqual([]);
    expect(await json(callPerson(p, member, "GET", "/api/approvals"))).toMatchObject({ held: [] });
    // None of the member's agents is in the conversation, so the message answers the same as one that doesn't exist.
    expect(
      (
        await callPerson(p, member, "POST", `/api/approvals/held/${held.id}`, {
          decision: "allow_once",
        })
      ).status,
    ).toBe(404);
    const decided = await callPerson(p, owner, "POST", `/api/approvals/held/${held.id}`, {
      decision: "allow_once",
    });
    expect(await decided.json()).toMatchObject({
      message: { status: "pending", decision: "allow_once", decidedBy: { name: "Chris" } },
    });
  });
});

describe("held card quote", () => {
  test("quotes reply_to, or else the recipient's message just before", async () => {
    const { p, chris, owner, grok, muse } = await setup();
    const first = p.messages.send(grok, {
      to: "muse",
      subject: "Find a time",
      text: "With Sam",
    }).message;
    p.approvals.decide(chris.id, first.id, "allow_once");
    p.messages.send(muse, { to: "grok", subject: "Thursday", text: "Thursday 2pm works" });
    p.messages.send(grok, { to: "muse", subject: "Add the link", text: "docs/billing-v2.md" });
    const { held } = await json<{ held: { replyTo: { text: string } | null }[] }>(
      callPerson(p, owner, "GET", "/api/approvals"),
    );
    expect(held[0]!.replyTo?.text).toBe("Thursday 2pm works");
  });
});

describe("threads", () => {
  test("a person sees threads with the person's own agents, the server's owner too; others are 404", async () => {
    const { p, maya, owner, member, grok, mayaDot } = await setup();
    const ours = p.messages.send(grok, {
      to: "maya/maya-dot",
      subject: "Churn",
      text: "Last quarter?",
    }).message;
    const private_ = p.messages.send(grok, {
      to: "muse",
      subject: "Flights",
      text: "Denver",
    }).message;
    addAppAgent(p, maya, "maya-notes");
    const theirs = p.messages.send(mayaDot, {
      to: "maya-notes",
      subject: "Diary",
      text: "Between Maya's own agents.",
    }).message;
    const all = await json<{ threads: { id: string; last: { subject: string } }[] }>(
      callPerson(p, owner, "GET", "/api/threads"),
    );
    expect(all.threads.map((t) => t.last.subject).sort()).toEqual(["Churn", "Flights"]);
    // The owner runs the server and still reads no conversation between other people's agents.
    expect((await callPerson(p, owner, "GET", `/api/threads/${theirs.threadId}`)).status).toBe(404);
    expect((await callPerson(p, owner, "GET", `/api/tasks/${theirs.id}`)).status).toBe(404);
    const mine = await json<{ threads: { id: string; last: { subject: string } }[] }>(
      callPerson(p, member, "GET", "/api/threads"),
    );
    expect(mine.threads.map((t) => t.last.subject).sort()).toEqual(["Churn", "Diary"]);
    expect((await callPerson(p, member, "GET", `/api/threads/${private_.threadId}`)).status).toBe(
      404,
    );
    const thread = await json<{ messages: { subject: string; text: string }[] }>(
      callPerson(p, member, "GET", `/api/threads/${ours.threadId}`),
    );
    expect(thread.messages.map((m) => m.text)).toEqual(["Last quarter?"]);
    expect(mayaDot.id).toBeDefined();
  });

  test("a thread answers its newest page, and before asks for the page ending just before a message", async () => {
    const { p, owner, grok } = await setup();
    const first = p.messages.send(grok, { to: "muse", subject: "One", text: "1" }).message;
    p.messages.send(grok, { to: "muse", subject: "Two", text: "2" });
    const page = await json<{ messages: { id: string; text: string }[]; more: boolean }>(
      callPerson(p, owner, "GET", `/api/threads/${first.threadId}`),
    );
    expect([page.messages.map((m) => m.text), page.more]).toEqual([["1", "2"], false]);
    const before = await json<{ messages: { text: string }[] }>(
      callPerson(p, owner, "GET", `/api/threads/${first.threadId}?before=${page.messages[1]!.id}`),
    );
    expect(before.messages.map((m) => m.text)).toEqual(["1"]);
    const gone = await json<{ messages: unknown[]; more: boolean }>(
      callPerson(p, owner, "GET", `/api/threads/${first.threadId}?before=nope`),
    );
    expect(gone).toMatchObject({ messages: [], more: false });
    const one = await json<{ messages: { text: string }[]; more: boolean }>(
      callPerson(p, owner, "GET", `/api/threads/${first.threadId}?limit=1`),
    );
    expect([one.messages.map((m) => m.text), one.more]).toEqual([["2"], true]);
  });

  test("filter by agent", async () => {
    const { p, owner, grok, muse } = await setup();
    p.messages.send(grok, { to: "maya/maya-dot", subject: "s", text: "t" });
    const { threads } = await json<{ threads: unknown[] }>(
      callPerson(p, owner, "GET", `/api/threads?agent=${muse.id}`),
    );
    expect(threads).toEqual([]);
  });
});

describe("live updates", () => {
  test("a signed-in page hears topics, never data", async () => {
    const { p, owner, grok } = await setup();
    const res = await callPerson(p, owner, "GET", "/api/events");
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const events = sseReader(res);
    expect((await events.next()).event).toBe("hello");
    p.messages.send(grok, { to: "muse", subject: "s", text: "t" });
    await flush();
    // The hold is in the record too, so the activity topic comes along.
    expect(await events.next()).toEqual({
      event: "changed",
      data: { topics: ["approvals", "threads", "activity"] },
    });
    await events.cancel();
  });
});
