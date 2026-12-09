import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { sessionBaseName } from "../../server/src/core/agents";
import { T0 } from "../../server/test/helpers";
import { joinComputer } from "../src/join";
import { folderId, readComputerFile, writeComputerFile } from "../src/computer";
import {
  agentAt,
  appAgent,
  ChannelNotification,
  codeFromPage,
  ToolListChanged,
  connected,
  fakeInboxSocket,
  type FakeInboxSocket,
  joinTestComputer,
  startPortico,
  type TestPortico,
  waitFor,
  writeSessionFile,
  computerNamed,
} from "./helpers";

const MAIN = join(import.meta.dir, "../src/main.ts");

let p: TestPortico | null = null;
let sock: FakeInboxSocket | null = null;
const dirs: string[] = [];
afterEach(async () => {
  p?.stop();
  p = null;
  await sock?.close();
  sock = null;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempFolder(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

/**
 * The child's environment, built from scratch: never the test run's own, which inside a Claude Code session carries
 * CLAUDE_CODE_MESSAGING_SOCKET and would post into that session.
 */
function childEnv(extra: Record<string, string> = {}): Record<string, string> {
  const home = tempFolder("portico-home-");
  // These computers joined without a signing key, and were told so once already: what the plugin says about a missing
  // key has tests of its own (session-key.test.ts), and would otherwise be the first thing posted in every run here.
  mkdirSync(join(home, ".portico"), { recursive: true });
  writeFileSync(join(home, ".portico", "key-notice"), "");
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    PORTICO_CLAUDE_HOME: join(home, ".claude"),
    PORTICO_COMPUTER_CONFIG: join(home, ".portico", "computer.json"),
    ...extra,
  };
}

/** The plugin's stderr log lines with this msg. */
function logged(stderr: string, msg: string): Record<string, unknown>[] {
  return stderr
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.msg === msg);
}

async function launch(env: Record<string, string>) {
  // An empty working folder, so Bun can't load a developer's .env into the plugin.
  const transport = new StdioClientTransport({
    command: "bun",
    args: [MAIN],
    env,
    cwd: tempFolder("portico-plugin-"),
    stderr: "pipe",
  });
  const host = new Client({ name: "fake-claude-code", version: "1.0.0" });
  const channel: string[] = [];
  const errors: Error[] = [];
  const stderr: string[] = [];
  transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk.toString("utf8")));
  host.setNotificationHandler(ChannelNotification, ({ params }) => {
    channel.push(params.content);
  });
  host.onerror = (err) => errors.push(err);
  await host.connect(transport);
  return { host, channel, errors, stderr: () => stderr.join("") };
}

/** A session registry file naming this test process, which is the plugin's parent, as the Claude Code session. */
function registerSession(
  env: Record<string, string>,
  fields: Parameters<typeof writeSessionFile>[2],
): void {
  const sessions = join(env.PORTICO_CLAUDE_HOME!, "sessions");
  mkdirSync(sessions, { recursive: true });
  writeSessionFile(sessions, process.pid, fields);
}

/** A joined computer in a fresh home, with a project folder the session runs in. */
async function joinedComputer(extra: Record<string, string> = {}) {
  p = await startPortico();
  const { token, computer } = joinTestComputer(p, "macbook");
  const project = tempFolder("portico-proj-");
  const env = childEnv(extra);
  writeComputerFile(env.PORTICO_COMPUTER_CONFIG!, { url: p.url, computer, token, off: [] });
  const address = `${sessionBaseName(basename(project))}@macbook`;
  return { p, token, project, env, address };
}

