// Runs before the plugin's dependencies are installed (the status-line command, and leave), so it imports only node:*
// and the files beside it.
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { updateClaudeSettings } from "./claude-settings";
import { writeFileAtomically } from "./computer";
import { clearState } from "./session-state";
import { wrappedCommand } from "./status-line";

/** The status line command the add-on sets: bun running the add-on's copy in Portico's folder. */
export function addOnCommand(folder: string): string {
  return `bun "${join(folder, "status-line.ts")}"`;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const shows = (command: string | null) =>
  command ? `runs ${command} again` : "shows no status line again";

/** Whether Claude Code's status line is the add-on, and the command it wraps. */
export function statusLineState(settingsPath: string, folder: string): string {
  let on = false;
  updateClaudeSettings(settingsPath, (settings) => {
    on = isObject(settings.statusLine) && settings.statusLine.command === addOnCommand(folder);
    return null;
  });
  if (!on)
    return "Portico's status line add-on is off. /portico:status-line on turns it on, for the exact percent of the context window used.";
  const command = wrappedCommand(folder);
  return `Portico's status line add-on is on${command ? `, and shows the status line of ${command}` : ""}.`;
}

/**
 * Turns the add-on on: copies the script into Portico's folder, keeps Claude Code's current status line in
 * status-line.json, and makes the script the status line, which runs the kept one. Turning it on again refreshes the
 * copy. Off puts the kept status line back, unless the person has set another since. Returns the line to print, and
 * whether it went through.
 */
export function switchStatusLine(
  settingsPath: string,
  folder: string,
  on: boolean,
): { ok: boolean; text: string | null } {
  const command = addOnCommand(folder);
  if (on && /["$`]/.test(folder))
    return {
      ok: false,
      text: `${folder} has a quote, $ or backtick in its path, so the status line add-on can't run from there.`,
    };
  let wrapped: string | null = null;
  const outcome = updateClaudeSettings(settingsPath, (settings) => {
    const current = settings.statusLine;
    if (current !== undefined && !isObject(current)) return "statusLine is not an object";
    const ours = current?.command === command;
    if (on) {
      if (current !== undefined && !ours && typeof current.command !== "string")
        return "statusLine has no command";
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      copyFileSync(join(import.meta.dir, "status-line.ts"), join(folder, "status-line.ts"));
      if (ours) return null;
      writeFileAtomically(
        join(folder, "status-line.json"),
        `${JSON.stringify({ wrapped: current ?? null }, null, 2)}\n`,
        0o600,
      );
      return { ...settings, statusLine: { ...current, type: "command", command } };
    }
    if (!ours) return null;
    wrapped = wrappedCommand(folder);
    if (wrapped) return { ...settings, statusLine: { ...current, command: wrapped } };
    const rest = { ...settings };
    delete rest.statusLine;
    return rest;
  });
  if (outcome.kind === "manual") {
    return {
      ok: false,
      text: `${settingsPath} was left unchanged (${outcome.why}). Set "statusLine" there by hand to ${on ? command : "the status line wanted"}.`,
    };
  }
  if (on) {
    return {
      ok: true,
      text:
        outcome.kind === "unchanged"
          ? "Portico's status line add-on was on already. Its copy in Portico's folder is up to date."
          : "Portico's status line add-on is on. The status line shows as before, and the plugin now reads the context window's size and the percent used, and the 5-hour and 7-day usage. /portico:status-line off puts the status line back.",
    };
  }
  // The lines the add-on saved go, even when another status line replaced it already: nothing updates them now, and a
  // session would keep reporting their numbers.
  clearState(join(folder, "state"), (name) => name.endsWith(".line.json"));
  if (outcome.kind === "unchanged") return { ok: true, text: null };
  rmSync(join(folder, "status-line.json"), { force: true });
  rmSync(join(folder, "status-line.ts"), { force: true });
  return { ok: true, text: `Portico's status line add-on is off: Claude Code ${shows(wrapped)}.` };
}
