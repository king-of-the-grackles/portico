// Written rules that a script can decide, so that neither a reviewer nor a sentence in CLAUDE.md has to.
//
//   bun run rules                                         the rules on the repository's files (1 to 3, and 5 to 7)
//   bun scripts/check-rules.ts --pull-request <event.json>  a visible change names its flows (4), from a GitHub
//                                                         pull_request event (.github/workflows/visible-change.yml)
//
// One function per rule. Each takes what it checks and returns findings: the file, the line, and what to do instead.
// It exits 1 when there is any. Plain Bun, and the TypeScript compiler the repository already has to read imports.
import { readFileSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";
import { API } from "typescript/unstable/async";
import {
  type Node,
  type SourceFile as Parsed,
  isCallExpression,
  isIdentifier,
  isNoSubstitutionTemplateLiteral,
  isStringLiteral,
} from "typescript/unstable/ast";
import { createVirtualFileSystem } from "typescript/unstable/fs";

export type SourceFile = { path: string; text: string };
export type Finding = { path: string; line: number; message: string };
export type PullRequest = { number: number; labels: string[]; body: string };

const ROOT = join(import.meta.dir, "..");

/** The rules quote what they look for, so this script and its tests are not checked. */
const SELF = ["scripts/check-rules.ts", "server/test/check-rules.test.ts"];

const under = (path: string, dirs: string[]) => dirs.some((dir) => path.startsWith(dir));

/** One finding per line of the file that any of the patterns matches. */
function matchLines(file: SourceFile, patterns: RegExp[], message: string): Finding[] {
  return file.text
    .split(/\r?\n/)
    .flatMap((text, i) =>
      patterns.some((p) => p.test(text)) ? [{ path: file.path, line: i + 1, message }] : [],
    );
}

/** Rule 1: no stopping processes by name in scripts/, e2e/ or server/scripts/. */
export function noKillByName(files: SourceFile[]): Finding[] {
  const message =
    "Stop the process by the ID you started (keep it in a PID file), not by name: other workers run scripts with the same names.";
  return files
    .filter((f) => under(f.path, ["scripts/", "e2e/", "server/scripts/"]))
    .flatMap((f) => matchLines(f, [/\b(?:pkill|killall)\b/], message));
}

const PORT = "(?:3000|5173|8000)";
const SET = "(?::-|[:=]|\\?\\?|\\|\\|)";
const FIXED_PORTS = [
  new RegExp(`(?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::1?\\]):${PORT}\\b`, "i"), // http://localhost:3000
  new RegExp(`(?:\\b|_)port["']?\\s*${SET}\\s*["']?${PORT}\\b`, "i"), // port: 3000, PORT=5173, ${PORT:-8000}, env.PORT ?? 3000
  new RegExp(`[a-z]Port["']?\\s*${SET}\\s*["']?${PORT}\\b`), // serverPort: 3000
  new RegExp(`--port[\\s=]+${PORT}\\b`),
  new RegExp(`\\.listen\\(\\s*${PORT}\\b`),
];

/** Rule 2: no hard-coded 3000, 5173 or 8000 as a listen port or local address in scripts/ and e2e/. */
export function noFixedPorts(files: SourceFile[]): Finding[] {
  const message =
    "Take the port from e2e/lib/free-port.sh or the environment, not a fixed 3000, 5173 or 8000: other workers use those.";
  return files
    .filter((f) => under(f.path, ["scripts/", "e2e/"]))
    .flatMap((f) => matchLines(f, FIXED_PORTS, message));
}

const DEPLOY_ALLOWED = [".github/workflows/", "scripts/deploy/", "README.md", "CONTRIBUTING.md"];
/** Tests that read the workflows' deploy lines, and so quote the command. */
const DEPLOY_QUOTED = ["server/test/deploy-dev-branch.test.ts"];

/** Rule 3: Fly and Wrangler deploy commands appear only in the workflows, scripts/deploy/, README.md and CONTRIBUTING.md. */
export function deployOnlyInWorkflows(files: SourceFile[]): Finding[] {
  const message =
    "Deploys run only from .github/workflows/ (with scripts/deploy/): start the workflow instead, see CONTRIBUTING.md.";
  return files
    .filter(
      (f) =>
        !DEPLOY_ALLOWED.some((allowed) =>
          allowed.endsWith("/") ? f.path.startsWith(allowed) : f.path === allowed,
        ),
    )
    .filter((f) => !DEPLOY_QUOTED.includes(f.path))
    .flatMap((f) =>
      matchLines(f, [/\b(?:fly|flyctl)\s+deploy\b/, /\bwrangler\s+deploy\b/], message),
    );
}

/** A module a source file names: an import, an `export ... from`, a `require()` or a reference, and the line it is on. */
export type Import = { line: number; specifier: string };

const CODE = /\.[cm]?[jt]sx?$/;

/**
 * What each source file imports, as the TypeScript compiler the repository typechecks with reads it (TypeScript 7's
 * API, which runs the same parser as `tsc`), keyed by path. The compiler's own list of the modules a file names
 * (`imports`) covers every import and `export ... from`, type-only ones included, `import x = require()`, `import()`
 * and `import("x")` types, with the escapes in the name decoded. Read beside it: `require()` calls, which the compiler
 * lists only in JavaScript files, `declare module "./x"` augmentations and `/// <reference path>`. The files are parsed
 * from their text, given to the compiler as a file system of their own, so a test's sample is read like a real file.
 */
export async function importsOf(files: SourceFile[]): Promise<Map<string, Import[]>> {
  const code = files.filter((f) => CODE.test(f.path));
  const root = "/repo";
  const config = `${root}/tsconfig.json`;
  const options = { allowJs: true, noResolve: true, noLib: true, types: [] };
  const fs = createVirtualFileSystem({
    [config]: JSON.stringify({
      compilerOptions: options,
      files: code.map((f) => `${root}/${f.path}`),
    }),
    ...Object.fromEntries(code.map((f) => [`${root}/${f.path}`, f.text])),
  });
  const api = new API({ cwd: root, fs });
  try {
    const program = (await api.updateSnapshot({ openProjects: [config] })).getProject(
      config,
    )?.program;
    if (!program) throw new Error("TypeScript opened no project for the files to read");
    const read = new Map<string, Import[]>();
    for (const f of code) {
      const parsed = await program.getSourceFile(`${root}/${f.path}`);
      if (!parsed) throw new Error(`TypeScript did not parse ${f.path}`);
      read.set(f.path, modulesNamed(parsed));
    }
    return read;
  } finally {
    await api.close();
  }
}

/** The modules a parsed file names, in the order they appear: see importsOf. */
function modulesNamed(file: Parsed): Import[] {
  const names = new Map<number, string>(); // start -> module name; a require() in a JavaScript file is listed twice
  const add = (node: Node) => {
    if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node))
      names.set(node.getStart(file), node.text);
  };
  for (const node of [...file.imports, ...file.moduleAugmentations]) add(node);
  const visit = (node: Node): undefined => {
    if (
      isCallExpression(node) &&
      isIdentifier(node.expression) &&
      node.expression.text === "require" &&
      node.arguments.length === 1
    )
      add(node.arguments[0]!);
    node.forEachChild(visit);
  };
  file.forEachChild(visit);
  for (const ref of file.referencedFiles) names.set(ref.pos, ref.fileName);
  return [...names]
    .sort(([a], [b]) => a - b)
    .map(([start, specifier]) => ({
      line: file.getLineAndCharacterOfPosition(start).line + 1,
      specifier,
    }));
}

