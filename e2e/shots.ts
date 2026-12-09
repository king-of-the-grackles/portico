#!/usr/bin/env bun
// A flow board in one command: each step of a board file shot at desktop width 1280 and phone width 390, the PNGs,
// captions.md, and board.pdf with one page per step (desktop and phone side by side, the caption beneath). See "A flow
// board" in README.md.
//
//   bun e2e/shots.ts --preview preview                      smoke/boards/preview.board.ts, on this checkout's preview
//   bun e2e/shots.ts --preview path/to/my.board.ts          any board file
//   bun e2e/shots.ts --base-url http://localhost:4100 --cookie 'chris portico_session=…' [--page 'held /held/…'] <board>
//   --out <folder>                                          default ~/portico-smoke/boards/<branch>/
//
// --preview uses this checkout's e2e/preview.sh: the one that is up, or one started for the run and stopped after it.
// --cookie and --page take what preview.sh prints after the word cookie or page. A step that fails (no such element,
// a page that doesn't answer 200) stops the run with the step's name and leaves no captions.md or board.pdf.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  type Browser,
  type BrowserContext,
  type Page,
  type Request,
  type Response,
  chromium,
} from "@playwright/test";
import {
  type Action,
  DESKTOP,
  OUTPUT_FILE,
  PHONE_SIZE,
  type ShotStep,
  type Target,
  BLOCK_PRODUCTION,
  boardHtml,
  captionsMarkdown,
  folderName,
  lockFolder,
  parseTarget,
  resolveBoard,
} from "./smoke/lib/board";

const e2e = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(e2e);
const ACTION_MS = 10_000;

function usage(problem: string): never {
  console.error(
    `shots: ${problem}\nUsage: bun e2e/shots.ts (--preview | --base-url <url> --cookie '<handle> <name>=<value>'…) [--page '<name> <path>'…] [--out <folder>] <board>`,
  );
  process.exit(2);
}

const git = (...args: string[]) =>
  spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" }).stdout?.trim() ?? "";

// The arguments: each of --base-url, --cookie and --page is one of preview.sh's lines.
let usePreview = false;
let out = "";
let boardArg = "";
const lines: string[] = [];
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i]!;
  const value = () => argv[++i] ?? usage(`${arg} needs a value.`);
  if (arg === "--preview") usePreview = true;
  else if (arg === "--out") out = value();
  else if (arg === "--base-url") lines.push(`url ${value()}`);
  else if (arg === "--cookie") lines.push(`cookie ${value()}`);
  else if (arg === "--page") lines.push(`page ${value()}`);
  else if (arg.startsWith("-")) usage(`unknown option ${arg}.`);
  else if (boardArg) usage("name one board file.");
  else boardArg = arg;
}
if (!boardArg) usage("name a board file, or a board in e2e/smoke/boards/ (preview).");
if (usePreview === lines.some((l) => l.startsWith("url ")))
  usage("give either --preview or --base-url.");
const boardFile = fs.existsSync(boardArg)
  ? path.resolve(boardArg)
  : path.join(e2e, "smoke", "boards", `${boardArg}.board.ts`);
if (!fs.existsSync(boardFile)) usage(`there is no board file ${boardArg}.`);

out = path.resolve(
  out ||
    path.join(
      os.homedir(),
      "portico-smoke",
      "boards",
      folderName(git("rev-parse", "--abbrev-ref", "HEAD"), git("rev-parse", "--short", "HEAD")),
    ),
);
// Never inside the repository: checked before the folder is made, and again on its real path (a link could lead there).
const inRepo = (dir: string) =>
  [repo, fs.realpathSync(repo)].some((r) => `${dir}/`.startsWith(`${r}/`));
if (inRepo(out)) usage(`boards never go inside the repository (${out}). Pick another --out.`);
fs.mkdirSync(out, { recursive: true });
out = fs.realpathSync(out);
if (inRepo(out)) usage(`boards never go inside the repository (${out}). Pick another --out.`);

// What runs at the end whatever happens: the browser closed, the half-made folder removed, a preview this run started
// stopped, and the output folder let go.
let browser: Browser | undefined;
let staging = "";
let unlock: (() => void) | undefined;
let stopPreview = false;
let interrupted = false;
async function cleanup(): Promise<void> {
  const closing = browser?.close().catch(() => {});
  browser = undefined;
  await Promise.race([closing, new Promise((done) => setTimeout(done, 5000))]);
  if (staging) fs.rmSync(staging, { recursive: true, force: true });
  staging = "";
  if (stopPreview) {
    stopPreview = false;
    spawnSync(path.join(e2e, "preview.sh"), ["stop"], { stdio: ["ignore", "ignore", "inherit"] });
  }
  // Last: the run that takes the folder next never meets a preview this run is still stopping.
  unlock?.();
  unlock = undefined;
}
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    interrupted = true;
    console.error("shots: interrupted, so no board was made.");
    void cleanup().then(() => process.exit(signal === "SIGINT" ? 130 : 143));
  });
}

