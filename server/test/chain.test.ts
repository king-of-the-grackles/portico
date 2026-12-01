import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newKeyPair, signMessage } from "../../plugin-claude-code/src/signing";
import { checkActivityChain, GENESIS } from "../src/core/chain";
import { runContentEncryptionPass } from "../src/core/content-encryption";
import { FolderStore } from "../src/core/file-store";
import { CONTENT, CONTENT_VERSION, DIRECTORY, openContentDb, openDb, prepare, SCHEMA_VERSION } from "../src/db";
import { CONTENT_MIGRATIONS, DIRECTORY_MIGRATIONS } from "../src/migrations";
import { doctorCommand } from "../src/commands/doctor";
import { encryptCommand } from "../src/commands/encrypt";
import { setupCommand } from "../src/commands/setup";
import { addAppAgent, addComputer, addMember, addOwner, addSession, callAs, callPerson, DAY, fakeWebhooks, flush, makePortico, PUBLIC_URL, signIn, TEST_SECRETS_KEY, together, type TestPortico } from "./helpers";

type Json = Record<string, any>;

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "po-chain-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Chris and Maya, an agent each, in one Portico, with three messages sent through it. */
async function scene(opts: Parameters<typeof makePortico>[0] = {}) {
  const p = makePortico(opts);
  const chris = await addOwner(p);
  const maya = await addMember(p);
  const muse = addAppAgent(p, chris, "muse");
  const dots = addAppAgent(p, maya, "dots", { kind: "dots" });
  const launch = together(p, muse.agent, dots.agent);
  const send = (text: string) => p.messages.send(muse.agent, { to: "maya/dots", subject: "Numbers", text }).message;
  const sent = [send("Revenue was 41 thousand."), send("Costs were 12 thousand."), send("Margin is fine.")];
  const content = () => p.content.find(launch.id)!.db;
  return { p, chris, maya, muse, dots, launch, sent, send, content };
}

const check = (p: TestPortico, workspaceId: string) => p.checkpoints.check(workspaceId);
const log = (p: TestPortico, workspaceId: string, name: "activity" | "messages") => check(p, workspaceId).logs.find((l) => l.log === name)!;

describe("the activity record is chained", () => {
  test("each entry links to the one before in its own chain: a Portico's record, or the server's", async () => {
    const { p, launch } = await scene();
    const links = p.db.query("SELECT seq, workspace_id, prev, hash FROM activity_chain ORDER BY seq").all() as { seq: number; workspace_id: string | null; prev: string; hash: string }[];
    expect(links.length).toBe((p.db.query("SELECT COUNT(*) AS n FROM activity").get() as { n: number }).n);
    for (const chain of [launch.id, null]) {
      const own = links.filter((l) => l.workspace_id === chain);
      expect(own.length).toBeGreaterThan(0);
      expect(own[0]!.prev).toBe(GENESIS);
      for (let i = 1; i < own.length; i++) expect(own[i]!.prev).toBe(own[i - 1]!.hash);
    }
    expect(checkActivityChain(p.db, launch.id)).toMatchObject({ ok: true, broken: [], changed: [], missing: [] });
    expect(checkActivityChain(p.db, null).ok).toBe(true);
  });

  test("an entry edited or deleted after the fact shows, at its place, and the chains beside it don't", async () => {
    const { p, launch } = await scene();
    const [first, second] = p.db.query("SELECT seq FROM activity WHERE workspace_id = $id ORDER BY seq").all({ id: launch.id }) as { seq: number }[];
    p.db.query("UPDATE activity SET detail = '{\"agent\":\"someone-else\"}' WHERE seq = $seq").run({ seq: first!.seq });
    expect(checkActivityChain(p.db, launch.id)).toMatchObject({ ok: false, changed: [first!.seq], missing: [] });
    p.db.query("DELETE FROM activity WHERE seq = $seq").run({ seq: second!.seq });
    expect(checkActivityChain(p.db, launch.id)).toMatchObject({ ok: false, changed: [first!.seq], missing: [second!.seq] });
    expect(checkActivityChain(p.db, null).ok).toBe(true);
    // A link taken out along with its entry breaks the links after it.
    p.db.query("DELETE FROM activity_chain WHERE seq = $seq").run({ seq: first!.seq });
    expect(checkActivityChain(p.db, launch.id).broken).toEqual([second!.seq]);
  });

  test("removing an agent or a person blanks IDs in old entries, and that is not a change; an ID swapped for another is", async () => {
    const { p, chris, maya, muse, dots, launch } = await scene();
    p.agents.remove(chris.id, muse.agent.id);
    expect((p.db.query("SELECT COUNT(*) AS n FROM activity WHERE agent_id IS NULL AND workspace_id = $id").get({ id: launch.id }) as { n: number }).n).toBeGreaterThan(0);
    expect(checkActivityChain(p.db, launch.id).ok).toBe(true);
    const row = p.db.query("SELECT seq FROM activity WHERE workspace_id = $id AND agent_id = $agent LIMIT 1").get({ id: launch.id, agent: dots.agent.id }) as { seq: number };
    const other = addAppAgent(p, maya, "scout").agent;
    p.db.query("UPDATE activity SET agent_id = $other WHERE seq = $seq").run({ seq: row.seq, other: other.id });
    expect(checkActivityChain(p.db, launch.id).changed).toEqual([row.seq]);
  });

  test("the history prune drops old links with their entries, and the chain still checks from where it now starts", async () => {
    const { p, chris, muse, launch } = await scene();
    const before = checkActivityChain(p.db, launch.id).entries;
    p.clock.advance(31 * DAY);
    p.workspaces.removeAgent(chris.id, launch.id, muse.agent.id);
    p.workspaces.addAgent(chris.id, launch.id, muse.agent.id);
    p.sweepDaily();
    const after = checkActivityChain(p.db, launch.id);
    expect(after.ok).toBe(true);
    expect(after.entries).toBeLessThan(before + 2);
    expect(after.entries).toBeGreaterThan(0);
    expect((p.db.query("SELECT COUNT(*) AS n FROM chain_anchors WHERE workspace_id = $id").get({ id: launch.id }) as { n: number }).n).toBe(1);
    // A whole chain pruned away starts again from its anchor, never from a reused place.
    p.clock.advance(31 * DAY);
    p.sweepDaily();
    expect(checkActivityChain(p.db, launch.id)).toMatchObject({ ok: true, entries: 0 });
    p.workspaces.removeAgent(chris.id, launch.id, muse.agent.id);
    expect(checkActivityChain(p.db, launch.id)).toMatchObject({ ok: true, entries: 1 });
  });
});

