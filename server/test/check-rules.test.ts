// scripts/check-rules.ts: the written rules a script decides (`bun run rules`, and the check "Visible change").
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FLOW_NAME,
  SMOKE_LINE,
  checkFiles,
  deployOnlyInWorkflows,
  importBoundaries,
  importsOf,
  noFixedPorts,
  noKillByName,
  pullRequestFromEvent,
  repoFiles,
  smokeFlows,
  visibleNamesFlows,
} from "../../scripts/check-rules";

const root = join(import.meta.dir, "..", "..");
const file = (path: string, ...lines: string[]) => ({ path, text: lines.join("\n") });
const where = (findings: { path: string; line: number }[]) => findings.map((f) => `${f.path}:${f.line}`);

describe("rule 1: no stopping processes by name", () => {
  test("stopping by the process ID passes", () => {
    expect(noKillByName([file("e2e/local.sh", 'echo $! > "$PID_FILE"', 'kill "$(cat "$PID_FILE")"')])).toEqual([]);
  });

  test("pkill and killall fail in scripts/, e2e/ and server/scripts/, with the file and the line", () => {
    const findings = noKillByName([
      file("e2e/local.sh", "#!/usr/bin/env bash", "pkill -f 'portico serve'"),
      file("scripts/build.ts", 'Bun.spawnSync(["killall", "bun"]);'),
      file("server/scripts/dev-seed.ts", "", "", "// then: pkill bun"),
    ]);
    expect(where(findings)).toEqual(["e2e/local.sh:2", "scripts/build.ts:1", "server/scripts/dev-seed.ts:3"]);
    expect(findings[0]!.message).toContain("process by the ID");
  });

  test("other folders are not this rule's", () => {
    expect(noKillByName([file("server/src/serve.ts", "pkill -f x")])).toEqual([]);
  });
});

describe("rule 2: no fixed ports", () => {
  test("a free port, the environment, and numbers that are not ports pass", () => {
    const sample = file(
      "e2e/preview.sh",
      'PORT="$(e2e/lib/free-port.sh)"',
      'BASE_URL="http://localhost:$PORT"',
      'await rec.step("welcome", "First visit", { hold: 3000 });',
      "await page.waitForTimeout(8000);",
      'const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";',
      "PORTICO_JOIN_STARTS_PER_ADDRESS=3000",
      "const viewport = 8000;",
    );
    expect(noFixedPorts([sample])).toEqual([]);
  });

  test("3000, 5173 and 8000 as a local address or listen port fail", () => {
    const sample = file(
      "e2e/run.sh",
      "BASE_URL=http://localhost:3000",
      "curl -fsS http://127.0.0.1:8000/healthz",
      "PORT=5173 bun server/src/cli.ts serve",
      'port="${PORT:-3000}"',
      "Bun.serve({ port: 8000, fetch });",
      "const serverPort = process.env.PORT ?? 3000;",
      "vite --port 5173",
      "app.listen(3000);",
    );
    expect(where(noFixedPorts([sample]))).toEqual(["e2e/run.sh:1", "e2e/run.sh:2", "e2e/run.sh:3", "e2e/run.sh:4", "e2e/run.sh:5", "e2e/run.sh:6", "e2e/run.sh:7", "e2e/run.sh:8"]);
    expect(noFixedPorts([file("scripts/build.ts", "const url = 'http://0.0.0.0:3000';")])).toHaveLength(1);
  });

  test("only scripts/ and e2e/ are this rule's", () => {
    expect(noFixedPorts([file("server/src/config.ts", "port: 3000")])).toEqual([]);
  });
});

