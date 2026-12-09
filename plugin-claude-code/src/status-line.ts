#!/usr/bin/env bun
// Portico's status line add-on. `/portico:status-line on` copies this file to ~/.portico/status-line.ts and makes it
// Claude Code's status line command. It keeps a few typed fields of the status line's input for the plugin, then runs
// the person's own status line command, kept in status-line.json beside it, so the status line shows as before.
// It is copied alone, so it imports only node:*.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** A model ID as Claude's are written: letters, digits and `. _ : @ -`. Anything else is not kept. */
export const MODEL_ID = /^[a-z0-9][a-z0-9._:@-]{0,79}$/i;
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

type Usage = { used_percentage: number; resets_at: number | null } | null;

/** What is kept of one status line input, in Claude Code's own layout. */
export interface Line {
  session_id: string;
  model: { id: string } | null;
  context_window: { context_window_size: number | null; used_percentage: number | null };
  rate_limits: { five_hour: Usage; seven_day: Usage };
}

const obj = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const num = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const percent = (value: unknown): number | null => {
  const n = num(value);
  return n === null ? null : Math.min(n, 100);
};

/**
 * The typed fields kept from the status line's input: the session, the model ID, the context window's size and percent
 * used, and the 5-hour and 7-day usage. No folder, cost or text. The saved copy has the same layout, so it reads back
 * through this same function.
 */
export function pickLine(input: unknown): Line | null {
  const data = obj(input);
  const session = data?.session_id;
  if (typeof session !== "string" || !SESSION_ID.test(session)) return null;
  const model = obj(data!.model)?.id;
  const window = obj(data!.context_window);
  const limits = obj(data!.rate_limits);
  const usage = (value: unknown): Usage => {
    const used = percent(obj(value)?.used_percentage);
    return used === null ? null : { used_percentage: used, resets_at: num(obj(value)?.resets_at) };
  };
  return {
    session_id: session,
    model: typeof model === "string" && MODEL_ID.test(model) ? { id: model } : null,
    context_window: {
      context_window_size: num(window?.context_window_size),
      used_percentage: percent(window?.used_percentage),
    },
    rate_limits: { five_hour: usage(limits?.five_hour), seven_day: usage(limits?.seven_day) },
  };
}

/** The person's own status line command, as it was before the add-on went on; null when there was none. */
export function wrappedCommand(folder: string): string | null {
  try {
    const command = obj(
      obj(JSON.parse(readFileSync(join(folder, "status-line.json"), "utf8")))?.wrapped,
    )?.command;
    return typeof command === "string" && command.trim() !== "" ? command : null;
  } catch {
    return null;
  }
}

/** Saves the kept fields in `<folder>/state/<session>.line.json`, then runs the person's command on the same input. */
export function runStatusLine(folder: string, input: string): number {
  try {
    const line = pickLine(JSON.parse(input));
    if (line) {
      const dir = join(folder, "state");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const path = join(dir, `${line.session_id}.line.json`);
      const temp = `${path}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify(line), { mode: 0o600 });
      renameSync(temp, path);
    }
  } catch {
    // The person's status line shows even so.
  }
  const command = wrappedCommand(folder);
  if (!command) return 0;
  return (
    spawnSync(command, { shell: true, input, stdio: ["pipe", "inherit", "inherit"] }).status ?? 1
  );
}

if (import.meta.main)
  process.exit(runStatusLine(dirname(import.meta.path), await Bun.stdin.text()));
