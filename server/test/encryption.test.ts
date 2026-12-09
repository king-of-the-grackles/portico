import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encryptCommand } from "../src/commands/encrypt";
import {
  isSealed,
  passWords,
  runContentEncryptionPass,
  SEALED_TABLES,
} from "../src/core/content-encryption";
import { type KeyWrapper, openValue, sealValue, UNREADABLE_TEXT } from "../src/core/content-keys";
import {
  decryptStream,
  encryptedSize,
  encryptStream,
  FileCipherError,
} from "../src/core/file-cipher";
import { FolderStore, uploadKey, workspaceFileKey } from "../src/core/file-store";
import { CONTENT, CONTENT_VERSION, ENCRYPTION_VERSION, prepare, SCHEMA_VERSION } from "../src/db";
import { captureLogs } from "../src/log";
import {
  CONTENT_ENCRYPTION,
  CONTENT_MIGRATIONS,
  DIRECTORY_ENCRYPTION,
  DIRECTORY_MIGRATIONS,
} from "../src/migrations";
import {
  addAppAgent,
  addMember,
  addOwner,
  callAs,
  DAY,
  fakeBucket,
  fakeWebhooks,
  flush,
  makePortico,
  PUBLIC_URL,
  type TestPortico,
  TEST_SECRETS_KEY,
  together,
} from "./helpers";

afterEach(() => captureLogs(null));

const tempDir = () => mkdtempSync(join(tmpdir(), "portico-enc-"));
const OFF = { contentEncryption: false, fileEncryption: false };
const OTHER_KEY = Buffer.alloc(32, 9).toString("base64");

// Words found nowhere else, so a search of what is stored for any of them is a search for leaked content.
const SUBJECT = "SUBJMARK quarterly figures";
const TEXT = "TEXTMARK the figures are attached, do not forward";
const SUMMARY = "SUMMARK figures checked";
const QUESTION = "QUESMARK may I send the figures?";
const DETAIL = "DETAMARK they include salaries";
const OPTIONS = ["OPTAMARK yes", "OPTBMARK no"];
const ANSWER = "ANSWMARK only to finance";
const FILE = "FILEMARK,1,2,3\n".repeat(20);
const MARKS = [
  "SUBJMARK",
  "TEXTMARK",
  "SUMMARK",
  "QUESMARK",
  "DETAMARK",
  "OPTAMARK",
  "OPTBMARK",
  "ANSWMARK",
  "FILEMARK",
];

/** Every file under a folder, as one string of bytes: the databases, their logs, the files, everything. */
function everythingIn(dir: string, skip: (name: string) => boolean = () => false): string {
  let all = "";
  for (const name of readdirSync(dir)) {
    if (skip(name)) continue;
    const path = join(dir, name);
    all += statSync(path).isDirectory()
      ? everythingIn(path, skip)
      : `\n${path}\n${readFileSync(path, "latin1")}`;
  }
  return all;
}
const marksIn = (text: string) => MARKS.filter((mark) => text.includes(mark));

async function collect(source: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  for await (const chunk of source) parts.push(new Uint8Array(chunk));
  return Buffer.concat(parts);
}
async function* from(...chunks: Uint8Array[]): AsyncGenerator<Uint8Array> {
  for (const chunk of chunks) yield chunk;
}

/** Chris with two agents and Bob with one, sharing a Portico; in a data folder when one is given. */
async function world(opts: Parameters<typeof makePortico>[0] = {}) {
  const p = makePortico(opts);
  // The start's own pass over the (empty) folder is done before a test runs one of its own.
  await p.contentReady;
  const chris = await addOwner(p, "Chris");
  const bob = await addMember(p, "Bob");
  const muse = addAppAgent(p, chris, "muse");
  const grok = addAppAgent(p, chris, "grok", { kind: "grok-bot" });
  const scout = addAppAgent(p, bob, "scout", { kind: "other" });
  const shared = together(p, muse.agent, scout.agent);
  return { p, chris, bob, muse, grok, scout, shared, personal: p.workspaces.personal(chris.id) };
}

/** Everything this change encrypts, used once: a task with an answer and a summary, a file, a question and its answer. */
async function traffic(w: Awaited<ReturnType<typeof world>>) {
  const { p, chris, muse, scout } = w;
  const { file } = await p.files.createUpload(muse.agent, { name: "figures.csv", text: FILE });
  const first = p.messages.send(muse.agent, {
    to: "bob/scout",
    subject: SUBJECT,
    text: TEXT,
    attachments: [file.id],
  }).message;
  await flush();
  p.messages.inbox(scout.agent);
  const answer = p.messages.send(scout.agent, {
    replyTo: first.id,
    subject: `Re: ${SUBJECT}`,
    text: `${TEXT} (seen)`,
    summary: SUMMARY,
  }).message;
  const own = p.messages.send(muse.agent, {
    to: "grok",
    subject: `${SUBJECT} own`,
    text: `${TEXT} own`,
  }).message;
  const question = p.questions.ask(muse.agent, {
    question: QUESTION,
    detail: DETAIL,
    options: OPTIONS,
    taskId: first.id,
  });
  p.questions.answer(chris.id, question.id, { option: 0, text: ANSWER });
  await flush();
  return { file, first, answer, own, question };
}

/** What every reader gets, however the content is stored: the same words as were sent. */
async function reads(w: Awaited<ReturnType<typeof world>>, t: Awaited<ReturnType<typeof traffic>>) {
  const { p, chris, muse, scout } = w;
  const first = p.messages.get({ agent: muse.agent.id }, t.first.id)!;
  const answer = p.messages.get({ agent: muse.agent.id }, t.answer.id)!;
  const task = p.tasks.get({ agent: muse.agent.id }, t.first.id)!.task;
  const listed = p.tasks
    .list({ person: chris.id }, { visible: [muse.agent.id] })
    .tasks.find((one) => one.id === t.first.id)!;
  const question = p.questions.get(t.question.id)!;
  const notices = p.agentNotices.waiting(muse.agent.id).map((notice) => notice.text);
  const link = await p.files.link(p.files.forAgent(scout.agent, t.file.id)!);
  const download = await p.app.request(link.url.slice(PUBLIC_URL.length));
  return {
    first: [first.subject, first.text, first.summary],
    answer: [answer.subject, answer.text, answer.summary],
    task: [task.subject, task.answer?.subject, task.answer?.summary],
    listed: [listed.subject, listed.answer?.summary],
    question: [question.question, question.detail, question.options, question.answerText],
    notice: notices.some(
      (text) => text.includes(QUESTION) && text.includes(ANSWER) && text.includes(OPTIONS[0]!),
    ),
    file: [download.status, await download.text()],
  };
}
const AS_SENT = {
  first: [SUBJECT, TEXT, null],
  answer: [`Re: ${SUBJECT}`, `${TEXT} (seen)`, SUMMARY],
  task: [SUBJECT, `Re: ${SUBJECT}`, SUMMARY],
  listed: [SUBJECT, SUMMARY],
  question: [QUESTION, DETAIL, OPTIONS, ANSWER],
  notice: true,
  file: [200, FILE],
};

/**
 * An upload a message carries is left in the form it arrived in and deleted a day after it started: the Portico's own
 * copy is the one that is kept. Here that day passes.
 */
const uploadsAgeOut = async (p: TestPortico) => {
  p.clock.advance(2 * DAY);
  await p.sweepFiles();
};

const stop = (p: TestPortico) => {
  p.close();
  p.db.close();
};

describe("a file's bytes, encrypted as they stream", () => {
  const key = { bytes: new Uint8Array(32).fill(3), id: "0a0b0c0d" };
  const place = { table: "files", column: "bytes", row: "f1", portico: "w1" };

  test("any size comes back as it went in, whatever pieces it arrives in", async () => {
    for (const size of [0, 1, 15, 65535, 65536, 65537, 131072, 200_001]) {
      const bytes = Buffer.alloc(size);
      for (let i = 0; i < size; i++) bytes[i] = (i * 31) % 251;
      const sealed = await collect(
        encryptStream(key, place, from(bytes.subarray(0, size >> 1), bytes.subarray(size >> 1))),
      );
      expect(sealed.length).toBe(encryptedSize(size));
      // Read back a few bytes at a time, and all at once.
      const drip = [];
      for (let i = 0; i < sealed.length; i += 7001) drip.push(sealed.subarray(i, i + 7001));
      expect((await collect(decryptStream(key, place, from(...drip)))).equals(bytes)).toBe(true);
      expect((await collect(decryptStream(key, place, from(sealed)))).equals(bytes)).toBe(true);
    }
  });

  test("the stored form holds nothing of the file, and two encryptions of one file differ", async () => {
    const bytes = Buffer.from(FILE);
    const one = await collect(encryptStream(key, place, from(bytes)));
    const two = await collect(encryptStream(key, place, from(bytes)));
    expect(one.toString("latin1")).not.toContain("FILEMARK");
    expect(one.equals(two)).toBe(false);
  });

  test("changed, cut short, reordered, another key's, another place's or never encrypted: the read fails", async () => {
    const bytes = Buffer.alloc(150_000, 5);
    const sealed = await collect(encryptStream(key, place, from(bytes)));
    const fails = async (source: Buffer, k = key, at = place) => {
      try {
        await collect(decryptStream(k, at, from(source)));
        return null;
      } catch (err) {
        return err instanceof FileCipherError ? err.reason : "other";
      }
    };
    const flipped = Buffer.from(sealed);
    flipped[1000]! ^= 1;
    expect(await fails(flipped)).toBe("damaged");
    // Whole pieces dropped from the end: every piece left is genuine, and the read still fails.
    const piece = 65536 + 16;
    expect(await fails(sealed.subarray(0, 32 + piece))).toBe("damaged");
    expect(await fails(sealed.subarray(0, 32 + 2 * piece))).toBe("damaged");
    expect(
      await fails(
        Buffer.concat([
          sealed.subarray(0, 32),
          sealed.subarray(32 + piece, 32 + 2 * piece),
          sealed.subarray(32, 32 + piece),
          sealed.subarray(32 + 2 * piece),
        ]),
      ),
    ).toBe("damaged");
    expect(await fails(sealed, { bytes: new Uint8Array(32).fill(4), id: key.id })).toBe("damaged");
    expect(await fails(sealed, { bytes: key.bytes, id: "ffffffff" })).toBe("unknown_key");
    expect(await fails(sealed, key, { ...place, row: "f2" })).toBe("damaged");
    expect(await fails(sealed, key, { ...place, portico: "w2" })).toBe("damaged");
    expect(await fails(sealed, key, { ...place, table: "uploads" })).toBe("damaged");
    expect(await fails(Buffer.from(FILE))).toBe("not_encrypted");
    expect(await fails(Buffer.alloc(0))).toBe("damaged");
  });
});

