import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { copyProblems } from "../../server/test/helpers";
import { type CliIo, runCli } from "../src/cli-run";
import { writeComputerFile } from "../src/computer";
import { leaveComputer } from "../src/leave";
import { readLine } from "../src/session-state";
import { pickLine } from "../src/status-line";
import { addOnCommand, statusLineState, switchStatusLine } from "../src/status-line-setup";
import { tempDir } from "./helpers";

const INPUT = {
  session_id: "s-1",
  cwd: "/w/secret-project",
  transcript_path: "/x.jsonl",
  model: { id: "claude-fable-5-2", display_name: "Fable" },
  workspace: { current_dir: "/w/secret-project" },
  cost: { total_cost_usd: 1.5 },
  context_window: {
    context_window_size: 1_000_000,
    used_percentage: 41,
    current_usage: { input_tokens: 9 },
  },
  rate_limits: {
    five_hour: { used_percentage: 23.5, resets_at: 1_738_425_600 },
    seven_day: { used_percentage: 141, resets_at: null },
  },
};

test("pickLine keeps the session, the model ID, the window and the 5-hour and 7-day usage, and nothing else", () => {
  const line = pickLine(INPUT);
  expect(line).toEqual({
    session_id: "s-1",
    model: { id: "claude-fable-5-2" },
    context_window: { context_window_size: 1_000_000, used_percentage: 41 },
    rate_limits: {
      five_hour: { used_percentage: 23.5, resets_at: 1_738_425_600 },
      seven_day: { used_percentage: 100, resets_at: null },
    },
  });
  expect(pickLine(line)).toEqual(line);
  expect(pickLine({ session_id: "s-1", model: { id: "<b>x</b>" }, context_window: "x" })).toEqual({
    session_id: "s-1",
    model: null,
    context_window: { context_window_size: null, used_percentage: null },
    rate_limits: { five_hour: null, seven_day: null },
  });
  expect(pickLine({ session_id: "../x" })).toBeNull();
});

function setup(statusLine?: unknown) {
  const dir = tempDir();
  const folder = join(dir, ".portico");
  const settings = join(dir, ".claude", "settings.json");
  mkdirSync(join(dir, ".claude"));
  writeFileSync(
    settings,
    JSON.stringify({ theme: "dark", ...(statusLine === undefined ? {} : { statusLine }) }),
  );
  return { dir, folder, settings, read: () => JSON.parse(readFileSync(settings, "utf8")) };
}

/** The add-on's command as Claude Code runs it: in a shell, with the input on stdin. */
const runAddOn = (folder: string) => {
  const done = Bun.spawnSync(["sh", "-c", addOnCommand(folder)], {
    stdin: Buffer.from(JSON.stringify(INPUT)),
  });
  return [done.exitCode, done.stdout.toString()];
};

