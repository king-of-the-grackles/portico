// How a question ended, read back by the agent that asked: over the agent API, and from a script on a joined computer
// with the plugin's own `question` command. Nobody else's agent reads it, and reading changes nothing.
import { execFile } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { allowOnConsentPage } from "../lib/agent";
import { BASE_URL, nonce } from "../lib/env";
import { expect, test, unique } from "../lib/fixtures";
import { type KeyPair, makeProof } from "../lib/signing-key";

const CLI = path.join(__dirname, "..", "..", "plugin-claude-code", "src", "cli.ts");

test("the asking agent reads its answer back; another agent, and another folder on the same computer, read nothing", async ({
  world,
  browserAs,
}) => {
  const alice = await world.person("alice");
  const helper = await world.agent("alice", "helper");
  const probe = await world.agent("alice", "probe");
  const scout = await world.agent("bob", "scout");
  const page = await browserAs(alice);

  // An app agent asks, and reads the question back while it waits: as asked, and no answer.
  const question = unique("Merge pull request 61 at commit 0a1b2c3?");
  const options = ["Yes, merge", "No, hold"];
  const asked = await helper.requestInput({ question, detail: "CI is green.", options });
  const id = asked.question.id;
  const waiting = await helper.raw("GET", `/questions/${id}`);
  expect(waiting.status).toBe(200);
  expect(waiting.body.question).toMatchObject({
    id,
    status: "waiting",
    question,
    detail: "CI is green.",
    options,
    ended_at: null,
    answer: null,
  });

  // Alice answers in her signed-in browser.
  await page.goto(asked.question.link);
  await page.getByRole("radio", { name: "Yes, merge" }).check();
  await page.getByRole("button", { name: "Send answer" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Answer sent" })).toBeVisible();

  // The read says who answered, how far Portico checked and by which path; twice the same, and the notice still comes.
  const read = await helper.raw("GET", `/questions/${id}`);
  expect(read.status).toBe(200);
  expect(read.body.question).toMatchObject({ id, status: "answered", question, options });
  expect(read.body.question.answer).toMatchObject({
    option: 0,
    choice: "Yes, merge",
    text: null,
    by: { id: await world.personId("alice"), name: alice.name },
    level: "checked",
    via: "web",
  });
  expect(read.body.question.answer.answered_at).toBe(read.body.question.ended_at);
  expect((await helper.raw("GET", `/questions/${id}`)).body).toEqual(read.body);
  expect((await helper.answerTo(id)).question).toMatchObject({ id, status: "answered" });
  expect((await helper.raw("GET", `/questions/${id}`)).body).toEqual(read.body);

  // Alice's other agent, Bob's agent and a made-up ID: one and the same 404.
  const unknown = await helper.raw("GET", `/questions/${randomUUID()}`);
  expect(unknown.status).toBe(404);
  for (const other of [probe, scout]) {
    const refused = await other.raw("GET", `/questions/${id}`);
    expect(refused.status).toBe(404);
    expect(refused.body).toEqual(unknown.body);
  }

  // A computer joins with the plugin's own command line, in a folder of its own: never this computer's ~/.portico.
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "portico-e2e-")));
  const config = path.join(home, ".portico", "computer.json");
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    PORTICO_COMPUTER_CONFIG: config,
    PORTICO_CLAUDE_HOME: path.join(home, ".claude"),
    PORTICO_KEY_STORAGE: "file",
  };
  const cli = (args: string[], cwd = home) =>
    new Promise<{ code: number; out: string; err: string }>((done) => {
      execFile("bun", [CLI, ...args], { cwd, env, timeout: 30_000 }, (error, out, err) =>
        done({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, out, err }),
      );
    });
  let leave: (() => Promise<unknown>) | null = null;
  try {
    const started = await cli([
      "join",
      BASE_URL,
      "--name",
      `e2e-${nonce()}`,
      "--no-allow",
      "--wait",
      "0",
    ]);
    const link = new RegExp(`${BASE_URL.replace(/[.]/g, "\\.")}/c/[A-Za-z0-9_-]+`).exec(
      started.out,
    )?.[0];
    expect(link, "the join prints its link").toBeTruthy();
    const code = await allowOnConsentPage(page, { link: link! });
    expect((await cli(["join", "--code", code!, "--no-allow"])).code).toBe(0);
    const file = JSON.parse(fs.readFileSync(config, "utf8")) as {
      token: string;
      key?: { thumbprint: string };
    };
    // The key the join registered, when this Portico takes keys: every request of the computer then proves it.
    const pair = file.key
      ? ((
          JSON.parse(fs.readFileSync(path.join(home, ".portico", "key.json"), "utf8")) as {
            keys: Record<string, KeyPair>;
          }
        ).keys[file.key.thumbprint] ?? null)
      : null;
    const call = (
      method: string,
      address: string,
      headers: Record<string, string> = {},
      body?: unknown,
      signal?: AbortSignal,
    ) =>
      fetch(`${BASE_URL}${address}`, {
        method,
        signal,
        headers: {
          Authorization: `Bearer ${file.token}`,
          ...(pair
            ? { DPoP: makeProof(pair, { method, url: `${BASE_URL}${address}`, token: file.token }) }
            : {}),
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    leave = () => call("DELETE", "/api/computer");

    // A session in each of two folders, registered as the plugin registers one: by opening the live stream.
    const session = async (name: string) => {
      const folder = path.join(home, "work", name);
      fs.mkdirSync(folder, { recursive: true });
      const key = randomUUID();
      const headers = {
        "X-Portico-Session": key,
        "X-Portico-Folder": createHmac("sha256", file.token).update(folder).digest("hex"),
      };
      const stop = new AbortController();
      const stream = await call(
        "GET",
        `/api/agent/stream?repo=${name}`,
        headers,
        undefined,
        stop.signal,
      );
      expect(stream.status).toBe(200);
      await stream.body!.getReader().read();
      stop.abort();
      return { folder, as: { "X-Portico-Session": key } };
    };
    const asker = await session("orchestrator");
    const neighbour = await session("api");

    // The orchestrator folder's session asks; Alice answers in words on the question's page.
    const deploy = unique("Approve the Deploy run of commit 0a1b2c3?");
    const made = await call("POST", "/api/agent/questions", asker.as, { question: deploy });
    expect(made.status).toBe(201);
    const qid = ((await made.json()) as { question: { id: string; link: string } }).question.id;
    await page.goto(`${BASE_URL}/q/${qid}`);
    await page.getByRole("textbox", { name: /^Your answer to / }).fill("Yes, approve it.");
    await page.getByRole("button", { name: "Send answer" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Answer sent" })).toBeVisible();

    // The command, run in the folder that asked: Portico's answer as one line of JSON, the same as the session's own read.
    const own = await call("GET", `/api/agent/questions/${qid}`, asker.as);
    expect(own.status).toBe(200);
    expect(own.headers.get("cache-control")).toBe("no-store");
    const ownBody = await own.json();
    const result = await cli(["question", qid], asker.folder);
    expect(result).toMatchObject({ code: 0, err: "" });
    expect(result.out).not.toContain(file.token);
    const printed = JSON.parse(result.out);
    expect(printed).toEqual(ownBody);
    expect(printed.question).toMatchObject({
      id: qid,
      status: "answered",
      question: deploy,
      options: null,
    });
    expect(printed.question.answer).toMatchObject({
      option: null,
      choice: null,
      text: "Yes, approve it.",
      by: { id: await world.personId("alice"), name: alice.name },
      level: "checked",
      via: "web",
    });
    expect((await cli(["question", qid, "--folder", asker.folder], neighbour.folder)).out).toBe(
      result.out,
    );

    // The neighbouring folder's agent, a folder with no agent, and the app agents: nothing, and nothing on stdout.
    for (const folder of [neighbour.folder, home]) {
      const refused = await cli(["question", qid], folder);
      expect(refused.code).toBe(1);
      expect(refused.out).toBe("");
      expect(refused.err).toContain("has no such question");
    }
    const other = await call("GET", `/api/agent/questions/${qid}`, neighbour.as);
    expect(other.status).toBe(404);
    expect(await other.json()).toEqual(unknown.body);
    expect((await helper.raw("GET", `/questions/${qid}`)).body).toEqual(unknown.body);
    // The app agent's question is not the computer's to read either.
    expect((await cli(["question", id], asker.folder)).code).toBe(1);
  } finally {
    // The computer leaves by its own token, taking its two sessions along.
    await leave?.().catch(() => {});
    fs.rmSync(home, { recursive: true, force: true });
  }
});
