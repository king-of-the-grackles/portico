// The Codex bridge's commands: join, update, on, off, status and leave. Without a command, the bridge is the MCP server
// Codex starts for each conversation (see server.ts).
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  computerConfigPath,
  ComputerFileError,
  readComputerFile,
  realFolder,
  removeComputerFile,
  writeFileAtomically,
} from "../computer";
import { CommandError, withoutControls } from "../computer-api";
import { notJoined, switchFolder } from "../folders";
import { JOIN_USAGE, parseJoinArgs, stillWaiting } from "../cli-run";
import { type JoinDeps, joinComputer, JoinWaiting } from "../join";
import { proofHeaders, removeKey, storageWords } from "../keystore";
import { findOnPath, removeFromCodex, tellPortico } from "../leave";
import { codexHome, type Outcome, setServer, setStopHook } from "../codex-config";

/** Where the bridge is served on every Portico. */
export const BRIDGE_PATH = "/codex/portico-codex.js";

export interface CodexCliIo {
  env: Record<string, string | undefined>;
  cwd: string;
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface CodexCliDeps {
  /** This bridge's own file, which Codex's config runs. Default: the running script. */
  bridgePath?: string;
  fetch?: typeof fetch;
  hostname?: () => string;
  /** Bun's path for Codex's config. Default: bun on the PATH, else the Bun running this. */
  findBun?: () => string;
  /** For the join's wait: the clock, the pause between polls, and the gap. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  /** Asks for the join's code at a terminal. Set by the entry script when stdin is a terminal. */
  readCode?: JoinDeps["readCode"];
}

const USAGE = `Usage: bun portico-codex.js <command>

Without a command, this file is the MCP server Codex starts for each conversation.

Commands:
  ${JOIN_USAGE}
                  Ask the Portico server at the address to let this computer join: prints a link for a person to
                  allow on one page, which then shows a 4-digit code (a computer that joined already skips that).
                  In a terminal the command asks for the code; anywhere else, join --code <4 digits> hands the code
                  in. Then adds Portico to Codex: an MCP server in config.toml and a Stop hook in hooks.json.
  update          Download this file again from Portico.
  off [folder]    Keep new sessions in a folder (default: the current folder) off Portico.
  on [folder]     Let new sessions in a folder join Portico again.
  status          Show the computer, the Portico address and the folders that are off.
  leave           Take this computer off Portico (Claude Code sessions here too), and Portico out of Codex's config.
  help            Show this message.`;

/** Runs one command and returns the exit code. CommandError and ComputerFileError messages go to `err`. */
export async function runCodexCli(
  argv: string[],
  io: CodexCliIo,
  deps: CodexCliDeps = {},
): Promise<number> {
  const [command, ...args] = argv;
  try {
    switch (command) {
      case "join":
        return await join(args, io, deps);
      case "update":
        return await update(args, io, deps);
      case "off":
      case "on":
        return await folderSwitch(args, io, deps, command === "on");
      case "status":
        return status(args, io);
      case "leave":
        return await leave(args, io, deps);
      case "help":
      case "--help":
      case "-h":
        io.out(USAGE);
        return 0;
      default:
        io.err(`Unknown command: ${command}`);
        io.err(USAGE);
        return 1;
    }
  } catch (err) {
    if (err instanceof CommandError || err instanceof ComputerFileError) {
      io.err(err.message);
      return 1;
    }
    throw err;
  }
}

function usageError(io: CodexCliIo, problem: string, usage: string): number {
  io.err(`${problem} Usage: ${usage}`);
  return 1;
}

function bridgeFile(deps: CodexCliDeps): string {
  const path = deps.bridgePath ?? Bun.main;
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** The line for a changed Codex file: what was written, or what to do by hand. */
function outcomeLine(outcome: Outcome, what: string, manual: string): string | null {
  switch (outcome.kind) {
    case "written":
      return `${what} in ${outcome.path}${outcome.backup ? ` (the original is kept as ${outcome.backup})` : ""}.`;
    case "unchanged":
      return null;
    case "manual":
      return `${outcome.path} was left unchanged (${outcome.why}). ${manual}`;
  }
}

async function join(args: string[], io: CodexCliIo, deps: CodexCliDeps): Promise<number> {
  const parsed = parseJoinArgs(args);
  if (typeof parsed === "string") return usageError(io, parsed, JOIN_USAGE);
  const { name, replace, waitSeconds, code } = parsed;
  const allow = !parsed.noAllow;

  const configPath = computerConfigPath(io.env);
  let joined: Awaited<ReturnType<typeof joinComputer>>;
  try {
    joined = await joinComputer(
      { address: parsed.address || undefined, name, replace, client: "codex", waitSeconds, code },
      {
        configPath,
        fetch: deps.fetch,
        hostname: deps.hostname,
        out: io.out,
        now: deps.now,
        sleep: deps.sleep,
        pollMs: deps.pollMs,
        readCode: deps.readCode,
      },
    );
  } catch (err) {
    if (!(err instanceof JoinWaiting)) throw err;
    io.out(stillWaiting(err.expiresAt, err.allowed, `bun "${bridgeFile(deps)}"`));
    return 0;
  }
  if (joined.already) {
    io.out(
      `This computer is already on Portico at ${joined.url} as computer "${withoutControls(joined.computer)}". Nothing to allow.`,
    );
  } else if (joined.rekeyed) {
    io.out(
      `Computer "${withoutControls(joined.computer)}" on Portico at ${joined.url} has a new signing key. Its name, its agents and its token stay unchanged.`,
    );
  } else {
    io.out(`Joined Portico at ${joined.url} as computer "${joined.computer}".`);
    io.out(`Wrote ${joined.path} (mode 600).`);
  }
  if (joined.key && !joined.already) {
    io.out(
      `This computer's signing key is kept in ${storageWords(joined.key.storage, joined.path)}. Portico takes this computer's token only together with the key, and messages sent from here are signed with it. ` +
        "Conversations already open pick the key up after a restart.",
    );
  }
  for (const folder of joined.unsynced) {
    io.out(
      `${folder} was off before, but Portico couldn't be told to keep the folder off. Run off there again.`,
    );
  }

  const home = codexHome(io.env);
  const bridge = bridgeFile(deps);
  // The settings the join ran with that the bridge reads, since Codex passes the bridge only a few variables.
  const env: Record<string, string> = {};
  const configured = io.env.PORTICO_COMPUTER_CONFIG?.trim();
  if (configured) env.PORTICO_COMPUTER_CONFIG = resolve(io.cwd, configured);
  const bun = (deps.findBun ?? (() => findOnPath("bun", io.env.PATH) ?? process.execPath))();
  const server = outcomeLine(
    setServer(home, bridge, { allow, bun, env }),
    `Added Portico as an MCP server (${bun} ${bridge})${allow ? ", with the Portico tools allowed without asking" : ""}`,
    `Add an [mcp_servers.portico] table that runs: bun ${bridge}`,
  );
  if (server) io.out(server);
  const hook = outcomeLine(
    setStopHook(home, true),
    "Added a Stop hook that hands Codex new Portico messages at the end of each turn",
    "Without the Stop hook, a message that arrives during a turn waits until Codex checks its inbox.",
  );
  if (hook) io.out(hook);
  io.out(
    "Next: in Codex, open /hooks and approve the Portico Stop hook. Codex skips a new hook until a person approves the hook.",
  );
  io.out(
    "Then start a new Codex conversation (or restart Codex). Conversations join Portico as <repo>-codex@<computer>, one " +
      "agent per folder; conversations already open don't.",
  );
  return 0;
}

async function update(args: string[], io: CodexCliIo, deps: CodexCliDeps): Promise<number> {
  if (args.length > 0) return usageError(io, `Unexpected argument: ${args[0]}.`, "update");
  const configPath = computerConfigPath(io.env);
  const file = readComputerFile(configPath);
  if (!file) throw new CommandError(notJoined(configPath));
  let res: Response;
  try {
    res = await (deps.fetch ?? fetch)(`${file.url}${BRIDGE_PATH}`, {
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new CommandError(`Portico at ${file.url} could not be reached. Nothing changed.`);
  }
  const type = res.headers.get("content-type") ?? "";
  if (!res.ok || !type.includes("javascript")) {
    throw new CommandError(
      `Portico at ${file.url} didn't send the bridge (HTTP ${res.status}). Nothing changed.`,
    );
  }
  const bridge = bridgeFile(deps);
  writeFileAtomically(bridge, await res.text(), 0o644);
  io.out(`Updated ${bridge} from ${file.url}. New Codex conversations use the new copy.`);
  return 0;
}

async function folderSwitch(
  args: string[],
  io: CodexCliIo,
  deps: CodexCliDeps,
  joins: boolean,
): Promise<number> {
  const usage = joins ? "on [folder]" : "off [folder]";
  const option = args.find((arg) => arg.startsWith("--"));
  if (option !== undefined) return usageError(io, `Unknown option: ${option}.`, usage);
  if (args.length > 1) return usageError(io, "Only one folder at a time.", usage);
  const { folder } = await switchFolder({
    configPath: computerConfigPath(io.env),
    folder: realFolder(resolve(io.cwd, args[0] ?? ".")),
    joins,
    fetch: deps.fetch,
    now: deps.now,
  });
  io.out(
    joins
      ? `${folder} is on Portico again: new conversations there join.`
      : `${folder} is off Portico now: new conversations there stay off, and ones already open stay until closed.`,
  );
  return 0;
}

function status(args: string[], io: CodexCliIo): number {
  if (args.length > 0) return usageError(io, `Unexpected argument: ${args[0]}.`, "status");
  const path = computerConfigPath(io.env);
  const file = readComputerFile(path);
  if (!file) {
    io.err(notJoined(path));
    return 1;
  }
  io.out(`Computer "${file.computer}" on ${file.url}.`);
  io.out(`Computer file: ${path}`);
  io.out(
    file.off.length === 0
      ? "Folders off Portico: none."
      : ["Folders off Portico:", ...file.off.map((f) => `  ${f}`)].join("\n"),
  );
  return 0;
}

async function leave(args: string[], io: CodexCliIo, deps: CodexCliDeps): Promise<number> {
  if (args.length > 0) return usageError(io, `Unexpected argument: ${args[0]}.`, "leave");
  const configPath = computerConfigPath(io.env);
  let file = null;
  try {
    file = readComputerFile(configPath);
  } catch (err) {
    if (!(err instanceof ComputerFileError)) throw err;
    io.out(`${err.message} Portico wasn't told; remove the computer in Settings › Computers.`);
  }
  if (file) {
    const told = await tellPortico(
      file,
      deps.fetch,
      proofHeaders(configPath, file, "DELETE", "/api/computer", { now: deps.now }),
    );
    io.out(told.text);
    // Still on Portico and refused: nothing is removed here either, so there is still something to leave with.
    if (told.outcome === "refused" && file.key) {
      io.out(
        `Nothing was removed on this computer: ${configPath} and Portico's entries in Codex's files are as they were. Once the computer is removed in Settings, or the keychain is unlocked, run leave again.`,
      );
      return 1;
    }
  }
  // The computer file first, the key it names after: should the file not go, it still names a key that is kept.
  if (removeComputerFile(configPath)) io.out(`Removed ${configPath}.`);
  // The signing key goes with the computer: from the keychain or the file, wherever it was kept.
  if (file?.key) {
    removeKey(configPath, file.key);
    io.out("Removed this computer's signing key.");
  }
  for (const line of removeFromCodex(codexHome(io.env))) io.out(line);
  io.out(
    `This computer has left Portico. To remove the bridge too, delete ${bridgeFile(deps)} (in ${dirname(bridgeFile(deps))}).`,
  );
  return 0;
}