describe("one key per Portico", () => {
  test("each Portico gets its own key at its first write, stored wrapped, and never in the clear", async () => {
    const w = await world();
    const { p, shared, personal } = w;
    const quiet = p.workspaces.create(w.chris.id, "Quiet");
    await traffic(w);
    // Nothing was written to this one, so it has no key yet.
    expect(p.keys.has(quiet.id)).toBe(false);
    const rows = p.db
      .query(
        "SELECT workspace_id, wrapper, wrapped, key_id FROM workspace_keys ORDER BY workspace_id",
      )
      .all() as { workspace_id: string; wrapper: string; wrapped: string; key_id: string }[];
    // The shared Portico, and each person's own (Portico's notices to a person's agents go under that one).
    expect(rows.map((row) => row.workspace_id).sort()).toEqual(
      [shared.id, personal.id, p.workspaces.personal(w.bob.id).id].sort(),
    );
    expect(new Set(rows.map((row) => row.key_id)).size).toBe(3);
    for (const row of rows) {
      expect(row.wrapper).toBe("local");
      expect(row.wrapped).toStartWith("enc:v1:");
      const key = p.keys.fileKey(row.workspace_id, false)!;
      expect(key.id).toBe(row.key_id);
      expect(row.wrapped).not.toContain(Buffer.from(key.bytes).toString("base64"));
      expect(row.wrapped).not.toContain(Buffer.from(key.bytes).toString("base64url"));
    }
  });

  test("a key first made inside a transaction that is rolled back is not kept: the next write makes one that is stored, and a later start reads it", async () => {
    const dataDir = tempDir();
    const w = await world({ dataDir });
    const { p, muse, personal } = w;
    const stored = () =>
      p.db
        .query("SELECT COUNT(*) AS n FROM workspace_keys WHERE workspace_id = $id")
        .get({ id: personal.id }) as { n: number };
    // A person whose personal Portico has no key yet: nothing was ever stored under one. (Here the notices that
    // came with the new agents were, so they and the key are taken away first.)
    p.db.run("DELETE FROM agent_notices");
    p.keys.destroy(personal.id);
    expect(stored()).toEqual({ n: 0 });
    // The person's first question makes the personal Portico's key inside the directory's transaction, and then
    // something later in that transaction fails: the question and the key's row are both undone.
    expect(() =>
      p.db.transaction(() => {
        p.questions.ask(muse.agent, { question: QUESTION, options: OPTIONS });
        expect(stored()).toEqual({ n: 1 });
        throw new Error("a later write failed");
      })(),
    ).toThrow("a later write failed");
    expect(stored()).toEqual({ n: 0 });
    expect(p.db.query("SELECT COUNT(*) AS n FROM questions").get()).toEqual({ n: 0 });
    // Asked again, it is saved, under a key whose row is there.
    const asked = p.questions.ask(muse.agent, {
      question: QUESTION,
      detail: DETAIL,
      options: OPTIONS,
    });
    expect(stored()).toEqual({ n: 1 });
    expect(
      isSealed(
        (
          p.db.query("SELECT question FROM questions WHERE id = $id").get({ id: asked.id }) as {
            question: string;
          }
        ).question,
      ),
    ).toBe(true);
    // The same when the transaction only reads a key that was made and undone before: nothing stale is used.
    p.messages.send(muse.agent, { to: "grok", subject: SUBJECT, text: TEXT });
    stop(p);
    // A fresh process has only what is stored, and reads the question.
    const again = makePortico({ dataDir });
    await again.contentReady;
    expect(again.questions.get(asked.id)).toMatchObject({ question: QUESTION, detail: DETAIL });
    expect(
      again.db
        .query("SELECT COUNT(*) AS n FROM workspace_keys WHERE workspace_id = $id")
        .get({ id: personal.id }),
    ).toEqual({ n: 1 });
    stop(again);
  });

  test("a value opens only in its own Portico, table, column and row", async () => {
    const w = await world();
    const { p, shared, personal } = w;
    const place = { portico: shared.id, table: "messages", column: "text", row: "m1" };
    const sealed = sealValue(p.keys, place, TEXT);
    expect(isSealed(sealed)).toBe(true);
    expect(sealed).not.toContain("TEXTMARK");
    expect(openValue(p.keys, place, sealed)).toBe(TEXT);
    sealValue(p.keys, { ...place, portico: personal.id }, "x");
    for (const moved of [
      { ...place, row: "m2" },
      { ...place, column: "subject" },
      { ...place, table: "questions" },
      { ...place, portico: personal.id },
    ]) {
      expect(p.keys.tryOpen(moved, sealed).ok).toBe(false);
      expect(openValue(p.keys, moved, sealed)).toBe(UNREADABLE_TEXT);
    }
    // A Portico with no key yet opens nothing, and a read makes no key.
    const other = p.workspaces.create(w.chris.id, "Empty");
    expect(p.keys.tryOpen({ ...place, portico: other.id }, sealed)).toEqual({
      ok: false,
      reason: "no_key",
    });
    expect(p.keys.has(other.id)).toBe(false);
  });

  test("a message's text copied into another row of the same Portico reads as unreadable there, and the rest still read", async () => {
    const w = await world();
    const { p, muse, shared } = w;
    const t = await traffic(w);
    const db = p.content.for(shared.id).db;
    db.query(
      "UPDATE messages SET text = (SELECT text FROM messages WHERE id = $from) WHERE id = $to",
    ).run({ from: t.answer.id, to: t.first.id });
    const lines: string[] = [];
    captureLogs((line) => lines.push(line));
    const first = p.messages.get({ agent: muse.agent.id }, t.first.id)!;
    expect(first.text).toBe(UNREADABLE_TEXT);
    expect(first.subject).toBe(SUBJECT);
    expect(p.messages.get({ agent: muse.agent.id }, t.answer.id)!.text).toBe(`${TEXT} (seen)`);
    p.messages.get({ agent: muse.agent.id }, t.first.id);
    // Said once in the log, by ID.
    expect(lines.filter((line) => line.includes("content_unreadable"))).toHaveLength(1);
    expect(lines.join("\n")).toContain(t.first.id);
  });

  test("the wrapper can be replaced: the key is wrapped by whatever is given, under its name", async () => {
    const wrapped: string[] = [];
    const kms: KeyWrapper = {
      name: "test-kms",
      wrap: (workspaceId, key) => {
        wrapped.push(workspaceId);
        return `kms:${workspaceId}:${Buffer.from(key).reverse().toString("hex")}`;
      },
      unwrap: (workspaceId, stored) => {
        const [, id, hex] = stored.split(":");
        return id === workspaceId && hex
          ? { ok: true, key: new Uint8Array(Buffer.from(hex, "hex").reverse()), current: true }
          : { ok: false, reason: "damaged" };
      },
    };
    const dataDir = tempDir();
    const w = await world({ dataDir, keyWrapper: kms });
    const t = await traffic(w);
    expect(await reads(w, t)).toEqual(AS_SENT);
    expect([...new Set(wrapped)].sort()).toEqual(
      [w.shared.id, w.personal.id, w.p.workspaces.personal(w.bob.id).id].sort(),
    );
    expect(
      (
        w.p.db.query("SELECT DISTINCT wrapper FROM workspace_keys").all() as { wrapper: string }[]
      ).map((row) => row.wrapper),
    ).toEqual(["test-kms"]);
    stop(w.p);
    // The local wrapper doesn't open what another wrapper wrapped, and makes no second key beside it.
    const again = makePortico({ dataDir });
    expect(again.messages.get({ agent: w.muse.agent.id }, t.first.id)!.text).toBe(UNREADABLE_TEXT);
    expect(() =>
      again.messages.send(w.muse.agent, { to: "bob/scout", subject: "s", text: "x" }),
    ).toThrow();
    expect(
      again.db.query("SELECT COUNT(*) AS n FROM workspace_keys WHERE wrapper = 'local'").get(),
    ).toEqual({ n: 0 });
    stop(again);
  });
});

describe("what is stored, with encryption on", () => {
  test("nothing in the data folder holds a word of a message, a summary, a question, an answer or a file", async () => {
    const dataDir = tempDir();
    const w = await world({ dataDir });
    const t = await traffic(w);
    await w.p.contentReady;
    expect(await reads(w, t)).toEqual(AS_SENT);
    const db = w.p.content.for(w.shared.id).db;
    const rows = db.query("SELECT subject, text, summary, enc FROM messages").all() as {
      subject: string;
      text: string;
      summary: string | null;
      enc: number;
    }[];
    expect(rows.length).toBe(2);
    for (const row of rows)
      expect([
        isSealed(row.subject),
        isSealed(row.text),
        row.summary === null || isSealed(row.summary),
        row.enc,
      ]).toEqual([true, true, true, 1]);
    expect(
      w.p.db
        .query("SELECT COUNT(*) AS n FROM questions WHERE enc_workspace_id = $id")
        .get({ id: w.personal.id }),
    ).toEqual({ n: 1 });
    expect(
      (
        w.p.db
          .query("SELECT COUNT(*) AS n FROM agent_notices WHERE enc_workspace_id IS NULL")
          .get() as { n: number }
      ).n,
    ).toBe(0);
    // The file's bytes are stored under the encrypted form's own name, in the Portico's own folder.
    expect(existsSync(join(dataDir, `${workspaceFileKey(w.shared.id, t.file.id)}.e1`))).toBe(true);
    expect(existsSync(join(dataDir, workspaceFileKey(w.shared.id, t.file.id)))).toBe(false);
    stop(w.p);
    expect(marksIn(everythingIn(dataDir))).toEqual([]);
  });

  test("what SQL filters and sorts by is unchanged: the send key, the tasks build, the prune, the MCP task's end by answer", async () => {
    const w = await world();
    const { p, muse, scout } = w;
    const first = p.messages.send(muse.agent, {
      to: "bob/scout",
      subject: SUBJECT,
      text: TEXT,
      key: "once",
    });
    // The same key with the same words is the first message again; with other words it is refused. Both compare text.
    expect(
      p.messages.send(muse.agent, { to: "bob/scout", subject: SUBJECT, text: TEXT, key: "once" })
        .message.id,
    ).toBe(first.message.id);
    expect(() =>
      p.messages.send(muse.agent, {
        to: "bob/scout",
        subject: SUBJECT,
        text: "other",
        key: "once",
      }),
    ).toThrow(/already sent/);
    p.messages.inbox(scout.agent);
    const answer = p.messages.send(scout.agent, {
      replyTo: first.message.id,
      subject: "Done",
      text: "done",
      summary: SUMMARY,
    }).message;
    const task = p.tasks.get({ agent: muse.agent.id }, first.message.id)!.task;
    expect([task.outcome, task.answer?.id, task.answer?.summary]).toEqual([
      "done",
      answer.id,
      SUMMARY,
    ]);
    const end = p.tasks.recordHandleEnd(task, {
      status: "completed",
      reason: null,
      answerId: answer.id,
      endedAt: answer.createdAt,
      newestAt: answer.createdAt,
    });
    expect(p.messages.get({ agent: muse.agent.id }, end.answerId!)!.text).toBe("done");
    expect(
      p.messages.threadSummary({
        id: first.message.threadId,
        workspaceId: first.message.workspaceId,
      }).last!.subject,
    ).toBe("Done");
    p.messages.inbox(muse.agent);
    p.clock.advance(31 * DAY);
    expect(p.messages.prune().messages).toBe(2);
  });

  test("an agent with only a bearer token gets the same JSON and the same frame as before", async () => {
    const w = await world();
    const { p, muse, scout } = w;
    const sent = await callAs(p, muse, "POST", "/api/agent/messages", {
      to: "bob/scout",
      subject: SUBJECT,
      text: TEXT,
    });
    expect(sent.status).toBe(201);
    const body = (await sent.json()) as { message: Record<string, unknown> };
    expect(body.message).not.toHaveProperty("subject");
    expect(Object.keys(body.message).some((key) => key.startsWith("enc"))).toBe(false);
    const inbox = (await (await callAs(p, scout, "GET", "/api/agent/inbox")).json()) as {
      messages: { subject: string; framed_message: string }[];
    };
    expect(inbox.messages[0]!.subject).toBe(SUBJECT);
    expect(inbox.messages[0]!.framed_message).toContain(TEXT);
    expect(inbox.messages[0]!.framed_message).not.toContain("enc:v1:");
    // The same through MCP, as an older plugin or a connector calls it.
    const res = await callAs(p, muse, "POST", "/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_tasks", arguments: {} },
    });
    const listed = JSON.stringify(await res.json());
    expect(listed).toContain("SUBJMARK");
    expect(listed).not.toContain("enc:v1:");
  });

  test("no log line, analytics event or wake-up carries content or a key", async () => {
    const lines: string[] = [];
    captureLogs((line) => lines.push(line));
    const hooks = fakeWebhooks();
    const analytics = fakeWebhooks();
    const dataDir = tempDir();
    const w = await world({
      dataDir,
      config: {
        ...OFF,
        analytics: { key: "phc_test", host: "https://ph.example.com", environment: "dev" } as never,
      },
      webhooks: hooks,
      analyticsPost: analytics.post,
    });
    await w.p.wakeUrls.set(w.scout.agent, w.bob.id, {
      url: "https://hooks.example.com/wake",
      key: "k_1",
    });
    await w.p.wakeUrls.set(w.muse.agent, w.chris.id, {
      url: "https://hooks.example.com/wake2",
      key: "k_2",
    });
    const t = await traffic(w);
    await w.p.analytics.flush();
    stop(w.p);
    // The start that encrypts what the first one stored, a dry run, and the way back.
    const on = makePortico({ dataDir, webhooks: hooks, analyticsPost: analytics.post });
    await on.contentReady;
    await runContentEncryptionPass({
      db: on.db,
      content: on.content,
      keys: on.keys,
      store: new FolderStore(dataDir),
      encryptFiles: true,
      dryRun: true,
      log: (msg, fields) => lines.push(JSON.stringify({ msg, ...fields })),
    });
    const keys = (
      on.db.query("SELECT workspace_id FROM workspace_keys").all() as { workspace_id: string }[]
    ).map((row) => Buffer.from(on.keys.fileKey(row.workspace_id, false)!.bytes));
    expect(keys.length).toBeGreaterThan(0);
    on.messages.get({ agent: w.muse.agent.id }, t.first.id);
    stop(on);
    const off = makePortico({ dataDir, config: OFF });
    await off.contentReady;
    stop(off);
    const said = [
      ...lines,
      ...hooks.sent.map((req) => `${req.url} ${req.body} ${JSON.stringify(req.headers ?? {})}`),
      ...analytics.sent.map((req) => req.body),
    ].join("\n");
    expect(lines.some((line) => line.includes("content_encryption_pass"))).toBe(true);
    expect(hooks.sent.length).toBeGreaterThan(0);
    expect(marksIn(said)).toEqual([]);
    expect(said).not.toContain("enc:v1:");
    expect(said).not.toContain(TEST_SECRETS_KEY);
    for (const key of keys)
      for (const form of ["base64", "base64url", "hex"] as const)
        expect(said).not.toContain(key.toString(form));
  });
});

