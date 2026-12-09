// What e2e/shots.ts makes a flow board from: the board file's steps, the target's lines (as e2e/preview.sh prints
// them), the board page that is printed to board.pdf, and the lock on the output folder. No browser here: plain
// functions, unit-tested in server/test/shots.test.ts.
import fs from "node:fs";
import path from "node:path";
import { PHONE } from "./captions";

/** A board file's default export: the steps of one proposed experience, each shot at desktop and at phone width. */
export interface Board {
  /** What the board shows, as its title. */
  title: string;
  steps: BoardStep[];
}

interface BoardStep {
  /** Names the screenshots, as a smoke flow's steps are named: lower-case words joined by hyphens. */
  name: string;
  /** Who is signed in: a handle the target has a cookie for, or null for a visitor who isn't signed in. */
  as: string | null;
  /** The page to open. `{held}` is the target's page called held, `{task}` its task (any line's word works). */
  path: string;
  /** What to do on the page before the shot, in order. */
  do?: Action[];
  /** The caption under the step: what the viewer should see. */
  says: string;
}

/**
 * `click`: the first button, link, radio, checkbox or tab named exactly that, or else text that reads exactly that.
 * `fill`: the box with that label gets `with`. `waitFor`: wait until that text shows somewhere on the page.
 */
export type Action = { click: string } | { fill: string; with: string } | { waitFor: string };

/** The Portico the board is made on, from lines as e2e/preview.sh prints them. */
export interface Target {
  url: string;
  /** Handle to cookie, `portico_session=<token>`. */
  cookies: Map<string, { name: string; value: string }>;
  /** What a `{word}` in a step stands for: each `page` line's path, and every other line's value by its word. */
  values: Map<string, string>;
}

export const DESKTOP = { width: 1280, height: 800 };
export const PHONE_SIZE = { width: PHONE.width, height: PHONE.height };
const MAX_STEPS = 20;
/** The same rule as a smoke flow's step names (smoke/lib/recorder.ts). */
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/** As in e2e/lib/env.ts: the live app. A board's clicks are a person's clicks, so it is never made there. */
const PRODUCTION_HOSTS = ["portico.chat", "www.portico.chat", "app.portico.chat"];
/** `app.portico.chat.` (a trailing dot) is the same host. */
const isProduction = (url: URL) =>
  PRODUCTION_HOSTS.includes(url.hostname.toLowerCase().replace(/\.+$/, ""));
/** Chromium's switch that makes the production hosts unknown to it, so no link, redirect or request gets there. */
export const BLOCK_PRODUCTION = `--host-resolver-rules=${PRODUCTION_HOSTS.flatMap((h) => [`MAP ${h} ~NOTFOUND`, `MAP ${h}. ~NOTFOUND`]).join(", ")}`;

/** Reads the lines e2e/preview.sh prints: `url`, `cookie <handle> <name>=<value>`, `page <name> <path>`, `task <subject>`. */
export function parseTarget(text: string): Target {
  const target: Target = { url: "", cookies: new Map(), values: new Map() };
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const [word, ...rest] = line.split(" ");
    const value = rest.join(" ").trim();
    if (!word || !value) throw new Error(`This target line has no value: "${line}".`);
    if (word === "url") {
      target.url = value.replace(/\/+$/, "");
    } else if (word === "cookie" || word === "page") {
      const space = value.indexOf(" ");
      const key = value.slice(0, space);
      const what = value.slice(space + 1).trim();
      if (space <= 0 || !what)
        throw new Error(`A ${word} line is "${word} <name> <value>", not "${line}".`);
      if (word === "page") {
        target.values.set(key, what);
      } else {
        const eq = what.indexOf("=");
        if (eq <= 0)
          throw new Error(
            `A cookie line is "cookie <handle> <name>=<value>", not "cookie ${key} …".`,
          );
        target.cookies.set(key, { name: what.slice(0, eq), value: what.slice(eq + 1) });
      }
    } else {
      target.values.set(word, value);
    }
  }
  if (!target.url)
    throw new Error("The target has no url line: give --base-url, or use --preview.");
  let url: URL;
  try {
    url = new URL(target.url);
  } catch {
    throw new Error(`The target's url is not an address: ${target.url}`);
  }
  if (isProduction(url))
    throw new Error(
      `${url.hostname} is production. A board clicks as a person would: it is never made there.`,
    );
  return target;
}

export interface ShotStep {
  number: number;
  name: string;
  as: string | null;
  path: string;
  do: Action[];
  says: string;
  desktop: string;
  phone: string;
}

