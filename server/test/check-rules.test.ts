// scripts/check-rules.ts: the written rules a script decides (`bun run rules`, and the check "Visible change").
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMMENT,
  FLOW_NAME,
  SMOKE_LINE,
  checkFiles,
  checksLine,
  checksLinesMatch,
  deployOnlyInWorkflows,
  importBoundaries,
  importsOf,
  noFixedPorts,
  noKillByName,
  pinnedVersions,
  pinnedVersionsAgree,
  pullRequestFromEvent,
  repoFiles,
  smokeFlows,
  visibleNamesFlows,
} from "../../scripts/check-rules";

const root = join(import.meta.dir, "..", "..");
const file = (path: string, ...lines: string[]) => ({ path, text: lines.join("\n") });
const where = (findings: { path: string; line: number }[]) =>
  findings.map((f) => `${f.path}:${f.line}`);

describe("rule 1: no stopping processes by name", () => {
  test("stopping by the process ID passes", () => {
    expect(
      noKillByName([file("e2e/local.sh", 'echo $! > "$PID_FILE"', 'kill "$(cat "$PID_FILE")"')]),
    ).toEqual([]);
  });

  test("pkill and killall fail in scripts/, e2e/ and server/scripts/, with the file and the line", () => {
    const findings = noKillByName([
      file("e2e/local.sh", "#!/usr/bin/env bash", "pkill -f 'portico serve'"),
      file("scripts/build.ts", 'Bun.spawnSync(["killall", "bun"]);'),
      file("server/scripts/dev-seed.ts", "", "", "// then: pkill bun"),
    ]);
    expect(where(findings)).toEqual([
      "e2e/local.sh:2",
      "scripts/build.ts:1",
      "server/scripts/dev-seed.ts:3",
    ]);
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
    expect(where(noFixedPorts([sample]))).toEqual([
      "e2e/run.sh:1",
      "e2e/run.sh:2",
      "e2e/run.sh:3",
      "e2e/run.sh:4",
      "e2e/run.sh:5",
      "e2e/run.sh:6",
      "e2e/run.sh:7",
      "e2e/run.sh:8",
    ]);
    expect(
      noFixedPorts([file("scripts/build.ts", "const url = 'http://0.0.0.0:3000';")]),
    ).toHaveLength(1);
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
    expect(where(findings)).toEqual([
      "scripts/release.sh:2",
      "fly.dev.toml:1",
      "e2e/README.md:1",
      "docs/README.md:1",
      "CLAUDE.md:1",
    ]);
    expect(findings[0]!.message).toContain(".github/workflows/");
  });
});

test("checkFiles runs rules 1 to 3 and 5 to 7 together", async () => {
  expect(
    (await checkFiles([file("e2e/x.sh", "pkill bun", "PORT=3000", "fly deploy")], [])).map(
      (f) => f.line,
    ),
  ).toEqual([1, 2, 3]);
  expect(
    where(
      await checkFiles([file("server/src/core/x.ts", 'import { CSP } from "../web/layout";')], []),
    ),
  ).toEqual(["server/src/core/x.ts:1"]);
  const files = [
    file("Dockerfile", "FROM oven/bun:1.4"),
    file(".github/workflows/a.yml", "bun-version: 1.4.4"),
    file(".github/workflows/b.yml", "bun-version: 1.4.4"),
    file("CLAUDE.md", "Checks before a pull request: `bun test`."),
    file("CONTRIBUTING.md", "Checks before a pull request: `bun test`, `bun run rules`."),
  ];
  expect(where(await checkFiles(files, []))).toEqual(["Dockerfile:1", "CLAUDE.md:1"]);
});

