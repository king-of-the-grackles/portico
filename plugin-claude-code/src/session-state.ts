// Runs in the plugin's hooks, before its dependencies are installed, so it imports only node:* and the files beside it.
import { mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { computerConfigPath, writeFileAtomically } from "./computer";
import { type Line, pickLine } from "./status-line";
import type { TranscriptState } from "./transcript";

/**
 * `~/.portico/state`, beside computer.json: per session, `<session>.json` from the plugin's hooks and
 * `<session>.line.json` from the status line add-on. Only times, an error type, numbers and a model ID are kept.
 */
export function stateDir(env: Record<string, string | undefined>): string {
  return join(dirname(computerConfigPath(env)), "state");
}

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** StopFailure's error types, as Claude Code documents them. Any other value is kept as `unknown`. */
const FAILURES = new Set([
  "rate_limit", "authentication_failed", "oauth_org_not_allowed", "account_on_hold", "billing_error", "invalid_request",
  "model_not_found", "server_error", "max_output_tokens", "cloud_credential_error", "unknown",
]);
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** What the hooks keep for one session: the latest time (epoch ms) of each event, and the last failure's type. */
export interface HookState {
  /** A turn started: UserPromptSubmit, which also fires for a message another session put in the inbox. */
  prompt?: number;
  /** A turn finished: Stop. */
  stop?: number;
  /** A turn ended on an API error instead: StopFailure. */
  failure?: { at: number; error: string };
  /** Claude Code asked its person for permission: Notification of type permission_prompt. */
  permission?: number;
}

export type HookEvent =
  | { session: string; kind: "prompt" | "stop" | "permission" | "end" }
  | { session: string; kind: "failure"; error: string };

/** The event a hook's input describes. Only four typed fields are read: never the prompt, a message or tool input. */
export function hookEvent(input: unknown): HookEvent | null {
  if (input === null || typeof input !== "object") return null;
  const { hook_event_name: name, session_id: session, error, notification_type: type } = input as Record<string, unknown>;
  if (typeof session !== "string" || !SESSION_ID.test(session)) return null;
  if (name === "UserPromptSubmit") return { session, kind: "prompt" };
  if (name === "Stop") return { session, kind: "stop" };
  if (name === "StopFailure") return { session, kind: "failure", error: typeof error === "string" && FAILURES.has(error) ? error : "unknown" };
  if (name === "Notification") return type === "permission_prompt" ? { session, kind: "permission" } : null;
  if (name === "SessionEnd") return { session, kind: "end" };
  return null;
}

/**
 * A file this module, the status line add-on or the hand-over (handover.ts) writes, or one of their temp files. Nothing
 * else in the folder is touched.
 */
const STATE_FILE = /^\.?[A-Za-z0-9_-]{1,128}(\.line|\.handover)?\.json(\.[0-9]+)*(\.tmp)?$/;

/** Removes the state files `which` picks (all by default), then the folder when nothing else is left in it. */
export function clearState(dir: string, which: (name: string, path: string) => boolean = () => true): void {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(dir, name);
    try {
      if (STATE_FILE.test(name) && which(name, path)) rmSync(path, { force: true });
    } catch {
      // gone already
    }
  }
  try {
    rmdirSync(dir);
  } catch {
    // not empty
  }
}

/**
 * Records one event in the session's file. At a session's end its files go, except the messages waiting for a hand-over,
 * which a resumed session still hands over; any file untouched for a week goes too, left by a session that never ended
 * cleanly or never came back.
 */
export function recordHookEvent(dir: string, event: HookEvent, now: number): void {
  if (event.kind === "end") {
    clearState(dir, (name, path) => (name.startsWith(`${event.session}.`) && !name.endsWith(".handover.json")) || now - statSync(path).mtimeMs > WEEK_MS);
    return;
  }
  const state = readHookState(dir, event.session) ?? {};
  if (event.kind === "failure") state.failure = { at: now, error: event.error };
  else state[event.kind] = now;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileAtomically(join(dir, `${event.session}.json`), `${JSON.stringify(state)}\n`, 0o600);
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    return data !== null && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

const time = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined);