describe("rule 3: deploy commands stay in workflows", () => {
  test("the workflows, scripts/deploy/, README.md and CONTRIBUTING.md may name them", () => {
    const allowed = [
      file(".github/workflows/deploy.yml", 'run: flyctl deploy -c fly.dev.toml -a "$DEV_APP"'),
      file("scripts/deploy/build-image.sh", 'flyctl deploy -c "$config" --build-only'),
      file("README.md", "   fly deploy -a $APP --ha=false"),
      file("CONTRIBUTING.md", "wrangler deploy"),
      file("server/test/deploy-dev-branch.test.ts", "/flyctl deploy/.test(l)"),
      file("CONTRIBUTING.md", "`fly tokens create deploy -a portico-dev`"),
      file("scripts/x.sh", "fly tokens create deploy -a portico-dev", "# a redeploy"),
    ];
    expect(deployOnlyInWorkflows(allowed)).toEqual([]);
  });

  test("anywhere else, fly, flyctl and wrangler deploy fail", () => {
    const findings = deployOnlyInWorkflows([
      file("scripts/release.sh", "set -e", "fly deploy -a portico-dev"),
      file("fly.dev.toml", "#   flyctl  deploy -c fly.dev.toml"),
      file("e2e/README.md", "npx wrangler deploy"),
      file("docs/README.md", "fly deploy"),
      file("CLAUDE.md", "Agents never run `fly deploy`"),
    ]);
    expect(where(findings)).toEqual(["scripts/release.sh:2", "fly.dev.toml:1", "e2e/README.md:1", "docs/README.md:1", "CLAUDE.md:1"]);
    expect(findings[0]!.message).toContain(".github/workflows/");
  });
});

test("checkFiles runs rules 1 to 3 and 5 together", () => {
  expect(checkFiles([file("e2e/x.sh", "pkill bun", "PORT=3000", "fly deploy")]).map((f) => f.line)).toEqual([1, 2, 3]);
  expect(where(checkFiles([file("server/src/core/x.ts", 'import { CSP } from "../web/layout";')]))).toEqual(["server/src/core/x.ts:1"]);
});