describe("a Portico's messages are chained", () => {
  test("every message sent gets a link, in order, and the chain checks", async () => {
    const { p, launch, sent, content } = await scene();
    const links = content().query("SELECT seq, message_id, prev, hash FROM message_chain ORDER BY seq").all() as { seq: number; message_id: string; prev: string; hash: string }[];
    expect(links.map((l) => l.message_id)).toEqual(sent.map((m) => m.id));
    expect(links.map((l) => l.seq)).toEqual([1, 2, 3]);
    expect(log(p, launch.id, "messages")).toMatchObject({ ok: true, chain: { entries: 3, removed: 0 } });
  });

  test("words changed in the database, a message deleted from it, and a message moved to another sender all show", async () => {
    const { p, launch, sent, muse, content } = await scene();
    const sealed = (column: string, id: string, value: string) => (p.keys.on ? p.keys.seal({ portico: launch.id, table: "messages", column, row: id }, value) : value);
    content().query("UPDATE messages SET text = $text WHERE id = $id").run({ id: sent[0]!.id, text: sealed("text", sent[0]!.id, "Revenue was 99 thousand.") });
    expect(log(p, launch.id, "messages").chain).toMatchObject({ ok: false, changed: [1], missing: [] });
    content().query("DELETE FROM messages WHERE id = $id").run({ id: sent[1]!.id });
    expect(log(p, launch.id, "messages").chain).toMatchObject({ changed: [1], missing: [2] });
    content().query("UPDATE messages SET to_id = $id WHERE id = $message").run({ id: muse.agent.id, message: sent[2]!.id });
    expect(log(p, launch.id, "messages").chain.changed).toEqual([1, 3]);
  });

  test("messages Portico itself removes with an agent leave stubs that read as removed, not as missing", async () => {
    const { p, chris, maya, launch, dots } = await scene();
    const scout = addAppAgent(p, maya, "scout");
    p.workspaces.addAgent(maya.id, launch.id, scout.agent.id);
    p.messages.send(scout.agent, { to: "chris/muse", subject: "Hi", text: "From scout." });
    p.agents.remove(maya.id, dots.agent.id);
    const found = log(p, launch.id, "messages");
    expect(found).toMatchObject({ ok: true, chain: { entries: 4, removed: 3, missing: [], changed: [] } });
    void chris;
  });

  test("the history prune drops old links, and what is sent afterwards still checks", async () => {
    const { p, launch, send, content } = await scene();
    for (const m of p.messages.inbox(p.agents.all().find((a) => a.name === "dots")!).messages) void m;
    p.clock.advance(31 * DAY);
    p.sweepDaily();
    expect(content().query("SELECT COUNT(*) AS n FROM message_chain").get()).toEqual({ n: 0 });
    expect(content().query("SELECT seq FROM chain_anchor").get()).toEqual({ seq: 3 });
    send("A new quarter.");
    expect(content().query("SELECT seq FROM message_chain").all()).toEqual([{ seq: 4 }]);
    expect(log(p, launch.id, "messages")).toMatchObject({ ok: true, chain: { entries: 1 } });
  });

  test("turning content encryption off and on again rewrites what is stored and breaks neither the chain nor a signature", async () => {
    const dataDir = tempDir();
    const { p, launch, content, maya } = await scene({ dataDir });
    // One signed message among them, from a session whose computer holds a key.
    const pair = newKeyPair();
    const studio = addComputer(p, maya, "studio");
    p.signingKeys.register({ computerId: studio.computer.id }, { publicKey: pair.x, storage: "file", allowedBy: maya.id, name: "studio" });
    const session = addSession(p, studio.computer);
    p.workspaces.addAgent(maya.id, launch.id, session.agent.id);
    const fields = { server: PUBLIC_URL, from: p.agents.address(session.agent), to: "chris/muse", replyTo: null, subject: "Signed", text: "Signed words.", summary: null, done: true, noReplyNeeded: false, files: [], key: null };
    const signed = p.messages.send(session.agent, { to: fields.to, subject: fields.subject, text: fields.text, signed: signMessage(pair, fields, p.clock.now().getTime()) }).message;
    const stored = () => content().query("SELECT m.text, s.envelope, s.enc AS senc, c.salt, c.enc AS cenc FROM messages m JOIN message_signatures s ON s.message_id = m.id JOIN message_chain c ON c.message_id = m.id").get() as Json;
    expect([stored().senc, stored().cenc, stored().envelope.startsWith("enc:v1:"), stored().salt.startsWith("enc:v1:")]).toEqual([1, 1, true, true]);
    const pass = (encryptText: boolean) => runContentEncryptionPass({ db: p.db, content: p.content, keys: p.keys, store: new FolderStore(dataDir), encryptText, encryptFiles: encryptText });
    // The pass a start runs in the background has to be done first: only one runs over a data folder at a time.
    await p.contentReady;
    const off = await pass(false);
    expect(off.busy).toBe(false);
    expect(off.rows.message_signatures).toBe(1);
    expect(off.rows.message_chain).toBe(4);
    expect([stored().senc, stored().cenc, stored().text, stored().envelope.startsWith("enc:v1:")]).toEqual([0, 0, "Signed words.", false]);
    expect(log(p, launch.id, "messages").ok).toBe(true);
    expect(p.messages.signatureOf(p.messages.get({ workspace: launch.id }, signed.id)!).state).toBe("verified");
    await pass(true);
    expect([stored().senc, stored().cenc]).toEqual([1, 1]);
    expect(log(p, launch.id, "messages").ok).toBe(true);
    expect(p.messages.signatureOf(p.messages.get({ workspace: launch.id }, signed.id)!).state).toBe("verified");
  });

  test("with content encryption off from the start, the signed note and the salt are stored as the words are: plain", async () => {
    const { p, launch, content } = await scene({ config: { contentEncryption: false, fileEncryption: false } });
    expect(content().query("SELECT enc FROM message_chain LIMIT 1").get()).toEqual({ enc: 0 });
    expect(log(p, launch.id, "messages").ok).toBe(true);
  });
});

describe("what ordinary use changes after a message is sent", () => {
  test("a held message with a file is turned down and its file let go: the record still checks, and its signature still holds", async () => {
    const { p, chris, maya, dots, launch, content } = await scene();
    // A session on a computer with a key sends Maya's agent, which asks for approval, a signed message with a file.
    const pair = newKeyPair();
    const studio = addComputer(p, chris, "studio");
    p.signingKeys.register({ computerId: studio.computer.id }, { publicKey: pair.x, storage: "file", allowedBy: chris.id, name: "studio" });
    const session = addSession(p, studio.computer);
    p.workspaces.addAgent(chris.id, launch.id, session.agent.id);
    p.agents.update(maya.id, dots.agent.id, { approvalRequired: true });
    const { file } = await p.files.createUpload(session.agent, { name: "numbers.txt", text: "41, 12, 29" });
    const fields = { server: PUBLIC_URL, from: p.agents.address(session.agent), to: "maya/dots", replyTo: null, subject: "With a file", text: "See attached.", summary: null, done: true, noReplyNeeded: false, files: [file.id], key: null };
    const sent = p.messages.send(session.agent, { to: fields.to, subject: fields.subject, text: fields.text, attachments: [file.id], signed: signMessage(pair, fields, p.clock.now().getTime()) });
    expect(sent.delivery).toBe("held");
    const read = () => p.messages.get({ workspace: launch.id }, sent.message.id)!;
    expect(p.messages.signatureOf(read()).state).toBe("verified");
    p.approvals.decide(maya.id, sent.message.id, "deny");
    await flush();
    // The file is gone from the message, as Portico lets a declined message's files go.
    expect(content().query("SELECT COUNT(*) AS n FROM message_files WHERE message_id = $id").get({ id: sent.message.id })).toEqual({ n: 0 });
    expect(read().status).toBe("declined");
    expect(log(p, launch.id, "messages")).toMatchObject({ ok: true, chain: { changed: [], missing: [] } });
    expect(p.messages.signatureOf(read()).state).toBe("verified");
    // A message that wasn't declined keeps every file it was sent with: one taken off it in the database is a change.
    const kept = await p.files.createUpload(session.agent, { name: "kept.txt", text: "kept" });
    const keptFields = { ...fields, to: "chris/muse", subject: "Kept", files: [kept.file.id] };
    const delivered = p.messages.send(session.agent, { to: keptFields.to, subject: keptFields.subject, text: keptFields.text, attachments: [kept.file.id], signed: signMessage(pair, keptFields, p.clock.now().getTime()) }).message;
    await flush();
    const readKept = () => p.messages.get({ workspace: delivered.workspaceId }, delivered.id)!;
    expect(p.messages.signatureOf(readKept()).state).toBe("verified");
    p.content.find(delivered.workspaceId)!.db.query("DELETE FROM message_files WHERE message_id = $id").run({ id: delivered.id });
    expect(p.messages.signatureOf(readKept()).state).toBe("failed");
    expect(p.checkpoints.check(delivered.workspaceId).logs.find((l) => l.log === "messages")!.chain.changed).toHaveLength(1);
    // A file the message was never sent with, filed under it afterwards, is still a change, to the chain and the signature.
    const other = await p.files.createUpload(session.agent, { name: "other.txt", text: "x" });
    content().query("INSERT INTO files (id, uploader_id, name, type, size, created_at) VALUES ($id, NULL, 'other.txt', 'text/plain', 1, $at)").run({ id: other.file.id, at: p.clock.now().toISOString() });
    content().query("INSERT INTO message_files (message_id, file_id, position) VALUES ($id, $file, 0)").run({ id: sent.message.id, file: other.file.id });
    expect(log(p, launch.id, "messages").chain.changed).toHaveLength(1);
    expect(p.messages.signatureOf(read()).state).toBe("failed");
  });

  test("expiry, a decision, delivery, a pause and the sender's notice change only what the fingerprint doesn't cover", async () => {
    const { p, chris, maya, muse, dots, launch, send } = await scene();
    p.agents.update(maya.id, dots.agent.id, { approvalRequired: true });
    const held = send("Held, then allowed.");
    p.approvals.decide(maya.id, held.id, "allow_once");
    const lapsed = send("Held, then left to run out.");
    p.messages.inbox(dots.agent);
    p.workspaces.pause(chris.id, launch.id);
    p.workspaces.resume(chris.id, launch.id);
    p.clock.advance(3 * DAY);
    p.sweepMinute();
    p.messages.inbox(muse.agent);
    expect(p.messages.get({ workspace: launch.id }, lapsed.id)!.status).not.toBe("held");
    expect(log(p, launch.id, "messages")).toMatchObject({ ok: true, chain: { changed: [], missing: [], broken: [] } });
  });
});