/** The folders around server/src/core. They import core; core imports none of them. */
const OUTER = [
  "web",
  "api",
  "agent-api",
  "computer-api",
  "join-api",
  "file-api",
  "feedback-api",
  "oauth",
  "commands",
];

/** Which folders a folder never imports from, and the rule in words. Shown with the table in CLAUDE.md, "Boundaries". */
export const BOUNDARIES: { from: string; to: string[]; rule: string }[] = [
  {
    from: "plugin-claude-code/src/",
    to: ["server/"],
    rule: "the plugin's source never imports from server/ (its tests may): code both need lives in plugin-claude-code/src, which the server imports",
  },
  {
    from: "server/src/core/",
    to: OUTER.map((dir) => `server/src/${dir}/`),
    rule: `server/src/core never imports from ${OUTER.slice(0, -1).join(", ")} or ${OUTER.at(-1)}, which import core: move what core needs into core`,
  },
  {
    from: "server/src/",
    to: ["server/test/", "server/scripts/", "e2e/", "scripts/"],
    rule: "server/src never imports from server/test, server/scripts, e2e or scripts, which the running server does not have",
  },
];

/**
 * Imports that cross a boundary today and stay until their code moves; any other crossing fails, and so does an entry
 * here once its import, or its file, is gone. Both are type only: the Core object carries the live streams, whose classes live in
 * agent-api and api.
 */