describe("existing data: the pass that encrypts it, and the way back", () => {
  test("a folder written in plain text is encrypted where it is, reads the same throughout, and a second start changes nothing", async () => {
    const dataDir = tempDir();
    const w = await world({ dataDir, config: OFF });
    const t = await traffic(w);
    expect(await reads(w, t)).toEqual(AS_SENT);
    stop(w.p);
    expect(marksIn(everythingIn(dataDir)).sort()).toEqual([...MARKS].sort());

    // A dry run says how much there is and changes nothing: no row, no file, no key.
    const out: string[] = [];
    const env = { PORTICO_DATA_DIR: dataDir, PORTICO_SECRETS_KEY: TEST_SECRETS_KEY };
    const before = everythingIn(join(dataDir, "porticos"));
    expect(
      await encryptCommand(["--dry-run"], {
        env,
        cwd: process.cwd(),
        out: (line) => out.push(line),
        err: (line) => out.push(line),
      }),
    ).toBe(0);
    expect(out.join("\n")).toContain("Dry run: nothing was changed");
    expect(out.join("\n")).toContain("messages: 3 rows would become encrypted");
    expect(out.join("\n")).toContain("questions: 1 row would become encrypted");
    expect(out.join("\n")).toContain("Files: 1 would become encrypted");
    expect(marksIn(out.join("\n"))).toEqual([]);
    // (Reading a database, SQLite leaves an empty log and its index beside it; the test of a folder from before looks at those.)
    expect(
      everythingIn(
        join(dataDir, "porticos"),
        (name) => name.endsWith("-wal") || name.endsWith("-shm"),
      ),
    ).toBe(before);
    const peek = new Database(join(dataDir, "portico.db"), { readonly: true });
    expect(peek.query("SELECT COUNT(*) AS n FROM workspace_keys").get()).toEqual({ n: 0 });
    peek.close();

    // The next start, with encryption on, does it in the background.
    const on = makePortico({ dataDir });
    const world2 = { ...w, p: on };
    const result = await on.contentReady;
    expect(result).toMatchObject({
      direction: "encrypt",
      dryRun: false,
      rows: { messages: 3, questions: 1 },
      files: 1,
      unreadable: 0,
    });
    expect(result.rows.agent_notices).toBeGreaterThan(0);
    expect(await reads(world2, t)).toEqual(AS_SENT);
    // Again, now: nothing left to do.
    const again = await runContentEncryptionPass({
      db: on.db,
      content: on.content,
      keys: on.keys,
      store: new FolderStore(dataDir),
      encryptFiles: true,
    });
    expect([
      again.rows.messages ?? 0,
      again.rows.questions ?? 0,
      again.rows.agent_notices ?? 0,
      again.files,
    ]).toEqual([0, 0, 0, 0]);
    expect(passWords(again).join("\n")).toContain("No rows left to change");
    expect(again.uploadsLeft).toBe(1);
    await uploadsAgeOut(on);
    stop(on);
    // Not in a database page, a write-ahead log, or a file: the old bytes are gone from the folder.
    expect(marksIn(everythingIn(dataDir))).toEqual([]);
  });

  test("stopped halfway, both forms read, and the next run finishes what the first left", async () => {
    const dataDir = tempDir();
    const w = await world({ dataDir, config: OFF });
    const t = await traffic(w);
    const more = Array.from(
      { length: 5 },
      (_, i) =>
        w.p.messages.send(w.muse.agent, {
          to: "bob/scout",
          subject: `${SUBJECT} ${i}`,
          text: `${TEXT} ${i}`,
        }).message.id,
    );
    const { p } = w;
    // The pass, one row at a time, with a key store that fails after a few values: a stop in the middle.
    let sealed = 0;
    const failing = Object.create(p.keys) as typeof p.keys;
    failing.seal = (place, value) => {
      if (place.table === "messages" && ++sealed > 6) throw new Error("stopped");
      return p.keys.seal(place, value);
    };
    const store = new FolderStore(dataDir);
    const first = await runContentEncryptionPass({
      db: p.db,
      content: p.content,
      keys: failing,
      store,
      encryptText: true,
      encryptFiles: true,
      batch: 1,
    });
    const total = 3 + more.length;
    expect(first.rows.messages).toBeGreaterThan(0);
    expect(first.rows.messages).toBeLessThan(total);
    const marks = (
      p.content.for(w.shared.id).db.query("SELECT enc FROM messages").all() as { enc: number }[]
    ).map((row) => row.enc);
    expect(new Set(marks)).toEqual(new Set([0, 1]));
    // Mixed, and every read is as sent.
    expect(await reads(w, t)).toEqual(AS_SENT);
    for (const [i, id] of more.entries())
      expect(p.messages.get({ agent: w.muse.agent.id }, id)!.text).toBe(`${TEXT} ${i}`);
    const second = await runContentEncryptionPass({
      db: p.db,
      content: p.content,
      keys: p.keys,
      store,
      encryptText: true,
      encryptFiles: true,
      batch: 1,
    });
    expect(first.rows.messages! + second.rows.messages!).toBe(total);
    expect(await reads(w, t)).toEqual(AS_SENT);
    await uploadsAgeOut(p);
    stop(p);
    expect(marksIn(everythingIn(dataDir))).toEqual([]);
  });

  test("the way back: with encryption switched off, a start turns everything into plain text again, and on again encrypts it again", async () => {
    const dataDir = tempDir();
    const w = await world({ dataDir });
    const t = await traffic(w);
    await w.p.contentReady;
    await uploadsAgeOut(w.p);
    stop(w.p);
    expect(marksIn(everythingIn(dataDir))).toEqual([]);

    const off = makePortico({ dataDir, config: OFF });
    const result = await off.contentReady;
    expect(result).toMatchObject({
      direction: "decrypt",
      rows: { messages: 3, questions: 1 },
      files: 1,
      unreadable: 0,
    });
    expect(await reads({ ...w, p: off }, t)).toEqual(AS_SENT);
    const db = off.content.for(w.shared.id).db;
    expect(
      db.query("SELECT subject, text, enc FROM messages WHERE id = $id").get({ id: t.first.id }),
    ).toEqual({ subject: SUBJECT, text: TEXT, enc: 0 });
    expect(
      off.db.query("SELECT question, answer_text, enc_workspace_id FROM questions").get(),
    ).toEqual({ question: QUESTION, answer_text: ANSWER, enc_workspace_id: null });
    expect(readFileSync(join(dataDir, workspaceFileKey(w.shared.id, t.file.id)), "utf8")).toBe(
      FILE,
    );
    expect(existsSync(join(dataDir, `${workspaceFileKey(w.shared.id, t.file.id)}.e1`))).toBe(false);
    // What is written while it is off is plain too.
    const plain = off.messages.send(w.grok.agent, {
      to: "muse",
      subject: "PLAINMARK",
      text: "PLAINMARK text",
    }).message;
    expect(
      off.content
        .for(plain.workspaceId)
        .db.query("SELECT subject, enc FROM messages WHERE id = $id")
        .get({ id: plain.id }),
    ).toEqual({ subject: "PLAINMARK", enc: 0 });
    stop(off);

    const on = makePortico({ dataDir });
    expect((await on.contentReady).rows.messages).toBe(4);
    expect(await reads({ ...w, p: on }, t)).toEqual(AS_SENT);
    expect(on.messages.get({ agent: w.muse.agent.id }, plain.id)!.subject).toBe("PLAINMARK");
    stop(on);
    expect(marksIn(`${everythingIn(dataDir)}`)).toEqual([]);
    expect(everythingIn(dataDir)).not.toContain("PLAINMARK");
  });

  test("an answer given between two steps of the pass is kept, and the row ends up encrypted whole", async () => {
    const dataDir = tempDir();
    const w = await world({ dataDir, config: OFF });
    const { p, chris, muse, grok } = w;
    // Six plain questions, so the pass, one row at a time, is still under way when the answers come.
    const asked = [muse, grok].flatMap((agent) =>
      [0, 1, 2].map((i) =>
        p.questions.ask(agent.agent, {
          question: `${QUESTION} ${agent.agent.name} ${i}`,
          options: OPTIONS,
        }),
      ),
    );
    const form = (id: string) =>
      p.db
        .query("SELECT question, answer_text, enc_workspace_id FROM questions WHERE id = $id")
        .get({ id }) as {
        question: string;
        answer_text: string | null;
        enc_workspace_id: string | null;
      };
    const pass = runContentEncryptionPass({
      db: p.db,
      content: p.content,
      keys: p.keys,
      store: new FolderStore(dataDir),
      encryptText: true,
      encryptFiles: true,
      batch: 1,
    });
    // The first step has run and the pass is waiting for its next turn: the first question is encrypted, the last is not.
    const [first, last] = [asked[0]!, asked.at(-1)!];
    expect([form(first.id).enc_workspace_id, form(last.id).enc_workspace_id]).toEqual([
      w.personal.id,
      null,
    ]);
    // One answer to a row the pass has done, one to a row it has yet to reach.
    p.questions.answer(chris.id, first.id, { text: `${ANSWER} first` });
    p.questions.answer(chris.id, last.id, { option: 1, text: `${ANSWER} last` });
    expect(isSealed(form(first.id).answer_text!)).toBe(true);
    expect(form(last.id)).toMatchObject({ answer_text: `${ANSWER} last`, enc_workspace_id: null });
    const result = await pass;
    expect(result.rows.questions).toBe(asked.length);
    // Every row is encrypted whole, and both answers are what was typed.
    for (const q of asked) {
      const row = form(q.id);
      expect([
        isSealed(row.question),
        row.answer_text === null || isSealed(row.answer_text),
        row.enc_workspace_id,
      ]).toEqual([true, true, w.personal.id]);
    }
    expect(p.questions.get(first.id)).toMatchObject({
      question: first.question,
      answerText: `${ANSWER} first`,
      status: "answered",
    });
    expect(p.questions.get(last.id)).toMatchObject({
      question: last.question,
      answerOption: 1,
      answerText: `${ANSWER} last`,
      status: "answered",
    });
    // The agents were told, in notices that are stored encrypted as well.
    expect(
      p.agentNotices
        .waiting(grok.agent.id)
        .some((notice) => notice.text.includes(`${ANSWER} last`)),
    ).toBe(true);
    await p.contentReady;
    stop(p);
    expect(marksIn(everythingIn(dataDir))).toEqual([]);
  });

  test("two passes at once: the second stands back, and without the lock no file is lost either", async () => {
    const bucket = fakeBucket();
    const dataDir = tempDir();
    const w = await world({ dataDir, fileStore: bucket.store, config: OFF });
    const t = await traffic(w);
    const { p, shared } = w;
    const run = (unlocked = false) =>
      runContentEncryptionPass({
        db: p.db,
        content: p.content,
        keys: p.keys,
        store: bucket.store,
        encryptText: true,
        encryptFiles: true,
        unlocked,
      });
    const own = workspaceFileKey(shared.id, t.file.id);
    const readable = async () =>
      (
        await collect(
          decryptStream(
            p.keys.fileKey(shared.id, false)!,
            { table: "files", column: "bytes", row: t.file.id, portico: shared.id },
            bucket.store.read(`${own}.e1`),
          ),
        )
      ).toString();

    // As the server's pass and `portico encrypt` beside it: one does the work, the other does nothing and says so.
    const [one, two] = await Promise.all([run(), run()]);
    expect([one.busy, two.busy]).toEqual([false, true]);
    expect([one.files, two.files, two.rows]).toEqual([1, 0, {}]);
    expect(passWords(two).join(" ")).toContain("Another pass");
    expect(
      p.db.query("SELECT COUNT(*) AS n FROM settings WHERE key = 'content_encryption_pass'").get(),
    ).toEqual({ n: 0 });
    expect(await readable()).toBe(FILE);

    // Back to plain, then two passes with no lock at all, both writing the same file's new form: the row is marked
    // once, and the pass that lost the race leaves the bytes the row now names where they are.
    await runContentEncryptionPass({
      db: p.db,
      content: p.content,
      keys: p.keys,
      store: bucket.store,
      encryptText: false,
      encryptFiles: false,
    });
    expect(Buffer.from(bucket.objects.get(own)!).toString()).toBe(FILE);
    const both = await Promise.all([run(true), run(true)]);
    expect(both.map((r) => r.files).sort()).toEqual([0, 1]);
    expect(both.map((r) => r.unreadable)).toEqual([0, 0]);
    expect(bucket.objects.has(own)).toBe(false);
    expect(await readable()).toBe(FILE);
    expect(
      p.content
        .for(shared.id)
        .db.query("SELECT enc FROM files WHERE id = $id")
        .get({ id: t.file.id }),
    ).toEqual({ enc: 1 });
    expect(await reads(w, t)).toEqual(AS_SENT);
    stop(p);
  });

  test("a lock left by a pass whose process is gone is taken over at once; one held by a live process is respected", async () => {
    const dataDir = tempDir();
    const w = await world({ dataDir, config: OFF });
    await traffic(w);
    const { p } = w;
    const run = () =>
      runContentEncryptionPass({
        db: p.db,
        content: p.content,
        keys: p.keys,
        store: new FolderStore(dataDir),
        encryptText: true,
        encryptFiles: true,
      });
    const lock = (value: Record<string, unknown>) =>
      p.db
        .query(
          "INSERT INTO settings (key, value) VALUES ('content_encryption_pass', $value) ON CONFLICT (key) DO UPDATE SET value = $value",
        )
        .run({ value: JSON.stringify(value) });
    const hold = (pid: number) => lock({ id: "someone", pid, at: Date.now() });
    // Another process that is running (this test's own parent).
    hold(process.ppid);
    expect((await run()).busy).toBe(true);
    // The same holder, long silent.
    lock({ id: "someone", pid: process.ppid, at: Date.now() - 11 * 60_000 });
    expect((await run()).busy).toBe(false);
    await runContentEncryptionPass({
      db: p.db,
      content: p.content,
      keys: p.keys,
      store: new FolderStore(dataDir),
      encryptText: false,
      encryptFiles: false,
    });
    const dead = Bun.spawnSync(["true"]).pid;
    hold(dead);
    const taken = await run();
    expect([taken.busy, taken.rows.messages]).toEqual([false, 3]);
    // This process's own lock from a pass it no longer runs (the database was closed under it).
    hold(process.pid);
    expect((await run()).busy).toBe(false);
    stop(p);
  });

  test("stopped after marking a file and before removing its old bytes, the next run removes them", async () => {
    const bucket = fakeBucket();
    const dataDir = tempDir();
    const w = await world({ dataDir, fileStore: bucket.store, config: OFF });
    const t = await traffic(w);
    const { p, shared } = w;
    const own = workspaceFileKey(shared.id, t.file.id);
    const run = () =>
      runContentEncryptionPass({
        db: p.db,
        content: p.content,
        keys: p.keys,
        store: bucket.store,
        encryptText: true,
        encryptFiles: true,
      });
    // The store stops answering just as the old bytes are to be removed.
    const remove = bucket.store.remove;
    bucket.store.remove = async () => {
      throw new Error("stopped");
    };
    const first = await run();
    const db = p.content.for(shared.id).db;
    expect(db.query("SELECT enc FROM files WHERE id = $id").get({ id: t.file.id })).toEqual({
      enc: 1,
    });
    // Both forms are there, the row names the new one, and the database remembers what is left to do.
    expect([bucket.objects.has(own), bucket.objects.has(`${own}.e1`)]).toEqual([true, true]);
    expect(db.query("SELECT key FROM meta WHERE key LIKE 'file_old:%'").all()).toEqual([
      { key: `file_old:${t.file.id}` },
    ]);
    expect(first.unreadable).toBe(1);
    expect(first.pending).toBe(1);
    expect(await reads(w, t)).toEqual(AS_SENT);
    // The store still doesn't answer on the next run, and the one after. The row is marked encrypted already, so
    // nothing is left to convert: the plain bytes still in storage are what keeps each run from passing for finished.
    for (let i = 0; i < 2; i++) {
      const stuck = await run();
      expect(stuck).toMatchObject({ files: 0, unreadable: 0, failed: 1, pending: 1, left: 0 });
      expect(passWords(stuck).join("\n")).toContain("1 clean-ups are still owed");
      expect([bucket.objects.has(own), bucket.objects.has(`${own}.e1`)]).toEqual([true, true]);
    }
    bucket.store.remove = remove;
    expect(await run()).toMatchObject({ failed: 0, pending: 0, left: 0 });
    expect([bucket.objects.has(own), bucket.objects.has(`${own}.e1`)]).toEqual([false, true]);
    expect(db.query("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'file_old:%'").get()).toEqual({
      n: 0,
    });
    expect(await reads(w, t)).toEqual(AS_SENT);
    stop(p);
  });

  for (const direction of ["encrypt", "decrypt"] as const) {
    for (const moment of [
      "while the download asks storage whether the bytes are there",
      "after it was told they are, before it read the first of them",
    ] as const) {
      test(`a download keeps working when the pass changes the file to ${direction === "encrypt" ? "encrypted" : "plain"} and removes the old bytes ${moment}`, async () => {
        const bucket = fakeBucket();
        const dataDir = tempDir();
        const encrypt = direction === "encrypt";
        const w = await world({ dataDir, fileStore: bucket.store, config: encrypt ? OFF : {} });
        const t = await traffic(w);
        const { p, shared } = w;
        const bare = workspaceFileKey(shared.id, t.file.id);
        const [old, next] = encrypt ? [bare, `${bare}.e1`] : [`${bare}.e1`, bare];
        expect([bucket.objects.has(old), bucket.objects.has(next)]).toEqual([true, false]);
        // The whole pass runs inside the download's wait on storage: the row is marked and the old bytes are removed.
        let ran = 0;
        let started = false;
        const convert = async () => {
          // (The pass reads the old bytes through the same store: only the download's own first look starts it.)
          if (started) return;
          started = true;
          expect(
            (
              await runContentEncryptionPass({
                db: p.db,
                content: p.content,
                keys: p.keys,
                store: bucket.store,
                encryptText: encrypt,
                encryptFiles: encrypt,
              })
            ).files,
          ).toBe(1);
          expect([bucket.objects.has(old), bucket.objects.has(next)]).toEqual([false, true]);
          ran++;
        };
        const { stat, read } = bucket.store;
        if (moment.startsWith("while")) {
          bucket.store.stat = async (key) => {
            if (key === old) await convert();
            return stat(key);
          };
        } else {
          bucket.store.read = (key) =>
            (async function* () {
              if (key === old) await convert();
              yield* read(key);
            })();
        }
        const opened = await p.files.open(shared.id, t.file.id);
        expect(ran).toBe(1);
        expect(opened).not.toBeNull();
        expect(await new Response(opened!.body).text()).toBe(FILE);
        // And through the address an agent was given before the pass ran.
        expect(await reads(w, t)).toEqual(AS_SENT);
        stop(p);
      });
    }
  }

  test("while files are being encrypted, a file still plain in the bucket gets Portico's own download address, never the bucket's", async () => {
    const bucket = fakeBucket();
    const dataDir = tempDir();
    const w = await world({ dataDir, fileStore: bucket.store, config: OFF });
    const t = await traffic(w);
    // With files stored plain, the bucket's own address is what is handed out, as before.
    expect((await w.p.files.link(w.p.files.forAgent(w.scout.agent, t.file.id)!)).url).toStartWith(
      "https://bucket.example/",
    );
    stop(w.p);
    // The next start encrypts, and can't write the file yet: it stays plain for now.
    const { writeFrom } = bucket.store;
    bucket.store.writeFrom = async () => {
      throw new Error("stopped");
    };
    const on = makePortico({ dataDir, fileStore: bucket.store });
    expect((await on.contentReady).left).toBe(1);
    const own = workspaceFileKey(w.shared.id, t.file.id);
    expect([bucket.objects.has(own), bucket.objects.has(`${own}.e1`)]).toEqual([true, false]);
    // An address into the bucket would stop working the moment the pass gets to the file. Portico's own doesn't.
    const link = await on.files.link(on.files.forAgent(w.scout.agent, t.file.id)!);
    expect(link.url).toStartWith(PUBLIC_URL);
    const viaTask = await callAs(on, w.scout, "GET", `/api/agent/files/${t.file.id}`);
    expect(viaTask.headers.get("location")).toStartWith(PUBLIC_URL);
    bucket.store.writeFrom = writeFrom;
    expect(
      (
        await runContentEncryptionPass({
          db: on.db,
          content: on.content,
          keys: on.keys,
          store: bucket.store,
          encryptFiles: true,
        })
      ).files,
    ).toBe(1);
    expect([bucket.objects.has(own), bucket.objects.has(`${own}.e1`)]).toEqual([false, true]);
    expect(await (await on.app.request(link.url.slice(PUBLIC_URL.length))).text()).toBe(FILE);
    stop(on);
  });

  test("what a stopped write left beside a file's place is removed whatever the row says, and counts until it is", async () => {
    const dataDir = tempDir();
    const w = await world({ dataDir });
    const t = await traffic(w);
    await uploadsAgeOut(w.p);
    const { p, shared } = w;
    expect(marksIn(everythingIn(dataDir))).toEqual([]);
    // A decryption that was stopped before its last step: plain bytes under the name a write keeps until it is whole,
    // beside a file whose row says "encrypted" and with no note anywhere. And the same beside an upload's place.
    const beside = join(
      dataDir,
      `${workspaceFileKey(shared.id, t.file.id)}.${crypto.randomUUID()}.part`,
    );
    mkdirSync(join(dataDir, "uploads"), { recursive: true });
    const upload = join(dataDir, "uploads", `${t.file.id}.${crypto.randomUUID()}.part`);
    for (const path of [beside, upload]) writeFileSync(path, FILE);
    expect(marksIn(everythingIn(dataDir))).toEqual(["FILEMARK"]);
    const run = (partStaleMs?: number) =>
      runContentEncryptionPass({
        db: p.db,
        content: p.content,
        keys: p.keys,
        store: new FolderStore(dataDir),
        encryptFiles: true,
        partStaleMs,
      });
    // Written to a moment ago, each may be a write still under way: left, and the run doesn't pass for finished.
    const fresh = await run();
    expect(fresh).toMatchObject({ files: 0, failed: 0, left: 0, pending: 2 });
    expect(passWords(fresh).join("\n")).toContain("2 clean-ups are still owed");
    expect([existsSync(beside), existsSync(upload)]).toEqual([true, true]);
    stop(p);
    const out: string[] = [];
    const io = {
      env: { PORTICO_DATA_DIR: dataDir, PORTICO_SECRETS_KEY: TEST_SECRETS_KEY } as Record<
        string,
        string | undefined
      >,
      cwd: process.cwd(),
      out: (line: string) => out.push(line),
      err: (line: string) => out.push(line),
    };
    expect(await encryptCommand([], io)).toBe(2);
    expect(marksIn(everythingIn(dataDir))).toEqual(["FILEMARK"]);
    // Nothing has written to them for a quarter of an hour: they are what a stopped write left, and they go.
    const longAgo = new Date(Date.now() - 16 * 60_000);
    for (const path of [beside, upload]) utimesSync(path, longAgo, longAgo);
    expect(await encryptCommand([], io)).toBe(0);
    expect([existsSync(beside), existsSync(upload)]).toEqual([false, false]);
    expect(marksIn(everythingIn(dataDir))).toEqual([]);
    // The file itself was never touched.
    const again = makePortico({ dataDir });
    await again.contentReady;
    expect(await reads({ ...w, p: again }, t)).toEqual(AS_SENT);
    stop(again);
  });

  for (const direction of ["decrypt", "encrypt"] as const) {
    test(`a ${direction === "decrypt" ? "decryption" : "encryption"} of a file stopped dead after the new form is written and before the row is marked: the next pass removes the form the row doesn't name`, async () => {
      const bucket = fakeBucket();
      const dataDir = tempDir();
      const decrypt = direction === "decrypt";
      const w = await world({ dataDir, fileStore: bucket.store, config: decrypt ? {} : OFF });
      const t = await traffic(w);
      const { p, shared } = w;
      const bare = workspaceFileKey(shared.id, t.file.id);
      const db = p.content.for(shared.id).db;
      // (Read through Portico itself: with files stored plain in a bucket, an agent's address goes to the bucket.)
      const fileReads = async () =>
        new Response((await p.files.open(shared.id, t.file.id))!.body).text();
      const forms = () => [bucket.objects.has(bare), bucket.objects.has(`${bare}.e1`)];
      const pass = (encrypt: boolean, unlocked = false) =>
        runContentEncryptionPass({
          db: p.db,
          content: p.content,
          keys: p.keys,
          store: bucket.store,
          encryptText: encrypt,
          encryptFiles: encrypt,
          unlocked,
        });
      // The process dies the moment the new form is whole in storage: nothing after the write ever runs.
      const { writeFrom } = bucket.store;
      let written!: () => void;
      const reached = new Promise<void>((done) => (written = done));
      bucket.store.writeFrom = async (key, source) => {
        await writeFrom(key, source);
        written();
        await new Promise(() => {});
      };
      void pass(!decrypt, true);
      await reached;
      bucket.store.writeFrom = writeFrom;
      // Both forms are in storage, the row still names the old one, and the database already says so.
      expect(forms()).toEqual([true, true]);
      expect(db.query("SELECT enc FROM files WHERE id = $id").get({ id: t.file.id })).toEqual({
        enc: decrypt ? 1 : 0,
      });
      expect(db.query("SELECT key FROM meta WHERE key LIKE 'file_old:%'").all()).toEqual([
        { key: `file_old:${t.file.id}` },
      ]);
      expect(await fileReads()).toBe(FILE);
      // The setting goes back to what it was. The row is already in that form, so no conversion would look at the
      // file: the note is what gets the stray form removed. After a stopped decryption that is the plain file.
      const next = await pass(decrypt);
      expect(next).toMatchObject({ files: 0, failed: 0, unreadable: 0, left: 0, pending: 0 });
      expect(forms()).toEqual(decrypt ? [false, true] : [true, false]);
      expect(db.query("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'file_old:%'").get()).toEqual({
        n: 0,
      });
      if (decrypt)
        for (const [key, bytes] of bucket.objects)
          if (!key.startsWith("uploads/"))
            expect(Buffer.from(bytes).toString("latin1")).not.toContain("FILEMARK");
      expect(await fileReads()).toBe(FILE);
    });
  }

  test("a copy into a Portico removes what a stopped copy under the other setting left in the other form", async () => {
    for (const config of [OFF, {}]) {
      const bucket = fakeBucket();
      const w = await world({ dataDir: tempDir(), fileStore: bucket.store, config });
      const { p, muse, shared } = w;
      const { file } = await p.files.createUpload(muse.agent, { name: "figures.csv", text: FILE });
      const bare = workspaceFileKey(shared.id, file.id);
      const stray = config === OFF ? `${bare}.e1` : bare;
      bucket.put(stray, FILE);
      p.messages.send(muse.agent, {
        to: "bob/scout",
        subject: SUBJECT,
        text: TEXT,
        attachments: [file.id],
      });
      await flush();
      expect([bucket.objects.has(bare), bucket.objects.has(`${bare}.e1`)]).toEqual(
        config === OFF ? [true, false] : [false, true],
      );
      stop(p);
    }
  });

  test("`portico encrypt` does the same from the command line, and says what it did in numbers", async () => {
    const dataDir = tempDir();
    const w = await world({ dataDir, config: OFF });
    await traffic(w);
    await uploadsAgeOut(w.p);
    stop(w.p);
    const out: string[] = [];
    const io = {
      env: { PORTICO_DATA_DIR: dataDir, PORTICO_SECRETS_KEY: TEST_SECRETS_KEY } as Record<
        string,
        string | undefined
      >,
      cwd: process.cwd(),
      out: (line: string) => out.push(line),
      err: (line: string) => out.push(line),
    };
    expect(await encryptCommand([], io)).toBe(0);
    expect(out.join("\n")).toContain("messages: 3 rows became encrypted");
    expect(out.join("\n")).toContain("Files: 1 became encrypted");
    expect(marksIn(everythingIn(dataDir))).toEqual([]);
    expect(marksIn(out.join("\n"))).toEqual([]);
    // And back.
    out.length = 0;
    expect(
      await encryptCommand([], { ...io, env: { ...io.env, PORTICO_CONTENT_ENCRYPTION: "off" } }),
    ).toBe(0);
    expect(out.join("\n")).toContain("messages: 3 rows became plain text");
    expect(marksIn(everythingIn(dataDir)).sort()).toEqual([...MARKS].sort());
    // Without the key, or with a setting that isn't one, nothing runs.
    expect(await encryptCommand([], { ...io, env: { PORTICO_DATA_DIR: dataDir } })).toBe(1);
    expect(
      await encryptCommand([], { ...io, env: { ...io.env, PORTICO_CONTENT_ENCRYPTION: "maybe" } }),
    ).toBe(1);
    expect(await encryptCommand(["--force"], io)).toBe(1);
  });

  test("with a secrets key that isn't the one the keys were wrapped with, nothing is encrypted and the pass says so", async () => {
    const dataDir = tempDir();
    const w = await world({ dataDir, config: OFF });
    await traffic(w);
    await uploadsAgeOut(w.p);
    stop(w.p);
    const out: string[] = [];
    const io = {
      env: { PORTICO_DATA_DIR: dataDir, PORTICO_SECRETS_KEY: TEST_SECRETS_KEY } as Record<
        string,
        string | undefined
      >,
      cwd: process.cwd(),
      out: (line: string) => out.push(line),
      err: (line: string) => out.push(line),
    };
    // Encrypted and then plain again: every Portico's key is still stored, wrapped with the right secrets key.
    expect(await encryptCommand([], io)).toBe(0);
    expect(
      await encryptCommand([], { ...io, env: { ...io.env, PORTICO_CONTENT_ENCRYPTION: "off" } }),
    ).toBe(0);
    expect(marksIn(everythingIn(dataDir)).sort()).toEqual([...MARKS].sort());

    // Now the wrong secrets key. No row can be sealed, so the command must not report success.
    out.length = 0;
    const logs: string[] = [];
    captureLogs((line) => logs.push(line));
    expect(
      await encryptCommand([], { ...io, env: { ...io.env, PORTICO_SECRETS_KEY: OTHER_KEY } }),
    ).toBe(2);
    captureLogs(null);
    const said = out.join("\n");
    expect(said).toContain("could not be changed and are still as they were");
    expect(said).not.toContain("already");
    expect(said).not.toContain("rows became encrypted");
    expect(marksIn(everythingIn(dataDir)).sort()).toEqual([...MARKS].sort());
    // The log names the Porticos whose key couldn't be used, and holds no word of content and no key.
    expect(logs.some((line) => line.includes("content_key_unusable"))).toBe(true);
    for (const text of [said, logs.join("\n")]) {
      expect(marksIn(text)).toEqual([]);
      expect(text).not.toContain(OTHER_KEY);
      expect(text).not.toContain(TEST_SECRETS_KEY);
    }

    // The pass itself counts what it couldn't do; a second key is never made beside the first.
    const p = makePortico({ dataDir, config: { ...OFF, secretsKey: OTHER_KEY } });
    await p.contentReady;
    const keysBefore = p.db
      .query("SELECT workspace_id, wrapped FROM workspace_keys ORDER BY workspace_id")
      .all();
    const result = await runContentEncryptionPass({
      db: p.db,
      content: p.content,
      keys: p.keys,
      store: new FolderStore(dataDir),
      encryptText: true,
      encryptFiles: true,
    });
    expect(result.failed).toBeGreaterThan(0);
    // Counted again at the end from what is stored: three messages, a question, the notices and a file are still plain.
    expect(result.left).toBeGreaterThanOrEqual(5);
    expect(result).toMatchObject({ rows: {}, files: 0 });
    expect(passWords(result).join("\n")).not.toContain("already");
    expect(
      p.db.query("SELECT workspace_id, wrapped FROM workspace_keys ORDER BY workspace_id").all(),
    ).toEqual(keysBefore);
    stop(p);

    // With the right key again, everything is encrypted.
    out.length = 0;
    expect(await encryptCommand([], io)).toBe(0);
    expect(out.join("\n")).toContain("messages: 3 rows became encrypted");
    expect(marksIn(everythingIn(dataDir))).toEqual([]);
  });

  test("the registry is what the pass goes by: a table added to it is covered both ways", async () => {
    const dataDir = tempDir();
    const w = await world({ dataDir });
    const { p, shared } = w;
    const db = p.content.for(shared.id).db;
    db.run("CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT, enc INTEGER NOT NULL DEFAULT 0)");
    db.run("INSERT INTO notes (id, body) VALUES ('n1', 'NOTEMARK one'), ('n2', NULL)");
    const tables = [
      ...SEALED_TABLES,
      { db: "content" as const, table: "notes", id: "id", columns: ["body"], mark: "enc" },
    ];
    const store = new FolderStore(dataDir);
    expect(
      (
        await runContentEncryptionPass({
          db: p.db,
          content: p.content,
          keys: p.keys,
          store,
          encryptFiles: true,
          tables,
        })
      ).rows.notes,
    ).toBe(2);
    const sealed = db.query("SELECT body, enc FROM notes ORDER BY id").all() as {
      body: string | null;
      enc: number;
    }[];
    expect([isSealed(sealed[0]!.body!), sealed[0]!.enc, sealed[1]]).toEqual([
      true,
      1,
      { body: null, enc: 1 },
    ]);
    expect(
      openValue(
        p.keys,
        { portico: shared.id, table: "notes", column: "body", row: "n1" },
        sealed[0]!.body!,
      ),
    ).toBe("NOTEMARK one");
    expect(
      (
        await runContentEncryptionPass({
          db: p.db,
          content: p.content,
          keys: p.keys,
          store,
          encryptText: false,
          encryptFiles: false,
          tables,
        })
      ).rows.notes,
    ).toBe(2);
    expect(db.query("SELECT body, enc FROM notes ORDER BY id").all()).toEqual([
      { body: "NOTEMARK one", enc: 0 },
      { body: null, enc: 0 },
    ]);
    stop(p);
  });
});

