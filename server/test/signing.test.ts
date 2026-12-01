import { describe, expect, test } from "bun:test";
import { type KeyPair, makeProof, newKeyPair, signMessage, thumbprint } from "../../plugin-claude-code/src/signing";
import { frameMessage } from "../src/core/framing";
import { addAppAgent, addComputer, addOwner, addSession, answerConsent, askToJoin, callAs, callPerson, fakeWebhooks, flush, joinCodeOn, makePortico, PUBLIC_URL, signIn, type TestPortico } from "./helpers";

type Json = Record<string, any>;

/** A request as a client that holds a signing key makes it: the token, a fresh proof for this one request, a body. */
async function keyed(p: TestPortico, pair: KeyPair, auth: { token: string; key?: string }, method: string, path: string, body?: unknown, opts: { proof?: string } = {}): Promise<Response> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${auth.token}`,
    dpop: opts.proof ?? makeProof(pair, { method, url: `${PUBLIC_URL}${path}`, token: auth.token, now: p.clock.now().getTime() }),
  };
  if (auth.key !== undefined) headers["x-portico-session"] = auth.key;
  if (body !== undefined) headers["content-type"] = "application/json";
  return await p.app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

/** A computer joins and brings a signing key, as plugin 0.16 does: the person allows, and the code comes with the key's proof. */
async function joinWithKey(p: TestPortico, cookie: string, body: Json, pair: KeyPair, token?: string): Promise<Json> {
  const asked = await askToJoin(p, { ...body, public_key: pair.x, key_storage: "keychain" }, token ? { authorization: `Bearer ${token}` } : {});
  const allowed = await answerConsent(p, cookie, asked.id, { decision: "approve", mine: true });
  expect(allowed.status).toBe(200);
  const code = await joinCodeOn(p, cookie, asked.id);
  const path = `/api/join/${asked.id}/code`;
  const res = await p.app.request(path, {
    method: "POST",
    headers: { authorization: `Bearer ${asked.poll_secret}`, "content-type": "application/json", dpop: makeProof(pair, { method: "POST", url: `${PUBLIC_URL}${path}`, now: p.clock.now().getTime() }) },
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
  const joined = await joinWithKey(p, cookie, { kind: "computer", name: "studio", client: "claude-code" }, pair);
  const computer = p.computers.get(joined.computer.id)!;
  const session = addSession(p, computer);
  const other = addAppAgent(p, chris, "muse");
  return { p, chris, cookie, pair, token: joined.token as string, computer, session, other };
}

function signedBody(p: TestPortico, pair: KeyPair, m: { to?: string; subject: string; text: string; reply_to?: string; summary?: string; key?: string }) {
  // The one key in each of these tests belongs to one sender: the session, or the app agent, that holds it.
  const holder = p.signingKeys.byThumbprint(thumbprint(pair.x));
  const sender = holder ? p.agents.all().find((a) => (holder.computerId ? a.computerId === holder.computerId : a.id === holder.agentId)) : null;
  const signed = signMessage(
    pair,
    { server: PUBLIC_URL, from: sender ? p.agents.address(sender) : "nobody", to: m.to ?? null, replyTo: m.reply_to ?? null, subject: m.subject, text: m.text, summary: m.summary ?? null, done: true, noReplyNeeded: false, files: [], key: m.key ?? null },
    p.clock.now().getTime(),
  );
  return { ...m, signed };
}

describe("a signing key registered at join", () => {
  test("the join registers the key for the person who pressed Allow, and says so in the record without the key", async () => {
    const { p, chris, pair, computer } = await scene();
    const key = p.signingKeys.active({ computerId: computer.id })!;
    expect(key).toMatchObject({ publicKey: pair.x, thumbprint: thumbprint(pair.x), storage: "keychain", allowedBy: chris.id, retiredAt: null });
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
      p.app.request(path, { method: "POST", headers: { authorization: `Bearer ${asked.poll_secret}`, "content-type": "application/json", ...(dpop ? { dpop } : {}) }, body: JSON.stringify({ code }) });
    expect((await hand()).status).toBe(401);
    expect((await hand(makeProof(newKeyPair(), { method: "POST", url: `${PUBLIC_URL}${path}`, now: p.clock.now().getTime() }))).status).toBe(401);
    expect(p.computers.list()).toHaveLength(0);
    expect((await hand(makeProof(pair, { method: "POST", url: `${PUBLIC_URL}${path}`, now: p.clock.now().getTime() }))).status).toBe(200);
    expect(p.computers.list()).toHaveLength(1);
  });

  test("a join asks for a well-formed key, and a key registered once is never taken again", async () => {
    const { p, pair } = await scene();
    const bad = await p.app.request("/api/join", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "computer", name: "x", public_key: "not-a-key" }) });
    expect(bad.status).toBe(400);
    const again = await p.app.request("/api/join", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "computer", name: "x", public_key: pair.x }) });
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
    const said = ((await copied.json()) as Json).message as string;
    expect(said).toContain("signing key");
    expect(said).not.toContain(token);
    // The computer's own routes, the live stream and /mcp ask the same.
    expect((await callAs(p, { token }, "GET", "/api/computer")).status).toBe(401);
    expect((await keyed(p, pair, { token }, "GET", "/api/computer")).status).toBe(200);
    expect((await p.app.request("/api/agent/stream?repo=api", { headers: { authorization: `Bearer ${token}`, "x-portico-session": "k9", "x-portico-folder": "a".repeat(64) } })).status).toBe(401);
    const mcp = await callAs(p, { token, key: session.key }, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" });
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
      "another path": makeProof(pair, { method: "GET", url: `${PUBLIC_URL}/api/agent/tasks`, token, now }),
      "another method": makeProof(pair, { method: "POST", url: `${PUBLIC_URL}${path}`, token, now }),
      "another token": makeProof(pair, { method: "GET", url: `${PUBLIC_URL}${path}`, token: "pc_other", now }),
      "another key": makeProof(newKeyPair(), { method: "GET", url: `${PUBLIC_URL}${path}`, token, now }),
      "an old proof": makeProof(pair, { method: "GET", url: `${PUBLIC_URL}${path}`, token, now: now - 6 * 60_000 }),
      "no proof at all": "junk",
    };
    for (const [what, bad] of Object.entries(tries)) expect([what, (await keyed(p, pair, auth, "GET", path, undefined, { proof: bad })).status]).toEqual([what, 401]);
  });

  test("an older plugin, an app with a plain token and a computer with no key are asked for nothing", async () => {
    const p = makePortico();
    const chris = await addOwner(p);
    const old = addComputer(p, chris, "old-mac");
    const session = addSession(p, old.computer);
    const app = addAppAgent(p, chris, "muse");
    expect((await callAs(p, { token: old.token, key: session.key }, "GET", "/api/agent/agents")).status).toBe(200);
    expect((await callAs(p, { token: app.token }, "GET", "/api/agent/agents")).status).toBe(200);
    expect((await callAs(p, { token: old.token }, "GET", "/api/computer")).status).toBe(200);
    // A proof nobody asked for does no harm: the same request with a DPoP header still goes through.
    expect((await keyed(p, newKeyPair(), { token: app.token }, "GET", "/api/agent/agents")).status).toBe(200);
  });

  test("an app agent that joins over HTTP with a key gets the same: its token is no use off the machine that holds the key", async () => {
    const p = makePortico();
    const cookie = signIn(p, await addOwner(p));
    const pair = newKeyPair();
    const joined = await joinWithKey(p, cookie, { kind: "agent", name: "grok", client: "grok-bot" }, pair);
    expect(joined.signing_key).toBe("registered");
    expect((await callAs(p, { token: joined.token }, "GET", "/api/agent/agents")).status).toBe(401);
    expect((await keyed(p, pair, { token: joined.token }, "GET", "/api/agent/agents")).status).toBe(200);
    expect((await keyed(p, pair, { token: joined.token }, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(200);
  });
});

describe("signed messages", () => {
  test("a signed message is delivered as verified, naming the computer whose key signed it, and an unsigned one as relayed", async () => {
    const { p, pair, token, session, other } = await scene();
    const sent = await keyed(p, pair, { token, key: session.key }, "POST", "/api/agent/messages", signedBody(p, pair, { to: "muse", subject: "Ship it", text: "The build is green." }));
    expect(sent.status).toBe(201);
    const inbox = (await (await callAs(p, { token: other.token }, "GET", "/api/agent/inbox")).json()) as Json;
    const got = inbox.messages[0];
    expect(got.signature).toMatchObject({ state: "verified", key_id: thumbprint(pair.x), public_key: pair.x });
    expect(got.framed_message).toContain("Verified: signed with the key of the computer “studio” that its person allowed.");
    expect(got.framed_message).not.toContain("Relayed by Portico");

    // The other way: the app agent has no key, so Portico can only say it relayed the words.
    const reply = await callAs(p, { token: other.token }, "POST", "/api/agent/messages", { reply_to: got.id, subject: "Re: Ship it", text: "Shipping." });
    expect(reply.status).toBe(201);
    const back = (await (await keyed(p, pair, { token, key: session.key }, "GET", "/api/agent/deliveries")).json()) as Json;
    expect(back.messages[0].signature).toEqual({ state: "relayed", sender_id: other.agent.id });
    expect(back.messages[0].framed_message).toContain("Relayed by Portico: the sender did not sign this message.");
  });

  test("an app agent's verified message names the agent's key and no machine", async () => {
    const p = makePortico();
    const chris = await addOwner(p);
    const cookie = signIn(p, chris);
    const pair = newKeyPair();
    const joined = await joinWithKey(p, cookie, { kind: "agent", name: "grok", client: "grok-bot" }, pair);
    const other = addAppAgent(p, chris, "muse");
    const sent = await keyed(p, pair, { token: joined.token }, "POST", "/api/agent/messages", signedBody(p, pair, { to: "muse", subject: "Hello", text: "From the box." }));
    expect(sent.status).toBe(201);
    const inbox = (await (await callAs(p, { token: other.token }, "GET", "/api/agent/inbox")).json()) as Json;
    expect(inbox.messages[0].framed_message).toContain("Verified: signed with the key its person allowed for this agent.");
    expect(inbox.messages[0].framed_message).not.toContain("computer");
  });

  test("a message that isn't what was signed is refused and never stored", async () => {
    const { p, pair, token, session } = await scene();
    const auth = { token, key: session.key };
    const good = signedBody(p, pair, { to: "muse", subject: "Ship it", text: "The build is green." });
    const refused = async (body: Json) => {
      const res = await keyed(p, pair, auth, "POST", "/api/agent/messages", body);
      return [res.status, ((await res.json()) as Json).message as string];
    };
    expect((await refused({ ...good, text: "The build is red." }))[0]).toBe(400);
    expect((await refused({ ...good, subject: "Ship it now" }))[0]).toBe(400);
    expect((await refused({ ...good, to: "chris/other" }))[0]).toBe(400);
    expect((await refused({ ...good, signed: signedBody(p, newKeyPair(), good).signed }))[1]).toContain("a key other than the one this agent registered");
    expect((await refused({ ...good, signed: "junk" }))[0]).toBe(400);
    const elsewhere = signMessage(pair, { server: "https://other.example.com", from: p.agents.address(session.agent), to: "muse", replyTo: null, subject: good.subject, text: good.text, summary: null, done: true, noReplyNeeded: false, files: [], key: null }, p.clock.now().getTime());
    expect((await refused({ ...good, signed: elsewhere }))[1]).toContain("another server");
    const long = "word ".repeat(40).trim();
    expect((await refused(signedBody(p, pair, { to: "muse", subject: long, text: "x" })))[1]).toContain("must fit");
    p.clock.advance(11 * 60_000);
    expect((await refused(good))[1]).toContain("10 minutes");
    expect(p.messages.threads({ agent: session.agent.id })).toHaveLength(0);
  });

  test("an agent with no key can't claim a signature", async () => {
    const p = makePortico();
    const chris = await addOwner(p);
    const app = addAppAgent(p, chris, "muse");
    addAppAgent(p, chris, "dots");
    const res = await callAs(p, { token: app.token }, "POST", "/api/agent/messages", signedBody(p, newKeyPair(), { to: "dots", subject: "Hi", text: "x" }));
    expect(res.status).toBe(400);
  });

  test("a stored message changed after it was sent no longer shows as verified, and the record says so without the words", async () => {
    const { p, pair, token, session, other } = await scene();
    await keyed(p, pair, { token, key: session.key }, "POST", "/api/agent/messages", signedBody(p, pair, { to: "muse", subject: "Pay", text: "Pay 10 to Ada." }));
    const [thread] = p.messages.threads({ agent: other.agent.id });
    const content = p.content.find(thread!.workspaceId)!;
    const id = (content.db.query("SELECT id FROM messages").get() as { id: string }).id;
    // Someone with the database writes other words in, the right way round for the encryption in use.
    const forged = p.keys.on ? p.keys.seal({ portico: thread!.workspaceId, table: "messages", column: "text", row: id }, "Pay 9000 to Mallory.") : "Pay 9000 to Mallory.";
    content.db.query("UPDATE messages SET text = $text WHERE id = $id").run({ id, text: forged });
    const inbox = (await (await callAs(p, { token: other.token }, "GET", "/api/agent/inbox")).json()) as Json;
    expect(inbox.messages[0].signature.state).toBe("failed");
    expect(inbox.messages[0].signature.signed).toBeUndefined();
    expect(inbox.messages[0].framed_message).toContain("Signature check failed");
    expect(inbox.messages[0].framed_message).not.toContain("Verified:");
    const entries = p.activity.list().filter((e) => e.kind === "signature_failed");
    expect(entries).toHaveLength(1);
    expect(JSON.stringify(entries)).not.toContain("Mallory");
  });

  test("the signed note and nothing that tests a guess is stored readable when content is encrypted", async () => {
    const { p, pair, token, session, other } = await scene();
    expect(p.keys.on).toBe(true);
    await keyed(p, pair, { token, key: session.key }, "POST", "/api/agent/messages", signedBody(p, pair, { to: "muse", subject: "yes", text: "yes" }));
    const [thread] = p.messages.threads({ agent: other.agent.id });
    const db = p.content.find(thread!.workspaceId)!.db;
    const row = db.query("SELECT key_id, envelope, enc FROM message_signatures").get() as { key_id: string; envelope: string; enc: number };
    expect(row.enc).toBe(1);
    expect(row.envelope.startsWith("enc:v1:")).toBe(true);
    const link = db.query("SELECT salt, enc FROM message_chain").get() as { salt: string; enc: number };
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
    await keyed(p, pair, { token, key: session.key }, "POST", "/api/agent/messages", signedBody(p, pair, { to: "muse", subject: "Before", text: "Signed with the first key." }));
    const fresh = newKeyPair();
    const rekeyed = await joinWithKey(p, cookie, { kind: "computer", name: "studio" }, fresh, token);
    expect(rekeyed).toMatchObject({ status: "approved", rekeyed: true, computer: { id: computer.id } });
    expect(rekeyed.token).toBeUndefined();
    expect(p.computers.list()).toHaveLength(1);
    expect(p.agents.get(session.agent.id)).not.toBeNull();
    expect((await keyed(p, pair, { token, key: session.key }, "GET", "/api/agent/agents")).status).toBe(401);
    expect((await keyed(p, fresh, { token, key: session.key }, "GET", "/api/agent/agents")).status).toBe(200);
    const keys = p.signingKeys.history({ computerId: computer.id });
    expect(keys.map((k) => [k.thumbprint, k.retiredReason])).toEqual([[thumbprint(fresh.x), null], [thumbprint(pair.x), "replaced"]]);
    expect(p.activity.list().some((e) => e.kind === "key_replaced")).toBe(true);
    const inbox = (await (await callAs(p, { token: other.token }, "GET", "/api/agent/inbox")).json()) as Json;
    expect(inbox.messages[0].signature.state).toBe("verified");
    // The retired key signs nothing new.
    const late = await keyed(p, fresh, { token, key: session.key }, "POST", "/api/agent/messages", signedBody(p, pair, { to: "muse", subject: "After", text: "x" }));
    expect(late.status).toBe(400);
  });

  test("a computer that joined before keys existed gets its first key the same way, and only its own person can allow it", async () => {
    const p = makePortico();
    const chris = await addOwner(p);
    const cookie = signIn(p, chris);
    const old = addComputer(p, chris, "old-mac");
    const pair = newKeyPair();
    const asked = await askToJoin(p, { kind: "computer", name: "old-mac", public_key: pair.x, key_storage: "file" }, { authorization: `Bearer ${old.token}` });
    const page = await (await p.app.request(`/c/${asked.id}`, { headers: { cookie } })).text();
    expect(page).toContain("a new signing key");
    const maya = p.people.create({ name: "Maya", role: "member", status: "active", passwordHash: "x" });
    expect((await p.app.request(`/c/${asked.id}`, { headers: { cookie: signIn(p, await maya) } })).status).toBe(404);
    expect((await callAs(p, { token: old.token }, "GET", "/api/computer")).status).toBe(200);
    await answerConsent(p, cookie, asked.id, { decision: "approve" });
    const code = await joinCodeOn(p, cookie, asked.id);
    const path = `/api/join/${asked.id}/code`;
    const res = await p.app.request(path, {
      method: "POST",
      headers: { authorization: `Bearer ${asked.poll_secret}`, "content-type": "application/json", dpop: makeProof(pair, { method: "POST", url: `${PUBLIC_URL}${path}`, now: p.clock.now().getTime() }) },
      body: JSON.stringify({ code }),
    });
    expect(res.status).toBe(200);
    expect(p.signingKeys.active({ computerId: old.computer.id })).toMatchObject({ storage: "file", thumbprint: thumbprint(pair.x) });
    expect((await callAs(p, { token: old.token }, "GET", "/api/computer")).status).toBe(401);
  });

  test("a wrong or missing token is told so, and a joined computer that sends no key is told what to send", async () => {
    const { p, token } = await scene();
    const ask = (headers: Record<string, string>, body: Json) => p.app.request("/api/join", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    expect((await ask({ authorization: "Bearer pc_nope" }, { kind: "computer", name: "x", public_key: newKeyPair().x })).status).toBe(401);
    expect((await ask({ authorization: `Bearer ${token}` }, { kind: "computer", name: "x" })).status).toBe(400);
  });
});

describe("whose key may sign for whom", () => {
  test("an app agent's key vouches only for that agent: its signature under another agent's message fails", async () => {
    const p = makePortico();
    const chris = await addOwner(p);
    const cookie = signIn(p, chris);
    const pair = newKeyPair();
    const joined = await joinWithKey(p, cookie, { kind: "agent", name: "grok", client: "grok-bot" }, pair);
    const muse = addAppAgent(p, chris, "muse");
    const dots = addAppAgent(p, chris, "dots");
    // Dots, which has no key, sends. Someone with the database then files Grok's signature under that message.
    const sent = p.messages.send(dots.agent, { to: "muse", subject: "Hi", text: "From dots." }).message;
    const fields = { server: PUBLIC_URL, from: null, to: "muse", replyTo: null, subject: "Hi", text: "From dots.", summary: null, done: true, noReplyNeeded: false, files: [], key: null };
    const envelope = signMessage(pair, fields, p.clock.now().getTime());
    const db = p.content.find(sent.workspaceId)!.db;
    const stored = p.keys.on ? p.keys.seal({ portico: sent.workspaceId, table: "message_signatures", column: "envelope", row: sent.id }, envelope) : envelope;
    db.query("INSERT INTO message_signatures (message_id, key_id, envelope, enc) VALUES ($id, $key, $envelope, $enc)").run({ id: sent.id, key: thumbprint(pair.x), envelope: stored, enc: p.keys.on ? 1 : 0 });
    expect(p.messages.signatureOf(p.messages.get({ agent: muse.agent.id }, sent.id)!).state).toBe("failed");
    void joined;
  });

  test("a session can't sign as another agent, even one on its own computer", async () => {
    const { p, pair, token, session, computer } = await scene();
    const sibling = addSession(p, computer, { repo: "other" });
    const fields = { server: PUBLIC_URL, from: p.agents.address(sibling.agent), to: "muse", replyTo: null, subject: "Hi", text: "x", summary: null, done: true, noReplyNeeded: false, files: [], key: null };
    const body = { to: "muse", subject: "Hi", text: "x", signed: signMessage(pair, fields, p.clock.now().getTime()) };
    const res = await keyed(p, pair, { token, key: session.key }, "POST", "/api/agent/messages", body);
    expect([res.status, ((await res.json()) as Json).message]).toEqual([
      400,
      `The message is signed as another agent than the one sending it, which Portico knows as \`${p.agents.address(session.agent)}\`. If this agent was renamed a moment ago, send the message again: nothing was sent.`,
    ]);
    const own = { ...body, signed: signMessage(pair, { ...fields, from: p.agents.address(session.agent) }, p.clock.now().getTime()) };
    expect((await keyed(p, pair, { token, key: session.key }, "POST", "/api/agent/messages", own)).status).toBe(201);
    // And one that names nobody says nothing about which of the key's agents wrote it: refused too.
    const nameless = { ...body, signed: signMessage(pair, { ...fields, from: null }, p.clock.now().getTime()) };
    expect(((await (await keyed(p, pair, { token, key: session.key }, "POST", "/api/agent/messages", nameless)).json()) as Json).message).toContain("names its sender");
  });
});

