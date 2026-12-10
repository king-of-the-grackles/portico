import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import type { Agent, AgentKind, Computer, Person } from "../../server/src/core/types";
import { addAppAgent, addComputer, addOwner, makePortico } from "../../server/test/helpers";
import type { Logger } from "../src/log";
import { createPorticoPlugin, type FolderSwitch, type PorticoPlugin } from "../src/plugin";
import { PorticoClient, type StreamRegistration } from "../src/portico-client";
import { InboxSocket } from "../src/socket";
import type { SessionWatcher } from "../src/status";
import { type AppServer, AppServerError } from "../src/codex/app-server";

/**
 * A real Portico (in-memory database, fake clock, 50 ms heartbeats) on a random local port, set up, with its owner.
 */
export async function startPortico(opts: Parameters<typeof makePortico>[0] = {}) {
  const p = makePortico(opts);
  const owner: Person = await addOwner(p);
  const server = Bun.serve({ port: 0, fetch: p.app.fetch, idleTimeout: 60 });
  return Object.assign(p, {
    owner,
    url: `http://127.0.0.1:${server.port}`,
    stop: () => server.stop(true),
  });
}

export type TestPortico = Awaited<ReturnType<typeof startPortico>>;

/** A computer of the owner's, as a join makes it: its token and name. */
export function joinTestComputer(
  p: TestPortico,
  name = "macbook",
): { token: string; computer: string; computerId: string } {
  const { computer, token } = addComputer(p, p.owner, name);
  return { token, computer: computer.name, computerId: computer.id };
}

/**
 * Stands in for the person on the consent page: presses Allow on every join that waits on this Portico, as its owner,
 * and answers the code the page then shows for the newest one, or null when no join waits. Passed to a join as its
 * `readCode`, the person reads the code off the page and types it at the command's prompt.
 */
export function codeFromPage(p: TestPortico): () => Promise<string | null> {
  return async () => {
    const waiting = p.db
      .query("SELECT id FROM consent_requests WHERE status = 'pending' AND kind = 'computer'")
      .all() as { id: string }[];
    for (const request of waiting)
      p.consents.decide(p.owner.id, request.id, { decision: "approve" });
    const allowed = p.db
      .query(
        "SELECT code FROM consent_requests WHERE status = 'allowed' AND kind = 'computer' ORDER BY created_at DESC, rowid DESC LIMIT 1",
      )
      .get() as { code: string } | null;
    return allowed?.code ?? null;
  };
}

/** The owner's computer with the name, or null. */
export function computerNamed(p: TestPortico, name: string): Computer | null {
  return p.computers.list(p.owner.id).find((computer) => computer.name === name) ?? null;
}

/** An app agent of the owner's, with its API token. */
export function appAgent(
  p: TestPortico,
  name: string,
  opts: { kind?: AgentKind; approvalRequired?: boolean } = {},
): { agent: Agent; token: string } {
  return addAppAgent(p, p.owner, name, opts);
}

/** The agent at the address, or null. */
export function agentAt(p: TestPortico, address: string): Agent | null {
  return p.agents.byAddress(address);
}

/** Whether the agent at the address has its live stream open. */
export function connected(p: TestPortico, address: string): boolean {
  const agent = agentAt(p, address);
  return agent !== null && p.agentStreams.isConnected(agent.id);
}

export interface LogLine {
  level: string;
  msg: string;
  fields: Record<string, unknown>;
}

export function captureLog(): { log: Logger; lines: LogLine[] } {
  const lines: LogLine[] = [];
  return {
    lines,
    log: (level, msg, fields = {}) => {
      lines.push({ level, msg, fields });
    },
  };
}

export const ChannelNotification = z.object({
  method: z.literal("notifications/claude/channel"),
  params: z.object({ content: z.string(), meta: z.record(z.string(), z.string()).optional() }),
});

export const ToolListChanged = z.object({ method: z.literal("notifications/tools/list_changed") });

interface ChannelMessage {
  content: string;
  meta: Record<string, string>;
}

/** Stands in for Claude Code: connects to the plugin's MCP server and records what the plugin sends. */
export async function fakeHost(plugin: { server: Server }) {
  const [hostSide, pluginSide] = InMemoryTransport.createLinkedPair();
  const host = new Client({ name: "fake-claude-code", version: "1.0.0" });
  const channel: ChannelMessage[] = [];
  let toolListChanges = 0;
  host.setNotificationHandler(ChannelNotification, ({ params }) => {
    channel.push({ content: params.content, meta: params.meta ?? {} });
  });
  host.setNotificationHandler(ToolListChanged, () => {
    toolListChanges++;
  });
  await plugin.server.connect(pluginSide);
  await host.connect(hostSide);
  return { host, channel, toolListChanges: () => toolListChanges, close: () => host.close() };
}

