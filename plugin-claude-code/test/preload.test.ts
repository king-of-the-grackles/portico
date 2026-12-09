import { expect, test } from "bun:test";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { codexHome } from "../src/codex-config";
import { claudeHome, computerConfigPath } from "../src/computer";
import { tempDir } from "./helpers";

test("no test reaches the real home folder, where Codex, Claude Code and Portico keep a real setup", () => {
  expect(homedir()).not.toBe(process.env.HOME);
  expect(homedir().startsWith(tmpdir())).toBe(true);
  for (const path of [codexHome({}), claudeHome({}), computerConfigPath({})])
    expect(path.startsWith(homedir())).toBe(true);
});

test("every temp folder a test makes is under the run's own folder, which is removed when the run ends", () => {
  expect(basename(tmpdir())).toMatch(/^pt-.{6}$/);
  expect(process.env.TMPDIR).toBe(tmpdir());
  expect(dirname(tempDir())).toBe(tmpdir());
});

test("the socket paths tests make fit on macOS, whose temp folder is long and whose limit is 103 bytes", () => {
  // The longest temp folder macOS hands out, in place of this computer's, with the run's folder under it.
  const macTemp = "/var/folders/zz/zyxvpxvq6csfxvn_n0000000000000/T";
  const runDir = join(macTemp, basename(tmpdir()));
  const longest = [
    join(runDir, "pas-XXXXXX", "app-server-control.sock"), // codex-app-server.test.ts
    join(runDir, "po-XXXXXX", "none.sock"), // tempDir() in helpers.ts
  ];
  for (const path of longest) expect(Buffer.byteLength(path)).toBeLessThanOrEqual(103);
});
