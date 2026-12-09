// Written rules that a script can decide, so that neither a reviewer nor a sentence in CLAUDE.md has to.
//
//   bun run rules                                         the rules on the repository's files (1 to 3, and 5)
//   bun scripts/check-rules.ts --pull-request <event.json>  a visible change names its flows (4), from a GitHub
//                                                         pull_request event (.github/workflows/visible-change.yml)
//
// One function per rule. Each takes what it checks and returns findings: the file, the line, and what to do instead.
// It exits 1 when there is any. Plain Bun, no dependency.
import { readFileSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";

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

/** An import, `export ... from`, `import()` or `require()` in a file: what it names and the line it starts on. */
export type Import = { line: number; specifier: string };

type Token = { kind: "word" | "string" | "punct" | "other"; text: string; line: number };

/** Words after which a `/` starts a regular expression rather than a division. */
const BEFORE_REGEX = new Set(["return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "yield", "await", "instanceof"]);

/**
 * The file's code as tokens, without comments: a quoted string or a template without `${}` is one "string" token holding
 * its text, so an import written inside a comment, a string or a template is never read as one.
 */
function tokens(source: string): Token[] {
  const out: Token[] = [];
  const open: number[] = []; // the brace depth at each `${` still open
  let depth = 0;
  let line = 1;
  let i = 0;
  /** Reads a string or template body up to its closing `quote` (or `${` in a template), and returns the text. */
  const body = (quote: string, template: boolean) => {
    let text = "";
    for (; i < source.length; i++) {
      const c = source[i]!;
      if (c === quote || (!template && c === "\n") || (template && c === "$" && source[i + 1] === "{")) break;
      if (c === "\\") i++;
      if (source[i] === "\n") line++;
      text += source[i] ?? "";
    }
    return text;
  };
  while (i < source.length) {
    const c = source[i]!;
    const last = out.at(-1);
    if (c === "\n") line++;
    if (/\s/.test(c)) {
      i++;
    } else if (source.startsWith("//", i)) {
      while (i < source.length && source[i] !== "\n") i++;
    } else if (source.startsWith("/*", i)) {
      const stop = source.indexOf("*/", i + 2) < 0 ? source.length : source.indexOf("*/", i + 2) + 2;
      line += source.slice(i, stop).split("\n").length - 1;
      i = stop;
    } else if (c === '"' || c === "'") {
      const at = line;
      i++;
      out.push({ kind: "string", text: body(c, false), line: at });
      if (source[i] === c) i++; // an unclosed string ends at its line, and the newline is counted
    } else if (c === "`" || (c === "}" && open.at(-1) === depth)) {
      const at = line;
      if (c === "}") open.pop();
      i++;
      const part = body("`", true);
      const more = source[i] === "$";
      if (more) open.push(depth);
      i += more ? 2 : 1;
      out.push({ kind: c === "`" && !more ? "string" : "other", text: part, line: at });
    } else if (c === "/" && (!last || (last.kind === "punct" && !")]".includes(last.text)) || (last.kind === "word" && BEFORE_REGEX.has(last.text)))) {
      let inClass = false;
      for (i++; i < source.length && source[i] !== "\n" && (inClass || source[i] !== "/"); i++) {
        if (source[i] === "\\") i++;
        else if (source[i] === "[") inClass = true;
        else if (source[i] === "]") inClass = false;
      }
      for (i++; /[a-z]/i.test(source[i] ?? ""); i++);
      out.push({ kind: "other", text: "/regex/", line });
    } else if (/[\w$]/.test(c)) {
      const word = /^[\w$]+/.exec(source.slice(i, i + 200))![0];
      out.push({ kind: /^\d/.test(word) ? "other" : "word", text: word, line });
      i += word.length;
    } else {
      if (c === "{") depth++;
      if (c === "}") depth--;
      out.push({ kind: "punct", text: c, line });
      i++;
    }
  }
  return out;
}

/** The token naming what the import or export starting at token k imports, if one starts there. */
function specifierAt(t: Token[], k: number): Token | undefined {
  const token = t[k]!;
  const next = t[k + 1];
  if (token.kind !== "word" || t[k - 1]?.text === ".") return undefined;
  if ((token.text === "import" || token.text === "require") && next?.text === "(") return t[k + 2]; // import("x"), require("x")
  if (token.text === "import" && next?.kind === "string") return next; // import "x"
  const declaration =
    (token.text === "import" && (next?.kind === "word" || next?.text === "{" || next?.text === "*")) ||
    (token.text === "export" && (next?.text === "{" || next?.text === "*" || (next?.text === "type" && t[k + 2]?.text === "{")));
  if (!declaration) return undefined;
  for (let j = k + 1; j < t.length && t[j]!.text !== ";" && t[j]!.text !== "import" && t[j]!.text !== "export"; j++) {
    if (t[j]!.kind === "word" && t[j]!.text === "from") return t[j + 1];
  }
  return undefined;
}

/** What a source file imports: static and type imports, `export ... from`, `import()`, `typeof import()` and `require()`. */
export function importsOf(file: SourceFile): Import[] {
  const t = tokens(file.text);
  return t.flatMap((token, k) => {
    const specifier = specifierAt(t, k);
    return specifier?.kind === "string" ? [{ line: token.line, specifier: specifier.text }] : [];
  });
}

/** The folders around server/src/core. They import core; core imports none of them. */
const OUTER = ["web", "api", "agent-api", "computer-api", "join-api", "file-api", "feedback-api", "oauth", "commands"];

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
 * here once its import is gone. Both are type only: the Core object carries the live streams, whose classes live in
 * agent-api and api.
 */
export const KNOWN_CROSSINGS = ["server/src/core/core.ts -> server/src/agent-api/stream", "server/src/core/core.ts -> server/src/api/events"];

/** Rule 5: no folder imports from one its boundary forbids. Relative imports are resolved, so any spelling of a path counts. */
export function importBoundaries(files: SourceFile[]): Finding[] {
  const inside = (path: string, dir: string) => path.startsWith(dir) || path === dir.slice(0, -1);
  const seen = new Set<string>();
  const findings = files
    .filter((f) => /\.[cm]?[jt]sx?$/.test(f.path))
    .flatMap((f) =>
      importsOf(f).flatMap(({ line, specifier }) => {
        if (!specifier.startsWith(".")) return [];
        const target = posix.normalize(posix.join(posix.dirname(f.path), specifier));
        const crossing = `${f.path} -> ${target.replace(/\.[cm]?[jt]sx?$/, "")}`;
        if (KNOWN_CROSSINGS.includes(crossing)) return seen.add(crossing), [];
        return BOUNDARIES.filter((b) => f.path.startsWith(b.from) && b.to.some((dir) => inside(target, dir))).map((b) => ({
          path: f.path,
          line,
          message: `imports ${target} ("${specifier}"), but ${b.rule}.`,
        }));
      }),
    );
  const gone = KNOWN_CROSSINGS.filter((c) => !seen.has(c) && files.some((f) => f.path === c.split(" -> ")[0]));
  return [...findings, ...gone.map((c) => ({ path: c.split(" -> ")[0]!, line: 0, message: `no longer imports ${c.split(" -> ")[1]}: remove it from KNOWN_CROSSINGS in scripts/check-rules.ts.` }))];
}

/** Rules 1 to 3 and 5 on the repository's files. */
export function checkFiles(files: SourceFile[]): Finding[] {
  return [...noKillByName(files), ...noFixedPorts(files), ...deployOnlyInWorkflows(files), ...importBoundaries(files)];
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