describe("the plugin over stdio, on a computer that holds a signing key", () => {
  test("the stream and every call prove the key, what the session sends is signed as itself, and the token alone gets nothing", async () => {
    sock = await fakeInboxSocket();
    // The plugin runs as a process of its own, on the real clock: so does this Portico.
    p = await startPortico({ later: Date.now() - T0.getTime() });
    const env = childEnv({
      CLAUDE_CODE_MESSAGING_SOCKET: sock.path,
      CLAUDE_CODE_MESSAGING_TOKEN: "stdio-inbox-token",
    });
    const config = env.PORTICO_COMPUTER_CONFIG!;
    const joined = await joinComputer(
      { address: p.url, name: "macbook", client: "claude-code" },
      { configPath: config, out: () => {}, readCode: codeFromPage(p), pollMs: 1 },
    );
    expect(joined.key).toEqual({ storage: "file", thumbprint: expect.any(String) });
    p.agents.computerProven(computerNamed(p, "macbook")!.id, true);
    const project = tempFolder("portico-proj-");
    const address = `${sessionBaseName(basename(project))}@macbook`;
    registerSession(env, { sessionId: "s-keyed", cwd: project, status: "busy" });
    const { host, errors, stderr } = await launch(env);
    try {
      // The live stream opened: its request carried the key's proof, or Portico would have refused it.
      await waitFor(() => connected(p!, address), 5000);
      const { agent, token: grokToken } = appAgent(p, "grok", { kind: "grok-bot" });
      // An app with no key writes to the session: the short frame says it is unsigned.
      p.messages.send(agent, {
        to: sessionBaseName(basename(project)),
        subject: "Stdio",
        text: "Over stdio",
      });
      await waitFor(() => sock!.posts.length === 1, 5000);
      // The short frame: Portico's verdict is an attribute.
      expect(sock.posts[0]!.content).toContain(' signed="no">');
      // The session answers with its tool: the message is signed, as the session Portico said it is.
      const sent = await host.callTool({
        name: "send_message",
        arguments: { to: "grok", subject: "From the session", text: "Signed on this computer." },
      });
      expect(sent.isError).toBeFalsy();
      const inbox = (await (
        await fetch(`${p.url}/api/agent/inbox`, {
          headers: { authorization: `Bearer ${grokToken}` },
        })
      ).json()) as {
        messages: { subject: string; framed_message: string; signature: { state: string } }[];
      };
      const got = inbox.messages.find((m) => m.subject === "From the session")!;
      expect(got.signature.state).toBe("verified");
      expect(got.framed_message).toContain(
        "Verified: signed with the key of the computer “macbook” that its person allowed.",
      );
      // The computer's token, read out of computer.json and used from elsewhere with no key: refused.
      const file = readComputerFile(config)!;
      const copied = await fetch(`${p.url}/api/computer`, {
        headers: { authorization: `Bearer ${file.token}` },
      });
      expect(copied.status).toBe(401);
      // Nothing the plugin logged names the key or the token.
      const log = stderr();
      const pair = JSON.parse(readFileSync(join(config, "..", "key.json"), "utf8")) as {
        keys: Record<string, { x: string; d: string }>;
      };
      for (const secret of [file.token, ...Object.values(pair.keys).flatMap((k) => [k.d, k.x])])
        expect(log.includes(secret)).toBe(false);
      expect(logged(log, "signing_key_unreadable")).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await host.close();
    }
  }, 20_000);
});