describe("the secrets key and a Portico's own key", () => {
  test("a new secrets key wraps each Portico's key again and touches no message", async () => {
    const dataDir = tempDir();
    const w = await world({ dataDir });
    const t = await traffic(w);
    const wrappedBefore = w.p.db
      .query("SELECT workspace_id, wrapped, key_id FROM workspace_keys ORDER BY workspace_id")
      .all() as { wrapped: string; key_id: string }[];
    const stored = () =>
      new Database(join(dataDir, "porticos", w.shared.id, "content.db"), { readonly: true });
    stop(w.p);
    let db = stored();
    const rowsBefore = db.query("SELECT id, subject, text FROM messages ORDER BY id").all();
    db.close();

    const changed = makePortico({
      dataDir,
      config: { secretsKey: OTHER_KEY, secretsKeyOld: TEST_SECRETS_KEY },
    });
    await changed.contentReady;
    const wrappedAfter = changed.db
      .query("SELECT workspace_id, wrapped, key_id FROM workspace_keys ORDER BY workspace_id")
      .all() as { wrapped: string; key_id: string }[];
    expect(wrappedAfter.map((row) => row.key_id)).toEqual(wrappedBefore.map((row) => row.key_id));
    for (const [i, row] of wrappedAfter.entries())
      expect(row.wrapped).not.toBe(wrappedBefore[i]!.wrapped);
    expect(await reads({ ...w, p: changed }, t)).toEqual(AS_SENT);
    stop(changed);
    db = stored();
    expect(db.query("SELECT id, subject, text FROM messages ORDER BY id").all()).toEqual(
      rowsBefore,
    );
    db.close();

    // The old key is no longer needed.
    const settled = makePortico({ dataDir, config: { secretsKey: OTHER_KEY } });
    expect(await reads({ ...w, p: settled }, t)).toEqual(AS_SENT);
    stop(settled);
  });

  test("with the wrong secrets key nothing reads, nothing is written in plain text, and no second key is made", async () => {
    const dataDir = tempDir();
    const w = await world({ dataDir });
    const t = await traffic(w);
    const keysBefore = w.p.db
      .query("SELECT workspace_id, wrapped FROM workspace_keys ORDER BY workspace_id")
      .all();
    stop(w.p);
    const wrong = makePortico({ dataDir, config: { secretsKey: OTHER_KEY } });
    const result = await wrong.contentReady;
    expect(result.rows.messages ?? 0).toBe(0);
    const first = wrong.messages.get({ agent: w.muse.agent.id }, t.first.id)!;
    expect([first.subject, first.text]).toEqual([UNREADABLE_TEXT, UNREADABLE_TEXT]);
    expect(wrong.tasks.get({ agent: w.muse.agent.id }, t.first.id)!.task.subject).toBe(
      UNREADABLE_TEXT,
    );
    expect(wrong.questions.get(t.question.id)!.question).toBe(UNREADABLE_TEXT);
    expect(() =>
      wrong.messages.send(w.muse.agent, { to: "bob/scout", subject: "LEAKMARK", text: "LEAKMARK" }),
    ).toThrow();
    expect(
      wrong.db
        .query("SELECT workspace_id, wrapped FROM workspace_keys ORDER BY workspace_id")
        .all(),
    ).toEqual(keysBefore);
    stop(wrong);
    expect(everythingIn(dataDir)).not.toContain("LEAKMARK");
    // With the right key again, everything is as it was.
    const right = makePortico({ dataDir });
    expect(await reads({ ...w, p: right }, t)).toEqual(AS_SENT);
    stop(right);
  });

  test("deleting a Portico destroys its key with its row: what was encrypted under it can't be opened again", async () => {
    const w = await world();
    const { p, chris, muse, shared, personal } = w;
    const t = await traffic(w);
    const place = { portico: shared.id, table: "messages", column: "text", row: "kept" };
    const kept = sealValue(p.keys, place, TEXT);
    p.workspaces.remove(chris.id, shared.id);
    // Deleted, and readable until the history window has emptied it.
    expect(p.messages.get({ agent: muse.agent.id }, t.first.id)!.text).toBe(TEXT);
    expect(p.keys.has(shared.id)).toBe(true);
    p.clock.advance(31 * DAY);
    p.messages.expireDue();
    p.messages.prune();
    await p.sweepFiles();
    expect(await p.sweepArchived()).toBe(1);
    expect(
      (
        p.db.query("SELECT workspace_id FROM workspace_keys").all() as { workspace_id: string }[]
      ).map((row) => row.workspace_id),
    ).not.toContain(shared.id);
    expect(p.keys.has(personal.id)).toBe(true);
    expect(p.keys.has(shared.id)).toBe(false);
    expect(p.keys.tryOpen(place, kept)).toEqual({ ok: false, reason: "no_key" });
    expect(() => sealValue(p.keys, place, "again")).toThrow();
    // The other Portico's key is untouched.
    const after = p.messages.send(muse.agent, { to: "grok", subject: SUBJECT, text: TEXT }).message;
    expect(p.messages.get({ agent: muse.agent.id }, after.id)!.text).toBe(TEXT);
    void t;
  });
});