describe("status line add-on", () => {
  test("on wraps the status line, which shows as before while the kept fields are saved; off puts it back", () => {
    const own = { type: "command", command: "cat >/dev/null; echo mine", padding: 1 };
    const { folder, settings, read } = setup(own);
    expect(switchStatusLine(settings, folder, true).ok).toBe(true);
    expect(read()).toEqual({
      theme: "dark",
      statusLine: { ...own, command: addOnCommand(folder) },
    });
    expect(statusLineState(settings, folder)).toBe(
      `Portico's status line add-on is on, and shows the status line of ${own.command}.`,
    );
    expect(runAddOn(folder)).toEqual([0, "mine\n"]);
    expect(readLine(join(folder, "state"), "s-1")).toEqual(pickLine(INPUT));
    expect(readFileSync(join(folder, "state", "s-1.line.json"), "utf8")).not.toContain(
      "secret-project",
    );
    expect(switchStatusLine(settings, folder, true).text).toContain("was on already");
    expect(switchStatusLine(settings, folder, false)).toEqual({
      ok: true,
      text: `Portico's status line add-on is off: Claude Code runs ${own.command} again.`,
    });
    expect(read()).toEqual({ theme: "dark", statusLine: own });
    expect(existsSync(join(folder, "status-line.ts"))).toBe(false);
    // The saved line goes too: nothing updates it now, and a session would keep reporting its frozen percent.
    expect(existsSync(join(folder, "state", "s-1.line.json"))).toBe(false);
    expect(readLine(join(folder, "state"), "s-1")).toBeNull();
    expect(switchStatusLine(settings, folder, false)).toEqual({ ok: true, text: null });
  });

  test("with no status line before, the add-on shows nothing, and off removes statusLine again", () => {
    const { folder, settings, read } = setup();
    switchStatusLine(settings, folder, true);
    expect(runAddOn(folder)).toEqual([0, ""]);
    expect(switchStatusLine(settings, folder, false).text).toBe(
      "Portico's status line add-on is off: Claude Code shows no status line again.",
    );
    expect(read()).toEqual({ theme: "dark" });
  });

  test("a status line set since is left alone, and settings that can't be read are changed by hand", () => {
    const { folder, settings, read } = setup({ type: "command", command: "echo other" });
    // A line the add-on saved before the person replaced it goes all the same.
    mkdirSync(join(folder, "state"), { recursive: true });
    writeFileSync(join(folder, "state", "s-1.line.json"), JSON.stringify(INPUT));
    expect(switchStatusLine(settings, folder, false)).toEqual({ ok: true, text: null });
    expect(read().statusLine.command).toBe("echo other");
    expect(existsSync(join(folder, "state", "s-1.line.json"))).toBe(false);
    writeFileSync(settings, "{ broken");
    expect(switchStatusLine(settings, folder, true)).toEqual({
      ok: false,
      text: `${settings} was left unchanged (not valid JSON). Set "statusLine" there by hand to ${addOnCommand(folder)}.`,
    });
  });

  test("the CLI turns it on only on a joined computer, and leave turns it off", async () => {
    const { dir, folder, settings, read } = setup();
    const out: string[] = [];
    const io: CliIo = {
      env: {
        PORTICO_COMPUTER_CONFIG: join(folder, "computer.json"),
        PORTICO_CLAUDE_HOME: join(dir, ".claude"),
      },
      cwd: dir,
      out: (line) => out.push(line),
      err: (line) => out.push(line),
    };
    expect(await runCli(["status-line", "maybe"], io)).toBe(1);
    expect(await runCli(["status-line", "on"], io)).toBe(1);
    expect(read().statusLine).toBeUndefined();
    mkdirSync(folder);
    writeComputerFile(join(folder, "computer.json"), {
      url: "https://portico.example.com",
      computer: "mac",
      token: "pc_x",
      off: [],
    });
    expect(await runCli(["status-line", "on"], io)).toBe(0);
    expect(await runCli(["status-line"], io)).toBe(0);
    expect(await runCli(["status-line", "off"], io)).toBe(0);
    expect(await runCli(["status-line", "off"], io)).toBe(0);
    expect(out.slice(0, 2)).toEqual([
      "status-line takes on, off or nothing. Usage: status-line [on|off]",
      expect.stringContaining("hasn't joined Portico"),
    ]);
    expect(out.slice(3)).toEqual([
      "Portico's status line add-on is on.",
      "Portico's status line add-on is off: Claude Code shows no status line again.",
      "Portico's status line add-on wasn't on. Nothing changed.",
    ]);
    for (const line of out) expect(copyProblems(line)).toEqual([]);

    switchStatusLine(settings, folder, true);
    const lines = await leaveComputer({
      configPath: join(folder, "missing.json"),
      settingsPath: settings,
      findClaude: () => null,
    });
    expect(lines).toContain(
      "Portico's status line add-on is off: Claude Code shows no status line again.",
    );
    expect(read()).toEqual({ theme: "dark" });
  });
});
