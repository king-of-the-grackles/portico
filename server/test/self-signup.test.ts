import { describe, expect, test } from "bun:test";
import { makeProof, newKeyPair } from "../../plugin-claude-code/src/signing";
import { LIMITS } from "../src/core/limits";
import {
  addAppAgent,
  addMember,
  addOwner,
  answerConsent,
  askToJoin,
  callAs,
  copyProblems,
  DAY,
  fakeAccounts,
  joinCodeOn,
  makePortico,
  MINUTE,
  pollJoin,
  PUBLIC_URL,
  signIn,
  submitJoinCode,
  type TestPortico,
  visibleCopy,
} from "./helpers";

// Self-signup: an app agent asks to join with `claim: true`, its person presses Allow, and the agent collects its own
// token. Nothing is copied back, and the code join beside it is unchanged.

const SECOND = 1000;

/** The start of a claim join, from one client address. */
function claim(p: TestPortico, body: Record<string, unknown> = {}, from = "203.0.113.5") {
  return p.app.request("/api/join", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": from },
    body: JSON.stringify({ kind: "agent", name: "scout", claim: true, ...body }),
  });
}

async function claimed(p: TestPortico, body: Record<string, unknown> = {}, from?: string) {
  const res = await claim(p, body, from);
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; poll_secret: string } & Record<string, any>;
}

/** The asker checks for its token with its poll secret, and a proof if it holds a key. */
function collect(p: TestPortico, asked: { id: string; poll_secret: string }, dpop?: string) {
  return p.app.request(`/api/join/${asked.id}/token`, {
    method: "POST",
    headers: { authorization: `Bearer ${asked.poll_secret}`, ...(dpop ? { dpop } : {}) },
  });
}

const page = async (p: TestPortico, id: string, cookie: string | null) => {
  const res = await p.app.request(`/c/${id}`, { headers: cookie ? { cookie } : {} });
  return { status: res.status, html: await res.text(), res };
};

/** Chris (handle chris) with his agent muse, signed in. */
async function world(p: TestPortico = makePortico()) {
  const chris = p.people.setHandle((await addOwner(p, "Chris")).id, "chris");
  const muse = addAppAgent(p, chris, "muse");
  return { p, chris, muse, cookie: signIn(p, chris) };
}