/** Checks a board file's steps against the target and fills in each `{word}`. Throws, naming the step, on the first problem. */
export function resolveBoard(board: unknown, target: Target): { title: string; steps: ShotStep[] } {
  const b = board as Partial<Board> | undefined;
  if (!b || typeof b.title !== "string" || !b.title.trim() || !Array.isArray(b.steps)) {
    throw new Error(
      "A board file's default export is { title, steps: [...] } (see e2e/smoke/boards/preview.board.ts).",
    );
  }
  if (b.steps.length === 0 || b.steps.length > MAX_STEPS)
    throw new Error(`A board has 1 to ${MAX_STEPS} steps, not ${b.steps.length}.`);
  const seen = new Set<string>();
  const steps = b.steps.map((step, i): ShotStep => {
    const number = i + 1;
    const label = `Step ${number}${typeof step?.name === "string" ? ` "${step.name}"` : ""}`;
    const words = (text: string) =>
      text.replace(/\{([A-Za-z0-9_-]+)\}/g, (_, word: string) => {
        const value = target.values.get(word);
        if (value === undefined)
          throw new Error(
            `${label}: {${word}} is not one of the target's words (${[...target.values.keys()].join(", ") || "none"}).`,
          );
        return value;
      });
    const fill = (text: unknown, what: string): string => {
      if (typeof text !== "string" || !text.trim())
        throw new Error(`${label}: ${what} is missing.`);
      return words(text);
    };
    if (typeof step?.name !== "string" || !NAME.test(step.name))
      throw new Error(`${label}: a step's name is lower-case words joined by hyphens.`);
    if (seen.has(step.name)) throw new Error(`${label}: two steps have that name.`);
    seen.add(step.name);
    if (step.as !== null && (typeof step.as !== "string" || !target.cookies.has(step.as))) {
      throw new Error(
        `${label}: "as" is a handle the target has a cookie for (${[...target.cookies.keys()].join(", ") || "none"}), or null for a visitor.`,
      );
    }
    const path = fill(step.path, "the path");
    // "//host/…" is another site's address: a step only opens pages of the target.
    if (!path.startsWith("/") || new URL(path, target.url).origin !== new URL(target.url).origin)
      throw new Error(
        `${label}: the path is one on the target, starting with a single "/", not "${path}".`,
      );
    const actions = (step.do ?? []).map((action, j): Action => {
      const a = action as Record<string, unknown>;
      const what = `action ${j + 1}`;
      const keys = Object.keys(a ?? {})
        .sort()
        .join(",");
      if (keys === "click") return { click: fill(a.click, what) };
      if (keys === "waitFor") return { waitFor: fill(a.waitFor, what) };
      if (keys === "fill,with" && typeof a.with === "string")
        return { fill: fill(a.fill, what), with: words(a.with) };
      throw new Error(
        `${label}: ${what} is { click }, { fill, with } or { waitFor }, not { ${keys} }.`,
      );
    });
    const base = `${String(number).padStart(2, "0")}-${step.name}`;
    return {
      number,
      name: step.name,
      as: step.as,
      path,
      do: actions,
      says: fill(step.says, "the caption (says)"),
      desktop: `${base}-${DESKTOP.width}.png`,
      phone: `${base}-${PHONE_SIZE.width}.png`,
    };
  });
  return { title: b.title.trim(), steps };
}

/** The folder name for a branch: `agent/shots` is `agent-shots`. A detached checkout goes by its commit. */
export function folderName(branch: string, commit: string): string {
  const name = branch === "HEAD" || !branch ? commit : branch;
  return name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "") || "board";
}

/**
 * The files in an output folder that say which run is making a board there: `.shots.lock.<n>`, each holding a run's
 * PID, or nothing once that run let go. The one with the highest n is the lock; lower ones are left by runs that are gone.
 */
export const LOCK_FILE = ".shots.lock";

/**
 * Takes the output folder for the process `pid`, or throws naming the run that holds it: two runs in one folder would
 * delete each other's files. A lock whose run is gone (its PID no longer runs) is taken over by making the next
 * number, which only one run can do: two runs that both find the same gone run can't both take the folder. Returns
 * the release, which empties the lock while it is still this process's. It never removes it: the highest number only
 * grows, so no run can take a number again that another run already holds or held.
 */
