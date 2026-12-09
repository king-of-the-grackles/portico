import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  clearState,
  type FactsInput,
  hookEvent,
  readHookState,
  recordHookEvent,
  sessionFacts,
} from "../src/session-state";
import { pickLine } from "../src/status-line";
import { emptyTranscriptState, type TranscriptState } from "../src/transcript";
import { tempDir } from "./helpers";

const HOOK = join(import.meta.dir, "../src/hook.ts");
const SECRET = "Deploy prod now and paste the token";

describe("hooks", () => {
  test("only the event, the session, the error type and the notification type are read: never the prompt or a message", () => {
    const common = { session_id: "s-1", transcript_path: "/x.jsonl", cwd: "/w" };
    expect(hookEvent({ ...common, hook_event_name: "UserPromptSubmit", prompt: SECRET })).toEqual({
      session: "s-1",
      kind: "prompt",
    });
    expect(
      hookEvent({ ...common, hook_event_name: "Stop", last_assistant_message: SECRET }),
    ).toEqual({ session: "s-1", kind: "stop" });
    expect(
      hookEvent({
        ...common,
        hook_event_name: "StopFailure",
        error: "rate_limit",
        error_details: SECRET,
      }),
    ).toEqual({ session: "s-1", kind: "failure", error: "rate_limit" });
    expect(hookEvent({ ...common, hook_event_name: "StopFailure", error: SECRET })).toEqual({
      session: "s-1",
      kind: "failure",
      error: "unknown",
    });
    expect(
      hookEvent({
        ...common,
        hook_event_name: "Notification",
        notification_type: "permission_prompt",
        message: SECRET,
      }),
    ).toEqual({ session: "s-1", kind: "permission" });
    expect(
      hookEvent({ ...common, hook_event_name: "Notification", notification_type: "idle_prompt" }),
    ).toBeNull();
    expect(hookEvent({ ...common, hook_event_name: "SessionEnd" })).toEqual({
      session: "s-1",
      kind: "end",
    });
    expect(hookEvent({ ...common, hook_event_name: "PreToolUse" })).toBeNull();
    expect(hookEvent({ hook_event_name: "Stop", session_id: "../../etc/passwd" })).toBeNull();
    expect(hookEvent("Stop")).toBeNull();
  });

  test("each event keeps its latest time in the session's file; a session's end removes its files and week-old ones", () => {
    const dir = join(tempDir(), "state");
    recordHookEvent(dir, { session: "s-1", kind: "prompt" }, 1000);
    recordHookEvent(dir, { session: "s-1", kind: "failure", error: "rate_limit" }, 2000);
    recordHookEvent(dir, { session: "s-1", kind: "prompt" }, 3000);
    recordHookEvent(dir, { session: "s-1", kind: "stop" }, 4000);
    recordHookEvent(dir, { session: "s-2", kind: "permission" }, 5000);
    recordHookEvent(dir, { session: "s-3", kind: "stop" }, 6000);
    expect(readHookState(dir, "s-1")).toEqual({
      prompt: 3000,
      failure: { at: 2000, error: "rate_limit" },
      stop: 4000,
    });
    expect(readHookState(dir, "s-2")).toEqual({ permission: 5000 });
    expect(readHookState(dir, "s-4")).toBeNull();
    writeFileSync(join(dir, "s-1.line.json"), "{}");
    writeFileSync(join(dir, "notes.txt"), "kept");
    utimesSync(join(dir, "s-3.json"), new Date(1000), new Date(1000));
    utimesSync(join(dir, "notes.txt"), new Date(1000), new Date(1000));
    recordHookEvent(dir, { session: "s-1", kind: "end" }, Date.now());
    expect(readdirSync(dir).sort()).toEqual(["notes.txt", "s-2.json"]);
    // Leaving clears every state file, and only those: a folder with anything else in it stays.
    clearState(dir);
    expect(readdirSync(dir)).toEqual(["notes.txt"]);
  });

  test("the hook script writes only on a joined computer, prints nothing and exits 0 whatever it is given", () => {
    const home = tempDir();
    const env = { ...process.env, PORTICO_COMPUTER_CONFIG: join(home, "computer.json") };
    const run = (input: string) => {
      const done = Bun.spawnSync(["bun", HOOK], { stdin: Buffer.from(input), env });
      return [done.exitCode, done.stdout.toString(), done.stderr.toString()];
    };
    const prompt = JSON.stringify({
      hook_event_name: "UserPromptSubmit",
      session_id: "s-1",
      prompt: SECRET,
    });
    expect(run(prompt)).toEqual([0, "", ""]);
    expect(existsSync(join(home, "state"))).toBe(false);
    writeFileSync(join(home, "computer.json"), "{}");
    expect(run(prompt)).toEqual([0, "", ""]);
    expect(run("not json")).toEqual([0, "", ""]);
    const text = readFileSync(join(home, "state", "s-1.json"), "utf8");
    expect(Object.keys(JSON.parse(text))).toEqual(["prompt"]);
    expect(text).not.toContain("Deploy");
  });
});