describe("files in a bucket, stored encrypted", () => {
  test("upload and download go through Portico's own route, and the bucket holds only encrypted bytes", async () => {
    const bucket = fakeBucket();
    const w = await world({ fileStore: bucket.store });
    const { p, muse, scout, shared, personal } = w;
    expect(p.files.takesUploads).toBe(true);
    const started = await callAs(p, muse, "POST", "/api/agent/files", {
      name: "figures.csv",
      size: FILE.length,
    });
    const slot = (await started.json()) as {
      file: { id: string };
      upload: { method: string; url: string };
    };
    // The same answer as before, with Portico's own address: one PUT of the raw bytes.
    expect(slot.upload.method).toBe("PUT");
    expect(slot.upload.url).toStartWith(`${PUBLIC_URL}/files/${slot.file.id}?`);
    const put = await p.app.request(slot.upload.url.slice(PUBLIC_URL.length), {
      method: "PUT",
      body: FILE,
    });
    expect(put.status).toBe(200);
    expect([...bucket.objects.keys()]).toEqual([`${uploadKey(slot.file.id)}.e1`]);
    expect(p.files.upload(slot.file.id)).toMatchObject({ status: "ready", enc: personal.id });
    // An upload can't be replaced, and one of the wrong size leaves nothing.
    expect(
      (
        await p.app.request(slot.upload.url.slice(PUBLIC_URL.length), {
          method: "PUT",
          body: "evil",
        })
      ).status,
    ).toBe(409);
    const short = (await (
      await callAs(p, muse, "POST", "/api/agent/files", { name: "short.bin", size: 10 })
    ).json()) as typeof slot;
    expect(
      (
        await p.app.request(short.upload.url.slice(PUBLIC_URL.length), {
          method: "PUT",
          body: "abc",
        })
      ).status,
    ).toBe(400);
    expect([...bucket.objects.keys()]).toEqual([`${uploadKey(slot.file.id)}.e1`]);

    const sent = p.messages.send(muse.agent, {
      to: "bob/scout",
      subject: SUBJECT,
      text: TEXT,
      attachments: [slot.file.id],
    }).message;
    await flush();
    const own = `${workspaceFileKey(shared.id, slot.file.id)}.e1`;
    expect([...bucket.objects.keys()].sort()).toEqual(
      [own, `${uploadKey(slot.file.id)}.e1`].sort(),
    );
    // Encrypted again for the Portico it went into: the two stored forms share nothing, and neither holds the file.
    for (const bytes of bucket.objects.values())
      expect(Buffer.from(bytes).toString("latin1")).not.toContain("FILEMARK");
    expect(
      Buffer.from(bucket.objects.get(own)!).equals(
        Buffer.from(bucket.objects.get(`${uploadKey(slot.file.id)}.e1`)!),
      ),
    ).toBe(false);

    p.messages.inbox(scout.agent);
    const link = await callAs(p, scout, "GET", `/api/agent/files/${slot.file.id}`);
    expect(link.status).toBe(302);
    const url = link.headers.get("location")!;
    expect(url).toStartWith(`${PUBLIC_URL}/files/${slot.file.id}?w=${shared.id}&`);
    const download = await p.app.request(url.slice(PUBLIC_URL.length));
    expect([
      download.status,
      download.headers.get("content-length"),
      await download.text(),
    ]).toEqual([200, String(FILE.length), FILE]);
    // Bytes moved from another Portico's copy into this place don't open here.
    bucket.put(own, bucket.objects.get(`${uploadKey(slot.file.id)}.e1`)!);
    const moved = await p.app.request(url.slice(PUBLIC_URL.length));
    expect(await moved.text().catch(() => "failed")).not.toContain("FILEMARK");
    void sent;
  });

  test("an upload that went straight to the bucket before the change is still attached, and its copy is encrypted", async () => {
    const bucket = fakeBucket();
    const dataDir = tempDir();
    const w = await world({ dataDir, fileStore: bucket.store, config: OFF });
    const { muse, scout, shared } = w;
    const slot = (await (
      await callAs(w.p, muse, "POST", "/api/agent/files", {
        name: "figures.csv",
        size: FILE.length,
      })
    ).json()) as { file: { id: string }; upload: { url: string } };
    expect(slot.upload.url).toStartWith("https://bucket.example/");
    bucket.put(uploadKey(slot.file.id), FILE);
    stop(w.p);

    const on = makePortico({ dataDir, fileStore: bucket.store });
    await on.contentReady;
    const sent = await callAs(on, muse, "POST", "/api/agent/messages", {
      to: "bob/scout",
      subject: SUBJECT,
      text: TEXT,
      attachments: [slot.file.id],
    });
    expect(sent.status).toBe(201);
    await flush();
    expect(bucket.objects.has(`${workspaceFileKey(shared.id, slot.file.id)}.e1`)).toBe(true);
    expect(bucket.objects.has(workspaceFileKey(shared.id, slot.file.id))).toBe(false);
    on.messages.inbox(scout.agent);
    const url = (await callAs(on, scout, "GET", `/api/agent/files/${slot.file.id}`)).headers.get(
      "location",
    )!;
    expect(await (await on.app.request(url.slice(PUBLIC_URL.length))).text()).toBe(FILE);
    stop(on);
  });

  test("a file passed on into another Portico is encrypted under that Portico's key, also when its source changed form meanwhile", async () => {
    const bucket = fakeBucket();
    const dataDir = tempDir();
    const w = await world({ dataDir, fileStore: bucket.store, config: OFF });
    const { p, chris, bob, grok, scout, shared } = w;
    const t = await traffic(w);
    // Bob's scout passes the file on into a second Portico; the copy is held back, so its source stays the first Portico's copy.
    const second = together(p, grok.agent, scout.agent);
    const copy = bucket.store.copy;
    bucket.store.copy = async () => {
      throw new Error("not now");
    };
    const passed = p.messages.send(scout.agent, {
      to: "chris/grok",
      subject: "Passing on",
      text: "see file",
      attachments: [t.file.id],
    }).message;
    await flush();
    bucket.store.copy = copy;
    expect(passed.workspaceId).toBe(second.id);
    expect(p.files.of(passed)[0]!.source).toBe(workspaceFileKey(shared.id, t.file.id));
    stop(p);

    // The next start encrypts the first Portico's copy; the source the second names by its old name is found all the same.
    const on = makePortico({ dataDir, fileStore: bucket.store });
    await on.contentReady;
    expect(bucket.objects.has(workspaceFileKey(shared.id, t.file.id))).toBe(false);
    await on.sweepFiles();
    expect(on.files.of(passed)[0]).toMatchObject({ source: null, enc: second.id });
    expect(bucket.objects.has(`${workspaceFileKey(second.id, t.file.id)}.e1`)).toBe(true);
    on.messages.inbox(grok.agent);
    const url = (await callAs(on, grok, "GET", `/api/agent/files/${t.file.id}`)).headers.get(
      "location",
    )!;
    expect(await (await on.app.request(url.slice(PUBLIC_URL.length))).text()).toBe(FILE);
    for (const [key, bytes] of bucket.objects)
      if (!key.startsWith("uploads/"))
        expect(Buffer.from(bytes).toString("latin1")).not.toContain("FILEMARK");
    void chris;
    void bob;
    stop(on);
  });
});

