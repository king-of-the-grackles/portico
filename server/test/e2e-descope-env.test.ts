// e2e/lib/descope-env.sh: where the browser suite's Descope keys come from when the environment has none. Runs with a
// PATH of its own (a stand-in fleet-secret, jq and cat) and a home of its own, so no test reads a real secret.
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "..", "..", "e2e", "lib", "descope-env.sh");
const bash = Bun.which("bash")!;
const projects = (entries: Record<string, object>) => JSON.stringify({ projects: entries });
const FLEET = projects({ "portico-dev": { id: "P-fleet", management_key: "K-fleet" } });
const FILE = projects({
  "portico-dev": { id: "P-file", management_key: "K-file" },
  other: { id: "P-other", management_key: "K-other" },
});

/**
 * Sources the script as run.sh does (set -euo pipefail) and prints what it exported, then "clean" when its helper
 * function and variables are gone. `fleet` is the stand-in
 * fleet-secret's body (absent: no fleet-secret on PATH); `file` is ~/.descope/projects.json (absent: no file).
 */
function run(opts: { fleet?: string; file?: string; env?: Record<string, string> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "descope-env-"));
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  mkdirSync(bin);
  mkdirSync(home);
  for (const tool of ["jq", "cat"]) symlinkSync(Bun.which(tool)!, join(bin, tool));
  if (opts.fleet !== undefined) {
    writeFileSync(
      join(bin, "fleet-secret"),
      `#!${bash}\necho "$*" >>"${dir}/fleet-calls"\n${opts.fleet}\n`,
    );
    chmodSync(join(bin, "fleet-secret"), 0o755);
  }
  if (opts.file !== undefined) {
    mkdirSync(join(home, ".descope"));
    writeFileSync(join(home, ".descope", "projects.json"), opts.file);
  }
  const done = Bun.spawnSync(
    [
      bash,
      "-c",
      `set -euo pipefail; . "$0"; declare -p DESCOPE_PROJECT_ID DESCOPE_MANAGEMENT_KEY; declare -F _e2e_descope_from || echo "\${_e2e_entry-clean}"`,
      script,
    ],
    { env: { PATH: bin, HOME: home, ...opts.env } },
  );
  const fleetCalls = Bun.file(join(dir, "fleet-calls"));
  return {
    code: done.exitCode,
    out: done.stdout.toString(),
    err: done.stderr.toString(),
    fleetCalled: fleetCalls.size > 0,
  };
}

const exported = (id: string, key: string) =>
  `declare -x DESCOPE_PROJECT_ID="${id}"\ndeclare -x DESCOPE_MANAGEMENT_KEY="${key}"\nclean\n`;
const prints = (json: string) => `printf '%s' '${json}'`;

describe("e2e/lib/descope-env.sh", () => {
  test("both variables set: used as they are, and nothing else is asked", () => {
    const r = run({
      fleet: prints(FLEET),
      file: FILE,
      env: { DESCOPE_PROJECT_ID: "P-env", DESCOPE_MANAGEMENT_KEY: "K-env" },
    });
    expect(r).toEqual({ code: 0, out: exported("P-env", "K-env"), err: "", fleetCalled: false });
  });

  test("unset: fleet-secret comes before the old file, asked for the fleet-dev reference", () => {
    const r = run({
      fleet: `[ "$1" = op://fleet-dev/descope/projects_json ] || exit 9\n${prints(FLEET)}`,
      file: FILE,
    });
    expect(r).toEqual({ code: 0, out: exported("P-fleet", "K-fleet"), err: "", fleetCalled: true });
  });

  test("only one variable set: both are read again", () => {
    expect(run({ fleet: prints(FLEET), env: { DESCOPE_PROJECT_ID: "P-env" } }).out).toBe(
      exported("P-fleet", "K-fleet"),
    );
  });

  test("a fleet-secret that fails, or answers without the entry, gives way to the old file", () => {
    for (const fleet of [
      'echo "fleet-secret: no token" >&2; exit 1',
      prints(projects({})),
      "echo not json",
    ]) {
      expect(run({ fleet, file: FILE })).toEqual({
        code: 0,
        out: exported("P-file", "K-file"),
        err: "",
        fleetCalled: true,
      });
    }
  });

  test("no fleet-secret on PATH: the old file", () => {
    expect(run({ file: FILE }).out).toBe(exported("P-file", "K-file"));
  });

  test("E2E_DESCOPE_ENTRY picks another entry", () => {
    expect(run({ fleet: prints(FLEET), file: FILE, env: { E2E_DESCOPE_ENTRY: "other" } }).out).toBe(
      exported("P-other", "K-other"),
    );
  });

  test("nothing works: exit 2 with one line that names all three sources and no value", () => {
    const half = projects({ "portico-dev": { id: "P-half" } });
    for (const opts of [{}, { fleet: "exit 1" }, { fleet: prints(half), file: half }]) {
      const r = run(opts);
      expect(r.code).toBe(2);
      expect(r.out).toBe("");
      expect(r.err.trim().split("\n")).toHaveLength(1);
      for (const source of [
        "DESCOPE_PROJECT_ID and DESCOPE_MANAGEMENT_KEY",
        "fleet-secret",
        "/.descope/projects.json",
      ])
        expect(r.err).toContain(source);
      expect(r.err).not.toContain("P-half");
    }
  });
});