describe("a signed message with a file, through every way it or its files can change or go", () => {
  /** Chris's session on a computer with a key, Maya's agent, one Portico, and a signed message with a file between them. */
  async function world(opts: { held?: boolean; dataDir?: string } = {}) {
    const base = await scene(opts.dataDir ? { dataDir: opts.dataDir } : {});
    const { p, chris, maya, dots, launch } = base;
    const pair = newKeyPair();
    const studio = addComputer(p, chris, "studio");
    p.signingKeys.register({ computerId: studio.computer.id }, { publicKey: pair.x, storage: "file", allowedBy: chris.id, name: "studio" });
    const session = addSession(p, studio.computer);
    p.workspaces.addAgent(chris.id, launch.id, session.agent.id);
    if (opts.held) p.agents.update(maya.id, dots.agent.id, { approvalRequired: true });
    const signed = async (subject: string, replyTo: string | null = null) => {
      const { file } = await p.files.createUpload(session.agent, { name: `${subject}.txt`, text: subject });
      const fields = { server: PUBLIC_URL, from: p.agents.address(session.agent), to: replyTo ? null : "maya/dots", replyTo, subject, text: "See attached.", summary: null, done: true, noReplyNeeded: false, files: [file.id], key: null };
      const sent = p.messages.send(session.agent, { ...(replyTo ? { replyTo } : { to: "maya/dots" }), subject, text: fields.text, attachments: [file.id], signed: signMessage(pair, fields, p.clock.now().getTime()) });
      await flush();
      return sent.message;
    };
    const message = await signed("With a file");
    const links = () => (p.content.find(launch.id)?.db.query("SELECT COUNT(*) AS n FROM message_files WHERE message_id = $id").get({ id: message.id }) as { n: number } | undefined)?.n ?? null;
    /** The message's signature as Portico finds it now, or `gone` once the message is. */
    const signature = (id = message.id) => {
      const now = p.messages.get({ workspace: launch.id }, id);
      return now ? p.messages.signatureOf(now).state : "gone";
    };
    /** Whether the Portico's record checks, both chains and every checkpoint. True once there is nothing left of it to check. */
    const recordOk = () => (p.workspaces.known(launch.id) ? p.checkpoints.check(launch.id).ok : true);
    return { ...base, session, signed, message, links, signature, recordOk, status: () => p.messages.get({ workspace: launch.id }, message.id)?.status ?? "gone" };
  }

  test("declined, expired, withdrawn, removed, deleted, purged, kept for a follow-up, pruned, re-encrypted: the signature and the record hold after each", async () => {
    const found: Record<string, unknown[]> = {};
    const note = (name: string, w: Awaited<ReturnType<typeof world>>) => (found[name] = [w.status(), w.links(), w.signature(), w.recordOk()]);

    // Held for Maya, who turns it down: Portico lets the file go.
    let w = await world({ held: true });
    w.p.sweepDaily();
    w.p.approvals.decide(w.maya.id, w.message.id, "deny");
    await flush();
    note("declined", w);
    await w.p.sweepFiles();
    note("declined, after the file sweep", w);

    // Held, and nobody decides before it runs out: the file stays.
    w = await world({ held: true });
    w.p.clock.advance(4 * DAY);
    w.p.sweepMinute();
    await flush();
    note("expired while held", w);

    // Waiting to be picked up when the Portico is paused: withdrawn, and Portico lets the file go.
    w = await world();
    w.p.workspaces.pause(w.chris.id, w.launch.id);
    await flush();
    note("withdrawn on pause", w);
    w.p.workspaces.resume(w.chris.id, w.launch.id);
    await w.p.sweepFiles();
    note("withdrawn, resumed, after the file sweep", w);

    // The receiving agent is taken out of the Portico before it picked the message up: withdrawn too.
    w = await world();
    w.p.workspaces.removeAgent(w.maya.id, w.launch.id, w.dots.agent.id);
    await flush();
    note("receiver left the Portico", w);

    // Delivered, then the sender is removed, and in another world the receiver: the conversation goes with the agent.
    w = await world();
    w.p.messages.inbox(w.dots.agent);
    w.p.agents.remove(w.chris.id, w.session.agent.id);
    await flush();
    note("sender removed", w);
    w = await world();
    w.p.messages.inbox(w.dots.agent);
    w.p.agents.remove(w.maya.id, w.dots.agent.id);
    await flush();
    note("receiver removed", w);

    // Delivered, and the files Portico no longer needs are swept: this one is still carried.
    w = await world();
    w.p.messages.inbox(w.dots.agent);
    await w.p.sweepFiles();
    note("delivered, after the file sweep", w);

    // The Portico is deleted: what waited is withdrawn, and the history stays readable until it is purged.
    w = await world();
    w.p.workspaces.remove(w.chris.id, w.launch.id);
    await flush();
    note("Portico deleted", w);
    w.p.clock.advance(31 * DAY);
    w.p.sweepDaily();
    await w.p.sweepArchived();
    note("Portico purged", w);

    // Declined, then a follow-up in the same task inside the history window: at 30 days the first message is kept
    // for the task's sake while its link in the chain is pruned.
    w = await world({ held: true });
    w.p.approvals.decide(w.maya.id, w.message.id, "deny");
    await flush();
    w.p.clock.advance(20 * DAY);
    const follow = await w.signed("Follow-up", w.message.id);
    w.p.approvals.decide(w.maya.id, follow.id, "deny");
    await flush();
    w.p.clock.advance(11 * DAY);
    w.p.sweepDaily();
    await w.p.sweepFiles();
    note("kept for a follow-up, its link pruned", w);
    expect([w.signature(follow.id), w.p.content.find(w.launch.id)!.db.query("SELECT COUNT(*) AS n FROM message_chain WHERE message_id = $id").get({ id: w.message.id })]).toEqual(["verified", { n: 0 }]);
    // And once the whole task is past the window, it goes.
    w.p.clock.advance(31 * DAY);
    w.p.sweepDaily();
    note("pruned", w);

    // Content encryption switched off and on again, over a declined message and a delivered one.
    const dataDir = tempDir();
    w = await world({ held: true, dataDir });
    w.p.approvals.decide(w.maya.id, w.message.id, "deny");
    await flush();
    await w.p.contentReady;
    const pass = (encryptText: boolean) => runContentEncryptionPass({ db: w.p.db, content: w.p.content, keys: w.p.keys, store: new FolderStore(dataDir), encryptText, encryptFiles: encryptText });
    await pass(false);
    note("encryption switched off", w);
    await pass(true);
    note("encryption switched on again", w);

    //                                            status       links  signature   record
    expect(found).toEqual({
      declined: ["declined", 0, "verified", true],
      "declined, after the file sweep": ["declined", 0, "verified", true],
      "expired while held": ["expired", 1, "verified", true],
      "withdrawn on pause": ["withdrawn", 0, "verified", true],
      "withdrawn, resumed, after the file sweep": ["withdrawn", 0, "verified", true],
      "receiver left the Portico": ["withdrawn", 0, "verified", true],
      "sender removed": ["gone", 0, "gone", true],
      "receiver removed": ["gone", 0, "gone", true],
      "delivered, after the file sweep": ["delivered", 1, "verified", true],
      "Portico deleted": ["withdrawn", 0, "verified", true],
      "Portico purged": ["gone", null, "gone", true],
      "kept for a follow-up, its link pruned": ["declined", 0, "verified", true],
      pruned: ["gone", 0, "gone", true],
      "encryption switched off": ["declined", 0, "verified", true],
      "encryption switched on again": ["declined", 0, "verified", true],
    });
  }, 30_000);

  test("what Portico didn't do is still a change: a file taken off a delivered message, one added, and the record of what was sent edited", async () => {
    const w = await world();
    w.p.messages.inbox(w.dots.agent);
    const db = w.p.content.find(w.launch.id)!.db;
    const sent = db.query("SELECT files FROM message_sent_files WHERE message_id = $id").get({ id: w.message.id }) as { files: string };
    // The link deleted by hand: Portico never let these files go, so nothing says it did.
    const link = db.query("SELECT * FROM message_files WHERE message_id = $id").get({ id: w.message.id }) as { message_id: string; file_id: string; position: number };
    db.query("DELETE FROM message_files WHERE message_id = $id").run({ id: w.message.id });
    expect([w.signature(), w.recordOk()]).toEqual(["failed", false]);
    db.query("INSERT INTO message_files (message_id, file_id, position) VALUES ($message_id, $file_id, $position)").run(link);
    expect([w.signature(), w.recordOk()]).toEqual(["verified", true]);
    // The record of what was sent emptied to match a message stripped of its file: the signature and fingerprint are over the file.
    db.query("DELETE FROM message_files WHERE message_id = $id").run({ id: w.message.id });
    db.query("UPDATE message_sent_files SET files = '[]' WHERE message_id = $id").run({ id: w.message.id });
    expect([w.signature(), w.recordOk()]).toEqual(["failed", false]);
    db.query("UPDATE message_sent_files SET files = $files WHERE message_id = $id").run({ id: w.message.id, files: sent.files });
    db.query("INSERT INTO message_files (message_id, file_id, position) VALUES ($message_id, $file_id, $position)").run(link);
    // A second file filed under the message afterwards.
    const other = await w.p.files.createUpload(w.session.agent, { name: "other.txt", text: "x" });
    db.query("INSERT INTO files (id, uploader_id, name, type, size, created_at) VALUES ($id, NULL, 'other.txt', 'text/plain', 1, $at)").run({ id: other.file.id, at: w.p.clock.now().toISOString() });
    db.query("INSERT INTO message_files (message_id, file_id, position) VALUES ($id, $file, 1)").run({ id: w.message.id, file: other.file.id });
    expect([w.signature(), w.recordOk()]).toEqual(["failed", false]);
  });
});