describe("rule 5: import boundaries", () => {
  /** What the file imports, as [line, module name]. */
  const read = async (sample: { path: string; text: string }) =>
    ((await importsOf([sample])).get(sample.path) ?? []).map((i) => [i.line, i.specifier]);
  /** Rule 5 without the repository's known crossings. */
  const boundaries = (...files: { path: string; text: string }[]) => importBoundaries(files, []);
  /** A four-digit \u escape, spelled in two parts so that no tool on the way to this file decodes it. */
  const u = "\\u";

  test("every import and export form the language has is read, type-only ones included, with its line", async () => {
    const sample = file(
      "server/src/core/x.ts",
      '/// <reference path="./a1" />',
      'import "./a2";',
      'import d3 from "./a3";',
      'import * as ns4 from "./a4";',
      'import { a5, b5 as c5, default as d5, "a name" as s5 } from "./a5";',
      'import d6, { a6 } from "./a6"; import e6, * as ns6 from "./b6";',
      'import type T7 from "./a7"; import type { U7 } from "./b7"; import type * as V7 from "./c7";',
      'import { type T8, a8 } from "./a8";',
      'import j9 from "./a9.json" with { type: "json" };',
      'import defer * as ns10 from "./a10";',
      'import { from } from "./a11"; import from11 from "./b11"; import type from "./c11";',
      'import { CSP as from12 } from "./a12";',
      'export * from "./a13"; export * as ns13 from "./b13";',
      'export { a14, b14 as c14, default, default as d14, "a name" as s14 } from "./a14";',
      'export type { T15 } from "./a15"; export { type U15 } from "./b15";',
      'export type * from "./a16"; export type * as ns16 from "./b16";',
      'export * from "./a17.json" with { type: "json" };',
      'import i18 = require("./a18"); import type j18 = require("./b18"); export import k18 = require("./c18");',
      'const e19 = await import("./a19"); const f19 = import("./b19", { with: { type: "json" } }); const g19 = import(`./c19`);',
      'type F20 = typeof import("./a20"); type G20 = import("./b20").T; type H20 = import("./c20", { with: { "resolution-mode": "import" } }).T;',
      'const g21 = require("./a21");',
      'declare module "./a22" { interface X {} }',
      "let n = 1; n++ / 2;",
      'import "./a24";',
      `import "./${u}0061\\u{32}5"; import "./\\x62\\x325"; import "./c2\\`, // a backslash at the end of a line continues the name
      '5";',
      'export { from as from27 } from "./a27"; export { from } from "./b27";',
    );
    expect(await read(sample)).toEqual([
      [1, "./a1"],
      [2, "./a2"],
      [3, "./a3"],
      [4, "./a4"],
      [5, "./a5"],
      [6, "./a6"],
      [6, "./b6"],
      [7, "./a7"],
      [7, "./b7"],
      [7, "./c7"],
      [8, "./a8"],
      [9, "./a9.json"],
      [10, "./a10"],
      [11, "./a11"],
      [11, "./b11"],
      [11, "./c11"],
      [12, "./a12"],
      [13, "./a13"],
      [13, "./b13"],
      [14, "./a14"],
      [15, "./a15"],
      [15, "./b15"],
      [16, "./a16"],
      [16, "./b16"],
      [17, "./a17.json"],
      [18, "./a18"],
      [18, "./b18"],
      [18, "./c18"],
      [19, "./a19"],
      [19, "./b19"],
      [19, "./c19"],
      [20, "./a20"],
      [20, "./b20"],
      [20, "./c20"],
      [21, "./a21"],
      [22, "./a22"],
      [24, "./a24"],
      [25, "./a25"],
      [25, "./b25"],
      [25, "./c25"],
      [27, "./a27"],
      [27, "./b27"],
    ]);
  });

  test("a JavaScript file's require(), import() and JSDoc @import are read", async () => {
    expect(
      await read(
        file(
          "server/src/core/x.js",
          'const a = require("./a");',
          '/** @import { T } from "./b" */',
          'import("./c");',
        ),
      ),
    ).toEqual([
      [1, "./a"],
      [2, "./b"],
      [3, "./c"],
    ]);
  });

  test("what is not an import is not read: comments, strings, templates, regular expressions and look-alikes", async () => {
    const sample = file(
      "server/src/core/x.ts",
      '// import("../web/layout")',
      '/* import { CSP } from "../web/layout"; */',
      "const a = 'import { CSP } from \"../web/layout\"';",
      'const b = `import { CSP } from "../web/layout"; ${ { c: `${"x"}` }.c } import("../web/layout")`;',
      String.raw`const quote = /["']/; const half = 1 / 2 / 3; const re = /import\("\.\.\/web"\)/;`,
      'export const from = "../web/layout"; export function f() { return { import: "../web/x", from: "../web/y" }; }',
      'const meta = import.meta.dir; const o = { import() {}, require() {} }; o.import("../web/z"); o.require("../web/z");',
      'const where = require.resolve("../web/z"); const later = import(where); const t = `${require("./in-a-template")}`;',
      'import { ok } from "./still-read";',
    );
    expect(await read(sample)).toEqual([
      [8, "./in-a-template"],
      [9, "./still-read"],
    ]);
  });

  test("the forms a hand-written reader missed all fail in core: export type *, a binding named from, a division, escapes", async () => {
    const findings = await boundaries(
      file(
        "server/src/core/a.ts",
        'export type * from "../web/a";',
        'export type * as ns from "../web/b";',
        'import { CSP as from } from "../web/layout";',
        'export { from } from "../web/c";',
        "let n = 1; n++ / 2;",
        'import "../web/d";',
        `import { e } from "../${u}0077eb/e";`,
        String.raw`import { f } from "\x2e./web/f";`,
        String.raw`import type { G } from "../w\u{65}b/g";`,
      ),
    );
    expect(findings.map((f) => `${f.line} ${f.message.split(",")[0]}`)).toEqual([
      '1 imports server/src/web/a ("../web/a")',
      '2 imports server/src/web/b ("../web/b")',
      '3 imports server/src/web/layout ("../web/layout")',
      '4 imports server/src/web/c ("../web/c")',
      '6 imports server/src/web/d ("../web/d")',
      '7 imports server/src/web/e ("../web/e")',
      '8 imports server/src/web/f ("../web/f")',
      '9 imports server/src/web/g ("../web/g")',
    ]);
  });

  test("the plugin's source never imports from server/; its tests, and packages with server in the name, may", async () => {
    const findings = await boundaries(
      file(
        "plugin-claude-code/src/a.ts",
        'import { Server } from "@modelcontextprotocol/sdk/server/index.js";',
        'import { x } from "../../server/src/core/x";',
      ),
      file(
        "plugin-claude-code/src/codex/b.ts",
        'import { y } from "../../../server/src/web/layout";',
      ),
      file(
        "plugin-claude-code/test/a.test.ts",
        'import { createApp } from "../../server/src/app";',
      ),
    );
    expect(where(findings)).toEqual([
      "plugin-claude-code/src/a.ts:2",
      "plugin-claude-code/src/codex/b.ts:1",
    ]);
    expect(findings[0]!.message).toContain("the plugin's source never imports from server/");
  });

  test("core never imports the folders around it, however the path is written, and the message says file, import and rule", async () => {
    const findings = await boundaries(
      file(
        "server/src/core/a.ts",
        'import { CSP } from "../web/layout";',
        'import type { PersonEnv } from "../../src/api/context";',
        'export { x } from "./../oauth";',
        'import { y } from "../commands/doctor";',
      ),
      file(
        "server/src/core/b.ts",
        'import { People } from "./people";',
        'import { log } from "../log";',
        'import { Portico } from "../db";',
      ),
    );
    expect(where(findings)).toEqual([
      "server/src/core/a.ts:1",
      "server/src/core/a.ts:2",
      "server/src/core/a.ts:3",
      "server/src/core/a.ts:4",
    ]);
    expect(findings[0]!.message).toBe(
      'imports server/src/web/layout ("../web/layout"), but server/src/core never imports from web, api, agent-api, computer-api, join-api, file-api, feedback-api, oauth or commands, which import core: move what core needs into core.',
    );
  });

  test("the outer folders import core, and only the boundaries listed are checked", async () => {
    expect(
      await boundaries(
        file(
          "server/src/web/a.ts",
          'import { x } from "../core/x";',
          'import { requirePerson } from "../api/context";',
        ),
        file("server/src/api/b.ts", 'import { readJson } from "../agent-api/rest";'),
      ),
    ).toEqual([]);
  });

  test("server/src never imports from server/test, server/scripts, e2e or scripts; tests import server/src", async () => {
    const findings = await boundaries(
      file(
        "server/src/app.ts",
        'import { a } from "../test/helpers";',
        'import { b } from "../scripts/dev-seed";',
        'import { c } from "../../e2e/lib/x";',
        'import { d } from "../../scripts/check-rules";',
      ),
      file(
        "server/test/app.test.ts",
        'import { createApp } from "../src/app";',
        'import { e } from "../../scripts/check-rules";',
      ),
    );
    expect(where(findings)).toEqual([
      "server/src/app.ts:1",
      "server/src/app.ts:2",
      "server/src/app.ts:3",
      "server/src/app.ts:4",
    ]);
    expect(findings[2]!.message).toContain(
      "server/src never imports from server/test, server/scripts, e2e or scripts",
    );
  });

  test("a known crossing passes while its import is there, and fails once the import or its file is gone", async () => {
    const both = file(
      "server/src/core/core.ts",
      'import type { AgentStreams } from "../agent-api/stream";',
      'import type { PersonStreams } from "../api/events";',
    );
    expect(await importBoundaries([both])).toEqual([]);
    const one = file(
      "server/src/core/core.ts",
      'import type { AgentStreams } from "../agent-api/stream";',
    );
    expect(await importBoundaries([one])).toEqual([
      {
        path: "server/src/core/core.ts",
        line: 0,
        message:
          "no longer imports server/src/api/events: remove it from KNOWN_CROSSINGS in scripts/check-rules.ts.",
      },
    ]);
    expect(
      await importBoundaries([file("server/src/core/other.ts", "export const x = 1;")]),
    ).toEqual([
      {
        path: "server/src/core/core.ts",
        line: 0,
        message:
          "is gone, and with it the import of server/src/agent-api/stream: remove it from KNOWN_CROSSINGS in scripts/check-rules.ts.",
      },
      {
        path: "server/src/core/core.ts",
        line: 0,
        message:
          "is gone, and with it the import of server/src/api/events: remove it from KNOWN_CROSSINGS in scripts/check-rules.ts.",
      },
    ]);
    expect(
      await boundaries(
        file("server/src/core/other.ts", 'import type { PersonStreams } from "../api/events";'),
      ),
    ).toHaveLength(1);
  });

  test("only source files are read", async () => {
    expect(
      await boundaries(file("server/src/core/notes.md", 'import { CSP } from "../web/layout";')),
    ).toEqual([]);
  });
});

