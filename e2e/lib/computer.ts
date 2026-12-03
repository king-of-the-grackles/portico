// A computer joined with the plugin's own command line, in a temp folder of its own (never this computer's ~/.portico),
// and sessions on it registered as the plugin registers one: by opening the live stream, kept open until closed.
import { execFile } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import { allowOnConsentPage } from "./agent";
import { BASE_URL, nonce } from "./env";
import { type KeyPair, makeProof } from "./signing-key";

const CLI = path.join(__dirname, "..", "..", "plugin-claude-code", "src", "cli.ts");

export interface JoinedComputer {
  /** A call with the computer's token (and its key's proof, when the join registered one), plus any headers. */
  call: (method: string, address: string, headers?: Record<string, string>, body?: unknown, signal?: AbortSignal) => Promise<Response>;
  /** A session in a folder named `repo`: its stream stays open until `close`. `as` names the session on calls. */
  session: (repo: string) => Promise<{ as: Record<string, string>; close: () => void }>;
  /** The computer leaves, taking its sessions along, and the temp folder goes. */
  leave: () => Promise<void>;
}

/** Joins a new computer; `page` is signed in as the person who allows it. */
export async function joinComputer(page: Page): Promise<JoinedComputer> {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "portico-e2e-")));
  const config = path.join(home, ".portico", "computer.json");
  const env = { PATH: process.env.PATH ?? "", HOME: home, PORTICO_COMPUTER_CONFIG: config, PORTICO_CLAUDE_HOME: path.join(home, ".claude"), PORTICO_KEY_STORAGE: "file" };
  const cli = (args: string[]) =>
    new Promise<{ code: number; out: string }>((done) => {
      execFile("bun", [CLI, ...args], { cwd: home, env, timeout: 30_000 }, (error, out) => done({ code: error ? 1 : 0, out }));
    });
  const started = await cli(["join", BASE_URL, "--name", `e2e-${nonce()}`, "--no-allow", "--wait", "0"]);
  const link = new RegExp(`${BASE_URL.replace(/[.]/g, "\\.")}/c/[A-Za-z0-9_-]+`).exec(started.out)?.[0];
  if (!link) throw new Error(`The computer's join printed no link: ${started.out}`);
  const code = await allowOnConsentPage(page, { link });
  if ((await cli(["join", "--code", code!, "--no-allow"])).code !== 0) throw new Error("The computer's join didn't finish.");
  const file = JSON.parse(fs.readFileSync(config, "utf8")) as { token: string; key?: { thumbprint: string } };
  const pair = file.key ? ((JSON.parse(fs.readFileSync(path.join(home, ".portico", "key.json"), "utf8")) as { keys: Record<string, KeyPair> }).keys[file.key.thumbprint] ?? null) : null;
  const call: JoinedComputer["call"] = (method, address, headers = {}, body, signal) =>
    fetch(`${BASE_URL}${address}`, {
      method,
      signal,
      headers: { Authorization: `Bearer ${file.token}`, ...(pair ? { DPoP: makeProof(pair, { method, url: `${BASE_URL}${address}`, token: file.token }) } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  const session = async (repo: string) => {
    const folder = path.join(home, "work", repo);
    fs.mkdirSync(folder, { recursive: true });
    const key = randomUUID();
    const stop = new AbortController();
    const stream = await call("GET", `/api/agent/stream?repo=${repo}`, { "X-Portico-Session": key, "X-Portico-Folder": createHmac("sha256", file.token).update(folder).digest("hex") }, undefined, stop.signal);
    if (stream.status !== 200) throw new Error(`The session's stream answered ${stream.status}.`);
    // The hello: the session is registered and connected.
    await stream.body!.getReader().read();
    return { as: { "X-Portico-Session": key }, close: () => stop.abort() };
  };
  const leave = async () => {
    await call("DELETE", "/api/computer").catch(() => {});
    fs.rmSync(home, { recursive: true, force: true });
  };
  return { call, session, leave };
}
