import { expect, test } from "bun:test";
import { homedir, tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import { codexHome } from "../src/codex-config";
import { claudeHome, computerConfigPath } from "../src/computer";
import { tempDir } from "./helpers";

test("no test reaches the real home folder, where Codex, Claude Code and Portico keep a real setup", () => {
  expect(homedir()).not.toBe(process.env.HOME);
  expect(homedir().startsWith(tmpdir())).toBe(true);
  for (const path of [codexHome({}), claudeHome({}), computerConfigPath({})]) expect(path.startsWith(homedir())).toBe(true);
});

test("every temp folder a test makes is under the run's own folder, which is removed when the run ends", () => {
  expect(basename(tmpdir()).startsWith("portico-run-")).toBe(true);
  expect(process.env.TMPDIR).toBe(tmpdir());
  expect(dirname(tempDir())).toBe(tmpdir());
});