describe("rule 5: import boundaries", () => {
  test("imports are read in every form, with the line each starts on", () => {
    const sample = file(
      "server/src/core/x.ts",
      'import type { A } from "./a";',
      "import {",
      "  b,",
      '} from "../b";',
      'export * from "./c"; export { type C2 } from "./c2";',
      'import "./d";',
      'const e = await import(/* later */ "./e");',
      'type F = typeof import("./f");',
      'const g = require("./g"), h = import(`./h`);',
      'import { People } from "./people"; import { CSP } from "../web/layout";',
      "import x = require('./i');",
    );
    expect(importsOf(sample)).toEqual([
      { line: 1, specifier: "./a" },
      { line: 2, specifier: "../b" },
      { line: 5, specifier: "./c" },
      { line: 5, specifier: "./c2" },
      { line: 6, specifier: "./d" },
      { line: 7, specifier: "./e" },
      { line: 8, specifier: "./f" },
      { line: 9, specifier: "./g" },
      { line: 9, specifier: "./h" },
      { line: 10, specifier: "./people" },
      { line: 10, specifier: "../web/layout" },
      { line: 11, specifier: "./i" },
    ]);
  });

  test("an import written in a comment, a string, a template or a regular expression is not read", () => {
    const sample = file(
      "server/src/core/x.ts",
      '// import("../web/layout")',
      '/* import { CSP } from "../web/layout"; */',
      "const a = 'import { CSP } from \"../web/layout\"';",
      'const b = `import { CSP } from "../web/layout"; ${ { c: `${"x"}` }.c } import("../web/layout")`;',
      String.raw`const quote = /["']/; const half = 1 / 2; const re = /import\("\.\.\/web"\)/; const open = "unclosed`,
      'export const from = "../web/layout"; export function f() { return { import: "../web/x", from: "../web/y" }; }',
      'const meta = import.meta.dir; const o = { import() {} }; o.import("../web/z");',
      'import { ok } from "./still-read";',
    );
    expect(importsOf(sample)).toEqual([{ line: 8, specifier: "./still-read" }]);
  });

  test("the plugin's source never imports from server/; its tests, and packages with server in the name, may", () => {
    const findings = importBoundaries([
      file("plugin-claude-code/src/a.ts", 'import { Server } from "@modelcontextprotocol/sdk/server/index.js";', 'import { x } from "../../server/src/core/x";'),
      file("plugin-claude-code/src/codex/b.ts", 'import { y } from "../../../server/src/web/layout";'),
      file("plugin-claude-code/test/a.test.ts", 'import { createApp } from "../../server/src/app";'),
    ]);
    expect(where(findings)).toEqual(["plugin-claude-code/src/a.ts:2", "plugin-claude-code/src/codex/b.ts:1"]);
    expect(findings[0]!.message).toContain("the plugin's source never imports from server/");
  });

  test("core never imports the folders around it, however the path is written, and the message says file, import and rule", () => {
    const findings = importBoundaries([
      file("server/src/core/a.ts", 'import { CSP } from "../web/layout";', 'import type { PersonEnv } from "../../src/api/context";', 'export { x } from "./../oauth";', 'import { y } from "../commands/doctor";'),
      file("server/src/core/b.ts", 'import { People } from "./people";', 'import { log } from "../log";', 'import { Portico } from "../db";'),
    ]);
    expect(where(findings)).toEqual(["server/src/core/a.ts:1", "server/src/core/a.ts:2", "server/src/core/a.ts:3", "server/src/core/a.ts:4"]);
    expect(findings[0]!.message).toBe(
      'imports server/src/web/layout ("../web/layout"), but server/src/core never imports from web, api, agent-api, computer-api, join-api, file-api, feedback-api, oauth or commands, which import core: move what core needs into core.',
    );
  });

  test("the outer folders import core, and only the boundaries listed are checked", () => {
    const outer = [
      file("server/src/web/a.ts", 'import { x } from "../core/x";', 'import { requirePerson } from "../api/context";'),
      file("server/src/api/b.ts", 'import { readJson } from "../agent-api/rest";'),
    ];
    expect(importBoundaries(outer)).toEqual([]);
  });

  test("server/src never imports from server/test, server/scripts, e2e or scripts; tests import server/src", () => {
    const findings = importBoundaries([
      file("server/src/app.ts", 'import { a } from "../test/helpers";', 'import { b } from "../scripts/dev-seed";', 'import { c } from "../../e2e/lib/x";', 'import { d } from "../../scripts/check-rules";'),
      file("server/test/app.test.ts", 'import { createApp } from "../src/app";', 'import { e } from "../../scripts/check-rules";'),
    ]);
    expect(where(findings)).toEqual(["server/src/app.ts:1", "server/src/app.ts:2", "server/src/app.ts:3", "server/src/app.ts:4"]);
    expect(findings[2]!.message).toContain("server/src never imports from server/test, server/scripts, e2e or scripts");
  });

  test("a known crossing passes while its import is there, and asks to be removed once it is gone", () => {
    const both = file("server/src/core/core.ts", 'import type { AgentStreams } from "../agent-api/stream";', 'import type { PersonStreams } from "../api/events";');
    expect(importBoundaries([both])).toEqual([]);
    const one = file("server/src/core/core.ts", 'import type { AgentStreams } from "../agent-api/stream";');
    expect(importBoundaries([one])).toEqual([
      { path: "server/src/core/core.ts", line: 0, message: "no longer imports server/src/api/events: remove it from KNOWN_CROSSINGS in scripts/check-rules.ts." },
    ]);
    expect(importBoundaries([file("server/src/core/other.ts", 'import type { PersonStreams } from "../api/events";')])).toHaveLength(1);
  });

  test("only source files are read", () => {
    expect(importBoundaries([file("server/src/core/notes.md", 'import { CSP } from "../web/layout";')])).toEqual([]);
  });
});

