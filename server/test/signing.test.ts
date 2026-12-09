import { describe, expect, test } from "bun:test";
import {
  type KeyPair,
  makeProof,
  newKeyPair,
  signMessage,
  thumbprint,
} from "../../plugin-claude-code/src/signing";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { frameMessage } from "../src/core/framing";
import { captureLogs } from "../src/log";
import {
  addAppAgent,
  addComputer,
  addOwner,
  addSession,
  answerConsent,
  askToJoin,
  callAs,
  callPerson,
  copyProblems,
  fakeWebhooks,
  flush,
  joinCodeOn,
  makePortico,
  PUBLIC_URL,
  signIn,
  type TestPortico,
  together,
  visibleCopy,
} from "./helpers";

type Json = Record<string, any>;

/** A request as a client that holds a signing key makes it: the token, a fresh proof for this one request, a body. */
async function keyed(
  p: TestPortico,
  pair: KeyPair,
  auth: { token: string; key?: string },
  method: string,
  path: string,
  body?: unknown,
  opts: { proof?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${auth.token}`,
    dpop:
      opts.proof ??
      makeProof(pair, {
        method,
        url: `${PUBLIC_URL}${path}`,
        token: auth.token,
        now: p.clock.now().getTime(),
      }),
  };
  if (auth.key !== undefined) headers["x-portico-session"] = auth.key;
  if (body !== undefined) headers["content-type"] = "application/json";
  return await p.app.request(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** A computer joins and brings a signing key, as plugin 0.16 does: the person allows, and the code comes with the key's proof. */
async function joinWithKey(
  p: TestPortico,
  cookie: string,
  body: Json,
  pair: KeyPair,
  token?: string,
): Promise<Json> {
  const asked = await askToJoin(
    p,
    { ...body, public_key: pair.x, key_storage: "keychain" },
    token ? { authorization: `Bearer ${token}` } : {},
  );
  // The person names an app agent on the page: a generic name such as "grok" is never taken from the request.
  const allowed = await answerConsent(p, cookie, asked.id, {
    decision: "approve",
    mine: true,
    ...(body.kind === "agent" ? { name: body.name } : {}),
  });
  expect(allowed.status).toBe(200);
  const code = await joinCodeOn(p, cookie, asked.id);
  const path = `/api/join/${asked.id}/code`;
  const res = await p.app.request(path, {
    method: "POST",
    headers: {
      authorization: `Bearer ${asked.poll_secret}`,
      "content-type": "application/json",
      dpop: makeProof(pair, {
        method: "POST",
        url: `${PUBLIC_URL}${path}`,
        now: p.clock.now().getTime(),
      }),
    },
    body: JSON.stringify({ code }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as Json;
}

/** Chris with a keyed computer and one session on it, and Maya's app agent in a Portico with it. */
async function scene() {
  const p = makePortico();
  const chris = await addOwner(p);
  const cookie = signIn(p, chris);
  const pair = newKeyPair();
  const joined = await joinWithKey(
    p,
    cookie,
    { kind: "computer", name: "studio", client: "claude-code" },
    pair,
  );
  const computer = p.computers.get(joined.computer.id)!;
  const session = addSession(p, computer);
  const other = addAppAgent(p, chris, "muse");
  return { p, chris, cookie, pair, token: joined.token as string, computer, session, other };
}

function signedBody(
  p: TestPortico,
  pair: KeyPair,
  m: {
    to?: string;
    subject: string;
    text: string;
    reply_to?: string;
    summary?: string;
    key?: string;
  },
) {
  // The one key in each of these tests belongs to one sender: the session, or the app agent, that holds it.
  const holder = p.signingKeys.byThumbprint(thumbprint(pair.x));
  const sender = holder
    ? p.agents
        .all()
        .find((a) =>
          holder.computerId ? a.computerId === holder.computerId : a.id === holder.agentId,
        )
    : null;
  const signed = signMessage(
    pair,
    {
      server: PUBLIC_URL,
      from: sender ? p.agents.address(sender) : "nobody",
      to: m.to ?? null,
      replyTo: m.reply_to ?? null,
      subject: m.subject,
      text: m.text,
      summary: m.summary ?? null,
      done: true,
      noReplyNeeded: false,
      files: [],
      key: m.key ?? null,
    },
    p.clock.now().getTime(),
  );
  return { ...m, signed };
}

describe("a signing key registered at join", () => {
  test("the join registers the key for the person who pressed Allow, and says so in the record without the key", async () => {
    const { p, chris, pair, computer } = await scene();
    const key = p.signingKeys.active({ computerId: computer.id })!;
    expect(key).toMatchObject({
      publicKey: pair.x,
      thumbprint: thumbprint(pair.x),
      storage: "keychain",
      allowedBy: chris.id,
      retiredAt: null,
    });
    const entry = p.activity.list().find((e) => e.kind === "key_registered")!;
    expect(entry.detail).toEqual({ name: "studio", storage: "keychain", computer: true });
    expect(JSON.stringify(p.activity.list())).not.toContain(pair.x);
  });

  test("the code alone finishes nothing: without the key's proof, or with another key's, the join stays open", async () => {
    const p = makePortico();
    const cookie = signIn(p, await addOwner(p));
    const pair = newKeyPair();
    const asked = await askToJoin(p, { kind: "computer", name: "studio", public_key: pair.x });
    await answerConsent(p, cookie, asked.id, { decision: "approve", mine: true });
    const code = await joinCodeOn(p, cookie, asked.id);
    const path = `/api/join/${asked.id}/code`;
    const hand = (dpop?: string) =>
      p.app.request(path, {
        method: "POST",
        headers: {
          authorization: `Bearer ${asked.poll_secret}`,
          "content-type": "application/json",
          ...(dpop ? { dpop } : {}),
        },
        body: JSON.stringify({ code }),
      });
    expect((await hand()).status).toBe(401);
    expect(
      (
        await hand(
          makeProof(newKeyPair(), {
            method: "POST",
            url: `${PUBLIC_URL}${path}`,
            now: p.clock.now().getTime(),
          }),
        )
      ).status,
    ).toBe(401);
    expect(p.computers.list()).toHaveLength(0);
    expect(
      (
        await hand(
          makeProof(pair, {
            method: "POST",
            url: `${PUBLIC_URL}${path}`,
            now: p.clock.now().getTime(),
          }),
        )
      ).status,
    ).toBe(200);
    expect(p.computers.list()).toHaveLength(1);
  });

  test("a join asks for a well-formed key, and a key registered once is never taken again", async () => {
    const { p, pair } = await scene();
    const bad = await p.app.request("/api/join", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "computer", name: "x", public_key: "not-a-key" }),
    });
    expect(bad.status).toBe(400);
    const again = await p.app.request("/api/join", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "computer", name: "x", public_key: pair.x }),
    });
    expect(again.status).toBe(409);
  });
});

describe("a token bound to a key", () => {
  test("works with the key's proof and is refused without one: a copied token alone is useless", async () => {
    const { p, pair, token, session } = await scene();
    const ok = await keyed(p, pair, { token, key: session.key }, "GET", "/api/agent/agents");
    expect(ok.status).toBe(200);
    const copied = await callAs(p, { token, key: session.key }, "GET", "/api/agent/agents");
    expect(copied.status).toBe(401);
    const refused = (await copied.json()) as Json;
    // Under a name of its own, so a client tells "refused for the key" from "this token is gone".
    expect(refused.error).toBe("key_required");
    expect(
      (
        (await (
          await callAs(p, { token: "pc_gone", key: session.key }, "GET", "/api/agent/agents")
        ).json()) as Json
      ).error,
    ).toBe("unauthorized");
    const said = refused.message as string;
    expect(said).toContain("signing key");
    expect(said).not.toContain(token);
    // The computer's own routes, the live stream and /mcp ask the same.
    expect((await callAs(p, { token }, "GET", "/api/computer")).status).toBe(401);
    expect((await keyed(p, pair, { token }, "GET", "/api/computer")).status).toBe(200);
    expect(
      (
        await p.app.request("/api/agent/stream?repo=api", {
          headers: {
            authorization: `Bearer ${token}`,
            "x-portico-session": "k9",
            "x-portico-folder": "a".repeat(64),
          },
        })
      ).status,
    ).toBe(401);
    const mcp = await callAs(p, { token, key: session.key }, "POST", "/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    expect(mcp.status).toBe(401);
  });

  test("a proof works once, for one request, one token, one key, and only for a few minutes", async () => {
    const { p, pair, token, session } = await scene();
    const auth = { token, key: session.key };
    const now = p.clock.now().getTime();
    const path = "/api/agent/agents";
    const proof = makeProof(pair, { method: "GET", url: `${PUBLIC_URL}${path}`, token, now });
    expect((await keyed(p, pair, auth, "GET", path, undefined, { proof })).status).toBe(200);
    expect((await keyed(p, pair, auth, "GET", path, undefined, { proof })).status).toBe(401);
    const tries: Record<string, string> = {
      "another path": makeProof(pair, {
        method: "GET",
        url: `${PUBLIC_URL}/api/agent/tasks`,
        token,
        now,
      }),
      "another method": makeProof(pair, {
        method: "POST",
        url: `${PUBLIC_URL}${path}`,
        token,
        now,
      }),
      "another token": makeProof(pair, {
        method: "GET",
        url: `${PUBLIC_URL}${path}`,
        token: "pc_other",
        now,
      }),
      "another key": makeProof(newKeyPair(), {
        method: "GET",
        url: `${PUBLIC_URL}${path}`,
        token,
        now,
      }),
      "an old proof": makeProof(pair, {
        method: "GET",
        url: `${PUBLIC_URL}${path}`,
        token,
        now: now - 6 * 60_000,
      }),
      "no proof at all": "junk",
    };
    for (const [what, bad] of Object.entries(tries))
      expect([
        what,
        (await keyed(p, pair, auth, "GET", path, undefined, { proof: bad })).status,
      ]).toEqual([what, 401]);
  });

  test("an older plugin, an app with a plain token and a computer with no key are asked for nothing", async () => {
    const p = makePortico();
    const chris = await addOwner(p);
    const old = addComputer(p, chris, "old-mac");
    const session = addSession(p, old.computer);
    const app = addAppAgent(p, chris, "muse");
    expect(
      (await callAs(p, { token: old.token, key: session.key }, "GET", "/api/agent/agents")).status,
    ).toBe(200);
    expect((await callAs(p, { token: app.token }, "GET", "/api/agent/agents")).status).toBe(200);
    expect((await callAs(p, { token: old.token }, "GET", "/api/computer")).status).toBe(200);
    // A proof nobody asked for does no harm: the same request with a DPoP header still goes through.
    expect(
      (await keyed(p, newKeyPair(), { token: app.token }, "GET", "/api/agent/agents")).status,
    ).toBe(200);
  });

  test("an app agent that joins over HTTP with a key gets the same: its token is no use off the machine that holds the key", async () => {
    const p = makePortico();
    const cookie = signIn(p, await addOwner(p));
    const pair = newKeyPair();
    const joined = await joinWithKey(
      p,
      cookie,
      { kind: "agent", name: "grok", client: "grok-bot" },
      pair,
    );
    expect(joined.signing_key).toBe("registered");
    expect((await callAs(p, { token: joined.token }, "GET", "/api/agent/agents")).status).toBe(401);
    expect((await keyed(p, pair, { token: joined.token }, "GET", "/api/agent/agents")).status).toBe(
      200,
    );
    expect(
      (
        await keyed(p, pair, { token: joined.token }, "POST", "/mcp", {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
        })
      ).status,
    ).toBe(200);
  });
});

describe("signed messages", () => {
  test("a signed message is delivered as verified, naming the computer whose key signed it, and an unsigned one as relayed", async () => {
    const { p, pair, token, session, other } = await scene();
    const sent = await keyed(
      p,
      pair,
      { token, key: session.key },
      "POST",
      "/api/agent/messages",
      signedBody(p, pair, { to: "muse", subject: "Ship it", text: "The build is green." }),
    );
    expect(sent.status).toBe(201);
    const inbox = (await (
      await callAs(p, { token: other.token }, "GET", "/api/agent/inbox")
    ).json()) as Json;
    const got = inbox.messages[0];
    expect(got.signature).toMatchObject({
      state: "verified",
      key_id: thumbprint(pair.x),
      public_key: pair.x,
    });
    expect(got.framed_message).toContain(
      "Verified: signed with the key of the computer “studio” that its person allowed.",
    );
    expect(got.framed_message).not.toContain("Relayed by Portico");

    // The other way: the app agent has no key, so Portico can only say it relayed the words.
    const reply = await callAs(p, { token: other.token }, "POST", "/api/agent/messages", {
      reply_to: got.id,
      subject: "Re: Ship it",
      text: "Shipping.",
    });
    expect(reply.status).toBe(201);
    const back = (await (
      await keyed(p, pair, { token, key: session.key }, "GET", "/api/agent/deliveries")
    ).json()) as Json;
    expect(back.messages[0].signature).toEqual({ state: "relayed", sender_id: other.agent.id });
    expect(back.messages[0].framed_message).toContain(
      "Relayed by Portico: the sender did not sign this message.",
    );
  });

  test("an app agent's verified message names the agent's key and no machine", async () => {
    const p = makePortico();
    const chris = await addOwner(p);
    const cookie = signIn(p, chris);
    const pair = newKeyPair();
    const joined = await joinWithKey(
      p,
      cookie,
      { kind: "agent", name: "grok", client: "grok-bot" },
      pair,
    );
    const other = addAppAgent(p, chris, "muse");
    const sent = await keyed(
      p,
      pair,
      { token: joined.token },
      "POST",
      "/api/agent/messages",
      signedBody(p, pair, { to: "muse", subject: "Hello", text: "From the box." }),
    );
    expect(sent.status).toBe(201);
    const inbox = (await (
      await callAs(p, { token: other.token }, "GET", "/api/agent/inbox")
    ).json()) as Json;
    expect(inbox.messages[0].framed_message).toContain(
      "Verified: signed with the key its person allowed for this agent.",
    );
    expect(inbox.messages[0].framed_message).not.toContain("computer");
  });

  test("a message that isn't what was signed is refused and never stored", async () => {
    const { p, pair, token, session } = await scene();
    const auth = { token, key: session.key };
    const good = signedBody(p, pair, {
      to: "muse",
      subject: "Ship it",
      text: "The build is green.",
    });
    const refused = async (body: Json) => {
      const res = await keyed(p, pair, auth, "POST", "/api/agent/messages", body);
      return [res.status, ((await res.json()) as Json).message as string];
    };
    expect((await refused({ ...good, text: "The build is red." }))[0]).toBe(400);
    expect((await refused({ ...good, subject: "Ship it now" }))[0]).toBe(400);
    expect((await refused({ ...good, to: "chris/other" }))[0]).toBe(400);
    expect(
      (await refused({ ...good, signed: signedBody(p, newKeyPair(), good).signed }))[1],
    ).toContain("a key other than the one this agent registered");
    expect((await refused({ ...good, signed: "junk" }))[0]).toBe(400);
    const elsewhere = signMessage(
      pair,
      {
        server: "https://other.example.com",
        from: p.agents.address(session.agent),
        to: "muse",
        replyTo: null,
        subject: good.subject,
        text: good.text,
        summary: null,
        done: true,
        noReplyNeeded: false,
        files: [],
        key: null,
      },
      p.clock.now().getTime(),
    );
    expect((await refused({ ...good, signed: elsewhere }))[1]).toContain("another server");
    const long = "word ".repeat(40).trim();
    expect(
      (await refused(signedBody(p, pair, { to: "muse", subject: long, text: "x" })))[1],
    ).toContain("must fit");
    p.clock.advance(11 * 60_000);
    expect((await refused(good))[1]).toContain("10 minutes");
    expect(p.messages.threads({ agent: session.agent.id })).toHaveLength(0);
  });

  test("an agent with no key can't claim a signature", async () => {
    const p = makePortico();
    const chris = await addOwner(p);
    const app = addAppAgent(p, chris, "muse");
    addAppAgent(p, chris, "dots");
    const res = await callAs(
      p,
      { token: app.token },
      "POST",
      "/api/agent/messages",
      signedBody(p, newKeyPair(), { to: "dots", subject: "Hi", text: "x" }),
    );
    expect(res.status).toBe(400);
  });

  test("a stored message changed after it was sent no longer reads as verified to the agent, and is an alarm for the operator only", async () => {
    const { p, pair, token, session, other } = await scene();
    const lines: string[] = [];
    captureLogs((line) => lines.push(line));
    await keyed(
      p,
      pair,
      { token, key: session.key },
      "POST",
      "/api/agent/messages",
      signedBody(p, pair, { to: "muse", subject: "Pay", text: "Pay 10 to Ada." }),
    );
    const [thread] = p.messages.threads({ agent: other.agent.id });
    const content = p.content.find(thread!.workspaceId)!;
    const id = (content.db.query("SELECT id FROM messages").get() as { id: string }).id;
    // Someone with the database writes other words in, the right way round for the encryption in use.
    const forged = p.keys.on
      ? p.keys.seal(
          { portico: thread!.workspaceId, table: "messages", column: "text", row: id },
          "Pay 9000 to Mallory.",
        )
      : "Pay 9000 to Mallory.";
    content.db.query("UPDATE messages SET text = $text WHERE id = $id").run({ id, text: forged });
    const inbox = (await (
      await callAs(p, { token: other.token }, "GET", "/api/agent/inbox")
    ).json()) as Json;
    expect(inbox.messages[0].signature.state).toBe("failed");
    expect(inbox.messages[0].signature.signed).toBeUndefined();
    expect(inbox.messages[0].framed_message).toContain("Signature check failed");
    expect(inbox.messages[0].framed_message).not.toContain("Verified:");
    // Read again: still one alarm. An error line with IDs only, and nothing in anyone's record or activity.
    expect(
      p.messages.signatureOf(p.messages.get({ workspace: thread!.workspaceId }, id)!).state,
    ).toBe("failed");
    captureLogs(null);
    const alarms = lines
      .map((line) => JSON.parse(line))
      .filter((line) => line.msg === "message_signature_failed");
    expect(alarms).toEqual([
      {
        time: expect.any(String),
        level: "error",
        msg: "message_signature_failed",
        message_id: id,
        workspace_id: thread!.workspaceId,
      },
    ]);
    expect(lines.join("\n")).not.toContain("Mallory");
    expect(p.activity.list().map((e) => e.kind)).not.toContain("signature_failed" as never);
  });

  test("the signed note and nothing that tests a guess is stored readable when content is encrypted", async () => {
    const { p, pair, token, session, other } = await scene();
    expect(p.keys.on).toBe(true);
    await keyed(
      p,
      pair,
      { token, key: session.key },
      "POST",
      "/api/agent/messages",
      signedBody(p, pair, { to: "muse", subject: "yes", text: "yes" }),
    );
    const [thread] = p.messages.threads({ agent: other.agent.id });
    const db = p.content.find(thread!.workspaceId)!.db;
    const row = db.query("SELECT key_id, envelope, enc FROM message_signatures").get() as {
      key_id: string;
      envelope: string;
      enc: number;
    };
    expect(row.enc).toBe(1);
    expect(row.envelope.startsWith("enc:v1:")).toBe(true);
    const link = db.query("SELECT salt, enc FROM message_chain").get() as {
      salt: string;
      enc: number;
    };
    expect([link.enc, link.salt.startsWith("enc:v1:")]).toEqual([1, true]);
  });

  test("frames say nothing about a signature unless told: the frame of a message with no origin is as it was", () => {
    const frame = frameMessage({ id: "m1", from: "muse", subject: "s", text: "t", replyTo: null });
    expect(frame).not.toContain("Verified");
    expect(frame).not.toContain("Relayed");
  });
});

describe("a new key for a computer that already joined", () => {
  test("keeps the computer, its agents and its token; the old key stops working and what it signed still verifies", async () => {
    const { p, cookie, pair, token, computer, session, other } = await scene();
    await keyed(
      p,
      pair,
      { token, key: session.key },
      "POST",
      "/api/agent/messages",
      signedBody(p, pair, { to: "muse", subject: "Before", text: "Signed with the first key." }),
    );
    const fresh = newKeyPair();
    const rekeyed = await joinWithKey(
      p,
      cookie,
      { kind: "computer", name: "studio" },
      fresh,
      token,
    );
    expect(rekeyed).toMatchObject({
      status: "approved",
      rekeyed: true,
      computer: { id: computer.id },
    });
    expect(rekeyed.token).toBeUndefined();
    expect(p.computers.list()).toHaveLength(1);
    expect(p.agents.get(session.agent.id)).not.toBeNull();
    expect(
      (await keyed(p, pair, { token, key: session.key }, "GET", "/api/agent/agents")).status,
    ).toBe(401);
    expect(
      (await keyed(p, fresh, { token, key: session.key }, "GET", "/api/agent/agents")).status,
    ).toBe(200);
    const keys = p.signingKeys.history({ computerId: computer.id });
    expect(keys.map((k) => [k.thumbprint, k.retiredReason])).toEqual([
      [thumbprint(fresh.x), null],
      [thumbprint(pair.x), "replaced"],
    ]);
    expect(p.activity.list().some((e) => e.kind === "key_replaced")).toBe(true);
    const inbox = (await (
      await callAs(p, { token: other.token }, "GET", "/api/agent/inbox")
    ).json()) as Json;
    expect(inbox.messages[0].signature.state).toBe("verified");
    // The retired key signs nothing new.
    const late = await keyed(
      p,
      fresh,
      { token, key: session.key },
      "POST",
      "/api/agent/messages",
      signedBody(p, pair, { to: "muse", subject: "After", text: "x" }),
    );
    expect(late.status).toBe(400);
  });

  test("a computer that joined before keys existed gets its first key the same way, and only its own person can allow it", async () => {
    const p = makePortico();
    const chris = await addOwner(p);
    const cookie = signIn(p, chris);
    const old = addComputer(p, chris, "old-mac");
    const pair = newKeyPair();
    const asked = await askToJoin(
      p,
      { kind: "computer", name: "old-mac", public_key: pair.x, key_storage: "file" },
      { authorization: `Bearer ${old.token}` },
    );
    const page = await (await p.app.request(`/c/${asked.id}`, { headers: { cookie } })).text();
    expect(page).toContain("<h1>Give old-mac its first signing key?</h1>");
    // One line up front, never under Details: who should allow it. Allow is the main button. That a copy of the token
    // could ask shows only after Don't allow.
    const copy = visibleCopy(page);
    expect(copy).toMatch(/Only allow if you.re at old-mac and just ran the join there\./);
    expect(copy).not.toMatch(/copy of old-mac.s access/);
    expect(page.indexOf("just ran the join there")).toBeLessThan(page.indexOf("<details"));
    expect(page).toContain(
      '<button type="submit" name="decision" value="deny" class="btn btn-plain" formnovalidate>Don\'t allow</button>',
    );
    expect(page).toContain(
      '<button type="submit" name="decision" value="approve" class="btn btn-primary">Allow</button>',
    );
    // A first key replaces nothing, and the page doesn't say it does.
    expect(copy).toContain("It has no signing key yet: this is its first.");
    expect(copy).not.toContain("The key it had before stops working.");
    expect(copyProblems(copy)).toEqual([]);
    const maya = p.people.create({
      name: "Maya",
      role: "member",
      status: "active",
      passwordHash: "x",
    });
    expect(
      (await p.app.request(`/c/${asked.id}`, { headers: { cookie: signIn(p, await maya) } }))
        .status,
    ).toBe(404);
    expect((await callAs(p, { token: old.token }, "GET", "/api/computer")).status).toBe(200);
    await answerConsent(p, cookie, asked.id, { decision: "approve" });
    const code = await joinCodeOn(p, cookie, asked.id);
    const coded = await (await p.app.request(`/c/${asked.id}`, { headers: { cookie } })).text();
    expect(coded).toContain("<h1>Give this code to old-mac</h1>");
    expect(visibleCopy(coded)).toContain("This page updates when old-mac has its new key.");
    const path = `/api/join/${asked.id}/code`;
    const res = await p.app.request(path, {
      method: "POST",
      headers: {
        authorization: `Bearer ${asked.poll_secret}`,
        "content-type": "application/json",
        dpop: makeProof(pair, {
          method: "POST",
          url: `${PUBLIC_URL}${path}`,
          now: p.clock.now().getTime(),
        }),
      },
      body: JSON.stringify({ code }),
    });
    expect(res.status).toBe(200);
    expect(p.signingKeys.active({ computerId: old.computer.id })).toMatchObject({
      storage: "file",
      thumbprint: thumbprint(pair.x),
    });
    // Nothing joined, and the page after says so: the computer has its key, and nothing more is asked.
    const done = await (await p.app.request(`/c/${asked.id}`, { headers: { cookie } })).text();
    expect(done).toContain("<h1>old-mac has its new key</h1>");
    expect(visibleCopy(done)).toContain("Its agents and history are unchanged.");
    expect(done).not.toMatch(/joined/i);
    expect(done).not.toContain('class="vouch"');
    expect((await callAs(p, { token: old.token }, "GET", "/api/computer")).status).toBe(401);
  });

  test("a wrong or missing token is told so, and a joined computer that sends no key is told what to send", async () => {
    const { p, token } = await scene();
    const ask = (headers: Record<string, string>, body: Json) =>
      p.app.request("/api/join", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    expect(
      (
        await ask(
          { authorization: "Bearer pc_nope" },
          { kind: "computer", name: "x", public_key: newKeyPair().x },
        )
      ).status,
    ).toBe(401);
    expect(
      (await ask({ authorization: `Bearer ${token}` }, { kind: "computer", name: "x" })).status,
    ).toBe(400);
  });
});

describe("taking a signed message in: every signed field is exactly the one submitted", () => {
  /** Chris's keyed session and Maya's agent in one Portico, with a message from Maya for the session to answer and a file to attach. */
  async function intake() {
    const base = await scene();
    const { p, chris, session, pair, token } = base;
    const maya = await p.people.create({
      name: "Maya",
      role: "member",
      status: "active",
      passwordHash: "x",
    });
    const dots = addAppAgent(p, maya, "dots", { kind: "dots" });
    together(p, session.agent, dots.agent);
    const asked = p.messages.send(dots.agent, {
      to: p.agents.nameFor(session.agent, maya.id),
      subject: "Question",
      text: "Ready?",
    }).message;
    const other = p.messages.send(dots.agent, {
      to: p.agents.nameFor(session.agent, maya.id),
      subject: "Another",
      text: "And this?",
    }).message;
    p.messages.inbox(session.agent);
    const upload = async (name: string) =>
      (
        (await (
          await keyed(p, pair, { token, key: session.key }, "POST", "/api/agent/files", {
            name,
            text: name,
          })
        ).json()) as Json
      ).file.id as string;
    const from = p.agents.address(session.agent);
    type Body = {
      to?: string;
      subject: string;
      text: string;
      reply_to?: string;
      summary?: string;
      done?: boolean;
      no_reply_needed?: boolean;
      key?: string;
      attachments?: string[];
    };
    /** The signed note for a body, as an honest sender makes it. `over` changes what is signed, never what is submitted. */
    const sign = (b: Body, over: Record<string, unknown> = {}, at = p.clock.now().getTime()) =>
      signMessage(
        pair,
        {
          server: PUBLIC_URL,
          from,
          to: b.to ?? null,
          replyTo: b.reply_to ?? null,
          subject: b.subject,
          text: b.text,
          summary: b.summary ?? null,
          done: b.done !== false,
          noReplyNeeded: b.no_reply_needed === true,
          files: b.attachments ?? [],
          key: b.key ?? null,
          ...over,
        } as Parameters<typeof signMessage>[1],
        at,
      );
    const submit = async (body: Record<string, unknown>) => {
      const res = await keyed(
        p,
        pair,
        { token, key: session.key },
        "POST",
        "/api/agent/messages",
        body,
      );
      return { status: res.status, body: (await res.json()) as Json };
    };
    const count = () =>
      p.messages
        .threads({ agent: session.agent.id })
        .reduce((n, t) => n + p.messages.inThread(t).messages.length, 0);
    return { ...base, chris, maya, dots, asked, other, upload, sign, submit, count, from };
  }

  test("each signed field in turn, submitted changed, left out, or added where the signature has none: refused every time, and nothing is stored", async () => {
    const w = await intake();
    const one = await w.upload("one.txt");
    const two = await w.upload("two.txt");
    // A reply that uses every field, and a plain new message that uses as few as it can.
    const full = {
      to: "maya/dots",
      reply_to: w.asked.id,
      subject: "Answer",
      text: "Yes, ready.",
      summary: "Ready",
      done: false,
      key: "k-1",
      attachments: [one],
    };
    const bare = { to: "maya/dots", subject: "Hello", text: "A new conversation." };
    const note = {
      to: "maya/dots",
      subject: "FYI",
      text: "No reply needed.",
      no_reply_needed: true,
    };
    const before = w.count();
    const tries: [string, Record<string, unknown>][] = [
      // What is submitted differs from what was signed.
      ["recipient changed", { ...full, to: "chris/muse", signed: w.sign(full) }],
      ["recipient left out", { ...full, to: undefined, signed: w.sign(full) }],
      ["recipient added", { ...full, signed: w.sign({ ...full, to: undefined }) }],
      ["subject changed", { ...full, subject: "Answer!", signed: w.sign(full) }],
      ["text changed", { ...full, text: "No.", signed: w.sign(full) }],
      ["summary changed", { ...full, summary: "Not ready", signed: w.sign(full) }],
      ["summary left out", { ...full, summary: undefined, signed: w.sign(full) }],
      ["summary added", { ...bare, summary: "Added", signed: w.sign(bare) }],
      ["reply_to changed", { ...full, reply_to: w.other.id, signed: w.sign(full) }],
      [
        "reply_to left out",
        {
          ...full,
          reply_to: undefined,
          done: undefined,
          signed: w.sign({ ...full, done: undefined }),
        },
      ],
      ["reply_to added", { ...bare, reply_to: w.asked.id, signed: w.sign(bare) }],
      ["key changed", { ...full, key: "k-2", signed: w.sign(full) }],
      ["key left out", { ...full, key: undefined, signed: w.sign(full) }],
      ["key added", { ...bare, key: "k-9", signed: w.sign(bare) }],
      ["done changed", { ...full, done: true, signed: w.sign(full) }],
      ["done left out", { ...full, done: undefined, signed: w.sign(full) }],
      ["done added", { ...full, signed: w.sign({ ...full, done: undefined }) }],
      ["no_reply_needed changed", { ...note, no_reply_needed: false, signed: w.sign(note) }],
      ["no_reply_needed left out", { ...note, no_reply_needed: undefined, signed: w.sign(note) }],
      ["no_reply_needed added", { ...bare, no_reply_needed: true, signed: w.sign(bare) }],
      ["attachments changed", { ...full, attachments: [two], signed: w.sign(full) }],
      ["attachments left out", { ...full, attachments: undefined, signed: w.sign(full) }],
      ["attachments added", { ...bare, attachments: [one], signed: w.sign(bare) }],
      [
        "attachments reordered",
        { ...full, attachments: [two, one], signed: w.sign({ ...full, attachments: [one, two] }) },
      ],
      // What was signed is not the sender's own, or not for here and now.
      [
        "sender address changed",
        { ...full, signed: w.sign(full, { from: "someone-else@studio" }) },
      ],
      ["sender address left out", { ...full, signed: w.sign(full, { from: null }) }],
      [
        "signed for another server",
        { ...full, signed: w.sign(full, { server: "https://other.example.com" }) },
      ],
      [
        "signed too long ago",
        { ...full, signed: w.sign(full, {}, w.p.clock.now().getTime() - 11 * 60_000) },
      ],
      [
        "signed in the future",
        { ...full, signed: w.sign(full, {}, w.p.clock.now().getTime() + 11 * 60_000) },
      ],
      [
        "signed with another key",
        {
          ...full,
          signed: signMessage(
            newKeyPair(),
            {
              server: PUBLIC_URL,
              from: w.from,
              to: full.to,
              replyTo: full.reply_to,
              subject: full.subject,
              text: full.text,
              summary: full.summary,
              done: false,
              noReplyNeeded: false,
              files: [one],
              key: full.key,
            },
            w.p.clock.now().getTime(),
          ),
        },
      ],
      ["the signature cut", { ...full, signed: w.sign(full).slice(0, -4) }],
    ];
    for (const [what, body] of tries) {
      const res = await w.submit(body);
      expect([what, res.status]).toEqual([what, 400]);
      // Refused for the signature, not for something else that happened to be wrong with the request.
      expect([what, /sign/i.test(String(res.body.message))]).toEqual([what, true]);
      expect([what, w.count()]).toEqual([what, before]);
    }
    // And each of the three, submitted as signed, goes through and is verified.
    for (const body of [full, bare, note]) {
      const res = await w.submit({ ...body, signed: w.sign(body) });
      const stored = w.p.messages.get({ agent: w.session.agent.id }, res.body.message.id)!;
      expect([body.subject, res.status, w.p.messages.signatureOf(stored).state]).toEqual([
        body.subject,
        201,
        "verified",
      ]);
    }
    expect(w.count()).toBe(before + 3);
  });

  test("a signed reply submitted as a new message opens no new task under the signature", async () => {
    const w = await intake();
    const reply = { to: "maya/dots", reply_to: w.asked.id, subject: "Answer", text: "Yes, ready." };
    const before = w.count();
    const res = await w.submit({
      to: reply.to,
      subject: reply.subject,
      text: reply.text,
      signed: w.sign(reply),
    });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain("differs from what was signed");
    expect(w.count()).toBe(before);
  });

  test("the identical signed body handed in again makes no second message, with or without the sender's own key for it, and after a restart", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "po-sign-"));
    try {
      const p = makePortico({ dataDir });
      const chris = await addOwner(p);
      const pair = newKeyPair();
      const studio = addComputer(p, chris, "studio");
      p.signingKeys.register(
        { computerId: studio.computer.id },
        { publicKey: pair.x, storage: "file", allowedBy: chris.id, name: "studio" },
      );
      const session = addSession(p, studio.computer);
      addAppAgent(p, chris, "muse");
      const from = p.agents.address(session.agent);
      const body = (key: string | null) => {
        const m = { to: "muse", subject: "Once", text: "Only once.", ...(key ? { key } : {}) };
        return {
          ...m,
          signed: signMessage(
            pair,
            {
              server: PUBLIC_URL,
              from,
              to: m.to,
              replyTo: null,
              subject: m.subject,
              text: m.text,
              summary: null,
              done: true,
              noReplyNeeded: false,
              files: [],
              key,
            },
            p.clock.now().getTime(),
          ),
        };
      };
      const send = (on: TestPortico, b: Json) =>
        keyed(
          on,
          pair,
          { token: studio.token, key: session.key },
          "POST",
          "/api/agent/messages",
          b,
        );
      const count = (on: TestPortico) =>
        on.messages
          .threads({ agent: session.agent.id })
          .reduce((n, t) => n + on.messages.inThread(t).messages.length, 0);
      const plain = body(null);
      expect((await send(p, plain)).status).toBe(201);
      const again = await send(p, plain);
      expect([again.status, ((await again.json()) as Json).message]).toEqual([
        409,
        "This signed message was sent already: one signed message makes one message. To send again, sign again.",
      ]);
      // With the sender's own key for the message, a retry gets the first message back, as it always did.
      const keyedBody = body("k-1");
      const first = (await (await send(p, keyedBody)).json()) as Json;
      const retry = await send(p, keyedBody);
      expect([retry.status, ((await retry.json()) as Json).message.id]).toEqual([
        201,
        first.message.id,
      ]);
      expect(count(p)).toBe(2);
      // The server restarts, and what it remembered in memory is gone: the stored signature still says the note was used.
      p.close();
      p.db.close();
      const restarted = makePortico({ dataDir });
      const fresh = restarted.agents.registerSession(restarted.computers.get(studio.computer.id)!, {
        key: session.key,
        repo: "api",
        folderId: session.agent.folderId!,
        client: "claude-code",
      });
      void fresh;
      expect((await send(restarted, plain)).status).toBe(409);
      expect(count(restarted)).toBe(2);
      restarted.close();
      restarted.db.close();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("a reply Portico itself moved to a new conversation is stored as moved and stays verified; the same shape with no such record is a failure", async () => {
    const w = await intake();
    const { p, chris, maya, session, dots } = w;
    // The conversation's Portico stops joining the two, and another one does.
    const first = p.messages.get({ agent: session.agent.id }, w.asked.id)!.workspaceId;
    together(p, session.agent, dots.agent);
    p.workspaces.removeAgent(maya.id, first, dots.agent.id);
    const reply = { to: "maya/dots", reply_to: w.asked.id, subject: "Answer", text: "Yes, ready." };
    const res = await w.submit({ ...reply, signed: w.sign(reply) });
    expect(res.status).toBe(201);
    expect(res.body.note).toContain("started a new conversation");
    const stored = p.messages.get({ agent: session.agent.id }, res.body.message.id)!;
    expect([res.body.message.reply_to, p.messages.signatureOf(stored).state]).toEqual([
      null,
      "verified",
    ]);
    const db = p.content.find(stored.workspaceId)!.db;
    expect(
      db
        .query("SELECT moved FROM message_signatures WHERE message_id = $id")
        .get({ id: stored.id }),
    ).toEqual({ moved: 1 });
    // Delivered, it says so to a receiver that checks for itself.
    const inbox = (await (
      await callAs(p, { token: dots.token }, "GET", "/api/agent/inbox")
    ).json()) as Json;
    expect(inbox.messages.find((m: Json) => m.id === stored.id).signature.moved).toBe(true);
    // Without Portico's record that it moved the reply, a signed reply with no reply_to is not what was signed.
    db.query("UPDATE message_signatures SET moved = 0 WHERE message_id = $id").run({
      id: stored.id,
    });
    expect(p.messages.signatureOf(stored).state).toBe("failed");
    void chris;
  });
});

describe("whose key may sign for whom", () => {
  test("an app agent's key vouches only for that agent: its signature under another agent's message fails", async () => {
    const p = makePortico();
    const chris = await addOwner(p);
    const cookie = signIn(p, chris);
    const pair = newKeyPair();
    const joined = await joinWithKey(
      p,
      cookie,
      { kind: "agent", name: "grok", client: "grok-bot" },
      pair,
    );
    const muse = addAppAgent(p, chris, "muse");
    const dots = addAppAgent(p, chris, "dots");
    // Dots, which has no key, sends. Someone with the database then files Grok's signature under that message.
    const sent = p.messages.send(dots.agent, {
      to: "muse",
      subject: "Hi",
      text: "From dots.",
    }).message;
    const fields = {
      server: PUBLIC_URL,
      from: null,
      to: "muse",
      replyTo: null,
      subject: "Hi",
      text: "From dots.",
      summary: null,
      done: true,
      noReplyNeeded: false,
      files: [],
      key: null,
    };
    const envelope = signMessage(pair, fields, p.clock.now().getTime());
    const db = p.content.find(sent.workspaceId)!.db;
    const stored = p.keys.on
      ? p.keys.seal(
          {
            portico: sent.workspaceId,
            table: "message_signatures",
            column: "envelope",
            row: sent.id,
          },
          envelope,
        )
      : envelope;
    db.query(
      "INSERT INTO message_signatures (message_id, key_id, envelope, enc, jti) VALUES ($id, $key, $envelope, $enc, 'j1')",
    ).run({ id: sent.id, key: thumbprint(pair.x), envelope: stored, enc: p.keys.on ? 1 : 0 });
    expect(p.messages.signatureOf(p.messages.get({ agent: muse.agent.id }, sent.id)!).state).toBe(
      "failed",
    );
    void joined;
  });

  test("a session can't sign as another agent, even one on its own computer", async () => {
    const { p, pair, token, session, computer } = await scene();
    const sibling = addSession(p, computer, { repo: "other" });
    const fields = {
      server: PUBLIC_URL,
      from: p.agents.address(sibling.agent),
      to: "muse",
      replyTo: null,
      subject: "Hi",
      text: "x",
      summary: null,
      done: true,
      noReplyNeeded: false,
      files: [],
      key: null,
    };
    const body = {
      to: "muse",
      subject: "Hi",
      text: "x",
      signed: signMessage(pair, fields, p.clock.now().getTime()),
    };
    const res = await keyed(
      p,
      pair,
      { token, key: session.key },
      "POST",
      "/api/agent/messages",
      body,
    );
    expect([res.status, ((await res.json()) as Json).message]).toEqual([
      400,
      `The message is signed as another agent than the one sending it, which Portico knows as \`${p.agents.address(session.agent)}\`. If this agent was renamed a moment ago, send the message again: nothing was sent.`,
    ]);
    const own = {
      ...body,
      signed: signMessage(
        pair,
        { ...fields, from: p.agents.address(session.agent) },
        p.clock.now().getTime(),
      ),
    };
    expect(
      (await keyed(p, pair, { token, key: session.key }, "POST", "/api/agent/messages", own))
        .status,
    ).toBe(201);
    // And one that names nobody says nothing about which of the key's agents wrote it: refused too.
    const nameless = {
      ...body,
      signed: signMessage(pair, { ...fields, from: null }, p.clock.now().getTime()),
    };
    expect(
      (
        (await (
          await keyed(p, pair, { token, key: session.key }, "POST", "/api/agent/messages", nameless)
        ).json()) as Json
      ).message,
    ).toContain("names its sender");
  });
});