export const KNOWN_CROSSINGS = [
  "server/src/core/core.ts -> server/src/agent-api/stream",
  "server/src/core/core.ts -> server/src/api/events",
];

/**
 * Rule 5: no folder imports from one its boundary forbids. Relative imports are resolved, so any spelling of a path
 * counts. A known crossing passes while its import is there; once it is gone, from a changed file or a deleted one,
 * the entry fails until it is removed.
 */
export async function importBoundaries(
  files: SourceFile[],
  known = KNOWN_CROSSINGS,
): Promise<Finding[]> {
  const inside = (path: string, dir: string) => path.startsWith(dir) || path === dir.slice(0, -1);
  const seen = new Set<string>();
  const findings = [...(await importsOf(files))].flatMap(([path, imports]) =>
    imports.flatMap(({ line, specifier }) => {
      if (!specifier.startsWith(".")) return [];
      const target = posix.normalize(posix.join(posix.dirname(path), specifier));
      const crossing = `${path} -> ${target.replace(CODE, "")}`;
      if (known.includes(crossing)) return (seen.add(crossing), []);
      return BOUNDARIES.filter(
        (b) => path.startsWith(b.from) && b.to.some((dir) => inside(target, dir)),
      ).map((b) => ({
        path,
        line,
        message: `imports ${target} ("${specifier}"), but ${b.rule}.`,
      }));
    }),
  );
  const stale = known.filter((c) => !seen.has(c)).map((c) => c.split(" -> ") as [string, string]);
  return [
    ...findings,
    ...stale.map(([path, target]) => ({
      path,
      line: 0,
      message: `${files.some((f) => f.path === path) ? "no longer imports" : "is gone, and with it the import of"} ${target}: remove it from KNOWN_CROSSINGS in scripts/check-rules.ts.`,
    })),
  ];
}

/** "a", "a and b", "a, b and c". */
const and = (items: string[]) =>
  items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/** A version of a tool written down somewhere: the file, the line, and the version it names. */
export type Pin = { tool: string; path: string; line: number; version: string };

/** A version, its prerelease kept (1.4.4-beta.1 is not 1.4.4), and without a leading v. */
const VERSION = String.raw`(\d+(?:\.\d+)*(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?)`;
const NUMBER = `v?${VERSION}`;
/** A container image's variant, which names the same version: oven/bun:1.4.4-alpine is Bun 1.4.4. */
const IMAGE_VARIANT = /-(?:alpine|slim|debian|distroless)\b.*$/;

/**
 * How each tool's version is pinned, by pattern rather than by a list of files, so that a new workflow or Dockerfile is
 * covered without editing the rule. The first group is the version, without a leading v; a tag such as `latest` or a
 * `${{ env.X }}` reference pins nothing. `step` is an action whose step names the version in `with: version:`.
 */