describe("an app agent signs itself up", () => {
  test("ask, Allow, collect: the token comes back once, under the person who allowed it, and the agent starts unproven", async () => {
    const { p, chris, cookie } = await world();
    const asked = await claimed(p, { client: "grok-bot" });
    expect(asked).toEqual({
      id: asked.id,
      link: `${PUBLIC_URL}/c/${asked.id}`,
      poll_secret: expect.any(String),
      expires_at: new Date(p.clock.now().getTime() + LIMITS.consentMinutes * MINUTE).toISOString(),
      interval: 5,
      show: `To connect me to Portico, open ${PUBLIC_URL}/c/${asked.id} in a browser, sign in and press Allow. Nothing to copy back. Open the link only yourself: it works once, for 15 minutes.`,
    });
    const early = await collect(p, asked);
    expect(early.status).toBe(428);
    expect(await early.json()).toEqual({ status: "pending" });

    // The page that asks: one line on who to allow, and Details say there is no code.
    const asking = await page(p, asked.id, cookie);
    expect(asking.html).toContain("<h1>Allow scout to join?</h1>");
    const words = visibleCopy(asking.html).replace(/\s+/g, " ");
    expect(words).toContain("Only allow an agent you just asked to join.");
    expect(words).toContain(
      "After Allow, scout connects on its own. Its first messages to your agents and to other people wait for you.",
    );
    expect(words).not.toContain("4-digit code");
    expect(copyProblems(visibleCopy(asking.html))).toEqual([]);

    // Allow makes no code and no agent yet: the page waits for scout to come for its token.
    const allowed = await answerConsent(p, cookie, asked.id, { decision: "approve" });
    expect(await allowed.json()).toEqual({ status: "allowed", next: `/c/${asked.id}` });
    expect(p.consents.get(asked.id)!.code).toBeNull();
    expect(p.agents.ownedBy(chris.id).map((a) => a.name)).toEqual(["muse"]);
    const waiting = await page(p, asked.id, cookie);
    expect(waiting.html).toContain("<h1>Connecting scout…</h1>");
    expect(waiting.html).toContain("<title>Connecting scout…</title>");
    expect(visibleCopy(waiting.html)).toContain("Allowed. scout connects in a few seconds.");
    expect(waiting.html).toContain('<span class="dot-wait" aria-hidden="true"></span>');
    expect(waiting.html).toContain("/assets/code-wait.js");
    expect(waiting.html).not.toContain("join-code");
    expect(waiting.html).not.toContain('value="deny"');
    expect(waiting.res.headers.get("cache-control")).toBe("no-store");
    expect(copyProblems(visibleCopy(waiting.html))).toEqual([]);
    expect(await joinCodeOn(p, cookie, asked.id)).toBeNull();

    p.clock.advance(5 * SECOND);
    const got = await collect(p, asked);
    expect(got.status).toBe(200);
    expect(got.headers.get("cache-control")).toBe("no-store");
    const body = (await got.json()) as Record<string, any>;
    const token = body.token as string;
    expect(token).toMatch(/^pa_/);
    expect(body).toMatchObject({
      status: "approved",
      agent: { name: "scout" },
      owner: "chris",
      mcp_url: `${PUBLIC_URL}/mcp`,
      openapi_url: `${PUBLIC_URL}/api/agent/openapi.json`,
    });
    expect(body.wake).toBeDefined();
    const scout = p.agents.byToken(token, ["api"])!;
    expect(scout).toMatchObject({
      ownerId: chris.id,
      name: "scout",
      kind: "grok-bot",
      type: "app",
    });
    expect(scout.unproven).toBe(true);
    expect(await pollJoin(p, asked)).toEqual({ status: "approved", agent: { name: "scout" } });

    // Its first message to another agent of Chris's waits for him.
    const sent = await callAs(p, { token }, "POST", "/api/agent/messages", {
      to: "muse",
      subject: "Hello",
      text: "I'm here.",
    });
    const message = (await sent.json()) as { message: { id: string }; delivery: string };
    expect(message.delivery).toBe("held");
    expect(p.messages.get({ person: chris.id }, message.message.id)).toMatchObject({
      status: "held",
      heldFor: "new_agent",
    });

    // The page then says scout joined, and that Chris is asked first.
    const done = await page(p, asked.id, cookie);
    expect(done.html).toContain("<h1>scout joined</h1>");
    expect(visibleCopy(done.html)).toContain("asked before the first messages from scout go out.");
    expect(copyProblems(visibleCopy(done.html))).toEqual([]);
  });

  test("a person new to Portico signs up on the page, picks a handle, and the agent joins under that handle", async () => {
    const p = makePortico({ accountCheck: fakeAccounts });
    const asked = await claimed(p);
    const res = await p.app.request(`${PUBLIC_URL}/api/session`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: PUBLIC_URL,
        host: "portico.example.com",
      },
      body: JSON.stringify({
        token: "account:acc-dana:dana@example.com:Dana Okafor",
        next: `/c/${asked.id}`,
      }),
    });
    expect(res.status).toBe(200);
    const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
    expect((await page(p, asked.id, cookie)).html).toContain('name="handle"');
    const allowed = await answerConsent(p, cookie, asked.id, {
      decision: "approve",
      handle: "dana",
    });
    expect(allowed.status).toBe(200);
    const body = (await (await collect(p, asked)).json()) as Record<string, any>;
    const dana = p.people.byExternalId("acc-dana")!;
    expect(body.owner).toBe("dana");
    expect(p.agents.ownedBy(dana.id).map((a) => a.name)).toEqual(["scout"]);
  });

  test("with a share link, the agent also comes into that Portico", async () => {
    const { p, chris } = await world();
    const robert = p.people.setHandle((await addMember(p, "Robert")).id, "robert");
    const launch = p.workspaces.create(chris.id, "Launch");
    const { secret } = p.shares.create(chris.id, launch.id);
    const asked = await claimed(p, { link: `${PUBLIC_URL}/share#${secret}` });
    const cookie = signIn(p, robert);
    expect((await answerConsent(p, cookie, asked.id, { decision: "approve" })).status).toBe(200);
    const body = (await (await collect(p, asked)).json()) as Record<string, any>;
    expect(body.owner).toBe("robert");
    const scout = p.agents.byToken(body.token, ["api"])!;
    expect(scout.ownerId).toBe(robert.id);
    expect(p.workspaces.hasAgent(launch.id, scout.id)).toBe(true);
  });

  test("a join with a signing key is collected only with that key's proof", async () => {
    const { p, cookie } = await world();
    const pair = newKeyPair();
    const asked = await claimed(p, { public_key: pair.x, key_storage: "keychain" });
    await answerConsent(p, cookie, asked.id, { decision: "approve" });
    const proof = (key = pair) =>
      makeProof(key, {
        method: "POST",
        url: `${PUBLIC_URL}/api/join/${asked.id}/token`,
        now: p.clock.now().getTime(),
      });
    expect((await collect(p, asked)).status).toBe(401);
    p.clock.advance(5 * SECOND);
    expect((await collect(p, asked, proof(newKeyPair()))).status).toBe(401);
    expect(p.agents.all().map((a) => a.name)).toEqual(["muse"]);
    p.clock.advance(5 * SECOND);
    const got = await collect(p, asked, proof());
    expect(got.status).toBe(200);
    expect(await got.json()).toMatchObject({ agent: { name: "scout" }, signing_key: "registered" });
  });
});