describe("rule 6: pinned tool versions agree", () => {
  const bun = [
    file("Dockerfile", "# syntax=docker/dockerfile:1", "FROM oven/bun:1.4.4 AS build"),
    file(
      ".github/workflows/new.yml",
      "jobs:",
      "  test:",
      "    steps:",
      "      - uses: oven-sh/setup-bun@v2",
      "        with:",
      '          bun-version: "1.4.4"',
    ),
    file(
      "docker/dev.Dockerfile",
      "ARG BUN_VERSION=v1.4.4",
      'RUN curl -fsSL https://bun.sh/install | bash -s "bun-v1.4.4"',
      "FROM oven/bun:latest",
      "FROM oven/bun:1.4.4-alpine",
    ),
    file(
      "e2e/package.json",
      '{ "packageManager": "bun@1.4.4", "devDependencies": { "@types/bun": "^1.4.3" } }',
    ),
  ];
  const flyctl = [
    file(
      ".github/workflows/deploy.yml",
      "env:",
      "  FLYCTL_VERSION: 0.5.12",
      "jobs:",
      "  dev:",
      "    steps:",
      "      - uses: superfly/flyctl-actions/setup-flyctl@1.5",
      "        with:",
      "          version: ${{ env.FLYCTL_VERSION }}",
      "      - uses: pnpm/action-setup@v4",
      "        with:",
      "          version: 9",
    ),
    file(
      ".github/workflows/other.yml",
      "    steps:",
      "      - name: flyctl",
      "        with:",
      "          # a comment in the step",
      "          version: v0.5.12",
      "        uses: superfly/flyctl-actions/setup-flyctl@1.5",
      "      - run: curl -L https://fly.io/install.sh | sh -s 0.5.12",
    ),
  ];
  const pins = (files: { path: string; text: string }[]) =>
    pinnedVersions(files).map((p) => `${p.tool} ${p.path}:${p.line} ${p.version}`);

  test("the places are found by pattern, and when each tool's agree they pass", () => {
    expect(pins([...bun, ...flyctl])).toEqual([
      "Bun Dockerfile:2 1.4.4",
      "Bun .github/workflows/new.yml:6 1.4.4",
      "Bun docker/dev.Dockerfile:1 1.4.4",
      "Bun docker/dev.Dockerfile:2 1.4.4",
      "Bun docker/dev.Dockerfile:4 1.4.4",
      "Bun e2e/package.json:1 1.4.4",
      "flyctl .github/workflows/deploy.yml:2 0.5.12",
      "flyctl .github/workflows/other.yml:5 0.5.12",
      "flyctl .github/workflows/other.yml:7 0.5.12",
    ]);
    expect(pinnedVersionsAgree([...bun, ...flyctl])).toEqual([]);
  });

  test("a place that differs fails at its line, naming every other place and its version", () => {
    const bumped = file(
      ".github/workflows/ci.yml",
      "      - uses: oven-sh/setup-bun@v2",
      "        with:",
      "          bun-version: 1.4.5",
    );
    const findings = pinnedVersionsAgree([...bun, bumped, ...flyctl]);
    expect(where(findings)).toEqual([".github/workflows/ci.yml:3"]);
    expect(findings[0]!.message).toBe(
      "Bun 1.4.5 here, but 1.4.4 at Dockerfile:2, .github/workflows/new.yml:6, docker/dev.Dockerfile:1, docker/dev.Dockerfile:2, docker/dev.Dockerfile:4 and e2e/package.json:1: pin one Bun everywhere, so set this to 1.4.4, or set all the others to 1.4.5 in the same change.",
    );
  });

  test("a prerelease is another version", () => {
    const canary = [
      file("package.json", '{ "packageManager": "bun@1.4.4-canary.1" }'),
      file("scripts/install.sh", "curl -fsSL https://bun.sh/install | bash -s bun-v1.4.4-beta.2"),
    ];
    expect(pins(canary)).toEqual([
      "Bun package.json:1 1.4.4-canary.1",
      "Bun scripts/install.sh:1 1.4.4-beta.2",
    ]);
    expect(where(pinnedVersionsAgree([...bun, ...canary]))).toEqual([
      "package.json:1",
      "scripts/install.sh:1",
    ]);
  });

  test("flyctl the same, a version written in a setup-flyctl step included", () => {
    const step = file(
      ".github/workflows/new.yml",
      "      - uses: superfly/flyctl-actions/setup-flyctl@1.5",
      "        with:",
      "          version: 0.6.0",
      "      - run: flyctl version",
    );
    const findings = pinnedVersionsAgree([...bun, ...flyctl, step]);
    expect(where(findings)).toEqual([".github/workflows/new.yml:3"]);
    expect(findings[0]!.message).toContain(
      "flyctl 0.6.0 here, but 0.5.12 at .github/workflows/deploy.yml:2, .github/workflows/other.yml:5 and .github/workflows/other.yml:7",
    );
  });

  test("the repository's own pins are found", () => {
    const found = pinnedVersions(repoFiles(root));
    const places = (tool: string) => found.filter((p) => p.tool === tool).map((p) => p.path);
    expect(places("Bun")).toEqual(
      expect.arrayContaining([
        "Dockerfile",
        ".github/workflows/ci.yml",
        ".github/workflows/deploy.yml",
      ]),
    );
    expect(places("flyctl")).toEqual(
      expect.arrayContaining([
        ".github/workflows/deploy.yml",
        ".github/workflows/deploy-dev-branch.yml",
      ]),
    );
  });
});