export function lockFolder(dir: string, pid: number = process.pid): () => void {
  const file = (n: number) => path.join(dir, `${LOCK_FILE}.${n}`);
  const numbers = () =>
    fs
      .readdirSync(dir)
      .map((name) =>
        name.startsWith(`${LOCK_FILE}.`) && /^\d+$/.test(name.slice(LOCK_FILE.length + 1))
          ? Number(name.slice(LOCK_FILE.length + 1))
          : null,
      )
      .filter((n): n is number => n !== null)
      .sort((a, b) => a - b);
  const holder = (n: number) => {
    try {
      return Number.parseInt(fs.readFileSync(file(n), "utf8"), 10) || null;
    } catch {
      return null;
    }
  };
  const release = (n: number) => () => {
    if (holder(n) === pid) fs.writeFileSync(file(n), "");
  };
  // Written whole beside it and then linked into place, which fails when that number is taken: never a lock without a PID.
  const mine = path.join(dir, `${LOCK_FILE}-${pid}`);
  fs.writeFileSync(mine, `${pid}\n`);
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      const seen = numbers();
      const top = seen.at(-1);
      if (top !== undefined) {
        const other = holder(top);
        if (other === pid) return release(top);
        if (other !== null && running(other))
          throw new Error(
            `another shots run (PID ${other}) is making a board in ${dir}. Wait for it to finish, or give this run another --out.`,
          );
      }
      const next = (top ?? 0) + 1;
      try {
        fs.linkSync(mine, file(next));
      } catch (err) {
        if ((err as { code?: string }).code === "EEXIST") continue;
        throw err;
      }
      // A run that looked later and took a higher number holds the folder: this number was a stale look.
      if (numbers().some((n) => n > next)) {
        fs.rmSync(file(next), { force: true });
        continue;
      }
      for (const n of seen) fs.rmSync(file(n), { force: true });
      return release(next);
    }
    throw new Error(
      `could not take ${dir} for this run: remove its ${LOCK_FILE}.* files if no shots run is making a board there.`,
    );
  } finally {
    fs.rmSync(mine, { force: true });
  }
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it runs, as someone else.
    return (err as { code?: string }).code === "EPERM";
  }
}

/** What the shots' run leaves in its folder: an earlier run's files are cleared first, so none passes for this run's. */
export const OUTPUT_FILE =
  /^(\d{2}-[a-z0-9-]+-(1280|390)\.png|captions\.md|board\.pdf|failed-\d{2}-[a-z0-9-]+\.png)$/;

/** The shots' height on the page: desktop and phone side by side fill the 277 mm between A4 landscape's margins. */
const IMAGE_MM = 130;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const who = (as: string | null) => (as === null ? "nobody signed in" : `signed in as ${as}`);

/** The page printed to board.pdf: one A4 landscape page per step, desktop and phone side by side, the caption beneath. */
export function boardHtml(title: string, made: string, steps: ShotStep[]): string {
  const rows = steps.map(
    (s) => `<section>
  <header><b>${esc(title)}</b> · step ${s.number} of ${steps.length} · ${esc(s.name)}</header>
  <div class="shots">
    <figure><img class="desktop" src="${esc(s.desktop)}" alt=""><figcaption>Desktop, ${DESKTOP.width} wide</figcaption></figure>
    <figure><img class="phone" src="${esc(s.phone)}" alt=""><figcaption>Phone, ${PHONE_SIZE.width} wide</figcaption></figure>
  </div>
  <p class="says">${esc(s.says)}</p>
  <p class="where">${esc(who(s.as))} · ${esc(s.path)}</p>
  <p class="made">${esc(made)}</p>
</section>`,
  );
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
  @page { size: A4 landscape; margin: 10mm; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 11pt/1.4 system-ui, -apple-system, "Segoe UI", Helvetica, Arial, sans-serif; color: #1f1f1f; }
  section { break-after: page; }
  section:last-child { break-after: auto; }
  header { font-size: 9pt; color: #555; margin-bottom: 4mm; }
  .shots { display: flex; gap: 8mm; align-items: flex-start; }
  figure { margin: 0; }
  figcaption { font-size: 8pt; color: #777; margin-top: 1mm; }
  img { display: block; height: ${IMAGE_MM}mm; border: 0.3mm solid #ccc; border-radius: 1.5mm; }
  .desktop { width: ${(IMAGE_MM * DESKTOP.width) / DESKTOP.height}mm; }
  .phone { width: ${((IMAGE_MM * PHONE_SIZE.width) / PHONE_SIZE.height).toFixed(1)}mm; }
  .says { font-size: 14pt; margin: 4mm 0 1mm; max-width: 250mm; }
  .where { font-size: 9pt; color: #777; margin: 0; }
  .made { font-size: 8pt; color: #999; margin: 2mm 0 0; }
</style></head>
<body>
${rows.join("\n")}
</body></html>
`;
}

/** captions.md: a line per step, the same captions as the board, with the files. */
export function captionsMarkdown(title: string, made: string, steps: ShotStep[]): string {
  const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ");
  return [
    `# ${title}`,
    "",
    made,
    "",
    "| Step | Who | Page | Desktop | Phone | What the viewer should see |",
    "| --- | --- | --- | --- | --- | --- |",
    ...steps.map(
      (s) =>
        `| ${s.number} ${s.name} | ${s.as ?? "not signed in"} | ${cell(s.path)} | ${s.desktop} | ${s.phone} | ${cell(s.says)} |`,
    ),
    "",
  ].join("\n");
}