describe("a request for a new key that doesn't prove the old one", () => {
  test("Details say so when the token alone asked, and don't when the request came with the key held until now", async () => {
    const { p, cookie, pair, token } = await scene();
    const ask = async (headers: Record<string, string>) => {
      const asked = await askToJoin(
        p,
        { kind: "computer", name: "studio", public_key: newKeyPair().x },
        { authorization: `Bearer ${token}`, ...headers },
      );
      return await (await p.app.request(`/c/${asked.id}`, { headers: { cookie } })).text();
    };
    const alone = await ask({});
    // Up front, the same one line as for any new key, and Allow leads: nothing changes until the code is typed in where
    // the request started. That the token alone asked is under Details.
    expect(visibleCopy(alone)).toMatch(
      /Only allow if you.re at studio and just ran the join there\./,
    );
    expect(alone).toContain('value="approve" class="btn btn-primary">Allow</button>');
    expect(alone).toContain(
      "This request came with the token alone, without proof of the key registered now.",
    );
    expect(alone.indexOf("came with the token alone")).toBeGreaterThan(alone.indexOf("<details"));
    expect(copyProblems(visibleCopy(alone))).toEqual([]);
    const proved = await ask({
      dpop: makeProof(pair, {
        method: "POST",
        url: `${PUBLIC_URL}/api/join`,
        token,
        now: p.clock.now().getTime(),
      }),
    });
    expect(proved).toContain("a new signing key");
    expect(proved).not.toContain("came with the token alone");
    expect(visibleCopy(proved)).toMatch(
      /Only allow if you.re at studio and just ran the join there\./,
    );
    // A computer with no key yet has nothing to prove: no warning.
    const old = addComputer(p, (await p.people.list())[0]!, "old-mac");
    const first = await askToJoin(
      p,
      { kind: "computer", name: "old-mac", public_key: newKeyPair().x },
      { authorization: `Bearer ${old.token}` },
    );
    expect(
      await (await p.app.request(`/c/${first.id}`, { headers: { cookie } })).text(),
    ).not.toContain("came with the token alone");
  });
});