describe("rule 4: a visible change names its flows", () => {
  const flows = ["join", "names", "wake-ups"];
  const pr = (labels: string[], body: string) => ({ number: 7, labels, body });

  test("without the label nothing is asked", () => {
    expect(visibleNamesFlows(pr(["bug"], ""), flows)).toEqual([]);
  });

  test("a labelled pull request naming flows that exist passes, written as visible.sh reads it", () => {
    for (const line of ["Smoke flows: join", "- **Smoke flows:** `join`, wake-ups", "> smoke flow: NAMES", "Smoke flows: join, join"]) {
      expect(visibleNamesFlows(pr(["visible"], `## What changed\r\n\r\n${line}\r\n`), flows)).toEqual([]);
    }
  });

  test("a labelled pull request without the line fails, and a line in a comment or after one doesn't count", () => {
    const template = "## Can a user see it?\n\n<!--\nThen add the label `visible`:\n\nSmoke flows: join\n-->\n";
    // visible.sh reads no line that starts with a comment, so neither does the check.
    for (const body of ["", "Just a fix.", template, "<!-- Smoke flows: join", "<!-- picked -->Smoke flows: names"]) {
      const findings = visibleNamesFlows(pr(["visible"], body), flows);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({ path: "pull request #7 text", line: 0 });
      expect(findings[0]!.message).toContain("Smoke flows:");
    }
  });

  test("a flow that doesn't exist, or a line naming none, fails at that line", () => {
    const findings = visibleNamesFlows(pr(["visible"], "<!--\nnote\n-->\nSmoke flows: join, share\nSmoke flows:"), flows);
    expect(where(findings)).toEqual(["pull request #7 text:4", "pull request #7 text:5"]);
    expect(findings[0]!.message).toContain('"share" is not a flow');
    expect(findings[0]!.message).toContain("join, names, wake-ups");
  });

  test("the line and the names are the ones scripts/deploy/visible.sh reads", () => {
    const visibleSh = readFileSync(join(root, "scripts", "deploy", "visible.sh"), "utf8");
    const jq = (source: string) => source.replaceAll("\\", "\\\\");
    expect(visibleSh).toContain(`capture("${jq(SMOKE_LINE.source.replace("(.*)", "(?<names>.*)"))}"; "${SMOKE_LINE.flags}")`);
    expect(visibleSh).toContain(`ascii_downcase | [scan("${jq(FLOW_NAME.source)}")]`);
    expect(visibleSh).toContain('split("\\n")[]');
  });

  test("the pull request is read from the event payload", () => {
    const event = { action: "labeled", pull_request: { number: 12, body: null, labels: [{ name: "visible" }, { name: "bug" }] } };
    expect(pullRequestFromEvent(event)).toEqual({ number: 12, labels: ["visible", "bug"], body: "" });
    expect(pullRequestFromEvent({ ref: "refs/heads/main" })).toBeNull();
  });

  test("the flows are the files in e2e/smoke/flows/", () => {
    expect(smokeFlows(root)).toContain("join");
    expect(smokeFlows(root).every((name) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name))).toBe(true);
  });

  test("from the command line it exits 1 with what to do, and 0 once the line names a real flow", () => {
    const dir = mkdtempSync(join(tmpdir(), "portico-rules-event-"));
    const run = (body: string) => {
      const event = join(dir, "event.json");
      writeFileSync(event, JSON.stringify({ action: "edited", pull_request: { number: 3, body, labels: [{ name: "visible" }] } }));
      const done = Bun.spawnSync([process.execPath, join(root, "scripts", "check-rules.ts"), "--pull-request", event], { env: { PATH: process.env.PATH! } });
      return { code: done.exitCode, stderr: done.stderr.toString() };
    };
    try {
      const failed = run("Nothing named.");
      expect(failed.code).toBe(1);
      expect(failed.stderr).toContain("pull request #3 text: ");
      expect(run("Smoke flows: join").code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the files checked", () => {
  let repo: string;
  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "portico-rules-"));
    const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
    git("init", "-q", "-b", "main");
    mkdirSync(join(repo, "scripts"));
    writeFileSync(join(repo, ".gitignore"), "ignored/\n");
    writeFileSync(join(repo, "scripts", "tracked.sh"), "pkill bun\n");
    writeFileSync(join(repo, "scripts", "check-rules.ts"), "pkill\n");
    writeFileSync(join(repo, "image.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    git("add", "-A");
    git("commit", "-q", "-m", "one");
    writeFileSync(join(repo, "scripts", "new.sh"), "killall bun\n");
    mkdirSync(join(repo, "ignored"));
    writeFileSync(join(repo, "ignored", "x.sh"), "pkill bun\n");
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  test("tracked and new files are read; ignored and binary files, and the rules script itself, are not", () => {
    const paths = repoFiles(repo).map((f) => f.path).sort();
    expect(paths).toEqual([".gitignore", "scripts/new.sh", "scripts/tracked.sh"]);
    expect(where(checkFiles(repoFiles(repo))).sort()).toEqual(["scripts/new.sh:1", "scripts/tracked.sh:1"]);
  });
});