/** A data folder as the version before this one left it: a directory and one Portico's content, in plain text. */
function folderFromBefore(): { dataDir: string; folder: string } {
  const dataDir = tempDir();
  const folder = join(dataDir, "porticos", "w1");
  mkdirSync(folder, { recursive: true });
  const at = "2026-10-27T11:00:00.000Z";
  const directory = new Database(join(dataDir, "portico.db"), { strict: true });
  directory.run("PRAGMA foreign_keys = ON");
  prepare(directory, {
    migrations: DIRECTORY_MIGRATIONS.slice(0, DIRECTORY_MIGRATIONS.indexOf(DIRECTORY_ENCRYPTION)),
  });
  directory
    .query(
      "INSERT INTO people (id, name, role, status, password_hash, created_at, handle, handle_key) VALUES ('p1', 'Maya', 'owner', 'active', 'h', $at, 'maya', 'maya')",
    )
    .run({ at });
  for (const id of ["a1", "a2"])
    directory
      .query(
        "INSERT INTO agents (id, owner_id, name, kind, type, description, created_at) VALUES ($id, 'p1', $id, 'muse', 'app', '', $at)",
      )
      .run({ id, at });
  directory
    .query(
      "INSERT INTO workspaces (id, name, kind, owner_id, created_at) VALUES ('w1', 'Own', 'personal', 'p1', $at)",
    )
    .run({ at });
  directory
    .query(
      "INSERT INTO workspace_people (workspace_id, person_id, added_at) VALUES ('w1', 'p1', $at)",
    )
    .run({ at });
  for (const id of ["a1", "a2"])
    directory
      .query(
        "INSERT INTO workspace_agents (workspace_id, agent_id, added_at) VALUES ('w1', $id, $at)",
      )
      .run({ id, at });
  directory
    .query(
      "INSERT INTO questions (id, agent_id, person_id, question, detail, status, answer_text, created_at, expires_at) VALUES ('q1', 'a1', 'p1', $q, $d, 'answered', $a, $at, $at)",
    )
    .run({ q: QUESTION, d: DETAIL, a: ANSWER, at });
  directory
    .query("INSERT INTO agent_notices (id, agent_id, at, text) VALUES ('n1', 'a1', $at, $text)")
    .run({ at, text: `Answer: ${ANSWER}` });
  directory.close();
  const content = new Database(join(folder, "content.db"), { strict: true });
  content.run("PRAGMA foreign_keys = ON");
  prepare(content, {
    kind: CONTENT,
    migrations: CONTENT_MIGRATIONS.slice(0, CONTENT_MIGRATIONS.indexOf(CONTENT_ENCRYPTION)),
  });
  content
    .query(
      "INSERT INTO threads (id, a_id, b_id, started_by, created_at, last_message_at) VALUES ('t1', 'a1', 'a2', 'a1', $at, $at)",
    )
    .run({ at });
  content
    .query(
      "INSERT INTO messages (id, thread_id, from_id, to_id, subject, text, root_id, summary, final, status, created_at, expires_at) VALUES ('m1', 't1', 'a1', 'a2', $s, $x, 'm1', $sum, 1, 'delivered', $at, '2026-12-30T00:00:00.000Z')",
    )
    .run({ s: SUBJECT, x: TEXT, sum: SUMMARY, at });
  content.close();
  return { dataDir, folder };
}