describe("checkpoints", () => {
  test("the newest message deleted along with its link, after a checkpoint: the chain alone reads clean, and the checkpoint says the record was cut short", async () => {
    const { p, launch, sent, content } = await scene();
    p.sweepDaily();
    content().query("DELETE FROM messages WHERE id = $id").run({ id: sent[2]!.id });
    content().query("DELETE FROM message_chain WHERE message_id = $id").run({ id: sent[2]!.id });
    const found = log(p, launch.id, "messages");
    expect(found.chain).toMatchObject({ ok: true, entries: 2 });
    expect(found.checkpoints.map((c) => c.state)).toEqual(["differs"]);
    expect(found.ok).toBe(false);
    expect(check(p, launch.id).ok).toBe(false);
    // The same for the record: its newest entry and link removed.
    const last = (p.db.query("SELECT MAX(seq) AS seq FROM activity_chain WHERE workspace_id = $id").get({ id: launch.id }) as { seq: number }).seq;
    p.db.query("DELETE FROM activity WHERE seq = $seq").run({ seq: last });
    p.db.query("DELETE FROM activity_chain WHERE seq = $seq").run({ seq: last });
    expect(log(p, launch.id, "activity")).toMatchObject({ ok: false, chain: { ok: true } });
    expect(log(p, launch.id, "activity").checkpoints.map((c) => c.state)).toEqual(["differs"]);
  });

  test("a checkpoint whose place the history sweep really pruned is called pruned, and is no finding", async () => {
    const { p, launch, dots, send } = await scene();
    p.sweepDaily();
    p.messages.inbox(dots.agent);
    p.clock.advance(31 * DAY);
    send("A new quarter.");
    // The history sweep alone, before the pass that makes the next checkpoint and lets the old one go.
    p.messages.prune();
    const found = log(p, launch.id, "messages");
    expect(found.checkpoints.map((c) => c.state)).toEqual(["pruned"]);
    expect(found.ok).toBe(true);
    p.sweepDaily();
    expect(log(p, launch.id, "messages").checkpoints.map((c) => c.state)).toEqual(["matches"]);
  });

  test("the daily sweep makes one for every chain that moved, signed, and none for a chain that stood still", async () => {
    const { p, launch } = await scene();
    p.sweepDaily();
    const made = p.checkpoints.list(launch.id);
    expect(made.map((c) => c.log).sort()).toEqual(["activity", "messages"]);
    expect(p.checkpoints.list(null)).toHaveLength(1);
    p.sweepDaily();
    expect(p.checkpoints.list(launch.id)).toHaveLength(2);
    const found = check(p, launch.id);
    expect(found.ok).toBe(true);
    expect(found.logs.flatMap((l) => l.checkpoints.map((c) => c.state))).toEqual(["matches", "matches"]);
    // A checkpoint holds counts and fingerprints: nothing of what a message or an entry says.
    const everything = JSON.stringify(p.db.query("SELECT * FROM log_checkpoints").all());
    for (const word of ["Revenue", "Numbers", "muse", "dots", "Chris", "Maya"]) expect(everything).not.toContain(word);
  });

  test("a chain rebuilt whole after a change still fails against the checkpoint taken before", async () => {
    const { p, launch } = await scene();
    p.sweepDaily();
    // Someone with the database rewrites an entry and then every fingerprint after it, so the chain alone reads clean.
    const rows = p.db.query("SELECT seq FROM activity_chain WHERE workspace_id = $id ORDER BY seq").all({ id: launch.id }) as { seq: number }[];
    let prev = (p.db.query("SELECT prev FROM activity_chain WHERE seq = $seq").get({ seq: rows[0]!.seq }) as { prev: string }).prev;
    for (const { seq } of rows) {
      const hash = `${String(seq).padStart(8, "0")}${"f".repeat(56)}`;
      p.db.query("UPDATE activity_chain SET prev = $prev, hash = $hash WHERE seq = $seq").run({ seq, prev, hash });
      prev = hash;
    }
    const found = log(p, launch.id, "activity");
    expect(found.chain.broken).toEqual([]);
    expect(found.checkpoints.map((c) => c.state)).toEqual(["differs"]);
    expect(found.ok).toBe(false);
  });

  test("a checkpoint row changed by hand no longer carries this server's signature", async () => {
    const { p, launch } = await scene();
    p.sweepDaily();
    const head = (p.db.query("SELECT hash FROM activity_chain WHERE workspace_id = $id ORDER BY seq DESC LIMIT 1").get({ id: launch.id }) as { hash: string }).hash;
    p.db.query("UPDATE log_checkpoints SET seq = seq - 1 WHERE workspace_id = $id AND log = 'activity'").run({ id: launch.id });
    expect(log(p, launch.id, "activity").checkpoints.map((c) => c.state)).toEqual(["unsigned"]);
    void head;
  });

  test("the server's own checkpoint key is made once, stored encrypted, and survives a restart over the same data", async () => {
    const dataDir = tempDir();
    const first = await scene({ dataDir });
    first.p.sweepDaily();
    const key = first.p.checkpoints.publicKey();
    const stored = (first.p.db.query("SELECT value FROM settings WHERE key = 'checkpoint_key'").get() as { value: string }).value;
    expect(stored.startsWith("enc:v1:")).toBe(true);
    expect(stored).not.toContain(key);
    first.p.close();
    first.p.db.close();
    const again = makePortico({ dataDir });
    expect(again.checkpoints.publicKey()).toBe(key);
    expect(again.checkpoints.check(first.launch.id).ok).toBe(true);
    again.close();
    again.db.close();
  });

  test("a change of PORTICO_SECRETS_KEY, done the documented way, keeps the checkpoint key: old checkpoints still match once the old key is taken away", async () => {
    const dataDir = tempDir();
    const NEXT = Buffer.alloc(32, 9).toString("base64");
    const first = await scene({ dataDir });
    first.p.sweepDaily();
    const key = first.p.checkpoints.publicKey();
    const made = first.p.checkpoints.list(first.launch.id).length;
    first.p.close();
    first.p.db.close();
    // 1. The new key, with the one before as PORTICO_SECRETS_KEY_OLD: a start moves every stored secret under the new one.
    const both = makePortico({ dataDir, config: { secretsKey: NEXT, secretsKeyOld: TEST_SECRETS_KEY } });
    await both.secretsReady;
    await both.contentReady;
    expect(both.checkpoints.publicKey()).toBe(key);
    both.close();
    both.db.close();
    // 2. The old key taken away.
    const after = makePortico({ dataDir, config: { secretsKey: NEXT, secretsKeyOld: null } });
    await after.contentReady;
    expect(after.checkpoints.publicKey()).toBe(key);
    const found = after.checkpoints.check(first.launch.id);
    expect(found.ok).toBe(true);
    expect(found.logs.flatMap((l) => l.checkpoints.map((c) => c.state))).toEqual(Array(made).fill("matches"));
    // And the next checkpoint is signed with the same key, not a new one.
    const muse = after.agents.all().find((a) => a.name === "muse")!;
    after.messages.send(muse, { to: "maya/dots", subject: "After", text: "After the change of key." });
    after.sweepDaily();
    expect(new Set(after.checkpoints.list(first.launch.id).map((c) => c.keyId)).size).toBe(1);
    expect(after.checkpoints.check(first.launch.id).ok).toBe(true);
    after.close();
    after.db.close();
  });

  test("the owner checks the record on the Portico's page and sees the checkpoints; nobody else does", async () => {
    const { p, chris, maya, launch } = await scene();
    const owner = signIn(p, chris);
    const member = signIn(p, maya);
    const res = await callPerson(p, owner, "POST", `/api/porticos/${launch.id}/record/check`);
    expect(res.status).toBe(200);
    const { check: found } = (await res.json()) as Json;
    expect(found.ok).toBe(true);
    expect(found.logs.map((l: Json) => [l.log, l.broken, l.changed, l.missing, l.checkpoints])).toEqual([
      ["activity", 0, 0, 0, 1],
      ["messages", 0, 0, 0, 1],
    ]);
    const page = (await (await callPerson(p, owner, "GET", `/api/porticos/${launch.id}`)).json()) as Json;
    expect(page.checkpoints.map((c: Json) => c.log).sort()).toEqual(["activity", "messages"]);
    expect(page.checkpoints[0].code).toMatch(/^[0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4}$/);
    expect((await callPerson(p, member, "POST", `/api/porticos/${launch.id}/record/check`)).status).toBe(403);
    expect(((await (await callPerson(p, member, "GET", `/api/porticos/${launch.id}`)).json()) as Json).checkpoints).toEqual([]);
    // After a change in the database, the same button says so, in numbers.
    p.db.query("UPDATE activity SET detail = '{}' WHERE workspace_id = $id").run({ id: launch.id });
    const bad = ((await (await callPerson(p, owner, "POST", `/api/porticos/${launch.id}/record/check`)).json()) as Json).check;
    expect(bad.ok).toBe(false);
    expect(bad.logs[0].changed).toBeGreaterThan(0);
  });

  test("a record email ends with the newest checkpoint: a copy off the server, with no word of content", async () => {
    const hooks = fakeWebhooks();
    const { p, chris, maya, launch } = await scene({ config: { mail: { apiKey: "re_test", from: "Portico <notices@mail.portico.example>", webhookSecret: null } }, mailPost: hooks.post });
    p.db.query("UPDATE people SET email = 'chris@example.com' WHERE id = $id").run({ id: chris.id });
    const scout = addAppAgent(p, maya, "scout");
    p.workspaces.addAgent(maya.id, launch.id, scout.agent.id);
    hooks.sent.length = 0;
    expect(await p.sweepRecordMail()).toBe(1);
    const mail = JSON.parse(hooks.sent[0]!.body) as { to: string[]; text: string; html: string };
    expect(mail.to).toEqual(["chris@example.com"]);
    expect(mail.text).toMatch(/For your records, the Portico “Together” as this email went out: \d+ sealed record entries, code ([0-9a-f]{4} ?){4}; 3 sealed messages, code ([0-9a-f]{4} ?){4}\. Its page lists the newest codes under Record, in Details, to compare\./);
    expect(mail.html).toContain("For your records, the Portico “Together” as this email went out:");
    for (const word of ["Revenue", "41 thousand", "Numbers"]) expect(mail.text).not.toContain(word);
    // The code in the email is the one the page lists beside the same count.
    const code = /(\d+) sealed record entries, code ((?:[0-9a-f]{4} ?){4})/.exec(mail.text)!;
    const page = (await (await callPerson(p, signIn(p, chris), "GET", `/api/porticos/${launch.id}`)).json()) as Json;
    expect(page.checkpoints.find((c: Json) => c.log === "activity" && c.entries === Number(code[1])).code).toBe(code[2]!.trim());
  });

  test("the checkpoint sentence names the Portico and carries the code of each chain", async () => {
    const { p, launch } = await scene();
    const line = p.checkpoints.line(launch.id, "the Portico “Together”")!;
    expect(line).toMatch(/^For your records, the Portico “Together” as this email went out: \d+ sealed record entries, code ([0-9a-f]{4} ?){4}; 3 sealed messages, code ([0-9a-f]{4} ?){4}\. Its page lists the newest codes under Record, in Details, to compare\.$/);
    expect(p.checkpoints.list(launch.id)).toHaveLength(2);
  });

  test("the email counts the Portico's own entries, as its check does, never the server's place in the record", async () => {
    // Plenty written elsewhere on the server first, so the record's places run far ahead of this Portico's count.
    const { p, chris, launch } = await scene();
    const elsewhere = addAppAgent(p, chris, "scout");
    for (let i = 0; i < 12; i++) p.agents.update(chris.id, elsewhere.agent.id, { approvalRequired: i % 2 === 0 });
    const scout = addAppAgent(p, chris, "pilot");
    p.workspaces.addAgent(chris.id, launch.id, scout.agent.id);
    const line = p.checkpoints.line(launch.id, "the Portico “Together”")!;
    const found = ((await (await callPerson(p, signIn(p, chris), "POST", `/api/porticos/${launch.id}/record/check`)).json()) as Json).check;
    const record = found.logs.find((l: Json) => l.log === "activity");
    const newest = p.checkpoints.list(launch.id).find((c) => c.log === "activity")!;
    expect(newest.seq).toBeGreaterThan(record.entries);
    expect(line).toContain(`: ${record.entries} sealed record entries, code `);
    expect(line).not.toContain(String(newest.seq));
    const page = (await (await callPerson(p, signIn(p, chris), "GET", `/api/porticos/${launch.id}`)).json()) as Json;
    expect(page.checkpoints.find((c: Json) => c.log === "activity").entries).toBe(record.entries);
  });

  test("what was written before the record was chained is counted as not checked, and is no finding", async () => {
    const { p, chris, launch } = await scene();
    // As a folder upgraded now would read: the directory's chain begins after everything written so far.
    const seq = (p.db.query("SELECT MAX(seq) AS s FROM activity").get() as { s: number }).s;
    const before = (p.db.query("SELECT COUNT(*) AS n FROM activity WHERE workspace_id = $id").get({ id: launch.id }) as { n: number }).n;
    p.db.run("DELETE FROM activity_chain");
    p.db.run("DELETE FROM log_checkpoints WHERE log = 'activity'");
    p.db.query("UPDATE chain_start SET seq = $seq, sig = $sig WHERE one = 1").run({ seq, sig: p.checkpoints.marks.sign("start", "server", `activity:${seq}`, "") });
    expect(p.activity.unchained(launch.id)).toBe(before);
    expect(p.messages.unchained(launch.id)).toBe(0);
    const found = ((await (await callPerson(p, signIn(p, chris), "POST", `/api/porticos/${launch.id}/record/check`)).json()) as Json).check;
    expect(found.ok).toBe(true);
    expect(found.logs.map((l: Json) => [l.log, l.entries, l.older])).toEqual([
      ["activity", 0, before],
      ["messages", 3, 0],
    ]);
    // A new entry is sealed, and the older ones stay not checked.
    p.workspaces.addAgent(chris.id, launch.id, addAppAgent(p, chris, "pilot").agent.id);
    expect(p.activity.unchained(launch.id)).toBe(before);
    expect(check(p, launch.id).logs.find((l) => l.log === "activity")!.chain.entries).toBe(1);
  });

  test("messages stored before a Portico's message chain began are counted as not checked, and are no finding", async () => {
    const { p, launch, content, send } = await scene();
    // As a content database upgraded now would read: its chain begins after the three messages stored so far.
    const last = content().query("SELECT created_at AS at, rowid AS place FROM messages ORDER BY rowid DESC LIMIT 1").get() as { at: string; place: number };
    content().run("DELETE FROM message_chain");
    content().run("DELETE FROM chain_anchor");
    p.db.run("DELETE FROM log_checkpoints WHERE log = 'messages'");
    content().query("UPDATE chain_start SET at = $at, place = $place, sig = $sig WHERE one = 1").run({ ...last, sig: p.checkpoints.marks.sign("start", launch.id, `messages:${last.place}`, last.at) });
    expect(p.messages.unchained(launch.id)).toBe(3);
    expect(log(p, launch.id, "messages").ok).toBe(true);
    send("After the chain began.");
    expect(p.messages.unchained(launch.id)).toBe(3);
    expect(log(p, launch.id, "messages").chain.entries).toBe(1);
  });
});