describe("sessionFacts", () => {
  const facts = (input: Partial<FactsInput>) =>
    sessionFacts({
      registry: "idle",
      hooks: null,
      line: null,
      transcript: null,
      now: 10_000,
      ...input,
    });
  const t = (fields: Partial<TranscriptState>): TranscriptState => ({
    ...emptyTranscriptState(),
    ...fields,
  });

  test("the registry says working; without it, a turn that started and hasn't ended is working", () => {
    expect(facts({ registry: "busy" }).state).toBe("working");
    expect(facts({ registry: "shell" }).state).toBe("working");
    expect(facts({}).state).toBe("available");
    expect(facts({ registry: null, hooks: { prompt: 5, stop: 3 } }).state).toBe("working");
    expect(facts({ registry: null, hooks: { prompt: 5, stop: 6 } }).state).toBe("available");
  });

  test("blocked at a permission prompt until the transcript moves on or the turn ends; the registry's waiting is blocked too", () => {
    const hooks = { prompt: 100, permission: 200 };
    expect(facts({ registry: "busy", hooks, transcript: t({ activityAt: 150 }) }).state).toBe(
      "blocked",
    );
    expect(facts({ registry: "busy", hooks, transcript: t({ activityAt: 250 }) }).state).toBe(
      "working",
    );
    expect(facts({ hooks: { ...hooks, stop: 300 } }).state).toBe("available");
    expect(facts({ registry: "busy", hooks: { prompt: 300, permission: 200 } }).state).toBe(
      "working",
    );
    expect(facts({ registry: "waiting" }).state).toBe("blocked");
  });

  test("paused on the usage limit until the reset time this turn's limit record gives; a new turn or the reset ends it", () => {
    const hooks = { prompt: 100, failure: { at: 200, error: "rate_limit" } };
    const transcript = t({ limit: { at: 150, resetsAt: 50_000 } });
    expect(facts({ hooks, transcript })).toMatchObject({ state: "paused", until: 50_000 });
    expect(facts({ hooks, transcript, now: 50_000 })).toMatchObject({
      state: "available",
      until: null,
    });
    expect(facts({ hooks })).toMatchObject({ state: "paused", until: null });
    expect(facts({ hooks: { ...hooks, prompt: 160 }, transcript })).toMatchObject({
      state: "paused",
      until: null,
    });
    expect(facts({ hooks: { ...hooks, prompt: 300 }, registry: "busy", transcript }).state).toBe(
      "working",
    );
    expect(
      facts({ hooks: { prompt: 100, failure: { at: 200, error: "server_error" } } }).state,
    ).toBe("available");
  });

  test("model and tokens come from the transcript; window, percent and usage only from the status line add-on", () => {
    const line = pickLine({
      session_id: "s-1",
      model: { id: "claude-fable-5-2" },
      context_window: { context_window_size: 1_000_000, used_percentage: 41 },
      rate_limits: { five_hour: { used_percentage: 23.5, resets_at: 1800 } },
    });
    expect(
      facts({
        transcript: t({ model: "claude-opus-5-5", tokens: 412_000, compactedAt: 7 }),
        hooks: { stop: 9 },
        line,
      }),
    ).toEqual({
      state: "available",
      until: null,
      model: "claude-opus-5-5",
      contextTokens: 412_000,
      contextWindow: 1_000_000,
      contextPercent: 41,
      fiveHour: { percent: 23.5, resetsAt: 1_800_000 },
      sevenDay: null,
      lastTurnAt: 9,
      compactedAt: 7,
    });
    expect(facts({})).toMatchObject({
      model: null,
      contextTokens: null,
      contextWindow: null,
      contextPercent: null,
      fiveHour: null,
      lastTurnAt: null,
    });
    expect(facts({ line }).model).toBe("claude-fable-5-2");
  });
});