/** The session's hook state, typed values only; null when there's no file or it isn't one. */
export function readHookState(dir: string, session: string): HookState | null {
  if (!SESSION_ID.test(session)) return null;
  const data = readJson(join(dir, `${session}.json`));
  if (!data) return null;
  const state: HookState = {};
  for (const key of ["prompt", "stop", "permission"] as const) {
    const at = time(data[key]);
    if (at !== undefined) state[key] = at;
  }
  const failure = data.failure as Record<string, unknown> | undefined;
  const failedAt = time(failure?.at);
  if (failedAt !== undefined && typeof failure?.error === "string" && FAILURES.has(failure.error)) state.failure = { at: failedAt, error: failure.error };
  return state;
}

/** When the status line add-on last saved the session's line (epoch ms); null when it hasn't. */
export function lineSavedAt(dir: string, session: string): number | null {
  if (!SESSION_ID.test(session)) return null;
  try {
    return statSync(join(dir, `${session}.line.json`)).mtimeMs;
  } catch {
    return null;
  }
}

/** What the status line add-on last saved for the session; null when it's off or hasn't run there. */
export function readLine(dir: string, session: string): Line | null {
  if (!SESSION_ID.test(session)) return null;
  const line = pickLine(readJson(join(dir, `${session}.line.json`)));
  return line?.session_id === session ? line : null;
}

/** The plugin's side of the agent's status: Not responding and Not running are Portico's to say. */
export type AgentState = "working" | "available" | "blocked" | "paused";

export interface SessionFacts {
  state: AgentState;
  /** When the usage limit resets (epoch ms): only while paused, and only when the transcript says. */
  until: number | null;
  model: string | null;
  /** Tokens in context at the latest reply. */
  contextTokens: number | null;
  /** The context window's size and the percent of it used: only from the status line add-on. */
  contextWindow: number | null;
  contextPercent: number | null;
  /** The 5-hour and 7-day usage, percent and reset time (epoch ms): only from the status line add-on. */
  fiveHour: { percent: number; resetsAt: number | null } | null;
  sevenDay: { percent: number; resetsAt: number | null } | null;
  /** When the latest turn finished (Stop), and when the context was last compacted. */
  lastTurnAt: number | null;
  compactedAt: number | null;
}

export interface FactsInput {
  /** The status in Claude Code's session registry, or null when it isn't found. */
  registry: string | null;
  hooks: HookState | null;
  line: Line | null;
  transcript: TranscriptState | null;
  now: number;
}

/**
 * Blocked while a permission prompt (or anything the registry calls waiting) is unanswered: the prompt came after the
 * turn started and the transcript has moved on since. Working while the registry says busy. Paused when the latest turn
 * ended on the usage limit and the reset time, when known, is still ahead. Available otherwise.
 */
export function sessionFacts({ registry, hooks, line, transcript: t, now }: FactsInput): SessionFacts {
  const h = hooks ?? {};
  const started = h.prompt ?? 0;
  const ended = Math.max(h.stop ?? 0, h.failure?.at ?? 0);
  let state: AgentState = "available";
  let until: number | null = null;
  const permission = h.permission ?? 0;
  if (registry === "waiting" || (permission > Math.max(started, ended) && (t?.activityAt ?? 0) < permission)) {
    state = "blocked";
  } else if (registry === "busy" || registry === "shell" || (registry === null && started > ended)) {
    state = "working";
  } else if (h.failure?.error === "rate_limit" && h.failure.at >= Math.max(started, h.stop ?? 0)) {
    const resetsAt = t?.limit && t.limit.at >= started ? t.limit.resetsAt : null;
    if (resetsAt === null || now < resetsAt) {
      state = "paused";
      until = resetsAt;
    }
  }
  const usage = (u: Line["rate_limits"]["five_hour"] | undefined) =>
    u ? { percent: u.used_percentage, resetsAt: u.resets_at === null ? null : u.resets_at * 1000 } : null;
  return {
    state,
    until,
    model: t?.model ?? line?.model?.id ?? null,
    contextTokens: t?.tokens ?? null,
    contextWindow: line?.context_window.context_window_size ?? null,
    contextPercent: line?.context_window.used_percentage ?? null,
    fiveHour: usage(line?.rate_limits.five_hour),
    sevenDay: usage(line?.rate_limits.seven_day),
    lastTurnAt: h.stop ?? null,
    compactedAt: t?.compactedAt ?? null,
  };
}