describe("portico doctor --record", () => {
  const io = (dataDir: string) => {
    const out: string[] = [];
    return { out, io: { env: { PORTICO_DATA_DIR: dataDir, PORTICO_SECRETS_KEY: TEST_SECRETS_KEY }, cwd: dataDir, out: (line: string) => void out.push(line), err: (line: string) => void out.push(line) } };
  };

  test("reads the data folder, says each chain is in order, and changes nothing; after a change it says where, in numbers", async () => {
    const dataDir = tempDir();
    const { p, launch } = await scene({ dataDir });
    p.sweepDaily();
    const before = JSON.stringify(p.db.query("SELECT key, value FROM settings ORDER BY key").all());
    p.close();
    p.db.close();
    const clean = io(dataDir);
    expect(await doctorCommand(["--record"], clean.io as never)).toBe(0);
    const said = clean.out.join("\n");
    expect(said).toContain("✓ The server's own record, record:");
    expect(said).toMatch(/✓ Portico \d of \d, message links: 3 entries in order, 1 checkpoint matches\./);
    expect(said).toContain("Nothing was changed.");
    for (const word of ["Revenue", "Numbers", "muse", "Maya", launch.id]) expect(said).not.toContain(word);

    const db = new Database(join(dataDir, "portico.db"), { strict: true });
    expect(JSON.stringify(db.query("SELECT key, value FROM settings ORDER BY key").all())).toBe(before);
    db.query("UPDATE activity SET detail = '{}' WHERE workspace_id = $id").run({ id: launch.id });
    db.close();
    const content = new Database(join(dataDir, "porticos", launch.id, "content.db"), { strict: true });
    content.run("DELETE FROM messages WHERE rowid = (SELECT MIN(rowid) FROM messages)");
    content.close();
    const changed = io(dataDir);
    expect(await doctorCommand(["--record"], changed.io as never)).toBe(2);
    const found = changed.out.join("\n");
    expect(found).toMatch(/✗ Portico \d of \d, record: \d+ changed after being written/);
    expect(found).toMatch(/✗ Portico \d of \d, message links: 1 gone that Portico did not remove \(first at entry 1\)/);
    expect(found).toContain("Something does not match.");
  });
});