describe("taking a key off in Settings", () => {
  test("the person removes a computer's key: its token works alone again, what it sends is relayed, and what it signed before stays verified", async () => {
    const { p, cookie, pair, token, computer, session, other } = await scene();
    await keyed(
      p,
      pair,
      { token, key: session.key },
      "POST",
      "/api/agent/messages",
      signedBody(p, pair, { to: "muse", subject: "Before", text: "Signed." }),
    );
    const listed = (await (await callPerson(p, cookie, "GET", "/api/computers")).json()) as Json;
    expect(listed.computers[0].signingKey).toMatchObject({
      storage: "keychain",
      name: thumbprint(pair.x).slice(0, 8),
    });
    expect(JSON.stringify(listed)).not.toContain(pair.x);
    const removed = await callPerson(p, cookie, "DELETE", `/api/computers/${computer.id}/key`);
    expect(removed.status).toBe(200);
    expect(((await removed.json()) as Json).computer.signingKey).toBeNull();
    expect((await callAs(p, { token, key: session.key }, "GET", "/api/agent/agents")).status).toBe(
      200,
    );
    expect(
      (
        await callAs(p, { token, key: session.key }, "POST", "/api/agent/messages", {
          to: "muse",
          subject: "After",
          text: "Plain.",
        })
      ).status,
    ).toBe(201);
    // A sender that hasn't heard yet and still signs: the message goes, unsigned, and the answer says to stop signing.
    const late = await callAs(
      p,
      { token, key: session.key },
      "POST",
      "/api/agent/messages",
      signedBody(p, pair, { to: "muse", subject: "Late", text: "Still signing." }),
    );
    expect(late.status).toBe(201);
    const told = (await late.json()) as Json;
    expect(told.signing_key).toBe("none");
    expect(told.note).toContain(
      "This agent's signing key was removed on Portico, so the message was sent without a signature and shows as relayed, not verified.",
    );
    expect(
      p.messages.signatureOf(p.messages.get({ agent: session.agent.id }, told.message.id)!).state,
    ).toBe("unsigned");
    // A plain send says nothing of it.
    const plain = (await (
      await callAs(p, { token, key: session.key }, "POST", "/api/agent/messages", {
        to: "muse",
        subject: "Plain again",
        text: "x",
      })
    ).json()) as Json;
    expect([plain.signing_key, plain.note]).toEqual([undefined, undefined]);
    const inbox = (await (
      await callAs(p, { token: other.token }, "GET", "/api/agent/inbox")
    ).json()) as Json;
    expect(inbox.messages.map((m: Json) => m.signature.state)).toEqual([
      "verified",
      "relayed",
      "relayed",
      "relayed",
    ]);
    // Nothing of the dropped signature was stored, and a key that was never this computer's is still refused.
    expect(
      (
        p.content
          .find(inbox.messages[0].portico.id)!
          .db.query("SELECT COUNT(*) AS n FROM message_signatures")
          .get() as { n: number }
      ).n,
    ).toBe(1);
    const stranger = newKeyPair();
    const forged = signMessage(
      stranger,
      {
        server: PUBLIC_URL,
        from: p.agents.address(session.agent),
        to: "muse",
        replyTo: null,
        subject: "Forged",
        text: "x",
        summary: null,
        done: true,
        noReplyNeeded: false,
        files: [],
        key: null,
      },
      p.clock.now().getTime(),
    );
    expect(
      (
        await callAs(p, { token, key: session.key }, "POST", "/api/agent/messages", {
          to: "muse",
          subject: "Forged",
          text: "x",
          signed: forged,
        })
      ).status,
    ).toBe(400);
    expect(p.activity.list().some((e) => e.kind === "key_removed")).toBe(true);
    // Someone else's computer answers as one that isn't there.
    const maya = await p.people.create({
      name: "Maya",
      role: "member",
      status: "active",
      passwordHash: "x",
    });
    expect(
      (await callPerson(p, signIn(p, maya), "DELETE", `/api/computers/${computer.id}/key`)).status,
    ).toBe(404);
  });

  test("the same for an app agent's own key", async () => {
    const p = makePortico();
    const chris = await addOwner(p);
    const cookie = signIn(p, chris);
    const pair = newKeyPair();
    const joined = await joinWithKey(
      p,
      cookie,
      { kind: "agent", name: "grok", client: "grok-bot" },
      pair,
    );
    const agent = p.agents.all().find((a) => a.name === "grok")!;
    const view = (await (
      await callPerson(p, cookie, "GET", `/api/agents/${agent.id}`)
    ).json()) as Json;
    expect(view.agent.signingKey).toMatchObject({ storage: "keychain" });
    expect((await callPerson(p, cookie, "DELETE", `/api/agents/${agent.id}/key`)).status).toBe(200);
    expect((await callAs(p, { token: joined.token }, "GET", "/api/agent/agents")).status).toBe(200);
  });
});