export interface SessionOptions {
  token: string;
  key: string;
  repo?: string;
  folderId?: string;
  /** Replaces the registration made from repo and folderId. */
  registration?: () => Promise<StreamRegistration>;
  folder?: FolderSwitch;
  watcher?: Pick<SessionWatcher, "start" | "stop" | "resend"> | null;
  client?: PorticoClient;
  socket?: Pick<InboxSocket, "post">;
  log?: Logger;
  deliveryRetryMs?: number[];
}

/**
 * A plugin for one session on a joined computer, as main.ts builds it, connected to a fake Claude Code host, with a
 * fake inbox socket. `stop` stops the plugin, the host and the socket.
 */
export async function startSession(p: TestPortico, opts: SessionOptions) {
  const sock = await fakeInboxSocket();
  const client =
    opts.client ?? new PorticoClient({ url: p.url, token: opts.token, sessionKey: opts.key });
  const logs = captureLog();
  const plugin: PorticoPlugin = createPorticoPlugin({
    client,
    log: opts.log ?? logs.log,
    socket: opts.socket ?? sock.socket,
    registration:
      opts.registration ??
      (async () => ({ repo: opts.repo ?? "api", folderId: opts.folderId ?? "a".repeat(64) })),
    folder: opts.folder,
    watcher: opts.watcher ?? null,
    deliveryRetryMs: opts.deliveryRetryMs ?? [30],
    stream: { initialBackoffMs: 10 },
  });
  const host = await fakeHost(plugin);
  const stop = async () => {
    await plugin.stop();
    await host.close();
    await sock.close();
  };
  return { plugin, client, sock, logs, ...host, stop };
}

export async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(10);
  }
}