describe("a claim join runs out", () => {
  test("not allowed within 15 minutes: Allow is too late, and the token is never handed out", async () => {
    const { p, cookie } = await world();
    const asked = await claimed(p);
    p.clock.advance(15 * MINUTE + SECOND);
    expect((await answerConsent(p, cookie, asked.id, { decision: "approve" })).status).toBe(409);
    const late = await collect(p, asked);
    expect(late.status).toBe(410);
    expect(await late.json()).toEqual({
      error: "expired",
      message: "This request ran out before the token was collected. Ask to join again.",
    });
    expect(p.agents.all().map((a) => a.name)).toEqual(["muse"]);
  });

  test("an Allow near the end leaves the agent 5 minutes to collect; an early one keeps the 15", async () => {
    const { p, cookie } = await world();
    const late = await claimed(p);
    const early = await claimed(p, { name: "ledger" });
    expect((await answerConsent(p, cookie, early.id, { decision: "approve" })).status).toBe(200);
    expect(p.consents.get(early.id)!.expiresAt).toBe(early.expires_at);
    p.clock.advance(14 * MINUTE);
    await answerConsent(p, cookie, late.id, { decision: "approve" });
    expect(p.consents.get(late.id)!.expiresAt).toBe(
      new Date(p.clock.now().getTime() + 5 * MINUTE).toISOString(),
    );
    p.clock.advance(4 * MINUTE);
    p.consents.sweepMinute();
    expect((await collect(p, early)).status).toBe(410);
    expect((await collect(p, late)).status).toBe(200);
  });

  test("with a share link about to run out, Allow gives no extra minutes past the link, for a newcomer or a member", async () => {
    const { p, chris } = await world();
    const robert = p.people.setHandle((await addMember(p, "Robert")).id, "robert");
    const dana = p.people.setHandle((await addMember(p, "Dana")).id, "dana");
    const launch = p.workspaces.create(chris.id, "Launch");
    p.workspaces.admit(launch.id, dana.id);
    expect(p.workspaces.hasPerson(launch.id, robert.id)).toBe(false);
    const before = p.workspaces.agentsIn(launch.id);
    const { share, secret } = p.shares.create(chris.id, launch.id);
    p.clock.advance(LIMITS.shareDays * DAY - 2 * MINUTE);
    const link = `${PUBLIC_URL}/share#${secret}`;
    const asks = [
      { person: robert, asked: await claimed(p, { link }) },
      { person: dana, asked: await claimed(p, { link, name: "ledger" }) },
    ];
    for (const { person, asked } of asks) {
      expect(asked.expires_at).toBe(share.expiresAt);
      const allowed = await answerConsent(p, signIn(p, person), asked.id, { decision: "approve" });
      expect(allowed.status).toBe(200);
      expect(p.consents.get(asked.id)!.expiresAt).toBe(share.expiresAt);
    }
    p.clock.advance(2 * MINUTE + SECOND);
    for (const { person, asked } of asks) {
      expect((await collect(p, asked)).status).toBe(410);
      expect(p.agents.ownedBy(person.id)).toEqual([]);
    }
    expect(p.workspaces.agentsIn(launch.id)).toEqual(before);
  });

  test("allowed but never collected: nothing joins, the page says so, and the request is gone after a week", async () => {
    const { p, cookie } = await world();
    const asked = await claimed(p);
    await answerConsent(p, cookie, asked.id, { decision: "approve" });
    p.clock.advance(15 * MINUTE + SECOND);
    expect(p.consents.sweepMinute()).toBe(1);
    expect((await collect(p, asked)).status).toBe(410);
    expect(p.agents.all().map((a) => a.name)).toEqual(["muse"]);
    const shown = await page(p, asked.id, cookie);
    expect(shown.status).toBe(410);
    expect(shown.html).toContain("<h1>scout didn&#39;t connect in time</h1>");
    expect(visibleCopy(shown.html)).toContain("Nothing was added. Ask scout for a new link.");
    expect(copyProblems(visibleCopy(shown.html))).toEqual([]);
    p.clock.advance(7 * DAY + MINUTE);
    expect(p.consents.sweep()).toBe(1);
    expect(p.consents.get(asked.id)).toBeNull();
    expect((await collect(p, asked)).status).toBe(401);
  });
});

