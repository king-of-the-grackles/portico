// Runs before the plugin's dependencies are installed (the leave command, and the server's `portico leave`), so it
// imports only node:* and the files beside it.
import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { removeLine, removePorticoAllowRule } from "./claude-settings";
import { type Outcome, setServer, setStopHook } from "./codex-config";
import {
  type ComputerFile,
  ComputerFileError,
  readComputerFile,
  removeComputerFile,
} from "./computer";
import { callPortico, CommandError, KEY_REFUSED, refusal, refusedForKey } from "./computer-api";
import { proofHeaders, removeKey } from "./keystore";
import { clearState } from "./session-state";
import { switchStatusLine } from "./status-line-setup";

/** What uninstalls the plugin, as the person would type it. */
const UNINSTALL_COMMAND = "claude plugin uninstall portico@portico";
const UNINSTALL_ARGS = ["plugin", "uninstall", "portico@portico"];

/** The last line of a leave that went through. */
export const LEFT = "This computer has left Portico.";

export interface LeaveDeps {
  /** The clock a request's proof is dated by, for tests. */
  now?: () => number;
  configPath: string;
  /** Claude Code's user settings, where the join added the allow rule. */
  settingsPath: string;
  fetch?: typeof fetch;
  /** The `claude` executable, or null when it isn't on the PATH. Default: a look through process.env.PATH. */
  findClaude?: () => string | null;
  /** Runs `claude plugin uninstall portico@portico` and returns its exit status (null when it didn't exit). */
  uninstall?: (claude: string) => number | null;
  /** Codex's folder: a Codex join added Portico there, and Codex shouldn't keep starting the bridge. */
  codexHome?: string;
}

/** Takes Portico's MCP server and Stop hook out of Codex's files. Returns the lines to print. */
export function removeFromCodex(home: string): string[] {
  const line = (outcome: Outcome, what: string, manual: string) =>
    outcome.kind === "written"
      ? `${what} in ${outcome.path}.`
      : outcome.kind === "manual"
        ? `${outcome.path} was left unchanged (${outcome.why}). ${manual}`
        : null;
  return [
    line(
      setServer(home, null),
      "Removed Portico's MCP server",
      "Remove the [mcp_servers.portico] table by hand.",
    ),
    line(
      setStopHook(home, false),
      "Removed Portico's Stop hook",
      "Remove the Portico Stop hook by hand.",
    ),
  ].filter((text): text is string => text !== null);
}

/**
 * Undoes a join: tells Portico to remove this computer and its sessions, removes computer.json and the session state,
 * takes the allow rule and the status line add-on out of Claude Code's settings and uninstalls the plugin. Every step
 * runs even when an earlier one couldn't: a Portico that can't be reached gets a note, not a failure. Returns the lines
 * to print.
 */
export async function leaveComputer(deps: LeaveDeps): Promise<string[]> {
  const lines: string[] = [];
  let file: ComputerFile | null = null;
  try {
    file = readComputerFile(deps.configPath);
  } catch (err) {
    if (!(err instanceof ComputerFileError)) throw err;
    lines.push(`${err.message} Portico wasn't told; remove the computer in Settings › Computers.`);
  }
  if (file) {
    const told = await tellPortico(
      file,
      deps.fetch,
      proofHeaders(deps.configPath, file, "DELETE", "/api/computer", { now: deps.now }),
    );
    lines.push(told.text);
    // Still on Portico and refused: nothing is removed here either. With the computer file gone, this computer would
    // look as if it had left while Portico went on taking its token, and the person would have nothing left to leave with.
    if (told.outcome === "refused" && file.key) {
      lines.push(
        `Nothing was removed on this computer: ${deps.configPath} and the plugin are as they were. Once the computer is removed in Settings, or the keychain is unlocked, run leave again.`,
      );
      return lines;
    }
  } else if (lines.length === 0)
    lines.push(`No computer file at ${deps.configPath}, so there was nothing to tell Portico.`);

  // The computer file first, the key it names after: should the file not go, it still names a key that is kept, and
  // leave can be run again.
  if (removeComputerFile(deps.configPath)) lines.push(`Removed ${deps.configPath}.`);
  // The signing key goes with the computer: from the keychain or the file, wherever it was kept.
  if (file?.key) {
    removeKey(deps.configPath, file.key);
    lines.push("Removed this computer's signing key.");
  }
  const rule = removeLine(removePorticoAllowRule(deps.settingsPath));
  if (rule) lines.push(rule);
  // The status line add-on, when on, gives Claude Code's status line back; the hooks' state files go.
  const statusLine = switchStatusLine(deps.settingsPath, dirname(deps.configPath), false).text;
  if (statusLine) lines.push(statusLine);
  clearState(join(dirname(deps.configPath), "state"));
  if (deps.codexHome) lines.push(...removeFromCodex(deps.codexHome));

  const claude = (deps.findClaude ?? (() => findOnPath("claude", process.env.PATH)))();
  if (!claude) {
    lines.push(`To remove the plugin too, run: ${UNINSTALL_COMMAND}`);
  } else {
    const status = (deps.uninstall ?? runUninstall)(claude);
    lines.push(
      status === 0
        ? "Uninstalled the Portico plugin (portico@portico)."
        : `The plugin uninstall didn't finish (claude exited with ${status ?? "a signal"}). To remove the plugin, run: ${UNINSTALL_COMMAND}`,
    );
  }
  lines.push(LEFT);
  return lines;
}

/** How telling Portico went: the computer was removed, was gone already, is still there (refused), or Portico didn't answer. */
export type Told = { outcome: "removed" | "gone" | "refused" | "unreachable"; text: string };

export async function tellPortico(
  file: ComputerFile,
  doFetch?: typeof fetch,
  headers?: Record<string, string>,
): Promise<Told> {
  const where = `Remove computer "${file.computer}" in Settings › Computers.`;
  try {
    const answer = await callPortico(file.url, "DELETE", "/api/computer", {
      token: file.token,
      fetch: doFetch,
      headers,
    });
    if (answer.ok)
      return {
        outcome: "removed",
        text: `Portico removed computer "${file.computer}" along with every session there.`,
      };
    // Refused for the key: the computer is still on Portico, with every session there still allowed in.
    if (refusedForKey(answer))
      return {
        outcome: "refused",
        text: `${KEY_REFUSED} Computer "${file.computer}" is still on Portico. ${where}`,
      };
    if (answer.status === 401)
      return {
        outcome: "gone",
        text: `Computer "${file.computer}" was already gone from Portico.`,
      };
    return {
      outcome: "refused",
      text: `Portico refused to remove computer "${file.computer}": ${refusal(file.url, answer)} ${where}`,
    };
  } catch (err) {
    if (!(err instanceof CommandError)) throw err;
    return {
      outcome: "unreachable",
      text: `Portico at ${file.url} could not be reached, so computer "${file.computer}" stays listed there. ${where}`,
    };
  }
}

/** An executable file named `name` in one of the PATH's folders, or null. */
export function findOnPath(name: string, path: string | undefined): string | null {
  for (const dir of (path ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here
    }
  }
  return null;
}

function runUninstall(claude: string): number | null {
  const result = spawnSync(claude, UNINSTALL_ARGS, { stdio: "ignore", timeout: 120_000 });
  return result.error ? null : result.status;
}