const PINS: { tool: string; lines: RegExp[]; step?: RegExp }[] = [
  {
    tool: "Bun",
    lines: [
      new RegExp(String.raw`\boven/bun:${NUMBER}`), // FROM oven/bun:1.4.4, a container image
      new RegExp(String.raw`\bbun-version\s*:\s*["']?${NUMBER}`), // oven-sh/setup-bun's input
      new RegExp(String.raw`\bBUN_VERSION\s*[:=]\s*["']?${NUMBER}`), // an env or ARG
      new RegExp(String.raw`\bbun-v${VERSION}`), // bun-v1.4.4: bun.sh/install's argument, a release download
      new RegExp(String.raw`"packageManager"\s*:\s*"bun@${NUMBER}`),
    ],
  },
  {
    tool: "flyctl",
    lines: [
      new RegExp(String.raw`\bFLYCTL_VERSION\s*[:=]\s*["']?${NUMBER}`), // an env or ARG
      new RegExp(String.raw`\bflyio/flyctl:${NUMBER}`), // a container image
      new RegExp(String.raw`fly\.io/install\.sh\s*\|\s*sh\s+-s\s+(?:--\s+)?${NUMBER}`), // the install script's argument
    ],
    step: /\buses\s*:\s*["']?superfly\/flyctl-actions\/setup-flyctl@/,
  },
];

/** The `version:` lines of each workflow step that uses the action, wherever in the step its `uses:` is. */
function stepVersions(file: SourceFile, action: RegExp): Map<number, string> {
  const lines = file.text.split(/\r?\n/);
  const dash = (text: string) => /^(\s*)-\s/.exec(text)?.[1]?.length ?? -1; // the indent of a list item, or -1
  const found = new Map<number, string>();
  lines.forEach((text, i) => {
    const key = text.search(action);
    if (key < 0) return;
    let start = i; // the list item, `- uses:` or `- name:`, that holds this `uses:`
    while (start >= 0 && !(dash(lines[start]!) >= 0 && dash(lines[start]!) < key)) start--;
    if (start < 0) return;
    const depth = dash(lines[start]!);
    for (let k = start; k < lines.length; k++) {
      const line = lines[k]!;
      const indent = line.length - line.trimStart().length;
      if (k > start && line.trim() && !line.trimStart().startsWith("#") && indent <= depth) break;
      const version = new RegExp(String.raw`^[\s-]*version\s*:\s*["']?${NUMBER}`).exec(line)?.[1];
      if (version) found.set(k + 1, version);
    }
  });
  return found;
}

/** Every place a version of Bun or flyctl is pinned, tool by tool, in the order of the files and their lines. */
export function pinnedVersions(files: SourceFile[]): Pin[] {
  return PINS.flatMap(({ tool, lines, step }) =>
    files.flatMap((f) => {
      const found = step ? stepVersions(f, step) : new Map<number, string>();
      f.text.split(/\r?\n/).forEach((text, i) => {
        const version = lines.map((p) => p.exec(text)?.[1]).find(Boolean);
        if (version) found.set(i + 1, version.replace(IMAGE_VARIANT, ""));
      });
      return [...found]
        .sort(([a], [b]) => a - b)
        .map(([line, version]) => ({ tool, path: f.path, line, version }));
    }),
  );
}

/**
 * Rule 6: every place that pins Bun names the same version, and the same for flyctl. A place whose version is not the
 * one most places pin fails at its line, with every other place and the version there.
 */
export function pinnedVersionsAgree(files: SourceFile[]): Finding[] {
  const pins = pinnedVersions(files);
  return PINS.flatMap(({ tool }) => {
    const byVersion = new Map<string, Pin[]>();
    for (const p of pins.filter((p) => p.tool === tool))
      byVersion.set(p.version, [...(byVersion.get(p.version) ?? []), p]);
    if (byVersion.size < 2) return [];
    const common = [...byVersion.keys()].reduce((a, b) =>
      byVersion.get(b)!.length > byVersion.get(a)!.length ? b : a,
    );
    return [...byVersion]
      .filter(([version]) => version !== common)
      .flatMap(([version, here]) => {
        const others = [...byVersion]
          .filter(([v]) => v !== version)
          .map(([v, ps]) => `${v} at ${and(ps.map((p) => `${p.path}:${p.line}`))}`)
          .join("; ");
        return here.map((p) => ({
          path: p.path,
          line: p.line,
          message: `${tool} ${version} here, but ${others}: pin one ${tool} everywhere, so set this to ${common}, or set all the others to ${version} in the same change.`,
        }));
      });
  });
}

/** The files whose paragraph "Checks before a pull request:" names the same commands. */
const CHECKS_DOCS = ["CLAUDE.md", "CONTRIBUTING.md"];

/**
 * The paragraph "Checks before a pull request: ..." in a file: its first line, and the commands it names. A command is a
 * code span after the colon, with the folder of an "in `e2e/`" after it, so the prose around them may differ.
 */
export function checksLine(file: SourceFile): { line: number; commands: string[] } | null {
  const lines = file.text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^[\s>*-]*checks before a pull request\s*:/i.test(l));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && lines[end]!.trim()) end++;
  const text = lines
    .slice(start, end)
    .join(" ")
    .replace(/^[^:]*:/, "");
  const span = (s: string) => s.replace(/\s+/g, " ").trim();
  const commands = [...text.matchAll(/`([^`]+)`(?:\s+in\s+`([^`]+)`)?/g)].map(([, command, dir]) =>
    dir
      ? `\`${span(command!)}\` in \`${span(dir).replace(/\/*$/, "/")}\``
      : `\`${span(command!)}\``,
  );
  return { line: start + 1, commands };
}

