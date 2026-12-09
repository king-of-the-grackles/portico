// Runs before the plugin's dependencies are installed (the join, off, on and leave commands, and the server's
// `portico join` and `portico leave`), so it imports only node:* and the files beside it. No side effects: src/cli.ts
// is the entry that calls runCli.
import { dirname, resolve } from "node:path";
import { allowLine, allowPorticoTools, claudeSettingsPath } from "./claude-settings";
import { codexHome } from "./codex-config";
import { ComputerFileError, computerConfigPath, readComputerFile, realFolder } from "./computer";
import { CommandError } from "./computer-api";
import { notJoined, switchFolder } from "./folders";
import { type JoinDeps, joinComputer, JoinWaiting } from "./join";
import { storageWords } from "./keystore";
import { findOnPath, LEFT, leaveComputer, type LeaveDeps } from "./leave";
import { QUESTION_CLIENTS, QUESTION_ID, readQuestion } from "./question";
import { statusLineState, switchStatusLine } from "./status-line-setup";

/** What a command needs from the outside world, so tests can run commands without a real process. */
export interface CliIo {
  env: Record<string, string | undefined>;
  /** The folder that relative paths resolve against, and the default folder for off and on. */
  cwd: string;
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface CliDeps extends Pick<LeaveDeps, "findClaude" | "uninstall"> {
  fetch?: typeof fetch;
  hostname?: () => string;
  /** For the join's wait: the clock, the pause between polls, and the gap. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  /** Asks for the join's code at a terminal. Set by the entry scripts when stdin is a terminal (`terminalCode`). */
  readCode?: JoinDeps["readCode"];
  /** How this command line is started, for the line that names the second call. Default: `bun src/cli.ts`. */
  command?: string;
}

export const JOIN_USAGE =
  "join <address> [--name <computer>] [--replace] [--no-allow] [--wait <seconds>] | join --code <4 digits> [--no-allow]";
const JOIN_OPTIONS = ["--name", "--replace", "--no-allow", "--wait", "--code"];

const QUESTION_USAGE = "question <id> [--folder <folder>] [--client claude-code|codex]";

const USAGE = `Usage: bun src/cli.ts <command>

Commands:
  ${JOIN_USAGE}
                  Ask the Portico server at the address to let this computer join. Prints a link: a person opens the
                  link, signs in and presses Allow, and the page then shows a 4-digit code. In a terminal the command
                  asks for that code; anywhere else, join --code <4 digits> hands the code in. Then writes the computer
                  file and allows the Portico tools in Claude Code. --wait 0 only asks and prints the link.
  off [folder]    Keep new sessions in a folder (default: the current folder) off Portico.
  on [folder]     Let new sessions in a folder join Portico again.
  leave           Take this computer off Portico: remove the computer there, the computer file and the settings rule, and uninstall the plugin.
  ${QUESTION_USAGE}
                  Read how a question ended that the agent of a folder (default: the current folder) asked its person
                  with request_input. Prints Portico's answer as one line of JSON and exits 0; exits 1 and prints
                  nothing on stdout when there is no such question for that agent or Portico can't be asked. For
                  scripts: exit 0 and "status":"answered" say only that the person answered, and the answer can be a
                  no. Check "answer.choice" (or "answer.option") and "answer.text" before going on.
  status-line [on|off]
                  Turn the status line add-on on or off, or say whether it is on. While on, Claude Code's status line
                  runs the add-on, which keeps the context window's size and percent used and the 5-hour and 7-day usage
                  for the plugin, then runs the status line command set before, so the status line shows as before.
  status          Show the computer, the Portico address and the folders that are off.
  help            Show this message.`;

/** Runs one command and returns the exit code. CommandError and ComputerFileError messages go to `err`. */
export async function runCli(argv: string[], io: CliIo, deps: CliDeps = {}): Promise<number> {
  const [command, ...args] = argv;
  try {
    switch (command) {
      case "join":
        return await join(args, io, deps);
      case "off":
        return await folderSwitch(args, io, deps, false);
      case "on":
        return await folderSwitch(args, io, deps, true);
      case "leave":
        return await leave(args, io, deps);
      case "status":
        return status(args, io);
      case "status-line":
        return statusLine(args, io);
      case "question":
        return await question(args, io, deps);
      case undefined:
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

function usageError(io: CliIo, problem: string, usage: string): number {
  io.err(`${problem} Usage: ${usage}`);
  return 1;
}

/**
 * What a join that still waits says: nothing is wrong, and the code finishes it. `command` is how this command line is
 * started, such as `portico` or `bun src/cli.ts`.
 */
export function stillWaiting(expiresAt: string, allowed: boolean, command: string): string {
  return (
    `${allowed ? "Allow was pressed on Portico's page, which shows the 4-digit code now." : "Waiting for a person to press Allow on Portico's page, which then shows a 4-digit code."} ` +
    `To finish the join, run: ${command} join --code <the 4 digits>. The request runs out at ${expiresAt}.`
  );
}

export interface JoinArgs {
  address: string;
  name?: string;
  replace: boolean;
  noAllow: boolean;
  waitSeconds?: number;
  code?: string;
}

/**
 * The join command's words. The ones that aren't options are joined with spaces into the address: the slash command
 * passes the address as one quoted argument, while a person may type "Join Portico at https://…". Returns the problem
 * as a string when the words don't fit.
 */
export function parseJoinArgs(args: string[]): JoinArgs | string {
  const words: string[] = [];
  const parsed: JoinArgs = { address: "", replace: false, noAllow: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--replace") {
      parsed.replace = true;
    } else if (arg === "--no-allow") {
      parsed.noAllow = true;
    } else if (arg === "--name" || arg === "--wait" || arg === "--code") {
      const value = args[++i];
      if (value === undefined || JOIN_OPTIONS.includes(value)) return `${arg} needs a value.`;
      if (arg === "--name") parsed.name = value;
      else if (arg === "--code") {
        if (!/^[0-9]{4}$/.test(value)) return "--code takes the 4 digits Portico's page shows.";
        parsed.code = value;
      } else if (/^[0-9]{1,4}$/.test(value)) parsed.waitSeconds = Number(value);
      else return "--wait takes a number of seconds.";
    } else if (arg.startsWith("--")) {
      return `Unknown option: ${arg}.`;
    } else {
      words.push(arg);
    }
  }
  parsed.address = words.join(" ").trim();
  if (!parsed.address && parsed.code === undefined)
    return "The Portico server's address is required.";
  return parsed;
}

async function join(args: string[], io: CliIo, deps: CliDeps): Promise<number> {
  const parsed = parseJoinArgs(args);
  if (typeof parsed === "string") return usageError(io, parsed, JOIN_USAGE);
  const { name, replace, noAllow, waitSeconds, code } = parsed;

  let joined: Awaited<ReturnType<typeof joinComputer>>;
  try {
    joined = await joinComputer(
      {
        address: parsed.address || undefined,
        name,
        replace,
        client: "claude-code",
        waitSeconds,
        code,
      },
      {
        configPath: computerConfigPath(io.env),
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
    io.out(stillWaiting(err.expiresAt, err.allowed, deps.command ?? "bun src/cli.ts"));
    return 0;
  }
  if (joined.already) {
    io.out(
      `This computer is already on Portico at ${joined.url} as computer "${joined.computer}". Nothing to allow.`,
    );
  } else if (joined.rekeyed) {
    io.out(
      `Computer "${joined.computer}" on Portico at ${joined.url} has a new signing key. Its name, its agents and its token stay unchanged.`,
    );
  } else {
    io.out(`Joined Portico at ${joined.url} as computer "${joined.computer}".`);
    io.out(`Wrote ${joined.path} (mode 600).`);
  }
  if (joined.key && !joined.already) {
    io.out(
      `This computer's signing key is kept in ${storageWords(joined.key.storage, joined.path)}. Portico takes this computer's token only together with the key, and messages sent from here are signed with it. ` +
        "Sessions already open pick the key up after a restart.",
    );
  }
  io.out(
    "New Claude Code sessions on this computer join Portico automatically. Sessions already open join within a few seconds, or after a restart when the plugin was installed after the session started.",
  );
  io.out("To keep a folder off Portico, run /portico:off in a Claude Code session in that folder.");
  for (const folder of joined.unsynced) {
    io.out(
      `${folder} was off before, but Portico couldn't be told to keep the folder off. Run /portico:off there again.`,
    );
  }
  if (!noAllow) {
    const allowed = allowLine(allowPorticoTools(claudeSettingsPath(io.env)));
    if (allowed) io.out(allowed);
  }
  return 0;
}

async function folderSwitch(
  args: string[],
  io: CliIo,
  deps: CliDeps,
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
      ? `${folder} is on Portico again: new sessions there join, and sessions already open there join after a restart.`
      : `${folder} is off Portico now: new sessions there stay off, and sessions already open there stay until closed.`,
  );
  return 0;
}

async function leave(args: string[], io: CliIo, deps: CliDeps): Promise<number> {
  if (args.length > 0) return usageError(io, `Unexpected argument: ${args[0]}.`, "leave");
  const lines = await leaveComputer({
    configPath: computerConfigPath(io.env),
    settingsPath: claudeSettingsPath(io.env),
    codexHome: codexHome(io.env),
    fetch: deps.fetch,
    now: deps.now,
    findClaude: deps.findClaude ?? (() => findOnPath("claude", io.env.PATH)),
    uninstall: deps.uninstall,
  });
  for (const line of lines) io.out(line);
  // Refused by Portico with nothing removed here: the computer hasn't left, and the command says so by its exit too.
  return lines.at(-1) === LEFT ? 0 : 1;
}

function statusLine(args: string[], io: CliIo): number {
  const [word, ...rest] = args;
  if (rest.length > 0 || (word !== undefined && word !== "on" && word !== "off"))
    return usageError(io, "status-line takes on, off or nothing.", "status-line [on|off]");
  const path = computerConfigPath(io.env);
  const settings = claudeSettingsPath(io.env);
  if (word === undefined) {
    io.out(statusLineState(settings, dirname(path)));
    return 0;
  }
  if (word === "on" && !readComputerFile(path)) {
    io.err(notJoined(path));
    return 1;
  }
  const result = switchStatusLine(settings, dirname(path), word === "on");
  if (!result.ok) io.err(result.text!);
  else io.out(result.text ?? "Portico's status line add-on wasn't on. Nothing changed.");
  return result.ok ? 0 : 1;
}

function status(args: string[], io: CliIo): number {
  if (args.length > 0) return usageError(io, `Unexpected argument: ${args[0]}.`, "status");
  const path = computerConfigPath(io.env);
  const file = readComputerFile(path);
  if (!file) {
    io.err(notJoined(path));
    return 1;
  }
  io.out(`Computer "${file.computer}" on ${file.url}.`);
  io.out(`Computer file: ${path}`);
  if (file.off.length === 0) {
    io.out("Folders off Portico: none.");
  } else {
    io.out("Folders off Portico:");
    for (const folder of file.off) io.out(`  ${folder}`);
  }
  return 0;
}

/**
 * Reads a question's outcome for a script. Stdout carries only Portico's JSON, on one line, and only when the question
 * was read: a script that sees exit 0 has an answer from the Portico in computer.json, and nothing else to parse.
 */
async function question(args: string[], io: CliIo, deps: CliDeps): Promise<number> {
  const words: string[] = [];
  let folder = ".";
  let client = "claude-code";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--folder" || arg === "--client") {
      const value = args[++i];
      if (value === undefined || value.startsWith("--"))
        return usageError(io, `${arg} needs a value.`, QUESTION_USAGE);
      if (arg === "--folder") folder = value;
      else client = value;
    } else if (arg.startsWith("--")) {
      return usageError(io, `Unknown option: ${arg}.`, QUESTION_USAGE);
    } else {
      words.push(arg);
    }
  }
  if (words.length !== 1 || !QUESTION_ID.test(words[0]!))
    return usageError(
      io,
      "Give the question's ID, as request_input and the answer's notice show it.",
      QUESTION_USAGE,
    );
  if (!QUESTION_CLIENTS.includes(client))
    return usageError(io, `--client is one of: ${QUESTION_CLIENTS.join(", ")}.`, QUESTION_USAGE);
  const read = await readQuestion({
    configPath: computerConfigPath(io.env),
    id: words[0]!,
    folder: resolve(io.cwd, folder),
    client,
    fetch: deps.fetch,
    now: deps.now,
  });
  if (!read.body) {
    io.err(
      `Portico at ${read.url} has no such question asked by the ${client} agent of ${read.folder}. Nothing was read: this is not an answer.`,
    );
    return 1;
  }
  io.out(JSON.stringify(read.body));
  return 0;
}