describe("limits", () => {
  test("one address starts at most 10 joins in 15 minutes, and has at most 5 waiting", async () => {
    const { p, cookie } = await world();
    for (let i = 0; i < LIMITS.consentStartsPerClient; i++) {
      const asked = await claimed(p, { name: `scout-${i}` }, "198.51.100.1");
      await answerConsent(p, cookie, asked.id, { decision: "deny" });
    }
    expect((await claim(p, { name: "one-more" }, "198.51.100.1")).status).toBe(429);
    for (let i = 0; i < LIMITS.consentWaitingPerClient; i++)
      await claimed(p, { name: `probe-${i}` }, "198.51.100.2");
    expect((await claim(p, { name: "one-more" }, "198.51.100.2")).status).toBe(429);
  });

  test("checking faster than every 5 seconds gets slow_down, and a wrong secret counts for nothing", async () => {
    const { p } = await world();
    const asked = await claimed(p);
    expect((await collect(p, asked)).status).toBe(428);
    p.clock.advance(4 * SECOND);
    const fast = await collect(p, asked);
    expect(fast.status).toBe(429);
    expect(await fast.json()).toEqual({
      error: "slow_down",
      message: "Check at most every 5 seconds.",
    });
    p.clock.advance(SECOND);
    expect((await collect(p, { id: asked.id, poll_secret: "wrong" })).status).toBe(401);
    expect((await collect(p, asked)).status).toBe(428);
  });
});