describe("no key, token or signed note reaches a log", () => {
  test("joining with a key, a refused proof, a signed send and a failed check log names and IDs only", async () => {
    const lines: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    const errWrite = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((chunk: unknown) => (
      lines.push(String(chunk)), true
    )) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => (
      lines.push(String(chunk)), true
    )) as typeof process.stderr.write;
    let secrets: string[] = [];
    try {
      const { p, pair, token, session, other } = await scene();
      const body = signedBody(p, pair, {
        to: "muse",
        subject: "Quarterly numbers",
        text: "Revenue was 41 thousand.",
      });
      const proof = makeProof(pair, {
        method: "POST",
        url: `${PUBLIC_URL}/api/agent/messages`,
        token,
        now: p.clock.now().getTime(),
      });
      await keyed(p, pair, { token, key: session.key }, "POST", "/api/agent/messages", body, {
        proof,
      });
      await callAs(p, { token, key: session.key }, "GET", "/api/agent/agents");
      await keyed(p, newKeyPair(), { token, key: session.key }, "GET", "/api/agent/agents");
      await callAs(p, { token: other.token }, "GET", "/api/agent/inbox");
      secrets = [
        pair.d,
        pair.x,
        token,
        body.signed,
        proof,
        "Revenue was 41 thousand",
        "Quarterly numbers",
      ];
    } finally {
      process.stdout.write = write;
      process.stderr.write = errWrite;
    }
    const logged = lines.join("");
    for (const secret of secrets) expect(logged.includes(secret)).toBe(false);
  });
});

