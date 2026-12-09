import { describe, expect, test } from "bun:test";
import { openApiDocument } from "../src/agent-api/openapi";
import { LIMITS } from "../src/core/limits";
import {
  addAppAgent,
  addComputer,
  addMember,
  addOwner,
  addSession,
  callPerson,
  DAY,
  makePortico,
  MINUTE,
  PUBLIC_URL,
  signIn,
  type TestPortico,
} from "./helpers";

type Who = { token: string; key?: string };

const QUESTION = "Merge pull request 61 at commit 0a1b2c3?  It ships the invoice rounding fix.";
const DETAIL = "CI is green.\nThe reviewer approved the same commit.";
const OPTIONS = ["Yes, merge", "No, hold"];
const NOT_FOUND = {
  error: "not_found",
  message: "No such question among the ones this agent asked.",
};

const call = async (
  p: TestPortico,
  who: Who,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) => {
  const res = await p.app.request(path, {
    method,
    headers: {
      authorization: `Bearer ${who.token}`,
      ...(who.key ? { "x-portico-session": who.key } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
    body: (text.startsWith("{") ? JSON.parse(text) : {}) as Record<string, any>,
  };
};

const read = (p: TestPortico, who: Who, id: string) =>
  call(p, who, "GET", `/api/agent/questions/${id}`);
const ask = async (
  p: TestPortico,
  who: Who,
  body: Record<string, unknown> = { question: QUESTION, detail: DETAIL, options: OPTIONS },
) => (await call(p, who, "POST", "/api/agent/questions", body)).body.question.id as string;
const decide = async (p: TestPortico, cookie: string, id: string, body: Record<string, unknown>) =>
  (await callPerson(p, cookie, "POST", `/api/questions/${id}`, body)).status;

/** Chris with two app agents and a session; Bob with an app agent of his own. */
async function world() {
  const p = makePortico();
  const chris = await addOwner(p, "Chris");
  const bob = await addMember(p, "Bob");
  const muse = addAppAgent(p, chris, "muse");
  const grok = addAppAgent(p, chris, "grok", { kind: "grok-bot" });
  const scout = addAppAgent(p, bob, "scout", { kind: "other" });
  return { p, chris, bob, muse, grok, scout, cookie: signIn(p, chris), bobCookie: signIn(p, bob) };
}

/** Everything about a question that a read must leave alone: its row, and the agent's notices and last check-in. */
const state = (p: TestPortico, id: string, agentId: string) =>
  JSON.stringify([
    p.db.query("SELECT * FROM questions WHERE id = $id").get({ id }),
    p.db
      .query("SELECT * FROM agent_notices WHERE agent_id = $agentId ORDER BY id")
      .all({ agentId }),
    p.db.query("SELECT * FROM agents WHERE id = $agentId").get({ agentId }),
  ]);

describe("the asking agent reads how its own question ended", () => {
  test("waiting, then answered with a choice: the question exactly as asked, who answered, the level, the path and the time; twice the same, and nothing changes", async () => {
    const { p, chris, muse, cookie } = await world();
    const id = await ask(p, muse);
    const asked = {
      id,
      question: "Merge pull request 61 at commit 0a1b2c3? It ships the invoice rounding fix.",
      detail: DETAIL,
      options: OPTIONS,
      task: null,
      link: `${PUBLIC_URL}/q/${id}`,
    };

    const waiting = await read(p, muse, id);
    expect(waiting.status).toBe(200);
    expect(waiting.headers.get("cache-control")).toBe("no-store");
    expect(waiting.body).toEqual({
      question: {
        ...asked,
        status: "waiting",
        created_at: p.clock.now().toISOString(),
        expires_at: new Date(p.clock.now().getTime() + 3 * DAY).toISOString(),
        ended_at: null,
        answer: null,
      },
    });

    p.clock.advance(5 * MINUTE);
    const answeredAt = p.clock.now().toISOString();
    expect(await decide(p, cookie, id, { decision: "answer", option: 0 })).toBe(200);
    const before = state(p, id, muse.agent.id);
    const first = await read(p, muse, id);
    expect(first.body.question).toMatchObject({
      ...asked,
      status: "answered",
      ended_at: answeredAt,
      answer: {
        option: 0,
        choice: "Yes, merge",
        text: null,
        by: { id: chris.id, name: "Chris" },
        level: "checked",
        via: "web",
        answered_at: answeredAt,
      },
    });
    // Reading is not picking up: the same answer again, a day later too, and the notice still waits for its one delivery.
    p.clock.advance(DAY);
    const second = await read(p, muse, id);
    expect(second.text).toBe(first.text);
    expect(state(p, id, muse.agent.id)).toBe(before);
    const inbox = await call(p, muse, "GET", "/api/agent/inbox");
    expect(inbox.body.notices.map((n: { question?: { id: string } }) => n.question?.id)).toEqual([
      id,
    ]);
    expect((await read(p, muse, id)).text).toBe(first.text);
  });

  test("an answer in words, and a choice with a note: the person's text comes back as typed", async () => {
    const { p, chris, muse, cookie } = await world();
    const open = await ask(p, muse, { question: "Which commit should ship?" });
    expect(
      await decide(p, cookie, open, {
        decision: "answer",
        text: "0a1b2c3.\nNot the one after it.",
      }),
    ).toBe(200);
    expect((await read(p, muse, open)).body.question).toMatchObject({
      options: null,
      answer: {
        option: null,
        choice: null,
        text: "0a1b2c3.\nNot the one after it.",
        by: { id: chris.id, name: "Chris" },
      },
    });

    const noted = await ask(p, muse);
    expect(
      await decide(p, cookie, noted, { decision: "answer", option: 1, text: "Wait for Dana." }),
    ).toBe(200);
    expect((await read(p, muse, noted)).body.question.answer).toMatchObject({
      option: 1,
      choice: "No, hold",
      text: "Wait for Dana.",
    });
  });

  test("skipped, lapsed and withdrawn carry no answer; a question past its time reads as expired before any sweep, and the row is left for the sweep", async () => {
    const { p, muse, grok, cookie } = await world();
    const skipped = await ask(p, muse);
    expect(await decide(p, cookie, skipped, { decision: "skip" })).toBe(200);
    expect((await read(p, muse, skipped)).body.question).toMatchObject({
      status: "skipped",
      ended_at: p.clock.now().toISOString(),
      answer: null,
    });

    const lapsing = await ask(p, muse, { question: "Anyone there?", expires_in_minutes: 30 });
    const expiresAt = new Date(p.clock.now().getTime() + 30 * MINUTE).toISOString();
    p.clock.advance(31 * MINUTE);
    const unswept = await read(p, muse, lapsing);
    expect(unswept.body.question).toMatchObject({
      status: "expired",
      ended_at: expiresAt,
      answer: null,
    });
    expect(p.questions.get(lapsing)!.status).toBe("waiting");
    // No answer is taken for it any more, so "expired" was true; after the sweep the read is word for word the same.
    expect(await decide(p, cookie, lapsing, { decision: "answer", text: "Here now." })).toBe(409);
    p.questions.expireDue();
    expect(p.questions.get(lapsing)!.status).toBe("expired");
    expect((await read(p, muse, lapsing)).text).toBe(unswept.text);

    // Withdrawn: the agent was revoked, and its token no longer opens anything.
    const withdrawn = await ask(p, grok);
    p.agents.revoke(grok.agent.ownerId, grok.agent.id);
    expect(p.questions.get(withdrawn)!.status).toBe("withdrawn");
    expect((await read(p, grok, withdrawn)).status).toBe(401);
  });

  test("another agent's question, another person's agent, an unknown ID and no token: the same 404 for all but the last, and never the text", async () => {
    const { p, muse, grok, scout, cookie } = await world();
    const id = await ask(p, muse);
    expect(
      await decide(p, cookie, id, { decision: "answer", option: 0, text: "secret note" }),
    ).toBe(200);
    const unknown = await read(p, muse, crypto.randomUUID());
    expect(unknown.status).toBe(404);
    expect(unknown.body).toEqual(NOT_FOUND);
    expect(unknown.headers.get("cache-control")).toBe("no-store");
    // grok has the same person as muse; scout another. Neither learns that the ID exists.
    for (const other of [grok, scout]) {
      const refused = await read(p, other, id);
      expect(refused.status).toBe(404);
      expect(refused.text).toBe(unknown.text);
    }
    for (const odd of ["%27%20OR%201=1--", "x".repeat(300), `${id}%00`])
      expect((await read(p, grok, odd)).text).toBe(unknown.text);
    expect((await read(p, { token: "pa_nope" }, id)).status).toBe(401);
    expect((await p.app.request(`/api/agent/questions/${id}`)).status).toBe(401);
    // Only a read: no other method on the address does anything.
    for (const method of ["POST", "PUT", "PATCH", "DELETE"])
      expect(
        (await call(p, muse, method, `/api/agent/questions/${id}`, { answer: "yes" })).status,
      ).toBe(404);
    expect((await read(p, muse, id)).body.question.answer).toMatchObject({
      option: 0,
      text: "secret note",
    });
  });

  test("an agent whose manager changed doesn't read what the person before was asked or answered", async () => {
    const { p, bob, muse, cookie } = await world();
    const answered = await ask(p, muse);
    expect(await decide(p, cookie, answered, { decision: "answer", option: 0 })).toBe(200);
    const waiting = await ask(p, muse, { question: "And the deploy?" });
    expect((await read(p, muse, answered)).status).toBe(200);
    // No page moves an agent to another person today; the read must hold if one ever does.
    p.db
      .query("UPDATE agents SET owner_id = $bob WHERE id = $id")
      .run({ bob: bob.id, id: muse.agent.id });
    for (const id of [answered, waiting]) {
      const refused = await read(p, muse, id);
      expect(refused.status).toBe(404);
      expect(refused.body).toEqual(NOT_FOUND);
    }
    // And a row that says somebody other than the question's person answered is never shown as an answer.
    const { p: p2, bob: bob2, muse: muse2, cookie: cookie2 } = await world();
    const id = await ask(p2, muse2);
    expect(await decide(p2, cookie2, id, { decision: "answer", option: 0 })).toBe(200);
    p2.db.query("UPDATE questions SET answered_by = $bob WHERE id = $id").run({ bob: bob2.id, id });
    expect((await read(p2, muse2, id)).body).toEqual(NOT_FOUND);
  });

  test("an answered question stays readable for the history window, far more than a day, and is gone after it", async () => {
    const { p, muse, cookie } = await world();
    const id = await ask(p, muse);
    expect(await decide(p, cookie, id, { decision: "answer", option: 0 })).toBe(200);
    expect(LIMITS.historyDays).toBeGreaterThanOrEqual(1);
    p.clock.advance(DAY + MINUTE);
    expect(p.questions.prune()).toBe(0);
    expect((await read(p, muse, id)).body.question.status).toBe("answered");
    p.clock.advance((LIMITS.historyDays - 1) * DAY - 2 * MINUTE);
    expect(p.questions.prune()).toBe(0);
    expect((await read(p, muse, id)).status).toBe(200);
    p.clock.advance(2 * MINUTE);
    expect(p.questions.prune()).toBe(1);
    expect((await read(p, muse, id)).body).toEqual(NOT_FOUND);
  });

  test("the OpenAPI document offers the read and says what it returns", () => {
    const doc = openApiDocument(PUBLIC_URL) as any;
    const op = doc.paths["/api/agent/questions/{id}"].get;
    expect(op.operationId).toBe("readQuestion");
    expect(Object.keys(op.responses)).toEqual(["200", "401", "404"]);
    expect(op.description).toContain(`${LIMITS.historyDays} days`);
    const outcome = doc.components.schemas.QuestionOutcome.allOf[1];
    expect(outcome.properties.answer.required).toEqual([
      "option",
      "choice",
      "text",
      "by",
      "level",
      "via",
      "answered_at",
    ]);
    expect(doc.components.schemas.Question.description).not.toContain("Never the answer");
  });
});

describe("a command on the computer reads a folder's question with the computer's token", () => {
  const FOLDER = "a".repeat(64);
  const OTHER = "b".repeat(64);
  const at = (p: TestPortico, token: string, id: string, headers: Record<string, string>) =>
    call(p, { token }, "GET", `/api/computer/questions/${id}`, undefined, headers);

  test("the same view as the agent's own read and the same 404, for a folder's agent that is already there; nothing is registered or marked", async () => {
    const { p, chris, bob, muse, cookie } = await world();
    const mac = addComputer(p, chris, "macbook");
    const session = addSession(p, mac.computer, { folderId: FOLDER, repo: "orchestrator" });
    const codex = addSession(p, mac.computer, {
      folderId: FOLDER,
      repo: "orchestrator",
      client: "codex",
    });
    const sibling = addSession(p, mac.computer, { folderId: OTHER, repo: "api" });
    const who = { token: mac.token, key: session.key };
    const id = await ask(p, who);
    expect(await decide(p, cookie, id, { decision: "answer", option: 0 })).toBe(200);

    const counts = () =>
      JSON.stringify([
        p.db.query("SELECT COUNT(*) AS n FROM agents").get(),
        p.db.query("SELECT COUNT(*) AS n FROM agent_runs").get(),
        p.db.query("SELECT id, last_seen_at, ended_at FROM agent_runs ORDER BY id").all(),
      ]);
    const before = [state(p, id, session.agent.id), counts()];
    const own = await read(p, who, id);
    const byFolder = await at(p, mac.token, id, { "x-portico-folder": FOLDER });
    expect(byFolder.status).toBe(200);
    expect(byFolder.text).toBe(own.text);
    expect(byFolder.headers.get("cache-control")).toBe("no-store");
    expect(byFolder.body.question.answer).toMatchObject({
      choice: "Yes, merge",
      by: { id: chris.id, name: "Chris" },
      level: "checked",
      via: "web",
    });
    expect(
      (
        await at(p, mac.token, id, {
          "x-portico-folder": FOLDER,
          "x-portico-client": "claude-code",
        })
      ).text,
    ).toBe(own.text);

    // Another folder's agent, the same folder's Codex agent, a folder with no agent, an unknown ID: one 404, the agent route's own.
    const unknown = await read(p, who, crypto.randomUUID());
    const refusals = [
      await at(p, mac.token, id, { "x-portico-folder": OTHER }),
      await at(p, mac.token, id, { "x-portico-folder": FOLDER, "x-portico-client": "codex" }),
      await at(p, mac.token, id, { "x-portico-folder": "c".repeat(64) }),
      await at(p, mac.token, crypto.randomUUID(), { "x-portico-folder": FOLDER }),
      await read(p, { token: mac.token, key: sibling.key }, id),
      await read(p, { token: mac.token, key: codex.key }, id),
    ];
    for (const refused of refusals) {
      expect(refused.status).toBe(404);
      expect(refused.text).toBe(unknown.text);
    }
    // A folder nobody has a session in stays without an agent: the read made none.
    expect([state(p, id, session.agent.id), counts()]).toEqual(before);

    // The folder and client must be named properly; another computer's token, an app's token and no token read nothing.
    expect((await at(p, mac.token, id, {})).status).toBe(400);
    expect((await at(p, mac.token, id, { "x-portico-folder": "A".repeat(64) })).status).toBe(400);
    expect(
      (await at(p, mac.token, id, { "x-portico-folder": FOLDER, "x-portico-client": "other" }))
        .status,
    ).toBe(400);
    const bobs = addComputer(p, bob, "bobs-laptop");
    addSession(p, bobs.computer, { folderId: FOLDER, repo: "orchestrator" });
    expect((await at(p, bobs.token, id, { "x-portico-folder": FOLDER })).text).toBe(unknown.text);
    expect((await at(p, muse.token, id, { "x-portico-folder": FOLDER })).status).toBe(401);
    expect(
      (
        await p.app.request(`/api/computer/questions/${id}`, {
          headers: { "x-portico-folder": FOLDER },
        })
      ).status,
    ).toBe(401);

    // A revoked agent's folder reads nothing, and the computer's token alone is still no agent on the agent route.
    expect((await read(p, { token: mac.token }, id)).status).toBe(401);
    p.agents.revoke(chris.id, session.agent.id);
    expect((await at(p, mac.token, id, { "x-portico-folder": FOLDER })).text).toBe(unknown.text);
  });
});