/** Rule 7: CLAUDE.md and CONTRIBUTING.md name the same commands to run before a pull request, in any words or order. */
export function checksLinesMatch(files: SourceFile[]): Finding[] {
  const docs = CHECKS_DOCS.flatMap((path) => {
    const f = files.find((f) => f.path === path);
    return f ? [{ path, read: checksLine(f) }] : [];
  });
  if (docs.length < 2) return [];
  return docs.flatMap(({ path, read }, i) => {
    const other = docs[1 - i]!;
    if (!other.read) return []; // Reported on the other file, or neither has the paragraph.
    const there = `${other.path}:${other.read.line}`;
    if (!read)
      return [
        {
          path,
          line: 0,
          message: `has no paragraph "Checks before a pull request: ...": add one naming the commands ${there} names.`,
        },
      ];
    const lacks = other.read.commands.filter((c) => !read.commands.includes(c));
    if (lacks.length === 0) return [];
    const them = lacks.length > 1 ? "them" : "it";
    return [
      {
        path,
        line: read.line,
        message: `The checks before a pull request here leave out ${and(lacks)}, which ${there} names: ${CHECKS_DOCS.join(" and ")} name the same commands, so add ${them} here or take ${them} out there.`,
      },
    ];
  });
}

/** Rules 1 to 3 and 5 to 7 on the repository's files. */
export async function checkFiles(files: SourceFile[], known = KNOWN_CROSSINGS): Promise<Finding[]> {
  return [
    ...noKillByName(files),
    ...noFixedPorts(files),
    ...deployOnlyInWorkflows(files),
    ...(await importBoundaries(files, known)),
    ...pinnedVersionsAgree(files),
    ...checksLinesMatch(files),
  ];
}

/** The line and the names scripts/deploy/visible.sh reads, to pick the flows it records after the merge. */
export const SMOKE_LINE = /^[\s>*-]*smoke flows?\s*:\s*(.*)$/i;
export const FLOW_NAME = /[a-z0-9]+(?:-[a-z0-9]+)*/g;
/** An HTML comment, or one left open to the end of the text. visible.sh writes the end as \z, jq's end of the text. */
export const COMMENT = /<!--[\s\S]*?(?:-->|$)/g;

/**
 * The "Smoke flows:" lines of a pull request's text, with the names on each, read as visible.sh reads them. A line
 * that starts inside an HTML comment, such as the template's example, isn't shown and so isn't read.
 */
export function smokeLines(body: string): { line: number; names: string[] }[] {
  const comments = [...body.matchAll(COMMENT)].map(
    (m) => [m.index, m.index + m[0].length] as const,
  );
  let start = 0;
  return body.split("\n").flatMap((raw, i) => {
    const lineStart = start;
    start += raw.length + 1;
    const match = SMOKE_LINE.exec(raw.replace(/\r$/, ""));
    if (!match || comments.some(([from, to]) => lineStart >= from && lineStart < to)) return [];
    const names = match[1]!.replace(/[A-Z]/g, (c) => c.toLowerCase()).match(FLOW_NAME) ?? [];
    return [{ line: i + 1, names: [...new Set(names)] }];
  });
}