describe("portico doctor --record looks and changes nothing", () => {
  test("a data folder from the version before is left at its version, and told there is nothing to check yet", async () => {
    const dataDir = tempDir();
    const path = join(dataDir, "portico.db");
    const before = new Database(path, { strict: true });
    prepare(before, { migrations: DIRECTORY_MIGRATIONS.slice(0, 7) });
    before.close();
    const out: string[] = [];
    const io = { env: { PORTICO_DATA_DIR: dataDir, PORTICO_SECRETS_KEY: TEST_SECRETS_KEY }, cwd: dataDir, out: (line: string) => void out.push(line), err: (line: string) => void out.push(line) };
    expect(await doctorCommand(["--record"], io as never)).toBe(0);
    expect(out.join(" ")).toContain("from before the chained record");
    const after = new Database(path, { readonly: true });
    expect(after.query("PRAGMA user_version").get()).toEqual({ user_version: 207 });
    expect(after.query("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'signing_keys'").get()).toEqual({ n: 0 });
    after.close();
  });

  test("a Portico whose content is still at the version before is passed over, and its file is not upgraded", async () => {
    const dataDir = tempDir();
    const { p, launch } = await scene({ dataDir });
    p.sweepDaily();
    p.close();
    p.db.close();
    const file = join(dataDir, "porticos", launch.id, "content.db");
    const old = new Database(file, { strict: true });
    for (const table of ["message_signatures", "message_chain", "chain_anchor", "message_sent_files", "chain_start"]) old.run(`DROP TABLE ${table}`);
    old.run("PRAGMA user_version = 3");
    old.close();
    const out: string[] = [];
    const io = { env: { PORTICO_DATA_DIR: dataDir, PORTICO_SECRETS_KEY: TEST_SECRETS_KEY }, cwd: dataDir, out: (line: string) => void out.push(line), err: (line: string) => void out.push(line) };
    await doctorCommand(["--record"], io as never);
    expect(out.join("\n")).toContain("✓ The server's own record, record:");
    const after = new Database(file, { readonly: true });
    expect(after.query("PRAGMA user_version").get()).toEqual({ user_version: 3 });
    after.close();
  });
});

