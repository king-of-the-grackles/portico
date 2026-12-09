import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { folderId } from "../src/computer";
import { ApiError, type StatusReport } from "../src/portico-client";
import type { OwnSession } from "../src/registry";
import { recordHookEvent, sessionFacts } from "../src/session-state";
import {
  composeDoing,
  factsReport,
  gitInfo,
  mapStatus,
  SessionWatcher,
  type SessionWatcherDeps,
} from "../src/status";
import { captureLog, tempDir, waitFor } from "./helpers";

describe("status values", () => {
  test("mapStatus: busy and shell are busy; idle and waiting stay; anything else is idle", () => {
    expect(mapStatus("busy")).toBe("busy");
    expect(mapStatus("shell")).toBe("busy");
    expect(mapStatus("idle")).toBe("idle");
    expect(mapStatus("waiting")).toBe("waiting");
    expect(mapStatus("unknown")).toBe("idle");
    expect(mapStatus("")).toBe("idle");
    expect(mapStatus(null)).toBe("idle");
    expect(mapStatus(undefined)).toBe("idle");
  });

  test("composeDoing joins with ' · ' and clips to 120 code points", () => {
    expect(composeDoing("Fix login", "Adding tests")).toBe("Fix login · Adding tests");
    expect(composeDoing(null, "Adding tests")).toBe("Adding tests");
    expect(composeDoing("Fix login", null)).toBe("Fix login");
    expect(composeDoing(null, null)).toBeNull();
    expect(composeDoing("  ", "")).toBeNull();
    expect(Array.from(composeDoing("é".repeat(200), null)!)).toHaveLength(120);
  });

  test("folderId is an HMAC keyed with the token: same folder, same ID; another token, another ID", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "app"));
    symlinkSync(join(dir, "app"), join(dir, "link"));
    const id = folderId("pc_one", join(dir, "app"));
    expect(id).toMatch(/^[a-f0-9]{64}$/);
    expect(folderId("pc_one", join(dir, "app"))).toBe(id);
    expect(folderId("pc_one", join(dir, "link"))).toBe(id); // the real path is what's hashed
    expect(folderId("pc_two", join(dir, "app"))).not.toBe(id);
    expect(folderId("pc_one", dir)).not.toBe(id);
    expect(id).not.toContain(Buffer.from(join(dir, "app")).toString("hex"));
  });

  test("gitInfo: inside a repo, the top-level folder's basename and the branch; outside, the folder's basename and no branch", async () => {
    const calls: string[][] = [];
    const inside = async (args: string[]) => {
      calls.push(args);
      return args.includes("--show-toplevel") ? "/w/dialog\nmain\n" : null;
    };
    expect(await gitInfo("/w/dialog/src", inside)).toEqual({ repo: "dialog", branch: "main" });
    expect(calls[0]).toEqual([
      "-C",
      "/w/dialog/src",
      "rev-parse",
      "--show-toplevel",
      "--abbrev-ref",
      "HEAD",
    ]);
    expect(await gitInfo("/w/scratch", async () => null)).toEqual({
      repo: "scratch",
      branch: null,
    });
    // A detached HEAD has no branch.
    expect(await gitInfo("/w/dialog", async () => "/w/dialog\nHEAD\n")).toEqual({
      repo: "dialog",
      branch: null,
    });
    // The real git, outside any repo.
    const dir = tempDir();
    expect(await gitInfo(dir)).toEqual({ repo: basename(dir), branch: null });
  });
});

function fakeSession(status = "idle"): OwnSession {
  return {
    pid: 4242,
    sessionId: "s-1",
    cwd: "/w/dialog",
    status,
    name: null,
    messagingSocketPath: null,
  };
}

function watcherDeps(overrides: Partial<SessionWatcherDeps> = {}) {
  const reports: StatusReport[] = [];
  const logs = captureLog();
  const deps: SessionWatcherDeps = {
    locate: () => fakeSession(),
    cwd: "/w/dialog",
    transcriptOf: () => null,
    git: async () => ({ repo: "dialog", branch: "main" }),
    report: async (r) => {
      reports.push(r);
    },
    log: logs.log,
    ...overrides,
  };
  return { deps, reports, logs };
}