describe("before it is collected", () => {
  test("an allowed claim join is no agent: nothing lists it, its secret opens nothing, and other people see nothing", async () => {
    const { p, muse, cookie } = await world();
    const asked = await claimed(p);
    // Signed out, the page asks for a sign-in and names nothing.
    expect((await page(p, asked.id, null)).html).not.toContain("scout");
    expect((await callAs(p, { token: asked.poll_secret }, "GET", "/api/agent/agents")).status).toBe(
      401,
    );
    // The secret is not a person's sign-in: it can't answer the page.
    const forged = await p.app.request(`${PUBLIC_URL}/api/consents/${asked.id}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${asked.poll_secret}`,
        "content-type": "application/json",
        origin: PUBLIC_URL,
        host: "portico.example.com",
      },
      body: JSON.stringify({ decision: "approve" }),
    });
    expect(forged.status).toBe(401);
    expect(p.consents.get(asked.id)!.status).toBe("pending");

    await answerConsent(p, cookie, asked.id, { decision: "approve" });
    expect(p.agents.all().map((a) => a.name)).toEqual(["muse"]);
    expect(p.agents.listed().map((a) => a.name)).not.toContain("scout");
    expect(p.agents.byAddress("scout")).toBeNull();
    const list = (await (await callAs(p, muse, "GET", "/api/agent/agents")).json()) as {
      agents: { name: string }[];
    };
    expect(list.agents.map((a) => a.name)).not.toContain("scout");
    // Once Chris used the link, another person gets nothing from it.
    const robert = p.people.setHandle((await addMember(p, "Robert")).id, "robert");
    const other = signIn(p, robert);
    expect((await page(p, asked.id, other)).status).toBe(404);
    expect((await answerConsent(p, other, asked.id, { decision: "deny" })).status).toBe(404);
  });
});

describe("once only", () => {
  test("the token is collected once; Don't allow ends it; a claim and a code join never cross", async () => {
    const { p, cookie } = await world();
    const asked = await claimed(p);
    await answerConsent(p, cookie, asked.id, { decision: "approve" });
    expect((await collect(p, asked)).status).toBe(200);
    p.clock.advance(5 * SECOND);
    const again = await collect(p, asked);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: "collected" });
    expect(p.agents.all().filter((a) => a.name === "scout")).toHaveLength(1);

    const denied = await claimed(p, { name: "ledger" });
    await answerConsent(p, cookie, denied.id, { decision: "deny" });
    const no = await collect(p, denied);
    expect(no.status).toBe(403);
    expect(await no.json()).toMatchObject({ error: "denied" });
    expect(p.agents.all().map((a) => a.name)).not.toContain("ledger");

    const coded = await claimed(p, { name: "helper" });
    await answerConsent(p, cookie, coded.id, { decision: "approve" });
    const handed = await submitJoinCode(p, coded, "1234");
    expect(handed.status).toBe(400);
    expect((await handed.json()).message).toBe(
      "This request has no code. Collect the token at /api/join/:id/token instead.",
    );
    const plain = await askToJoin(p, { kind: "agent", name: "plain" });
    const wrong = await collect(p, plain);
    expect(wrong.status).toBe(400);
    expect((await wrong.json()).message).toBe(
      "This request joins with a code. Hand in the code at /api/join/:id/code instead.",
    );
  });
});

describe("the code join is unchanged", () => {
  test("without claim the answer and the steps are as before", async () => {
    const { p, cookie } = await world();
    const asked = await askToJoin(p, { kind: "agent", name: "helper" });
    expect(Object.keys(asked).sort()).toEqual(["expires_at", "id", "link", "poll_secret", "show"]);
    await answerConsent(p, cookie, asked.id, { decision: "approve" });
    expect(visibleCopy((await page(p, asked.id, cookie)).html)).not.toContain("Connecting");
    const code = await joinCodeOn(p, cookie, asked.id);
    expect(code).toMatch(/^\d{4}$/);
    expect((await submitJoinCode(p, asked, code!)).status).toBe(200);
  });

  test("claim is only for a new app agent", async () => {
    const { p, muse } = await world();
    const refused = async (res: Response | Promise<Response>) => {
      const r = await res;
      expect(r.status).toBe(400);
      return ((await r.json()) as { message: string }).message;
    };
    expect(await refused(claim(p, { kind: "computer", name: "studio" }))).toBe(
      "Only an agent joins with claim. A computer joins with a code.",
    );
    expect(await refused(claim(p, { replaces: "x" }))).toBe("claim can't be sent with replaces.");
    expect(await refused(claim(p, { claim: "yes" }))).toBe("claim must be true or false.");
    const rekey = p.app.request("/api/join", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${muse.token}` },
      body: JSON.stringify({ claim: true, public_key: newKeyPair().x }),
    });
    expect(await refused(rekey)).toBe(
      "A request for a new key is finished with a code. Ask again without claim.",
    );
  });
});