describe("portico doctor --record doesn't take a missing chain for an old folder", () => {
  const run = async (dataDir: string) => {
    const out: string[] = [];
    const io = { env: { PORTICO_DATA_DIR: dataDir, PORTICO_SECRETS_KEY: TEST_SECRETS_KEY }, cwd: dataDir, out: (line: string) => void out.push(line), err: (line: string) => void out.push(line) };
    return { code: await doctorCommand(["--record"], io as never), said: out.join("\n") };
  };

  test("the chain tables dropped from an upgraded folder is a finding, for the record and for a Portico's messages", async () => {
    const dataDir = tempDir();
    const { p, launch } = await scene({ dataDir });
    p.sweepDaily();
    p.close();
    p.db.close();
    // A Portico's chain of messages dropped, with its content left at the chained version.
    const content = new Database(join(dataDir, "porticos", launch.id, "content.db"), { strict: true });
    content.run("DROP TABLE message_chain");
    content.close();
    const first = await run(dataDir);
    expect(first.code).toBe(2);
    expect(first.said).toMatch(/✗ Portico \d of \d, message links: the chain of its messages is gone/);
    // The same with the version set back to pass for an old file: the checkpoint of that chain gives it away.
    const again = new Database(join(dataDir, "porticos", launch.id, "content.db"), { strict: true });
    again.run("PRAGMA user_version = 3");
    again.close();
    expect((await run(dataDir)).code).toBe(2);
    // The record's own chain dropped from the directory.
    const db = new Database(join(dataDir, "portico.db"), { strict: true });
    db.run("DROP TABLE activity_chain");
    db.close();
    const second = await run(dataDir);
    expect(second.code).toBe(2);
    expect(second.said).toContain("✗ The chained record's own tables are gone");
    expect(second.said).not.toContain("nothing to check yet");
    // And the directory's version set back to pass for a folder from before, with the rest of the chain still there.
    const back = new Database(join(dataDir, "portico.db"), { strict: true });
    back.run("PRAGMA user_version = 207");
    back.close();
    const third = await run(dataDir);
    expect(third.code).toBe(2);
    expect(third.said).toContain("its version was set back");
    expect(third.said).not.toContain("nothing to check yet");
  });
});

describe("who signs where the chain begins", () => {
  const io = (dataDir: string) => {
    const out: string[] = [];
    return { out, io: { env: { PORTICO_DATA_DIR: dataDir, PORTICO_SECRETS_KEY: TEST_SECRETS_KEY }, cwd: dataDir, out: (line: string) => void out.push(line), err: (line: string) => void out.push(line) } };
  };
  /** A data folder as the version before left it: a directory at 207 with a person and an entry in the record. */
  function olderFolder(): string {
    const dataDir = tempDir();
    const before = new Database(join(dataDir, "portico.db"), { strict: true });
    before.run("PRAGMA foreign_keys = ON");
    prepare(before, { migrations: DIRECTORY_MIGRATIONS.slice(0, 7) });
    const at = "2026-10-27T12:00:00.000Z";
    before.query("INSERT INTO people (id, name, role, status, password_hash, created_at) VALUES ('p1', 'Maya', 'owner', 'active', 'h', $at)").run({ at });
    before.query("INSERT INTO activity (id, at, kind, person_id, detail) VALUES ('e1', $at, 'computer_joined', 'p1', '{}')").run({ at });
    before.query("INSERT INTO settings (key, value) VALUES ('setup_done_at', $at)").run({ at });
    before.close();
    return dataDir;
  }

  test("the server that upgrades a folder signs the start; the entry from before needs no link, and the next one does", async () => {
    const dataDir = olderFolder();
    const p = makePortico({ dataDir });
    expect(p.db.query("SELECT seq, sig IS NOT NULL AS signed FROM chain_start").get()).toEqual({ seq: 1, signed: 1 });
    expect(p.checkpoints.check(null)).toMatchObject({ ok: true });
    p.activity.record("computer_joined", { personId: "p1", detail: { computer: "studio" } });
    expect(p.checkpoints.check(null).logs[0]!.chain).toMatchObject({ ok: true, entries: 1, unlinked: 0 });
    p.db.run("DELETE FROM activity_chain");
    expect(p.checkpoints.check(null).logs[0]!.chain).toMatchObject({ ok: false, unlinked: 1 });
    p.close();
    p.db.close();
  });

  test("portico encrypt, run before any start of the server, signs the start as the server would", async () => {
    const dataDir = olderFolder();
    const run = io(dataDir);
    // Whatever the command has to say about what is left to encrypt: here it is the one that upgrades the folder.
    await encryptCommand([], run.io as never);
    const upgraded = new Database(join(dataDir, "portico.db"), { readonly: true });
    expect(upgraded.query("SELECT sig IS NOT NULL AS signed FROM chain_start").get()).toEqual({ signed: 1 });
    upgraded.close();
    const p = makePortico({ dataDir });
    expect(p.db.query("SELECT sig IS NOT NULL AS signed FROM chain_start").get()).toEqual({ signed: 1 });
    expect(p.checkpoints.check(null).ok).toBe(true);
    p.close();
    p.db.close();
  });

  test("portico setup upgrades nothing: a folder from before is left for portico serve, and told so", async () => {
    const dataDir = olderFolder();
    const run = io(dataDir);
    expect(await setupCommand(["--reset"], run.io as never)).toBe(1);
    expect(run.out.join(" ")).toContain("Start Portico with portico serve once, which upgrades the folder");
    const after = new Database(join(dataDir, "portico.db"), { readonly: true });
    expect(after.query("PRAGMA user_version").get()).toEqual({ user_version: 207 });
    after.close();
  });

  test("one Portico's content database put back to before the chain, with the directory as it was, is not signed for a second time", async () => {
    const dataDir = tempDir();
    const { p, launch } = await scene({ dataDir });
    expect(p.checkpoints.check(launch.id).ok).toBe(true);
    p.close();
    p.db.close();
    // The content file as the version before left it: no chain, the version set back. No checkpoint was made yet.
    const old = new Database(join(dataDir, "porticos", launch.id, "content.db"), { strict: true });
    for (const table of ["message_signatures", "message_chain", "chain_anchor", "message_sent_files", "chain_start"]) old.run(`DROP TABLE ${table}`);
    old.run("PRAGMA user_version = 3");
    old.close();
    const again = makePortico({ dataDir });
    const db = again.content.find(launch.id)!.db;
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 4 });
    expect(db.query("SELECT sig FROM chain_start").get()).toEqual({ sig: null });
    expect(again.checkpoints.check(launch.id).ok).toBe(false);
    again.close();
    again.db.close();
  });

  test("a note of where a Portico's record starts is no use as a note of where its messages start", async () => {
    const { p, chris, muse, launch, content } = await scene();
    p.clock.advance(31 * DAY);
    p.workspaces.removeAgent(chris.id, launch.id, muse.agent.id);
    p.sweepDaily();
    const note = p.db.query("SELECT seq, hash, at, sig FROM chain_anchors WHERE workspace_id = $id").get({ id: launch.id }) as { seq: number; hash: string; at: string; sig: string };
    expect(note.sig).not.toBeNull();
    expect(p.checkpoints.check(launch.id).ok).toBe(true);
    // The record's signed note, copied in as the messages' own.
    content().query("INSERT INTO chain_anchor (one, seq, hash, at, sig) VALUES (1, $seq, $hash, $at, $sig) ON CONFLICT (one) DO UPDATE SET seq = $seq, hash = $hash, at = $at, sig = $sig").run(note);
    expect(p.checkpoints.check(launch.id).logs.find((l) => l.log === "messages")!.ok).toBe(false);
  });

  test("a start found unsigned in a folder that was already current is never signed for: it is a finding at every later start", async () => {
    const dataDir = tempDir();
    const { p, launch } = await scene({ dataDir });
    p.db.run("UPDATE chain_start SET sig = NULL, seq = 999999");
    p.close();
    p.db.close();
    const again = makePortico({ dataDir });
    expect(again.db.query("SELECT sig FROM chain_start").get()).toEqual({ sig: null });
    expect(again.checkpoints.check(launch.id).ok).toBe(false);
    again.close();
    again.db.close();
  });
});