describe("SessionWatcher", () => {
  test("the watcher reports on start, on a change, and on the heartbeat, but not when nothing changed", async () => {
    const session = fakeSession("idle");
    const { deps, reports } = watcherDeps({ locate: () => session, pollMs: 10, heartbeatMs: 300 });
    const watcher = new SessionWatcher(deps);
    watcher.start();
    try {
      await waitFor(() => reports.length === 1);
      expect(reports[0]).toMatchObject({
        status: "idle",
        doing: null,
        repo: "dialog",
        branch: "main",
        state: "available",
      });
      await Bun.sleep(100);
      expect(reports).toHaveLength(1); // ten polls, nothing changed

      session.status = "busy";
      await waitFor(() => reports.length === 2);
      expect(reports[1]).toMatchObject({
        status: "busy",
        doing: null,
        repo: "dialog",
        branch: "main",
        state: "working",
      });
      const changedAt = Date.now();

      await waitFor(() => reports.length === 3, 2000);
      expect(Date.now() - changedAt).toBeGreaterThanOrEqual(250);
      expect(reports[2]).toEqual(reports[1]!);
      expect(watcher.current()).toEqual(reports[1]!);
    } finally {
      watcher.stop();
    }
    const count = reports.length;
    await Bun.sleep(50);
    expect(reports).toHaveLength(count); // stopped
  });

  test("resend reports the current values at once", async () => {
    const { deps, reports } = watcherDeps({ pollMs: 10_000, heartbeatMs: 60_000 });
    const watcher = new SessionWatcher(deps);
    watcher.start();
    try {
      await waitFor(() => reports.length === 1);
      watcher.resend();
      await waitFor(() => reports.length === 2, 200);
      expect(reports[1]).toEqual(reports[0]!);
    } finally {
      watcher.stop();
    }
  });

  test("the report carries the typed fields from the registry and the state files: ISO times and versions, never text", async () => {
    const dir = tempDir();
    recordHookEvent(dir, { session: "s-1", kind: "stop" }, Date.parse("2026-12-03T09:07:00Z"));
    recordHookEvent(dir, { session: "s-1", kind: "permission" }, Date.now());
    const { deps, reports } = watcherDeps({
      locate: () => ({ ...fakeSession("busy"), version: "2.1.334" }),
      stateDir: dir,
      pollMs: 10,
      pluginVersion: "0.17.0",
    });
    const watcher = new SessionWatcher(deps);
    watcher.start();
    try {
      await waitFor(() => reports.length === 1);
      expect(watcher.facts().state).toBe("blocked");
      expect(reports[0]).toEqual({
        status: "busy",
        doing: null,
        repo: "dialog",
        branch: "main",
        state: "blocked",
        until: null,
        model: null,
        context_tokens: null,
        context_window: null,
        context_percent: null,
        last_turn_at: "2026-12-03T09:07:00.000Z",
        plugin_version: "0.17.0",
        claude_code_version: "2.1.334",
      });
    } finally {
      watcher.stop();
    }
  });

  test("a value outside Portico's bounds goes as null, so one odd value never costs the whole report", () => {
    const base = sessionFacts({
      registry: null,
      hooks: null,
      line: null,
      transcript: null,
      now: 0,
    });
    const odd = {
      ...base,
      state: "paused" as const,
      until: Date.parse("2026-12-03T14:00:00Z"),
      model: "claude fable",
      contextTokens: 20_000_000,
      contextWindow: 999,
      contextPercent: 101,
      lastTurnAt: Number.NaN,
    };
    expect(factsReport(odd, { plugin: "0.17", claudeCode: "2.1.334" })).toEqual({
      state: "paused",
      until: "2026-12-03T14:00:00.000Z",
      model: null,
      context_tokens: null,
      context_window: null,
      context_percent: null,
      last_turn_at: null,
      plugin_version: null,
      claude_code_version: "2.1.334",
    });
    const fine = {
      ...base,
      until: 1,
      model: "claude-fable-5-2[1m]",
      contextTokens: 412_000,
      contextWindow: 1_000_000,
      contextPercent: 41.2,
    };
    // A reset time goes only with paused.
    expect(factsReport(fine, { plugin: "0.17.0", claudeCode: null })).toMatchObject({
      state: "available",
      until: null,
      model: "claude-fable-5-2[1m]",
      context_tokens: 412_000,
      context_window: 1_000_000,
      context_percent: 41.2,
    });
  });

  test("the status line add-on's saved line is read only while the add-on is on", async () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "s-1.line.json"),
      JSON.stringify({
        session_id: "s-1",
        context_window: { context_window_size: 200_000, used_percentage: 41 },
      }),
    );
    let on = true;
    const { deps, reports } = watcherDeps({ stateDir: dir, pollMs: 10, lineOn: () => on });
    const watcher = new SessionWatcher(deps);
    watcher.start();
    try {
      await waitFor(() => reports.length === 1);
      expect(reports[0]).toMatchObject({ context_window: 200_000, context_percent: 41 });
      on = false;
      await waitFor(() => reports.length === 2);
      expect(reports[1]).toMatchObject({ context_window: null, context_percent: null });
    } finally {
      watcher.stop();
    }
  });

  test("a saved line older than the transcript's latest entry by over a minute is not read: another status line runs now", async () => {
    const dir = tempDir();
    const line = join(dir, "s-1.line.json");
    writeFileSync(
      line,
      JSON.stringify({
        session_id: "s-1",
        context_window: { context_window_size: 200_000, used_percentage: 41 },
      }),
    );
    const transcript = join(dir, "s-1.jsonl");
    writeFileSync(
      transcript,
      `${JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { content: "x" } })}\n`,
    );
    utimesSync(line, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
    const { deps, reports } = watcherDeps({
      stateDir: dir,
      pollMs: 10,
      transcriptOf: () => transcript,
    });
    const watcher = new SessionWatcher(deps);
    watcher.start();
    try {
      await waitFor(() => reports.length === 1);
      expect(reports[0]).toMatchObject({ context_window: null, context_percent: null });
      // Saved again just now: read.
      utimesSync(line, new Date(), new Date());
      await waitFor(() => reports.length === 2);
      expect(reports[1]).toMatchObject({ context_window: 200_000, context_percent: 41 });
    } finally {
      watcher.stop();
    }
  });

  test("doing comes from the session's transcript: its title and current to-do", async () => {
    const dir = tempDir();
    const transcript = join(dir, "s-1.jsonl");
    const entry = (o: unknown) => `${JSON.stringify(o)}\n`;
    writeFileSync(
      transcript,
      entry({ type: "ai-title", aiTitle: "Fix login" }) +
        entry({
          type: "assistant",
          message: {
            content: [
              {
                type: "tool_use",
                name: "TodoWrite",
                input: {
                  todos: [
                    { content: "Add tests", activeForm: "Adding tests", status: "in_progress" },
                  ],
                },
              },
            ],
          },
        }),
    );
    const lookups: string[] = [];
    const { deps, reports } = watcherDeps({
      locate: () => fakeSession("busy"),
      transcriptOf: (id) => {
        lookups.push(id);
        return transcript;
      },
      pollMs: 10,
    });
    const watcher = new SessionWatcher(deps);
    watcher.start();
    try {
      await waitFor(() => reports.length === 1);
      expect(reports[0]).toMatchObject({
        status: "busy",
        doing: "Fix login · Adding tests",
        repo: "dialog",
        branch: "main",
      });
      await Bun.sleep(50);
      expect(lookups).toEqual(["s-1"]); // a found path is cached
    } finally {
      watcher.stop();
    }
  });

  test("a missing transcript is looked for again at most every 30 seconds", async () => {
    const lookups: string[] = [];
    const { deps, reports } = watcherDeps({
      transcriptOf: (id) => {
        lookups.push(id);
        return null;
      },
      pollMs: 10,
    });
    const watcher = new SessionWatcher(deps);
    watcher.start();
    try {
      await waitFor(() => reports.length === 1);
      await Bun.sleep(60);
      expect(lookups).toEqual(["s-1"]);
    } finally {
      watcher.stop();
    }
  });

  test("a failed read is logged once per run of failures, by error name only", async () => {
    let failing = true;
    const { deps, reports, logs } = watcherDeps({
      locate: () => {
        if (failing) throw new TypeError("boom /w/dialog");
        return fakeSession("busy");
      },
      pollMs: 10,
    });
    const readFailures = () => logs.lines.filter((l) => l.msg === "status_read_failed");
    const watcher = new SessionWatcher(deps);
    watcher.start();
    try {
      await waitFor(() => readFailures().length === 1);
      await Bun.sleep(60);
      expect(readFailures()).toEqual([
        { level: "warn", msg: "status_read_failed", fields: { error: "TypeError" } },
      ]);
      failing = false;
      await waitFor(() => reports.some((r) => r.status === "busy"));
      // A new run of failures after a good read is logged again, once.
      failing = true;
      await waitFor(() => readFailures().length === 2);
      await Bun.sleep(60);
      expect(readFailures()).toHaveLength(2);
    } finally {
      watcher.stop();
    }
    expect(JSON.stringify(logs.lines)).not.toContain("/w/dialog");
  });

  test("a failed report is logged by error name only and retried on the next poll, and nothing private is logged", async () => {
    const doingText = "Secret plan · Moving the launch";
    let fail = true;
    const sent: StatusReport[] = [];
    const { deps, logs } = watcherDeps({
      transcriptOf: () => null,
      git: async () => ({ repo: "dialog", branch: "secret-branch" }),
      report: async (r) => {
        if (fail) throw new ApiError(500, "internal", `boom ${doingText}`);
        sent.push(r);
      },
      pollMs: 10,
    });
    const watcher = new SessionWatcher({
      ...deps,
      locate: () => ({ ...fakeSession("busy"), sessionId: "s-private-id" }),
    });
    watcher.start();
    try {
      await waitFor(() => logs.lines.some((l) => l.msg === "status_report_failed"));
      await Bun.sleep(50);
      // Logged once per failure streak, not on every poll.
      expect(logs.lines.filter((l) => l.msg === "status_report_failed")).toEqual([
        { level: "warn", msg: "status_report_failed", fields: { error: "ApiError" } },
      ]);
      fail = false;
      await waitFor(() => sent.length === 1);
      expect(sent[0]).toMatchObject({ status: "busy", branch: "secret-branch" });
    } finally {
      watcher.stop();
    }
    const logged = JSON.stringify(logs.lines);
    for (const secret of ["Secret plan", "secret-branch", "s-private-id", "/w/dialog"])
      expect(logged).not.toContain(secret);
  });
});