try {
  // One run per output folder: a second one says which run holds it and stops, before it starts a preview.
  unlock = lockFolder(out);
  const board = (await import(boardFile)).default;
  if (usePreview) {
    // Started here only when its state file changes: a preview that was up already is used and left running.
    const stateFile = path.join(e2e, ".state", "preview");
    const read = () => (fs.existsSync(stateFile) ? fs.readFileSync(stateFile, "utf8") : "");
    const before = read();
    const started = spawnSync(path.join(e2e, "preview.sh"), [], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    });
    stopPreview = read() !== before && read() !== "";
    if (started.status !== 0) throw new Error("e2e/preview.sh did not start a preview.");
    lines.unshift(...started.stdout.split("\n"));
  }
  const target = parseTarget(lines.join("\n"));
  const { title, steps } = resolveBoard(board, target);

  // An earlier run's files go first, so a board in this folder is always this run's whole board. A .partial- folder
  // here is a run's that was killed outright: with the folder locked, no other run is using it.
  for (const name of fs.readdirSync(out)) {
    if (OUTPUT_FILE.test(name) || name.startsWith(".partial-"))
      fs.rmSync(path.join(out, name), { recursive: true, force: true });
  }
  staging = fs.mkdtempSync(path.join(out, ".partial-"));

  const commit = await fetch(`${target.url}/healthz`)
    .then((r) => r.json() as Promise<{ commit?: string }>)
    .then((h) => h.commit ?? "unknown")
    .catch(() => "unknown");
  const shown = path.relative(repo, boardFile).startsWith("..")
    ? boardFile
    : path.relative(repo, boardFile);
  const made = `Made with e2e/shots.ts from ${shown} on ${target.url} at commit ${commit}, ${new Date().toISOString().replace(/\.\d+Z$/, "Z")}. Each step at desktop width ${DESKTOP.width} and phone width ${PHONE_SIZE.width}.`;

  // Playwright's own signal handlers would end the process before the cleanup above: the handlers here close it. And
  // the browser can't reach production, through a link, a redirect or anything else: a step that tries fails.
  browser = await chromium.launch({
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    args: [BLOCK_PRODUCTION],
  });
  const pages = new Map<string | null, Page>();
  for (const step of steps) {
    let page = pages.get(step.as);
    if (!page) {
      page = await (await signedIn(browser, target, step.as)).newPage();
      pages.set(step.as, page);
    }
    console.error(
      `shots: ${step.number} of ${steps.length}: ${step.name} (${step.as ?? "not signed in"}, ${step.path})`,
    );
    await shoot(page, step, staging).catch(async (err: unknown) => {
      const failed = path.join(out, `failed-${step.desktop.replace(/-\d+\.png$/, ".png")}`);
      const saved = await page.screenshot({ path: failed }).then(
        () => `\nThe page as it was: ${failed}`,
        () => "",
      );
      throw new Error(
        `step ${step.number} "${step.name}" failed: ${err instanceof Error ? err.message : String(err)}${saved}`,
      );
    });
  }

  // The board: an HTML page beside the shots, printed by the same browser. Only a whole board leaves the staging folder.
  fs.writeFileSync(path.join(staging, "board.html"), boardHtml(title, made, steps));
  const printer = await (await browser.newContext()).newPage();
  await printer.goto(pathToFileURL(path.join(staging, "board.html")).href);
  await printer.waitForFunction(
    () => Array.from(document.images).every((img) => img.complete && img.naturalWidth > 0),
    null,
    { timeout: ACTION_MS },
  );
  await printer.pdf({
    path: path.join(staging, "board.pdf"),
    preferCSSPageSize: true,
    printBackground: true,
  });
  fs.writeFileSync(path.join(staging, "captions.md"), captionsMarkdown(title, made, steps));
  const files = [...steps.flatMap((s) => [s.desktop, s.phone]), "captions.md", "board.pdf"];
  for (const file of files) fs.renameSync(path.join(staging, file), path.join(out, file));
  console.log(
    `shots: ${steps.length} steps, ${steps.length * 2} screenshots, captions.md and board.pdf in ${out}`,
  );
} catch (err) {
  if (!interrupted) console.error(`shots: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await cleanup();
}

/** A browser for one person: their cookie for the target, or none for a visitor. */
async function signedIn(b: Browser, target: Target, as: string | null): Promise<BrowserContext> {
  const context = await b.newContext({
    baseURL: target.url,
    viewport: DESKTOP,
    deviceScaleFactor: 2,
  });
  const cookie = as === null ? undefined : target.cookies.get(as);
  if (cookie) await context.addCookies([{ ...cookie, url: target.url }]);
  return context;
}

/** One step: open the page, do what it says, and shoot it at desktop width and then, as it is, at phone width. */
async function shoot(page: Page, step: ShotStep, dir: string): Promise<void> {
  const refused: string[] = [];
  const watch = (res: Response) => {
    const status = res.status();
    if (
      res.request().isNavigationRequest() &&
      res.frame() === page.mainFrame() &&
      status !== 200 &&
      (status < 300 || status > 399)
    )
      refused.push(`${res.url()} answered ${status}`);
  };
  page.on("response", watch);
  try {
    await page.setViewportSize(DESKTOP);
    await page.goto(step.path);
    if (refused.length > 0) throw new Error(refused.join("; "));
    for (const action of step.do) await act(page, action);
    if (refused.length > 0) throw new Error(refused.join("; "));
    await settle(page);
    await page.screenshot({ path: path.join(dir, step.desktop), animations: "disabled" });
    await page.setViewportSize(PHONE_SIZE);
    await settle(page);
    await page.screenshot({ path: path.join(dir, step.phone), animations: "disabled" });
    if (refused.length > 0) throw new Error(refused.join("; "));
  } finally {
    page.off("response", watch);
  }
}

async function act(page: Page, action: Action): Promise<void> {
  if ("click" in action) {
    // A button (or link, radio, checkbox, tab) with that name comes first, wherever it is; text only when there is none.
    const name = { name: action.click, exact: true };
    const control = (["button", "link", "radio", "checkbox", "tab"] as const)
      .map((role) => page.getByRole(role, name))
      .reduce((all, one) => all.or(one))
      .filter({ visible: true });
    const text = page.getByText(action.click, { exact: true }).filter({ visible: true });
    const missing = () =>
      new Error(
        `no button, link, radio, checkbox, tab or text named "${action.click}" to click within ${ACTION_MS / 1000} s.`,
      );
    await control
      .or(text)
      .first()
      .waitFor({ timeout: ACTION_MS })
      .catch(() => {
        throw missing();
      });
    const target = (await control.count()) > 0 ? control.first() : text.first();
    await finished(page, () =>
      target.click({ timeout: ACTION_MS }).catch(() => {
        throw missing();
      }),
    );
  } else if ("fill" in action) {
    await page
      .getByLabel(action.fill, { exact: true })
      .filter({ visible: true })
      .first()
      .fill(action.with, { timeout: ACTION_MS })
      .catch(() => {
        throw new Error(`no box labelled "${action.fill}" to fill within ${ACTION_MS / 1000} s.`);
      });
  } else {
    await page
      .getByText(action.waitFor)
      .filter({ visible: true })
      .first()
      .waitFor({ timeout: ACTION_MS })
      .catch(() => {
        throw new Error(`the text "${action.waitFor}" did not show within ${ACTION_MS / 1000} s.`);
      });
  }
}

/**
 * Does `fn` (a click) and waits until the requests it started have finished, a page it led to included: a form that
 * sends and then moves on is shot once it has. The app's event stream never finishes and is not waited for.
 */
async function finished(page: Page, fn: () => Promise<void>): Promise<void> {
  const pending = new Set<Request>();
  const start = (req: Request) => {
    if (req.resourceType() !== "eventsource") pending.add(req);
  };
  const end = (req: Request) => pending.delete(req);
  page.on("request", start);
  page.on("requestfinished", end);
  page.on("requestfailed", end);
  try {
    await fn();
    const until = Date.now() + ACTION_MS;
    do await page.waitForTimeout(150);
    while (pending.size > 0 && Date.now() < until);
    if (pending.size > 0)
      throw new Error(
        `${[...pending][0]!.url()} was still loading ${ACTION_MS / 1000} s after the click.`,
      );
    await page.waitForLoadState("load");
  } finally {
    page.off("request", start);
    page.off("requestfinished", end);
    page.off("requestfailed", end);
  }
}

/** Fonts in, and a moment for the layout after a click or a new width. */
async function settle(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForTimeout(400);
}