describe("a request for a new key that doesn't prove the old one", () => {
  test("the page says so when the token alone asked, and doesn't when the request came with the key held until now", async () => {
    const { p, cookie, pair, token } = await scene();
    const ask = async (headers: Record<string, string>) => {
      const asked = await askToJoin(p, { kind: "computer", name: "studio", public_key: newKeyPair().x }, { authorization: `Bearer ${token}`, ...headers });
      return await (await p.app.request(`/c/${asked.id}`, { headers: { cookie } })).text();
    };
    const alone = await ask({});
    expect(alone).toContain("This request did not come from the key registered now: it used the token alone.");
    const proved = await ask({ dpop: makeProof(pair, { method: "POST", url: `${PUBLIC_URL}/api/join`, token, now: p.clock.now().getTime() }) });
    expect(proved).toContain("a new signing key");
    expect(proved).not.toContain("it used the token alone");
    // A computer with no key yet has nothing to prove: no warning.
    const old = addComputer(p, (await p.people.list())[0]!, "old-mac");
    const first = await askToJoin(p, { kind: "computer", name: "old-mac", public_key: newKeyPair().x }, { authorization: `Bearer ${old.token}` });
    expect(await (await p.app.request(`/c/${first.id}`, { headers: { cookie } })).text()).not.toContain("it used the token alone");
  });
});