/** Rule 4: a pull request labelled `visible` names, on a line `Smoke flows: join`, flows that exist in e2e/smoke/flows/. */
export function visibleNamesFlows(pr: PullRequest, flows: string[]): Finding[] {
  if (!pr.labels.includes("visible")) return [];
  const path = `pull request #${pr.number} text`;
  const lines = smokeLines(pr.body);
  const findings: Finding[] = [];
  for (const { line, names } of lines) {
    if (names.length === 0)
      findings.push({
        path,
        line,
        message: `Name at least one flow after "Smoke flows:", from e2e/smoke/flows/: ${flows.join(", ")}.`,
      });
    for (const name of names) {
      if (!flows.includes(name)) {
        findings.push({
          path,
          line,
          message: `"${name}" is not a flow in e2e/smoke/flows/: name one that is (${flows.join(", ")}), or add e2e/smoke/flows/${name}.flow.ts in this pull request.`,
        });
      }
    }
  }
  if (lines.length === 0) {
    findings.push({
      path,
      line: 0,
      message:
        'The label `visible` asks for a line "Smoke flows: <flow>" outside any HTML comment, naming flows from e2e/smoke/flows/ that show the change; remove the label if no user sees it.',
    });
  }
  return findings;
}

/** The pull request in a GitHub pull_request event payload, or null for another event. */
export function pullRequestFromEvent(event: unknown): PullRequest | null {
  const pr = (
    event as {
      pull_request?: { number?: unknown; labels?: { name?: unknown }[]; body?: unknown };
    } | null
  )?.pull_request;
  if (!pr) return null;
  return {
    number: typeof pr.number === "number" ? pr.number : 0,
    labels: (pr.labels ?? []).flatMap((label) =>
      typeof label.name === "string" ? [label.name] : [],
    ),
    body: typeof pr.body === "string" ? pr.body : "",
  };
}

/** The flows e2e/smoke.sh can record: e2e/smoke/flows/<name>.flow.ts. */
export function smokeFlows(root = ROOT): string[] {
  return readdirSync(join(root, "e2e", "smoke", "flows"))
    .filter((name) => name.endsWith(".flow.ts"))
    .map((name) => name.slice(0, -".flow.ts".length))
    .sort();
}

/** The repository's text files, tracked or new but not ignored, without this script and its tests. */
export function repoFiles(root = ROOT): SourceFile[] {
  const listed = Bun.spawnSync(
    ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: root },
  );
  if (listed.exitCode !== 0)
    throw new Error(`git ls-files failed in ${root}: ${listed.stderr.toString()}`);
  const paths = [...new Set(listed.stdout.toString().split("\0").filter(Boolean))];
  return paths
    .filter((path) => !SELF.includes(path))
    .flatMap((path) => {
      let text: string;
      try {
        text = readFileSync(join(root, path), "utf8");
      } catch {
        return []; // Deleted but not yet staged, or a folder.
      }
      return text.includes("\0") ? [] : [{ path, text }];
    });
}

function report(findings: Finding[]) {
  const encode = (s: string) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  for (const f of findings) {
    console.error(f.line > 0 ? `${f.path}:${f.line}: ${f.message}` : `${f.path}: ${f.message}`);
    if (process.env.GITHUB_ACTIONS === "true") {
      const where = f.path.startsWith("pull request")
        ? "title=Visible change"
        : `file=${encode(f.path).replace(/,/g, "%2C").replace(/:/g, "%3A")},line=${f.line}`;
      console.log(`::error ${where}::${encode(f.message)}`);
    }
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let findings: Finding[];
  if (args[0] === "--pull-request") {
    if (!args[1]) throw new Error("usage: check-rules.ts --pull-request <event.json>");
    const pr = pullRequestFromEvent(JSON.parse(readFileSync(args[1], "utf8")));
    if (!pr) throw new Error(`${args[1]} is not a pull_request event`);
    findings = visibleNamesFlows(pr, smokeFlows());
  } else {
    findings = await checkFiles(repoFiles());
  }
  report(findings);
  if (findings.length > 0) {
    if (args[0] === "--pull-request")
      console.error(
        "Edit the pull request's text or labels to run this check again: running the job again reads the old text.",
      );
    process.exit(1);
  }
  console.log(
    args[0] === "--pull-request" ? "rules: the pull request passes" : "rules: no findings",
  );
}
