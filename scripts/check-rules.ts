// Written rules that a script can decide, so that neither a reviewer nor a sentence in CLAUDE.md has to.
//
//   bun run rules                                         the rules on the repository's files (1 to 3)
//   bun scripts/check-rules.ts --pull-request <event.json>  a visible change names its flows (4), from a GitHub
//                                                         pull_request event (.github/workflows/visible-change.yml)
//
// One function per rule. Each takes what it checks and returns findings: the file, the line, and what to do instead.
// It exits 1 when there is any. Plain Bun, no dependency.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export type SourceFile = { path: string; text: string };
export type Finding = { path: string; line: number; message: string };
export type PullRequest = { number: number; labels: string[]; body: string };

const ROOT = join(import.meta.dir, "..");

/** The rules quote what they look for, so this script and its tests are not checked. */
const SELF = ["scripts/check-rules.ts", "server/test/check-rules.test.ts"];

const under = (path: string, dirs: string[]) => dirs.some((dir) => path.startsWith(dir));

/** One finding per line of the file that any of the patterns matches. */
function matchLines(file: SourceFile, patterns: RegExp[], message: string): Finding[] {
  return file.text.split(/\r?\n/).flatMap((text, i) => (patterns.some((p) => p.test(text)) ? [{ path: file.path, line: i + 1, message }] : []));
}

/** Rule 1: no stopping processes by name in scripts/, e2e/ or server/scripts/. */
export function noKillByName(files: SourceFile[]): Finding[] {
  const message = "Stop the process by the ID you started (keep it in a PID file), not by name: other workers run scripts with the same names.";
  return files.filter((f) => under(f.path, ["scripts/", "e2e/", "server/scripts/"])).flatMap((f) => matchLines(f, [/\b(?:pkill|killall)\b/], message));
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
  const message = "Take the port from e2e/lib/free-port.sh or the environment, not a fixed 3000, 5173 or 8000: other workers use those.";
  return files.filter((f) => under(f.path, ["scripts/", "e2e/"])).flatMap((f) => matchLines(f, FIXED_PORTS, message));
}

const DEPLOY_ALLOWED = [".github/workflows/", "scripts/deploy/", "README.md", "CONTRIBUTING.md"];
/** Tests that read the workflows' deploy lines, and so quote the command. */
const DEPLOY_QUOTED = ["server/test/deploy-dev-branch.test.ts"];

/** Rule 3: Fly and Wrangler deploy commands appear only in the workflows, scripts/deploy/, README.md and CONTRIBUTING.md. */
export function deployOnlyInWorkflows(files: SourceFile[]): Finding[] {
  const message = "Deploys run only from .github/workflows/ (with scripts/deploy/): start the workflow instead, see CONTRIBUTING.md.";
  return files
    .filter((f) => !DEPLOY_ALLOWED.some((allowed) => (allowed.endsWith("/") ? f.path.startsWith(allowed) : f.path === allowed)))
    .filter((f) => !DEPLOY_QUOTED.includes(f.path))
    .flatMap((f) => matchLines(f, [/\b(?:fly|flyctl)\s+deploy\b/, /\bwrangler\s+deploy\b/], message));
}

/** Rules 1 to 3 on the repository's files. */
export function checkFiles(files: SourceFile[]): Finding[] {
  return [...noKillByName(files), ...noFixedPorts(files), ...deployOnlyInWorkflows(files)];
}

/** The line and the names scripts/deploy/visible.sh reads, to pick the flows it records after the merge. */
export const SMOKE_LINE = /^[\s>*-]*smoke flows?\s*:\s*(.*)$/i;
export const FLOW_NAME = /[a-z0-9]+(?:-[a-z0-9]+)*/g;

/** Rule 4: a pull request labelled `visible` names, on a line `Smoke flows: join`, flows that exist in e2e/smoke/flows/. */
export function visibleNamesFlows(pr: PullRequest, flows: string[]): Finding[] {
  if (!pr.labels.includes("visible")) return [];
  const path = `pull request #${pr.number} text`;
  // Each line is read as visible.sh reads it. A line that starts inside an HTML comment, such as the template's
  // example, isn't shown and so doesn't count here, though visible.sh would read it too.
  const comments = [...pr.body.matchAll(/<!--[\s\S]*?(?:-->|$)/g)].map((m) => [m.index, m.index + m[0].length] as const);
  const findings: Finding[] = [];
  let named = false;
  let start = 0;
  pr.body.split("\n").forEach((raw, i) => {
    const lineStart = start;
    start += raw.length + 1;
    const match = SMOKE_LINE.exec(raw.replace(/\r$/, ""));
    if (!match || comments.some(([from, to]) => lineStart >= from && lineStart < to)) return;
    named = true;
    const names = match[1]!.replace(/[A-Z]/g, (c) => c.toLowerCase()).match(FLOW_NAME) ?? [];
    if (names.length === 0) findings.push({ path, line: i + 1, message: `Name at least one flow after "Smoke flows:", from e2e/smoke/flows/: ${flows.join(", ")}.` });
    for (const name of new Set(names)) {
      if (!flows.includes(name)) {
        findings.push({ path, line: i + 1, message: `"${name}" is not a flow in e2e/smoke/flows/: name one that is (${flows.join(", ")}), or add e2e/smoke/flows/${name}.flow.ts in this pull request.` });
      }
    }
  });
  if (!named) {
    findings.push({ path, line: 0, message: 'The label `visible` asks for a line "Smoke flows: <flow>" outside any HTML comment, naming flows from e2e/smoke/flows/ that show the change; remove the label if no user sees it.' });
  }
  return findings;
}

/** The pull request in a GitHub pull_request event payload, or null for another event. */
export function pullRequestFromEvent(event: unknown): PullRequest | null {
  const pr = (event as { pull_request?: { number?: unknown; labels?: { name?: unknown }[]; body?: unknown } } | null)?.pull_request;
  if (!pr) return null;
  return {
    number: typeof pr.number === "number" ? pr.number : 0,
    labels: (pr.labels ?? []).flatMap((label) => (typeof label.name === "string" ? [label.name] : [])),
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
  const listed = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root });
  if (listed.exitCode !== 0) throw new Error(`git ls-files failed in ${root}: ${listed.stderr.toString()}`);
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
      const where = f.path.startsWith("pull request") ? "title=Visible change" : `file=${encode(f.path).replace(/,/g, "%2C").replace(/:/g, "%3A")},line=${f.line}`;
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
    findings = checkFiles(repoFiles());
  }
  report(findings);
  if (findings.length > 0) {
    if (args[0] === "--pull-request") console.error("Edit the pull request's text or labels to run this check again: running the job again reads the old text.");
    process.exit(1);
  }
  console.log(args[0] === "--pull-request" ? "rules: the pull request passes" : "rules: no findings");
}