describe("the plugin over stdio", () => {
  test("registers the session, serves the tools and posts messages into the inbox socket, with nothing but MCP on stdout", async () => {
    sock = await fakeInboxSocket();
    const { p, token, project, env, address } = await joinedComputer({
      CLAUDE_CODE_MESSAGING_SOCKET: sock.path,
      CLAUDE_CODE_MESSAGING_TOKEN: "stdio-inbox-token",
    });
    registerSession(env, { sessionId: "s-stdio", cwd: project, status: "busy" });
    const { host, channel, errors, stderr } = await launch(env);
    try {
      expect((await host.listTools()).tools.map((tool) => tool.name)).toEqual([
        "list_agents",
        "send_message",
        "create_upload",
        "check_inbox",
        "list_tasks",
        "get_task",
        "update_profile",
        "submit_feedback",
        "request_input",
        "whoami",
        "list_porticos",
        "create_portico",
        "add_to_portico",
        "remove_from_portico",
        "rename_portico",
        "delete_portico",
        "share_portico",
        "join_portico",
      ]);
      await waitFor(() => connected(p, address), 5000);
      await waitFor(() => p.presence.get(agentAt(p, address)!.id)?.status === "busy", 5000);
      // Outside git, the repo is the folder's basename; never the path.
      expect(p.presence.get(agentAt(p, address)!.id)).toMatchObject({
        repo: basename(project),
        branch: null,
      });
      expect(agentAt(p, address)?.folder).toBe(basename(project));
      expect(agentAt(p, address)?.folderId).toBe(folderId(token, project));

      const { agent } = appAgent(p, "grok", { kind: "grok-bot" });
      p.messages.send(agent, {
        to: sessionBaseName(basename(project)),
        subject: "Stdio",
        text: "Over stdio",
      });
      await waitFor(() => sock!.posts.length === 1, 5000);
      expect(sock.posts[0]).toEqual({
        auth: "stdio-inbox-token",
        content: expect.stringContaining("Over stdio\n</portico-message>"),
      });
      expect(channel).toEqual([]);
      expect(logged(stderr(), "plugin_started")).toEqual([
        expect.objectContaining({ computer: "macbook", folder_off: false }),
      ]);
      expect(errors).toEqual([]);
      for (const secret of [token, project, "Over stdio"]) expect(stderr()).not.toContain(secret);
    } finally {
      await host.close();
    }
  });

  test("finds the inbox socket through the session registry when the environment doesn't name it", async () => {
    sock = await fakeInboxSocket();
    const { p, project, env, address } = await joinedComputer();
    registerSession(env, { sessionId: "s-registry", cwd: project, messagingSocketPath: sock.path });
    const { host } = await launch(env);
    try {
      await waitFor(() => connected(p, address), 5000);
      const { agent } = appAgent(p, "grok", { kind: "grok-bot" });
      p.messages.send(agent, {
        to: sessionBaseName(basename(project)),
        subject: "Registry",
        text: "Through the registry",
      });
      await waitFor(() => sock!.posts.length === 1, 5000);
      expect(sock.posts[0]).toEqual({
        auth: null,
        content: expect.stringContaining("Through the registry"),
      });
    } finally {
      await host.close();
    }
  });

  test("on a computer that hasn't joined, waits with no tools, then joins when computer.json appears and says so", async () => {
    sock = await fakeInboxSocket();
    p = await startPortico();
    const { token, computer } = joinTestComputer(p, "macbook");
    const project = tempFolder("portico-proj-");
    const env = childEnv({ CLAUDE_CODE_MESSAGING_SOCKET: sock.path });
    registerSession(env, { sessionId: "s-waiting", cwd: project, status: "idle" });
    const { host, stderr } = await launch(env);
    let changes = 0;
    host.setNotificationHandler(ToolListChanged, () => {
      changes++;
    });
    try {
      expect(host.getServerCapabilities()?.experimental).toBeUndefined();
      expect((await host.listTools()).tools).toEqual([]);
      await waitFor(() => logged(stderr(), "plugin_idle").length === 1, 5000);

      // The join in this session writes the computer file.
      writeComputerFile(env.PORTICO_COMPUTER_CONFIG!, { url: p.url, computer, token, off: [] });
      const address = `${sessionBaseName(basename(project))}@macbook`;
      await waitFor(() => connected(p!, address), 8000);
      await waitFor(() => changes === 1, 5000);
      expect((await host.listTools()).tools).toHaveLength(18);
      await waitFor(() => sock!.posts.length === 1, 5000);
      expect(sock.posts[0]!.content).toContain(
        `Joined Portico as \`${sessionBaseName(basename(project))}\`.`,
      );
      expect(logged(stderr(), "computer_joined")).toEqual([
        expect.objectContaining({ computer: "macbook" }),
      ]);
    } finally {
      await host.close();
    }
  });

  test("exits with the problem when the address in computer.json isn't https", async () => {
    const env = childEnv();
    writeComputerFile(env.PORTICO_COMPUTER_CONFIG!, {
      url: "http://portico.example.com",
      computer: "macbook",
      token: "pc_secret",
      off: [],
    });
    const proc = Bun.spawn(["bun", MAIN], {
      cwd: tempFolder("portico-plugin-"),
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await proc.exited).toBe(1);
    const stderr = await new Response(proc.stderr).text();
    expect(stderr).toContain("the Portico address in computer.json must start with https://");
    expect(stderr).not.toContain("pc_secret");
    expect(await new Response(proc.stdout).text()).toBe("");
  });

  test("in a folder that is off Portico, stays quiet: no tools, no notice, no path in the log", async () => {
    sock = await fakeInboxSocket();
    const { p, token, project, env, address } = await joinedComputer();
    p.computers.setFolder(
      computerNamed(p, "macbook")!.id,
      folderId(token, project),
      basename(project),
      false,
    );
    env.CLAUDE_CODE_MESSAGING_SOCKET = sock.path;
    registerSession(env, { sessionId: "s-off", cwd: project, status: "busy" });
    const { host, stderr } = await launch(env);
    try {
      await waitFor(() => logged(stderr(), "stream_refused").length === 1, 5000);
      expect(logged(stderr(), "stream_refused")).toEqual([
        expect.objectContaining({ level: "info", status: 403, code: "folder_off" }),
      ]);
      expect((await host.listTools()).tools).toEqual([]);
      // The local copy now has the folder off, so the next start is quiet before Portico answers.
      await waitFor(() => readComputerFile(env.PORTICO_COMPUTER_CONFIG!)?.off.length === 1, 5000);
      expect(readComputerFile(env.PORTICO_COMPUTER_CONFIG!)?.off).toEqual([project]);
      await Bun.sleep(150);
      expect(sock.posts).toEqual([]);
      expect(agentAt(p, address)).toBeNull();
      expect(stderr()).not.toContain(project);
    } finally {
      await host.close();
    }
  });

  test("exits with a JSON error line, naming no path, when computer.json is broken", async () => {
    const env = childEnv();
    mkdirSync(join(env.HOME!, ".portico"), { recursive: true });
    writeFileSync(env.PORTICO_COMPUTER_CONFIG!, "{ not json");
    const proc = Bun.spawn(["bun", MAIN], {
      cwd: tempFolder("portico-plugin-"),
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await proc.exited).toBe(1);
    const stderr = await new Response(proc.stderr).text();
    const lines = stderr
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toContainEqual(
      expect.objectContaining({
        level: "error",
        msg: "computer_file_invalid",
        error: "ComputerFileError",
      }),
    );
    expect(stderr).not.toContain(env.PORTICO_COMPUTER_CONFIG!);
    expect(await new Response(proc.stdout).text()).toBe("");
  });
});