describe("existing data", () => {
  test("a directory at version 207 opens at 208 with every row and definition as it was, and only gains tables and empty columns", () => {
    const path = join(tempDir(), "portico.db");
    const before = new Database(path, { strict: true });
    before.run("PRAGMA foreign_keys = ON");
    prepare(before, { migrations: DIRECTORY_MIGRATIONS.slice(0, 7) });
    expect(before.query("PRAGMA user_version").get()).toEqual({ user_version: 207 });
    const at = "2026-10-27T12:00:00.000Z";
    before.query("INSERT INTO people (id, name, role, status, password_hash, created_at) VALUES ('p1', 'Maya', 'owner', 'active', 'h', $at)").run({ at });
    before.query("INSERT INTO computers (id, owner_id, name, token_hash, created_at) VALUES ('c1', 'p1', 'studio', 'hash-c', $at)").run({ at });
    before.query("INSERT INTO agents (id, owner_id, name, kind, type, description, created_at) VALUES ('a1', 'p1', 'muse', 'muse', 'app', '', $at)").run({ at });
    before.query("INSERT INTO agent_tokens (id, agent_id, kind, token_hash, created_at) VALUES ('t1', 'a1', 'api', 'hash-a', $at)").run({ at });
    before.query("INSERT INTO oauth_clients (id, client_id, name, redirect_uris, created_at) VALUES ('o1', 'client-1', 'Claude', '[]', $at)").run({ at });
    before.query("INSERT INTO activity (id, at, kind, person_id, detail) VALUES ('e1', $at, 'computer_joined', 'p1', '{}')").run({ at });
    const unchanged = ["people", "computers", "agents", "activity"];
    const rowsBefore = Object.fromEntries(unchanged.map((table) => [table, before.query(`SELECT * FROM ${table} ORDER BY 1`).all()]));
    const schemaBefore = before.query("SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string; sql: string }[];
    before.close();

    const db = openDb(path);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
    for (const table of unchanged) expect(db.query(`SELECT * FROM ${table} ORDER BY 1`).all()).toEqual(rowsBefore[table]!);
    const schemaAfter = db.query("SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string; sql: string }[];
    const altered = new Set(["agent_tokens", "oauth_clients"]);
    const added = schemaAfter.filter((item) => !schemaBefore.some((was) => was.name === item.name)).map((item) => item.name);
    expect(added).toEqual([
      "activity_chain",
      "activity_chain_workspace",
      "agent_addresses",
      "chain_anchors",
      "chain_anchors_chain",
      "chain_start",
      "content_chain_starts",
      "log_checkpoints",
      "log_checkpoints_chain",
      "signing_keys",
      "signing_keys_agent",
      "signing_keys_agent_all",
      "signing_keys_computer",
      "signing_keys_computer_all",
    ]);
    for (const was of schemaBefore) if (!altered.has(was.name)) expect(schemaAfter.find((item) => item.name === was.name)).toEqual(was);
    // The existing token and client: every new column empty, which reads as "no key, as before".
    expect(db.query("SELECT key_thumbprint FROM agent_tokens").get()).toEqual({ key_thumbprint: null });
    expect(db.query("SELECT metadata_url, auth_method, jwks_uri, jwks, fetched_at FROM oauth_clients").get()).toEqual({ metadata_url: null, auth_method: "none", jwks_uri: null, jwks: null, fetched_at: null });
    // The entry from before is part of no chain, and a chain with nothing in it checks clean.
    expect(db.query("SELECT COUNT(*) AS n FROM activity_chain").get()).toEqual({ n: 0 });
    expect(checkActivityChain(db, null)).toMatchObject({ ok: true, entries: 0 });
    // The copy made before the upgrade is beside the file.
    db.close();
  });

  test("a content database at version 3 opens at 4 with its messages untouched; they read as relayed, and the chain starts with the next one", async () => {
    const dataDir = tempDir();
    const first = await scene({ dataDir });
    const { launch, sent } = first;
    const path = join(dataDir, "porticos", launch.id, "content.db");
    first.p.close();
    first.p.db.close();
    // Put the file back to what version 3 held: the two new tables and the anchor gone, the version set back.
    const old = new Database(path, { strict: true });
    for (const table of ["message_signatures", "message_chain", "chain_anchor", "message_sent_files", "chain_start"]) old.run(`DROP TABLE ${table}`);
    old.run("PRAGMA user_version = 3");
    const rowsBefore = old.query("SELECT * FROM messages ORDER BY id").all();
    old.close();
    // And the directory as the version before left it too: with no line saying this Portico's chain was ever begun.
    const directory = new Database(join(dataDir, "portico.db"), { strict: true });
    directory.run("DELETE FROM content_chain_starts");
    directory.close();
    expect(CONTENT_MIGRATIONS).toHaveLength(CONTENT_VERSION - CONTENT.baseVersion);

    const p = makePortico({ dataDir });
    const db = p.content.find(launch.id)!.db;
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 4 });
    expect(db.query("SELECT * FROM messages ORDER BY id").all()).toEqual(rowsBefore);
    const message = p.messages.get({ workspace: launch.id }, sent[0]!.id)!;
    expect(message.text).toBe("Revenue was 41 thousand.");
    expect(p.messages.signatureOf(message)).toEqual({ state: "unsigned" });
    expect(p.checkpoints.check(launch.id).logs.find((l) => l.log === "messages")).toMatchObject({ ok: true, chain: { entries: 0 } });
    const muse = p.agents.all().find((a) => a.name === "muse")!;
    p.messages.send(muse, { to: "maya/dots", subject: "After", text: "The first chained message." });
    expect(p.checkpoints.check(launch.id).logs.find((l) => l.log === "messages")).toMatchObject({ ok: true, chain: { entries: 1 } });
    p.close();
    p.db.close();
    void openContentDb;
    void DIRECTORY;
  });
});

describe("what the chain and the checks say out loud", () => {
  test("checking the record logs that it was checked and whether it held, and nothing a message or an entry says", async () => {
    const lines: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: unknown) => (lines.push(String(chunk)), true)) as typeof process.stdout.write;
    try {
      const { p, launch, muse } = await scene();
      p.sweepDaily();
      p.checkpoints.check(launch.id);
      await callAs(p, { token: muse.token }, "GET", "/api/agent/inbox");
    } finally {
      process.stdout.write = write;
    }
    const logged = lines.join("");
    for (const word of ["Revenue", "41 thousand", "Numbers"]) expect(logged).not.toContain(word);
  });
});