describe("rule 7: the checks line matches", () => {
  const claude = file(
    "CLAUDE.md",
    "# Working in this repository",
    "",
    "Checks before a pull request: `bun run typecheck`, `bun run lint`, `bun test`, and `bun run typecheck` in `e2e/`.",
    "",
    "## Testing a branch",
  );

  test("the commands are compared, not the words around them, their order or the line breaks", () => {
    expect(checksLine(claude)).toEqual({
      line: 3,
      commands: [
        "`bun run typecheck`",
        "`bun run lint`",
        "`bun test`",
        "`bun run typecheck` in `e2e/`",
      ],
    });
    const contributing = file(
      "CONTRIBUTING.md",
      "This page is for people working on the code.",
      "",
      "Checks before a pull request: first `bun test` and `bun run  lint`, then `bun run typecheck` in `e2e`",
      "and `bun run typecheck` at the top.",
    );
    expect(checksLinesMatch([claude, contributing])).toEqual([]);
  });

  test("a command one file leaves out fails at that file's line, saying which and where the other names it", () => {
    const contributing = file(
      "CONTRIBUTING.md",
      "Checks before a pull request: `bun run typecheck`, `bun test`, `bun run rules`, and `bun run typecheck` in `server/`.",
    );
    const findings = checksLinesMatch([claude, contributing]);
    expect(where(findings)).toEqual(["CLAUDE.md:3", "CONTRIBUTING.md:1"]);
    expect(findings[1]!.message).toBe(
      "The checks before a pull request here leave out `bun run lint` and `bun run typecheck` in `e2e/`, which CLAUDE.md:3 names: CLAUDE.md and CONTRIBUTING.md name the same commands, so add them here or take them out there.",
    );
    expect(findings[0]!.message).toContain(
      "leave out `bun run rules` and `bun run typecheck` in `server/`",
    );
  });

  test("a file without the paragraph fails once the other has it; other files are not read", () => {
    expect(checksLinesMatch([claude, file("CONTRIBUTING.md", "# Contributing")])).toEqual([
      {
        path: "CONTRIBUTING.md",
        line: 0,
        message:
          'has no paragraph "Checks before a pull request: ...": add one naming the commands CLAUDE.md:3 names.',
      },
    ]);
    expect(
      checksLinesMatch([claude, file("README.md", "Checks before a pull request: `make`.")]),
    ).toEqual([]);
  });
});

