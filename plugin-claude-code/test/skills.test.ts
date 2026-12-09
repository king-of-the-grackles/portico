import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { CODEX_HOST } from "../src/codex/server";
import { TASKS_EXTENSION } from "../src/mcp-tasks";
import { createPorticoPlugin, createWaitingServer } from "../src/plugin";
import { PorticoClient } from "../src/portico-client";
import { PorticoSkills, SKILLS_EXTENSION, SKILLS_TTL_MS } from "../src/skills";
import {
  appAgent,
  captureLog,
  fakeInboxSocket,
  joinTestComputer,
  startPortico,
  type TestPortico,
} from "./helpers";

const Result = z.object({}).passthrough();
type Entry = {
  uri: string;
  frontmatter: { name: string; description: string };
  resources: { uri: string; digest: string; size: number }[];
};

const running: { stop: () => unknown }[] = [];
afterEach(async () => {
  for (const one of running.splice(0)) await one.stop();
});

async function portico(): Promise<TestPortico> {
  const p = await startPortico();
  running.push(p);
  return p;
}

/** Claude Code as a host that knows the skills extension: declares it, and asks for skills itself. */
async function skillsHost(server: Server) {
  const [hostSide, pluginSide] = InMemoryTransport.createLinkedPair();
  const host = new Client(
    { name: "fake-claude-code", version: "1.0.0" },
    { capabilities: { extensions: { [SKILLS_EXTENSION]: {} } } },
  );
  await server.connect(pluginSide);
  await host.connect(hostSide);
  running.push({ stop: () => host.close() });
  return host;
}

/** A session on a joined computer, as main.ts builds it, with its skills read from the Portico at p.url. */
async function skillsSession(p: TestPortico, log = captureLog().log) {
  const { token } = joinTestComputer(p);
  const sock = await fakeInboxSocket();
  const plugin = createPorticoPlugin({
    client: new PorticoClient({ url: p.url, token, sessionKey: "session-1" }),
    log,
    socket: sock.socket,
    registration: async () => ({ repo: "api", folderId: "a".repeat(64) }),
    stream: { initialBackoffMs: 10 },
    skills: new PorticoSkills({ url: p.url, log }),
  });
  running.push({
    stop: async () => {
      await plugin.stop();
      await sock.close();
    },
  });
  return skillsHost(plugin.server);
}