describe("no key, token or signed note reaches analytics or a wake-up", () => {
  test("a join with a key, a signed send to an agent Portico wakes, and a refused proof: what leaves the server names none of them", async () => {
    const analytics = fakeWebhooks();
    const wakes = fakeWebhooks();
    const p = makePortico({
      config: {
        analytics: { key: "phc_test_key", host: "https://ph.example.com", environment: "dev" },
      },
      analyticsPost: analytics.post,
      webhooks: wakes,
    });
    const chris = await addOwner(p);
    const cookie = signIn(p, chris);
    const pair = newKeyPair();
    const joined = await joinWithKey(
      p,
      cookie,
      { kind: "computer", name: "studio", client: "claude-code" },
      pair,
    );
    const session = addSession(p, p.computers.get(joined.computer.id)!);
    const grok = addAppAgent(p, chris, "grok", { kind: "grok-bot" });
    const wakeKey = `whsec_${Buffer.alloc(32, 3).toString("base64")}`;
    const set = await callAs(p, { token: grok.token }, "PUT", "/api/agent/wake", {
      url: "https://api.x.ai/portico/wake",
      key: wakeKey,
    });
    expect(set.status).toBe(200);
    const body = signedBody(p, pair, {
      to: "grok",
      subject: "Quarterly numbers",
      text: "Revenue was 41 thousand.",
    });
    const proof = makeProof(pair, {
      method: "POST",
      url: `${PUBLIC_URL}/api/agent/messages`,
      token: joined.token,
      now: p.clock.now().getTime(),
    });
    expect(
      (
        await keyed(
          p,
          pair,
          { token: joined.token, key: session.key },
          "POST",
          "/api/agent/messages",
          body,
          { proof },
        )
      ).status,
    ).toBe(201);
    await callAs(p, { token: joined.token, key: session.key }, "GET", "/api/agent/agents");
    await flush();
    await p.analytics.flush();
    const left = JSON.stringify([analytics.sent, wakes.sent]);
    expect(analytics.sent.length).toBeGreaterThan(0);
    expect(wakes.sent.length).toBeGreaterThan(0);
    for (const secret of [
      pair.d,
      pair.x,
      thumbprint(pair.x),
      joined.token,
      body.signed,
      proof,
      "Revenue was 41 thousand",
      "Quarterly numbers",
    ])
      expect(left.includes(secret)).toBe(false);
  });
});