describe("the two migrations", () => {
  test("a directory from before opens with its data intact and gains the key table and three marks, nothing else", () => {
    const path = join(tempDir(), "portico.db");
    const before = new Database(path, { strict: true });
    before.run("PRAGMA foreign_keys = ON");
    const index = DIRECTORY_MIGRATIONS.indexOf(DIRECTORY_ENCRYPTION);
    prepare(before, { migrations: DIRECTORY_MIGRATIONS.slice(0, index) });
    expect(before.query("PRAGMA user_version").get()).toEqual({
      user_version: ENCRYPTION_VERSION.directory - 1,
    });
    const at = "2026-10-27T12:00:00.000Z";
    before
      .query(
        "INSERT INTO people (id, name, role, status, password_hash, created_at) VALUES ('p1', 'Maya', 'owner', 'active', 'h', $at)",
      )
      .run({ at });
    before
      .query(
        "INSERT INTO agents (id, owner_id, name, kind, type, description, created_at) VALUES ('a1', 'p1', 'muse', 'muse', 'app', '', $at)",
      )
      .run({ at });
    before
      .query(
        "INSERT INTO workspaces (id, name, kind, owner_id, created_at) VALUES ('w1', 'Own', 'personal', 'p1', $at)",
      )
      .run({ at });
    before
      .query("INSERT INTO agent_notices (id, agent_id, at, text) VALUES ('n1', 'a1', $at, 'hello')")
      .run({ at });
    before
      .query(
        "INSERT INTO questions (id, agent_id, person_id, question, status, created_at, expires_at) VALUES ('q1', 'a1', 'p1', 'why?', 'waiting', $at, $at)",
      )
      .run({ at });
    before
      .query(
        "INSERT INTO uploads (id, uploader_id, name, type, size, status, created_at) VALUES ('u1', 'a1', 'f', 't/t', 1, 'ready', $at)",
      )
      .run({ at });
    const tables = ["people", "agents", "workspaces", "agent_notices", "questions", "uploads"];
    const rowsBefore = Object.fromEntries(
      tables.map((table) => [table, before.query(`SELECT * FROM ${table} ORDER BY 1`).all()]),
    );
    const namesBefore = (
      before
        .query("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as { name: string }[]
    ).map((row) => row.name);
    before.close();

    const db = new Database(path, { strict: true });
    db.run("PRAGMA foreign_keys = ON");
    prepare(db, { path, migrations: DIRECTORY_MIGRATIONS.slice(0, index + 1) });
    expect(db.query("PRAGMA user_version").get()).toEqual({
      user_version: ENCRYPTION_VERSION.directory,
    });
    expect(ENCRYPTION_VERSION.directory).toBeLessThanOrEqual(SCHEMA_VERSION);
    // Every row is as it was, with the new mark saying "plain text".
    for (const table of tables) {
      const marked = ["agent_notices", "questions", "uploads"].includes(table);
      expect(db.query(`SELECT * FROM ${table} ORDER BY 1`).all()).toEqual(
        (rowsBefore[table] as Record<string, unknown>[]).map((row) =>
          marked ? { ...row, enc_workspace_id: null } : row,
        ),
      );
    }
    const namesAfter = (
      db
        .query("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as { name: string }[]
    ).map((row) => row.name);
    expect(namesAfter.filter((name) => !namesBefore.includes(name))).toEqual(["workspace_keys"]);
    // A Portico has at most one key, and the key goes with the Portico's row.
    db.run(
      "INSERT INTO workspace_keys (workspace_id, wrapper, wrapped, key_id, created_at) VALUES ('w1', 'local', 'x', 'k', 't')",
    );
    expect(() =>
      db.run(
        "INSERT INTO workspace_keys (workspace_id, wrapper, wrapped, key_id, created_at) VALUES ('w1', 'local', 'y', 'k', 't')",
      ),
    ).toThrow();
    expect(() =>
      db.run(
        "INSERT INTO workspace_keys (workspace_id, wrapper, wrapped, key_id, created_at) VALUES ('gone', 'local', 'y', 'k', 't')",
      ),
    ).toThrow();
    db.run("DELETE FROM workspaces WHERE id = 'w1'");
    expect(db.query("SELECT COUNT(*) AS n FROM workspace_keys").get()).toEqual({ n: 0 });
    db.close();
  });

  test("a content database from before opens with its data intact and every row marked plain", () => {
    const path = join(tempDir(), "content.db");
    const before = new Database(path, { strict: true });
    before.run("PRAGMA foreign_keys = ON");
    const index = CONTENT_MIGRATIONS.indexOf(CONTENT_ENCRYPTION);
    prepare(before, { kind: CONTENT, migrations: CONTENT_MIGRATIONS.slice(0, index) });
    const at = "2026-10-27T12:00:00.000Z";
    before
      .query(
        "INSERT INTO threads (id, a_id, b_id, started_by, created_at, last_message_at) VALUES ('t1', 'a1', 'a2', 'a1', $at, $at)",
      )
      .run({ at });
    before
      .query(
        "INSERT INTO messages (id, thread_id, from_id, to_id, subject, text, root_id, summary, final, status, created_at, expires_at) VALUES ('m1', 't1', 'a1', 'a2', 's', 'x', 'm1', 'sum', 1, 'delivered', $at, $at)",
      )
      .run({ at });
    before
      .query(
        "INSERT INTO files (id, uploader_id, name, type, size, created_at) VALUES ('f1', 'a2', 'notes.md', 'text/markdown', 3, $at)",
      )
      .run({ at });
    before.run(
      "INSERT INTO mcp_task_ends (task_id, status, answer_id, ended_at, newest_at) VALUES ('m1', 'completed', 'm1', 't', 't')",
    );
    const rowsBefore = Object.fromEntries(
      ["threads", "messages", "files", "mcp_task_ends"].map((table) => [
        table,
        before.query(`SELECT * FROM ${table}`).all(),
      ]),
    );
    before.close();

    const db = new Database(path, { strict: true });
    db.run("PRAGMA foreign_keys = ON");
    prepare(db, { kind: CONTENT, path, migrations: CONTENT_MIGRATIONS.slice(0, index + 1) });
    expect(db.query("PRAGMA user_version").get()).toEqual({
      user_version: ENCRYPTION_VERSION.content,
    });
    expect(ENCRYPTION_VERSION.content).toBeLessThanOrEqual(CONTENT_VERSION);
    for (const table of ["threads", "mcp_task_ends"])
      expect(db.query(`SELECT * FROM ${table}`).all()).toEqual(rowsBefore[table]!);
    for (const table of ["messages", "files"])
      expect(db.query(`SELECT * FROM ${table}`).all()).toEqual(
        (rowsBefore[table] as Record<string, unknown>[]).map((row) => ({ ...row, enc: 0 })),
      );
    expect(db.query("SELECT * FROM meta").all()).toEqual([]);
    // The copy made before the upgrade is the database as it was.
    const backups = readdirSync(join(path, "..")).filter((file) => file.endsWith(".bak"));
    expect(backups).toHaveLength(1);
    expect(backups[0]).toStartWith(`content.db.v${ENCRYPTION_VERSION.content - 1}-`);
    db.close();
  });

  test("an upgrade of a folder from before: content is encrypted, and the plain-text copies saved beside the databases go after a week", async () => {
    const { dataDir, folder } = folderFromBefore();

    // The new version starts on it: both databases are upgraded, each with a copy saved beside it first.
    const p = makePortico({ dataDir });
    expect((await p.contentReady).rows).toMatchObject({
      messages: 1,
      questions: 1,
      agent_notices: 1,
    });
    expect(p.messages.get({ workspace: "w1" }, "m1")).toMatchObject({
      subject: SUBJECT,
      text: TEXT,
      summary: SUMMARY,
    });
    expect(p.questions.get("q1")).toMatchObject({
      question: QUESTION,
      detail: DETAIL,
      answerText: ANSWER,
    });
    expect(p.agentNotices.waiting("a1").map((notice) => notice.text)).toEqual([
      `Answer: ${ANSWER}`,
    ]);
    const copies = () =>
      [...readdirSync(dataDir), ...readdirSync(folder)]
        .filter((name) => name.endsWith(".bak"))
        .sort();
    expect(copies()).toHaveLength(2);
    expect(copies()[0]).toStartWith(`content.db.v${ENCRYPTION_VERSION.content - 1}-`);
    expect(copies()[1]).toStartWith(`portico.db.v${ENCRYPTION_VERSION.directory - 1}-`);
    // The live databases hold no word of it any more; the two copies are the only place left that does.
    const holding = () =>
      everythingIn(dataDir)
        .split("\n/")
        .filter((file) => marksIn(file).length > 0)
        .map((file) => file.split("\n")[0]!.split("/").at(-1)!);
    p.content.close();
    expect(holding().sort()).toEqual(copies());
    // The retention rule (backupDue in db.ts) keeps them for a week from the upgrade, and then they go.
    p.clock.advance(Date.now() - p.clock.now().getTime() + 6 * DAY);
    expect(p.sweepBackups()).toBe(0);
    expect(copies()).toHaveLength(2);
    p.clock.advance(2 * DAY);
    expect(p.sweepBackups()).toBe(2);
    expect(copies()).toEqual([]);
    stop(p);
    expect(marksIn(everythingIn(dataDir))).toEqual([]);
  });

  test("a dry run on a folder from before changes nothing: every file is byte for byte as it was, and the version before still opens it", async () => {
    const { dataDir, folder } = folderFromBefore();
    const at = "2026-10-27T11:00:00.000Z";
    const content = new Database(join(folder, "content.db"), { strict: true });
    content
      .query(
        "INSERT INTO files (id, uploader_id, name, type, size, created_at) VALUES ('f1', 'a1', 'figures.csv', 'text/csv', $size, $at)",
      )
      .run({ size: FILE.length, at });
    content.close();
    mkdirSync(join(folder, "files"));
    writeFileSync(join(folder, "files", "f1"), FILE);
    const directory = new Database(join(dataDir, "portico.db"), { strict: true });
    directory
      .query(
        "INSERT INTO uploads (id, uploader_id, name, type, size, status, created_at) VALUES ('u1', 'a1', 'f', 't/t', 1, 'ready', $at)",
      )
      .run({ at });
    directory.close();
    const files = (dir: string): Record<string, string> =>
      Object.fromEntries(
        readdirSync(dir).flatMap((name) =>
          statSync(join(dir, name)).isDirectory()
            ? Object.entries(files(join(dir, name)))
            : [[join(dir, name), readFileSync(join(dir, name), "latin1")]],
        ),
      );
    const before = files(dataDir);
    expect(Object.keys(before).sort()).toEqual(
      [join(folder, "content.db"), join(folder, "files", "f1"), join(dataDir, "portico.db")].sort(),
    );

    const out: string[] = [];
    const io = {
      env: { PORTICO_DATA_DIR: dataDir, PORTICO_SECRETS_KEY: TEST_SECRETS_KEY } as Record<
        string,
        string | undefined
      >,
      cwd: process.cwd(),
      out: (line: string) => out.push(line),
      err: (line: string) => out.push(line),
    };
    expect(await encryptCommand(["--dry-run"], io)).toBe(0);
    // It still says how much there is to do: in a folder with no marks yet, every row and file is plain.
    const said = out.join("\n");
    expect(said).toContain("Dry run: nothing was changed.");
    for (const line of [
      "messages: 1 row would become encrypted",
      "questions: 1 row would become encrypted",
      "agent_notices: 1 row would become encrypted",
      "Files: 1 would become encrypted",
      "1 uploads no message carries yet",
    ])
      expect(said).toContain(line);
    expect(marksIn(said)).toEqual([]);

    // Both databases are as they were, to the byte: no upgrade, no copy saved beside them, no key made.
    const after = files(dataDir);
    for (const [path, bytes] of Object.entries(before)) expect(after[path] === bytes).toBe(true);
    // All SQLite itself may leave is an empty log beside a database it read, and that log's index.
    for (const path of Object.keys(after).filter((path) => !(path in before))) {
      expect(path.endsWith("-wal") || path.endsWith("-shm")).toBe(true);
      if (path.endsWith("-wal")) expect(after[path]).toBe("");
    }
    // The version before this one opens the folder as it did.
    const old = new Database(join(dataDir, "portico.db"), { strict: true });
    expect(old.query("PRAGMA user_version").get()).toEqual({
      user_version: ENCRYPTION_VERSION.directory - 1,
    });
    expect(() =>
      prepare(old, {
        migrations: DIRECTORY_MIGRATIONS.slice(
          0,
          DIRECTORY_MIGRATIONS.indexOf(DIRECTORY_ENCRYPTION),
        ),
      }),
    ).not.toThrow();
    expect(old.query("SELECT name FROM sqlite_master WHERE name = 'workspace_keys'").all()).toEqual(
      [],
    );
    old.close();
    const oldContent = new Database(join(folder, "content.db"), { strict: true });
    expect(oldContent.query("PRAGMA user_version").get()).toEqual({
      user_version: ENCRYPTION_VERSION.content - 1,
    });
    expect(() =>
      prepare(oldContent, {
        kind: CONTENT,
        migrations: CONTENT_MIGRATIONS.slice(0, CONTENT_MIGRATIONS.indexOf(CONTENT_ENCRYPTION)),
      }),
    ).not.toThrow();
    oldContent.close();

    // The real run encrypts everything it can, and still doesn't end with 0: the upload nobody sent yet and the two
    // copies the upgrade saved beside the databases hold plain text. It says so, and ends with 4.
    out.length = 0;
    expect(await encryptCommand([], io)).toBe(4);
    expect(out.at(-1)).toStartWith("Ending with 4: everything this command can change is done.");
    expect(out.join("\n")).toContain("2 copies of the databases saved before an upgrade");
    expect(out.join("\n")).toContain("1 uploads no message carries yet");
    // With those gone, and nothing else left in plain text, it ends with 0.
    for (const dir of [dataDir, folder])
      for (const name of readdirSync(dir)) if (name.endsWith(".bak")) rmSync(join(dir, name));
    const tidy = new Database(join(dataDir, "portico.db"), { strict: true });
    tidy.run("DELETE FROM uploads");
    tidy.close();
    expect(await encryptCommand([], io)).toBe(0);
    expect(marksIn(everythingIn(dataDir))).toEqual([]);
    // A folder of a Portico the directory no longer has still holds whatever it held: 4 again.
    mkdirSync(join(dataDir, "porticos", "gone"));
    expect(await encryptCommand([], io)).toBe(4);
    rmSync(join(dataDir, "porticos", "gone"), { recursive: true });

    // A dry run on a folder already upgraded changes nothing either, and a database of a newer Portico is refused.
    const upgraded = files(dataDir);
    out.length = 0;
    expect(await encryptCommand(["--dry-run"], io)).toBe(0);
    expect(out.join("\n")).toContain("No rows left to change");
    const again = files(dataDir);
    for (const [path, bytes] of Object.entries(upgraded))
      if (!path.endsWith("-shm")) expect(again[path] === bytes).toBe(true);
    const newer = new Database(join(dataDir, "portico.db"), { strict: true });
    newer.run(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    newer.close();
    expect(await encryptCommand(["--dry-run"], io)).toBe(1);
  });
});