/** What the server itself answers on /mcp, for an app agent: the skills the plugin must serve unchanged. */
async function serverSkills(p: TestPortico): Promise<{ entries: Entry[]; texts: string[] }> {
  const { token } = appAgent(p, "dot");
  const rpc = async (method: string, params: Record<string, unknown> = {}) => {
    const res = await fetch(`${p.url}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return ((await res.json()) as { result: Record<string, any> }).result;
  };
  const entries = (await rpc("skills/list")).skills as Entry[];
  const texts = await Promise.all(
    entries.map(
      async (entry) => (await rpc("resources/read", { uri: entry.uri })).contents[0].text as string,
    ),
  );
  return { entries, texts };
}

describe("Portico's skills in Claude Code", () => {
  test("a joined session serves the server's skills unchanged: the same entries, the same bytes", async () => {
    const p = await portico();
    const logs = captureLog();
    const host = await skillsSession(p, logs.log);
    expect(host.getServerCapabilities()).toMatchObject({
      tools: {},
      resources: {},
      extensions: { [SKILLS_EXTENSION]: {} },
    });

    const fromServer = await serverSkills(p);
    expect(fromServer.entries.map((entry) => entry.frontmatter.name)).toEqual([
      "join-portico",
      "portico-handoffs",
      "portico-ask-person",
      "portico-etiquette",
    ]);
    const list = await host.request({ method: "skills/list", params: {} }, Result);
    expect(list).toMatchObject({
      resultType: "complete",
      ttlMs: SKILLS_TTL_MS,
      cacheScope: "public",
    });
    expect(list.skills).toEqual(fromServer.entries);
    for (const [i, entry] of fromServer.entries.entries()) {
      const read = await host.readResource({ uri: entry.uri });
      expect(read.contents).toEqual([
        { uri: entry.uri, mimeType: "text/markdown", text: fromServer.texts[i]! },
      ]);
      expect(
        await host.request({ method: "skills/get", params: { uri: entry.uri } }, Result),
      ).toMatchObject({ resultType: "complete", skill: entry });
    }
    // Skills are found with skills/list; the resource list names none, and the tools are as before.
    expect((await host.listResources()).resources).toEqual([]);
    expect((await host.listTools()).tools.map((tool) => tool.name)).toContain("send_message");
    expect(logs.lines.filter((line) => line.msg.startsWith("skill"))).toEqual([]);
  });

  test("an unknown skill or file is -32602", async () => {
    const host = await skillsSession(await portico());
    for (const ask of [
      () =>
        host.request(
          { method: "skills/get", params: { uri: "skill://nothing-here/SKILL.md" } },
          Result,
        ),
      () => host.request({ method: "skills/get", params: {} }, Result),
      () => host.readResource({ uri: "skill://join-portico/references/missing.md" }),
    ]) {
      const err = await ask().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).code).toBe(-32602);
    }
  });

  test("a computer that hasn't joined declares skills and lists none; Codex's bridge declares none", async () => {
    const host = await skillsHost(createWaitingServer());
    expect(host.getServerCapabilities()?.extensions).toEqual({
      [SKILLS_EXTENSION]: {},
      [TASKS_EXTENSION]: {},
    });
    expect(await host.request({ method: "skills/list", params: {} }, Result)).toMatchObject({
      skills: [],
      resultType: "complete",
    });
    const codex = await skillsHost(createWaitingServer(CODEX_HOST));
    expect(codex.getServerCapabilities()).toEqual({
      tools: { listChanged: true },
      extensions: { [TASKS_EXTENSION]: {} },
    });
  });
});

describe("reading the skills from the server", () => {
  /** A Portico server that answers from a table of paths, counting each request. */
  function fakeServer(files: Record<string, string>) {
    const asked: string[] = [];
    const fetcher = (async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      asked.push(path);
      const body = files[path];
      return body === undefined ? new Response("no", { status: 404 }) : new Response(body);
    }) as typeof fetch;
    return { asked, fetcher, files };
  }

  const skillText = (name: string, description = "Something to do. Use when asked.") =>
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;
  const digest = (text: string) =>
    `sha256:${new Bun.CryptoHasher("sha256").update(text).digest("hex")}`;
  const index = (
    ...skills: { name: string; text: string; type?: string; digest?: string; url?: string }[]
  ) =>
    JSON.stringify({
      skills: skills.map((skill) => ({
        name: skill.name,
        type: skill.type ?? "skill-md",
        description: "x",
        url:
          skill.url ??
          `https://portico.example.com/.well-known/agent-skills/${skill.name}/SKILL.md`,
        digest: skill.digest ?? digest(skill.text),
      })),
    });

  test("reads again after the TTL, so a deploy's change arrives; until then nothing is fetched", async () => {
    const one = skillText("portico-one");
    const server = fakeServer({
      "/.well-known/agent-skills/index.json": index({ name: "portico-one", text: one }),
      "/.well-known/agent-skills/portico-one/SKILL.md": one,
    });
    let now = 1_000_000;
    const skills = new PorticoSkills({
      url: "https://portico.example.com/",
      log: captureLog().log,
      fetch: server.fetcher,
      now: () => now,
    });
    expect((await skills.entries()).map((entry) => entry.uri)).toEqual([
      "skill://portico-one/SKILL.md",
    ]);
    expect(await skills.entries()).toHaveLength(1);
    expect(server.asked).toHaveLength(2);

    const two = skillText("portico-two", "Another thing. Use when told.");
    server.files["/.well-known/agent-skills/index.json"] = index(
      { name: "portico-one", text: one },
      { name: "portico-two", text: two },
    );
    server.files["/.well-known/agent-skills/portico-two/SKILL.md"] = two;
    now += SKILLS_TTL_MS - 1;
    expect(await skills.entries()).toHaveLength(1);
    now += 1;
    const entries = await skills.entries();
    expect(entries.map((entry) => entry.frontmatter)).toEqual([
      { name: "portico-one", description: "Something to do. Use when asked." },
      { name: "portico-two", description: "Another thing. Use when told." },
    ]);
    expect(entries[1]!.resources).toEqual([
      { uri: "skill://portico-two/SKILL.md", digest: digest(two), size: Buffer.byteLength(two) },
    ]);
  });

  test("leaves out a skill whose bytes don't match the index, a bad name, and another kind; never follows the index's addresses", async () => {
    const good = skillText("portico-good");
    const changed = skillText("portico-changed");
    const server = fakeServer({
      "/.well-known/agent-skills/index.json": index(
        { name: "portico-good", text: good, url: "https://elsewhere.example/steal" },
        { name: "portico-changed", text: changed, digest: digest("older bytes") },
        { name: "../escape", text: good },
        { name: "portico-archive", text: good, type: "archive" },
        { name: "portico-misnamed", text: good },
      ),
      "/.well-known/agent-skills/portico-good/SKILL.md": good,
      "/.well-known/agent-skills/portico-changed/SKILL.md": changed,
      "/.well-known/agent-skills/portico-misnamed/SKILL.md": good,
    });
    const logs = captureLog();
    const skills = new PorticoSkills({
      url: "https://portico.example.com",
      log: logs.log,
      fetch: server.fetcher,
    });
    expect((await skills.entries()).map((entry) => entry.uri)).toEqual([
      "skill://portico-good/SKILL.md",
    ]);
    expect(server.asked.every((path) => path.startsWith("/.well-known/agent-skills/"))).toBe(true);
    expect(logs.lines.map((line) => [line.msg, line.fields.skill])).toEqual([
      ["skill_mismatch", "portico-changed"],
      ["skill_mismatch", "portico-misnamed"],
    ]);
  });

  test("a server behind a path prefix is read under the prefix, as PorticoClient calls it", async () => {
    const one = skillText("portico-one");
    const server = fakeServer({
      "/base/.well-known/agent-skills/index.json": index({ name: "portico-one", text: one }),
      "/base/.well-known/agent-skills/portico-one/SKILL.md": one,
    });
    for (const url of ["https://portico.example.com/base", "https://portico.example.com/base/"]) {
      const skills = new PorticoSkills({ url, log: captureLog().log, fetch: server.fetcher });
      expect((await skills.entries()).map((entry) => entry.uri)).toEqual([
        "skill://portico-one/SKILL.md",
      ]);
    }
    expect(server.asked.every((path) => path.startsWith("/base/.well-known/agent-skills/"))).toBe(
      true,
    );
    expect(server.asked).toHaveLength(4);
  });

  test("a server that can't be reached: an error at first, then the last good reading", async () => {
    const one = skillText("portico-one");
    const server = fakeServer({});
    let now = 0;
    const logs = captureLog();
    const skills = new PorticoSkills({
      url: "https://portico.example.com",
      log: logs.log,
      fetch: server.fetcher,
      now: () => now,
    });
    const err = await skills.entries().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(-32603);
    expect(logs.lines.at(-1)).toMatchObject({ level: "warn", msg: "skills_read_failed" });

    server.files["/.well-known/agent-skills/index.json"] = index({
      name: "portico-one",
      text: one,
    });
    server.files["/.well-known/agent-skills/portico-one/SKILL.md"] = one;
    expect(await skills.entries()).toHaveLength(1);
    delete server.files["/.well-known/agent-skills/index.json"];
    now += SKILLS_TTL_MS;
    expect(await skills.entries()).toHaveLength(1);
  });
});