/** A new empty folder under the run's temp folder, which test/preload.ts removes when the run ends. Short, so socket paths fit. */
export function tempDir(prefix = "po-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/**
 * `text` with the parts a run makes at random (the fake server's address with its port, a temp folder) taken out, for a
 * check that a short secret such as the code 4821 is never printed: port 34821 holds those digits by chance.
 */
export function withoutRandom(text: string, ...random: string[]): string {
  return random.reduce((out, part) => out.replaceAll(part, "<random>"), text);
}

/** Writes `<dir>/<pid>.json` the way Claude Code's session registry does. */
export function writeSessionFile(
  dir: string,
  pid: number,
  fields: Partial<{
    sessionId: string;
    cwd: string;
    status: string;
    name: string;
    messagingSocketPath: string;
  }>,
): string {
  const path = join(dir, `${pid}.json`);
  const record = {
    pid,
    sessionId: fields.sessionId ?? `session-${pid}`,
    cwd: fields.cwd ?? "/work",
    status: fields.status ?? "idle",
    kind: "interactive",
    name: fields.name,
    messagingSocketPath: fields.messagingSocketPath,
    updatedAt: Date.now(),
  };
  writeFileSync(path, JSON.stringify(record));
  return path;
}

export interface FakeInboxSocket {
  path: string;
  /** Each accepted post, with the auth token sent before it (null when none was). */
  posts: { auth: string | null; content: string }[];
  /** "error" answers every post with an error line instead of accepting it. */
  mode: "accept" | "error";
  /** An InboxSocket pointed at this fake. */
  socket: InboxSocket;
  close(): Promise<void>;
}

/** Stands in for Claude Code's inbox socket: reads the auth and user lines, records the post, and closes. */
export async function fakeInboxSocket(
  opts: { token?: string | null; settleMs?: number } = {},
): Promise<FakeInboxSocket> {
  const path = join(tempDir(), "s.sock");
  const posts: { auth: string | null; content: string }[] = [];
  const fake = { path, posts, mode: "accept" as "accept" | "error" } as FakeInboxSocket;
  const server = createServer((conn) => {
    let buffer = "";
    let auth: string | null = null;
    conn.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
        const line = JSON.parse(buffer.slice(0, i));
        buffer = buffer.slice(i + 1);
        if (line.type === "auth") auth = line.token;
        else if (line.type === "user") {
          if (fake.mode === "error")
            conn.end(`${JSON.stringify({ type: "error", error: "refused" })}\n`);
          else {
            posts.push({ auth, content: line.message.content });
            conn.end();
          }
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  const token = opts.token === undefined ? "inbox-token" : opts.token;
  fake.socket = new InboxSocket({
    path: () => path,
    token: () => token,
    settleMs: opts.settleMs ?? 20,
  });
  fake.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return fake;
}

/**
 * A stand-in for Portico's join and computer APIs, following the shared contract:
 * - `POST /api/join { kind: "computer", name, client?, replaces? }` → 201 `{ id, link, poll_secret, expires_at, show }`,
 *   and never a code;
 * - `GET /api/join/:id` with the poll secret → `{ status }`: pending, allowed (a person pressed Allow and holds the
 *   code), approved, denied or expired;
 * - `POST /api/join/:id/code { code }` with the poll secret → `{ status: "approved", computer: { id, name }, token }`
 *   for the right code, once; 400 for a wrong one, and 409 after five, before Allow, or once the request is over;
 * - `GET /api/computer` → `{ computer }`; `PUT /api/computer/folders/:folderId { joins, name }` → `{ folder }`;
 *   `DELETE /api/computer` → 204. These three need a computer token it gave out.
 * `person` is what the person does on the consent page: "allow" (the default), "deny", "wait" (not yet) or "late"
 * (the request ran out). Set it at any time. `typeCode` is the person reading the code off the page: the newest
 * request's code once allowed, else null.
 */
export function contractPortico(person: "allow" | "deny" | "wait" | "late" = "allow") {
  const computers = new Map<string, string>(); // token → name
  const folders = new Map<string, { name: string; joins: boolean }>();
  const asked = new Map<
    string,
    {
      name: string;
      pollSecret: string;
      code: string;
      tries: number;
      computer: string | null;
      closed: boolean;
    }
  >();
  let made = 0;
  const state = { person, minutes: 15 };
  const fake = fakePortico(({ method, path, body }) => {
    const request = fake.requests.at(-1)!;
    const json = (status: number, value: unknown) => Response.json(value, { status });
    if (method === "POST" && path === "/api/join") {
      const { kind, name, replaces } = (body ?? {}) as {
        kind?: string;
        name?: string;
        replaces?: { id: string; poll_secret: string };
      };
      if (kind !== "computer")
        return json(400, { error: "bad_request", message: "kind must be computer or agent." });
      const old = replaces ? asked.get(replaces.id) : undefined;
      if (old && old.pollSecret === replaces!.poll_secret) old.closed = true;
      const id = `r${asked.size + 1}`;
      const pollSecret = `ps_poll-${id}-aaaaaaaaaaaaaaaaaaaa`;
      asked.set(id, {
        name: name ?? "computer",
        pollSecret,
        code: String(4820 + asked.size + 1),
        tries: 0,
        computer: null,
        closed: false,
      });
      const link = `${fake.url}/c/${id}`;
      return json(201, {
        id,
        link,
        poll_secret: pollSecret,
        expires_at: new Date(Date.now() + state.minutes * 60_000).toISOString(),
        show: `open ${link} and press Allow`,
      });
    }
    const join = /^\/api\/join\/([A-Za-z0-9_-]+)(\/code)?$/.exec(path);
    if (join && (method === "GET" || method === "POST")) {
      const one = asked.get(join[1]!);
      if (!one || request.token !== one.pollSecret)
        return json(401, {
          error: "unauthorized",
          message: "Missing or wrong poll secret for this request.",
        });
      const status =
        one.computer !== null
          ? "approved"
          : one.closed
            ? "denied"
            : state.person === "late"
              ? "expired"
              : state.person === "wait"
                ? "pending"
                : state.person === "deny"
                  ? "denied"
                  : "allowed";
      if (method === "GET" && !join[2])
        return json(
          200,
          status === "approved"
            ? { status, computer: { id: join[1], name: one.computer } }
            : { status },
        );
      if (method !== "POST" || !join[2])
        return json(404, { error: "not_found", message: "No such endpoint." });
      if (status === "pending")
        return json(409, {
          error: "wrong_status",
          message:
            "Nobody has pressed Allow on Portico's page yet. The page shows the code after Allow.",
        });
      if (status !== "allowed")
        return json(409, {
          error: "wrong_status",
          message: "This request was turned down or closed. Ask to join again.",
        });
      if ((body as { code?: unknown } | null)?.code !== one.code) {
        const left = 5 - ++one.tries;
        if (left <= 0) {
          one.closed = true;
          return json(409, {
            error: "wrong_status",
            message: "Too many wrong codes. This request is closed: ask to join again.",
          });
        }
        return json(400, {
          error: "bad_request",
          message: `That code doesn't match the one Portico's page shows. ${left === 1 ? "1 try is" : `${left} tries are`} left.`,
        });
      }
      let computer = one.name;
      const taken = new Set(computers.values());
      for (let n = 2; taken.has(computer); n++) computer = `${one.name}-${n}`;
      one.computer = computer;
      const issued = `pc_token-${++made}-aaaaaaaaaaaaaaaaaaaaaaaa`;
      computers.set(issued, computer);
      return json(200, {
        status: "approved",
        computer: { id: join[1], name: computer },
        token: issued,
      });
    }
    if (!request.token || !computers.has(request.token))
      return json(401, { error: "unauthorized", message: "Missing or invalid computer token." });
    if (method === "GET" && path === "/api/computer")
      return json(200, { computer: { id: "c", name: computers.get(request.token) } });
    const folder = /^\/api\/computer\/folders\/([a-f0-9]{64})$/.exec(path);
    if (method === "PUT" && folder) {
      const { joins, name } = body as { joins: boolean; name: string };
      folders.set(`${request.token}:${folder[1]}`, { name, joins });
      return json(200, { folder: { folder_id: folder[1], name, joins } });
    }
    if (method === "DELETE" && path === "/api/computer") {
      computers.delete(request.token);
      return new Response(null, { status: 204 });
    }
    return json(404, { error: "not_found", message: "No such endpoint." });
  });
  const typeCode = async (): Promise<string | null> =>
    state.person === "allow" ? ([...asked.values()].at(-1)?.code ?? null) : null;
  return { ...fake, computers, folders, asked, state, typeCode };
}

/**
 * A stand-in Portico: answers each request with `answer`, and records the method, path, bearer token and body of every
 * request.
 */
export function fakePortico(
  answer: (req: { method: string; path: string; body: unknown }) => Response | Promise<Response>,
) {
  const requests: { method: string; path: string; token: string | null; body: unknown }[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const text = await req.text();
      const body = text ? JSON.parse(text) : null;
      const auth = req.headers.get("authorization");
      const entry = {
        method: req.method,
        path: new URL(req.url).pathname,
        token: auth?.replace(/^Bearer /, "") ?? null,
        body,
      };
      requests.push(entry);
      return answer(entry);
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, requests, stop: () => server.stop(true) };
}

/** A conversation as a fake Codex app-server lists it. `listed: false` keeps it out of thread/loaded/list for now. */
export interface FakeThread {
  cwd: string;
  status: { type: string; activeFlags?: string[] };
  source?: unknown;
  parentThreadId?: string | null;
  listed?: boolean;
}

/**
 * A stand-in for Codex's shared app-server: shared state, a connection per `connect()`, status changes sent to every
 * connection, and portico_identify calls handed to `routeTools`.
 */
export function fakeCodex(threads: Record<string, FakeThread>) {
  const requests: { method: string; params: Record<string, unknown> }[] = [];
  const turns: { threadId: string; text: string }[] = [];
  const connections: { notify: (method: string, params: unknown) => void; close: () => void }[] =
    [];
  let toolCall: (
    threadId: string,
    tool: string,
    args: Record<string, unknown>,
  ) => Promise<unknown> = async () => ({ content: [] });
  let failTurns = false;
  const setStatus = (threadId: string, status: FakeThread["status"]) => {
    threads[threadId]!.status = status;
    for (const c of connections) c.notify("thread/status/changed", { threadId, status });
  };
  const handle = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    requests.push({ method, params });
    const threadId = params.threadId as string;
    switch (method) {
      case "thread/loaded/list":
        return { data: Object.keys(threads).filter((id) => threads[id]!.listed !== false) };
      case "thread/read":
        if (!threads[threadId]) throw new AppServerError(-32600, "no such thread");
        return { thread: { id: threadId, ...threads[threadId] } };
      case "mcpServer/tool/call":
        return toolCall(
          threadId,
          params.tool as string,
          params.arguments as Record<string, unknown>,
        );
      case "turn/start": {
        if (failTurns) throw new AppServerError(-32603, "the turn didn't start");
        turns.push({ threadId, text: (params.input as { text: string }[])[0]!.text });
        setStatus(threadId, { type: "active", activeFlags: [] });
        return { turn: { id: `turn-${turns.length}` } };
      }
      default:
        throw new AppServerError(-32601, `unknown method ${method}`);
    }
  };
  return {
    threads,
    requests,
    turns,
    setStatus,
    routeTools: (fn: typeof toolCall) => {
      toolCall = fn;
    },
    failTurns: (on: boolean) => {
      failTurns = on;
    },
    /** Ends every connection, as when the app-server stops. */
    closeAll: () => {
      for (const c of connections.splice(0)) c.close();
    },
    connect: async (): Promise<AppServer> => {
      const listeners: ((method: string, params: unknown) => void)[] = [];
      const closers: (() => void)[] = [];
      let closed = false;
      const connection = {
        notify: (method: string, params: unknown) => {
          if (!closed) for (const listener of listeners) listener(method, params);
        },
        close: () => {
          if (closed) return;
          closed = true;
          for (const closer of closers.splice(0)) closer();
        },
      };
      connections.push(connection);
      return {
        request: <T>(method: string, params: unknown) => {
          if (closed) return Promise.reject(new AppServerError("closed", "closed"));
          return handle(method, (params ?? {}) as Record<string, unknown>) as Promise<T>;
        },
        onNotification: (listener) => void listeners.push(listener),
        onClose: (listener) => void closers.push(listener),
        close: connection.close,
      };
    },
  };
}