describe("rule 4: a visible change names its flows", () => {
  const flows = ["join", "names", "wake-ups"];
  const pr = (labels: string[], body: string) => ({ number: 7, labels, body });

  test("without the label nothing is asked", () => {
    expect(visibleNamesFlows(pr(["bug"], ""), flows)).toEqual([]);
  });

  test("a labelled pull request naming flows that exist passes, written as visible.sh reads it", () => {
    for (const line of [
      "Smoke flows: join",
      "- **Smoke flows:** `join`, wake-ups",
      "> smoke flow: NAMES",
      "Smoke flows: join, join",
    ]) {
      expect(
        visibleNamesFlows(pr(["visible"], `## What changed\r\n\r\n${line}\r\n`), flows),
      ).toEqual([]);
    }
  });

  test("a labelled pull request without the line fails, and a line in a comment or after one doesn't count", () => {
    const template =
      "## Can a user see it?\n\n<!--\nThen add the label `visible`:\n\nSmoke flows: join\n-->\n";
    // visible.sh reads no line that starts with a comment, so neither does the check.
    for (const body of [
      "",
      "Just a fix.",
      template,
      "<!-- Smoke flows: join",
      "<!-- picked -->Smoke flows: names",
    ]) {
      const findings = visibleNamesFlows(pr(["visible"], body), flows);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({ path: "pull request #7 text", line: 0 });
      expect(findings[0]!.message).toContain("Smoke flows:");
    }
  });

  test("a flow that doesn't exist, or a line naming none, fails at that line", () => {
    const findings = visibleNamesFlows(
      pr(["visible"], "<!--\nnote\n-->\nSmoke flows: join, share\nSmoke flows:"),
      flows,
    );
    expect(where(findings)).toEqual(["pull request #7 text:4", "pull request #7 text:5"]);
    expect(findings[0]!.message).toContain('"share" is not a flow');
    expect(findings[0]!.message).toContain("join, names, wake-ups");
  });

  test("the line and the names are the ones scripts/deploy/visible.sh reads", () => {
    const visibleSh = readFileSync(join(root, "scripts", "deploy", "visible.sh"), "utf8");
    const jq = (source: string) => source.replaceAll("\\", "\\\\");
    expect(visibleSh).toContain(
      `capture("${jq(SMOKE_LINE.source.replace("(.*)", "(?<names>.*)"))}"; "${SMOKE_LINE.flags}")`,
    );
    expect(visibleSh).toContain(`ascii_downcase | [scan("${jq(FLOW_NAME.source)}")]`);
    expect(visibleSh).toContain(`match("${jq(COMMENT.source.replace("|$)", "|\\z)"))}"; "g")`);
    expect(visibleSh).toContain('split("\\n") | to_entries[]');
  });

  test("the pull request is read from the event payload", () => {
    const event = {
      action: "labeled",
      pull_request: { number: 12, body: null, labels: [{ name: "visible" }, { name: "bug" }] },
    };
    expect(pullRequestFromEvent(event)).toEqual({
      number: 12,
      labels: ["visible", "bug"],
      body: "",
    });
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
      writeFileSync(
        event,
        JSON.stringify({
          action: "edited",
          pull_request: { number: 3, body, labels: [{ name: "visible" }] },
        }),
      );
      const done = Bun.spawnSync(
        [process.execPath, join(root, "scripts", "check-rules.ts"), "--pull-request", event],
        { env: { PATH: process.env.PATH! } },
      );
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
    const git = (...args: string[]) =>
      Bun.spawnSync(
        [
          "git",
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@example.com",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        { cwd: repo },
      );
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

  test("tracked and new files are read; ignored and binary files, and the rules script itself, are not", async () => {
    const paths = repoFiles(repo)
      .map((f) => f.path)
      .sort();
    expect(paths).toEqual([".gitignore", "scripts/new.sh", "scripts/tracked.sh"]);
    expect(where(await checkFiles(repoFiles(repo), [])).sort()).toEqual([
      "scripts/new.sh:1",
      "scripts/tracked.sh:1",
    ]);
  });
});