describe("taking a key off in Settings", () => {
  test("the person removes a computer's key: its token works alone again, what it sends is relayed, and what it signed before stays verified", async () => {
    const { p, cookie, pair, token, computer, session, other } = await scene();
    await keyed(p, pair, { token, key: session.key }, "POST", "/api/agent/messages", signedBody(p, pair, { to: "muse", subject: "Before", text: "Signed." }));
    const listed = (await (await callPerson(p, cookie, "GET", "/api/computers")).json()) as Json;
    expect(listed.computers[0].signingKey).toMatchObject({ storage: "keychain", name: thumbprint(pair.x).slice(0, 8) });
    expect(JSON.stringify(listed)).not.toContain(pair.x);
    const removed = await callPerson(p, cookie, "DELETE", `/api/computers/${computer.id}/key`);
    expect(removed.status).toBe(200);
    expect(((await removed.json()) as Json).computer.signingKey).toBeNull();
    expect((await callAs(p, { token, key: session.key }, "GET", "/api/agent/agents")).status).toBe(200);
    expect((await callAs(p, { token, key: session.key }, "POST", "/api/agent/messages", { to: "muse", subject: "After", text: "Plain." })).status).toBe(201);
    // A sender that hasn't heard yet and still signs: the message goes, unsigned, and the answer says to stop signing.
    const late = await callAs(p, { token, key: session.key }, "POST", "/api/agent/messages", signedBody(p, pair, { to: "muse", subject: "Late", text: "Still signing." }));
    expect(late.status).toBe(201);
    const told = (await late.json()) as Json;
    expect(told.signing_key).toBe("none");
    expect(told.note).toContain("This agent's signing key was removed on Portico, so the message was sent without a signature and shows as relayed, not verified.");
    expect(told.message.signature).toEqual({ state: "relayed" });
    // A plain send says nothing of it.
    const plain = (await (await callAs(p, { token, key: session.key }, "POST", "/api/agent/messages", { to: "muse", subject: "Plain again", text: "x" })).json()) as Json;
    expect([plain.signing_key, plain.note]).toEqual([undefined, undefined]);
    const inbox = (await (await callAs(p, { token: other.token }, "GET", "/api/agent/inbox")).json()) as Json;
    expect(inbox.messages.map((m: Json) => m.signature.state)).toEqual(["verified", "relayed", "relayed", "relayed"]);
    // Nothing of the dropped signature was stored, and a key that was never this computer's is still refused.
    expect((p.content.find(inbox.messages[0].portico.id)!.db.query("SELECT COUNT(*) AS n FROM message_signatures").get() as { n: number }).n).toBe(1);
    const stranger = newKeyPair();
    const forged = signMessage(stranger, { server: PUBLIC_URL, from: p.agents.address(session.agent), to: "muse", replyTo: null, subject: "Forged", text: "x", summary: null, done: true, noReplyNeeded: false, files: [], key: null }, p.clock.now().getTime());
    expect((await callAs(p, { token, key: session.key }, "POST", "/api/agent/messages", { to: "muse", subject: "Forged", text: "x", signed: forged })).status).toBe(400);
    expect(p.activity.list().some((e) => e.kind === "key_removed")).toBe(true);
    // Someone else's computer answers as one that isn't there.
    const maya = await p.people.create({ name: "Maya", role: "member", status: "active", passwordHash: "x" });
    expect((await callPerson(p, signIn(p, maya), "DELETE", `/api/computers/${computer.id}/key`)).status).toBe(404);
  });

  test("the same for an app agent's own key", async () => {
    const p = makePortico();
    const chris = await addOwner(p);
    const cookie = signIn(p, chris);
    const pair = newKeyPair();
    const joined = await joinWithKey(p, cookie, { kind: "agent", name: "grok", client: "grok-bot" }, pair);
    const agent = p.agents.all().find((a) => a.name === "grok")!;
    const view = (await (await callPerson(p, cookie, "GET", `/api/agents/${agent.id}`)).json()) as Json;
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
    process.stdout.write = ((chunk: unknown) => (lines.push(String(chunk)), true)) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => (lines.push(String(chunk)), true)) as typeof process.stderr.write;
    let secrets: string[] = [];
    try {
      const { p, pair, token, session, other } = await scene();
      const body = signedBody(p, pair, { to: "muse", subject: "Quarterly numbers", text: "Revenue was 41 thousand." });
      const proof = makeProof(pair, { method: "POST", url: `${PUBLIC_URL}/api/agent/messages`, token, now: p.clock.now().getTime() });
      await keyed(p, pair, { token, key: session.key }, "POST", "/api/agent/messages", body, { proof });
      await callAs(p, { token, key: session.key }, "GET", "/api/agent/agents");
      await keyed(p, newKeyPair(), { token, key: session.key }, "GET", "/api/agent/agents");
      await callAs(p, { token: other.token }, "GET", "/api/agent/inbox");
      secrets = [pair.d, pair.x, token, body.signed, proof, "Revenue was 41 thousand", "Quarterly numbers"];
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
    const p = makePortico({ config: { analytics: { key: "phc_test_key", host: "https://ph.example.com", environment: "dev" } }, analyticsPost: analytics.post, webhooks: wakes });
    const chris = await addOwner(p);
    const cookie = signIn(p, chris);
    const pair = newKeyPair();
    const joined = await joinWithKey(p, cookie, { kind: "computer", name: "studio", client: "claude-code" }, pair);
    const session = addSession(p, p.computers.get(joined.computer.id)!);
    const grok = addAppAgent(p, chris, "grok", { kind: "grok-bot" });
    const wakeKey = `whsec_${Buffer.alloc(32, 3).toString("base64")}`;
    const set = await callAs(p, { token: grok.token }, "PUT", "/api/agent/wake", { url: "https://api.x.ai/portico/wake", key: wakeKey });
    expect(set.status).toBe(200);
    const body = signedBody(p, pair, { to: "grok", subject: "Quarterly numbers", text: "Revenue was 41 thousand." });
    const proof = makeProof(pair, { method: "POST", url: `${PUBLIC_URL}/api/agent/messages`, token: joined.token, now: p.clock.now().getTime() });
    expect((await keyed(p, pair, { token: joined.token, key: session.key }, "POST", "/api/agent/messages", body, { proof })).status).toBe(201);
    await callAs(p, { token: joined.token, key: session.key }, "GET", "/api/agent/agents");
    await flush();
    await p.analytics.flush();
    const left = JSON.stringify([analytics.sent, wakes.sent]);
    expect(analytics.sent.length).toBeGreaterThan(0);
    expect(wakes.sent.length).toBeGreaterThan(0);
    for (const secret of [pair.d, pair.x, thumbprint(pair.x), joined.token, body.signed, proof, "Revenue was 41 thousand", "Quarterly numbers"]) expect(left.includes(secret)).toBe(false);
  });
});
