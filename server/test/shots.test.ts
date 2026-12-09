// e2e/shots.ts makes a flow board; the parts that need no browser are in e2e/smoke/lib/board.ts: reading the target's
// lines, checking a board file's steps against them, the folder name, and the board page and captions.md.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Target,
  BLOCK_PRODUCTION,
  LOCK_FILE,
  OUTPUT_FILE,
  boardHtml,
  lockFolder,
  captionsMarkdown,
  folderName,
  parseTarget,
  resolveBoard,
} from "../../e2e/smoke/lib/board";
import example from "../../e2e/smoke/boards/preview.board";
import { previewLines } from "../scripts/dev-seed";
import { makePortico } from "./helpers";

const lines = [
  "url http://localhost:4100/",
  "cookie chris portico_session=pw_abc=def",
  "cookie robert portico_session=pw_rob",
  "page today /",
  "page held /held/m1",
  "task Launch checklist for Friday",
].join("\n");

const board = (steps: unknown[]) => ({ title: "A board", steps });
const step = (over: Record<string, unknown> = {}) => ({
  name: "held",
  as: "chris",
  path: "{held}",
  says: "The message waits.",
  ...over,
});

describe("the target's lines (as e2e/preview.sh prints them)", () => {
  test("reads the address, a cookie per handle, and a value for each other word", () => {
    const t = parseTarget(lines);
    expect(t.url).toBe("http://localhost:4100");
    expect(t.cookies.get("chris")).toEqual({ name: "portico_session", value: "pw_abc=def" });
    expect([...t.cookies.keys()]).toEqual(["chris", "robert"]);
    expect(Object.fromEntries(t.values)).toEqual({
      today: "/",
      held: "/held/m1",
      task: "Launch checklist for Friday",
    });
  });

  test("refuses no address, a cookie without a value, and production", () => {
    expect(() => parseTarget("cookie chris portico_session=x")).toThrow("no url line");
    expect(() => parseTarget("url http://localhost:1\ncookie chris")).toThrow(
      '"cookie <name> <value>"',
    );
    expect(() => parseTarget("url http://localhost:1\ncookie chris token")).toThrow(
      "<name>=<value>",
    );
    for (const host of [
      "portico.chat",
      "app.portico.chat",
      "WWW.portico.chat",
      "app.portico.chat.",
    ])
      expect(() => parseTarget(`url https://${host}`)).toThrow("is production");
    expect(parseTarget("url https://dev.portico.chat").url).toBe("https://dev.portico.chat");
    // And the browser can't resolve them, so no link or redirect gets there either.
    for (const host of [
      "portico.chat",
      "www.portico.chat",
      "app.portico.chat",
      "app.portico.chat.",
    ])
      expect(BLOCK_PRODUCTION).toContain(`MAP ${host} ~NOTFOUND`);
    expect(BLOCK_PRODUCTION).not.toContain("dev.portico.chat");
  });
});

describe("a board file's steps", () => {
  const target: Target = parseTarget(lines);

  test("fill in each {word}, and name two screenshots per step", () => {
    const { title, steps } = resolveBoard(
      board([
        step({
          name: "today",
          path: "{today}",
          do: [{ waitFor: "{task}" }],
          says: "Today shows {task}.",
        }),
        step({ as: null, do: [{ click: "Allow" }, { fill: "Your answer", with: "" }] }),
      ]),
      target,
    );
    expect(title).toBe("A board");
    expect(steps.map((s) => [s.desktop, s.phone])).toEqual([
      ["01-today-1280.png", "01-today-390.png"],
      ["02-held-1280.png", "02-held-390.png"],
    ]);
    expect(steps[0]).toMatchObject({
      path: "/",
      do: [{ waitFor: "Launch checklist for Friday" }],
      says: "Today shows Launch checklist for Friday.",
    });
    expect(steps[1]).toMatchObject({
      as: null,
      path: "/held/m1",
      do: [{ click: "Allow" }, { fill: "Your answer", with: "" }],
    });
  });

  test("stop on the first problem, naming the step", () => {
    const wrong = (s: unknown[]) => () => resolveBoard(board(s), target);
    expect(() => resolveBoard({ steps: [] }, target)).toThrow("{ title, steps: [...] }");
    expect(wrong([])).toThrow("1 to 20 steps");
    expect(wrong([step({ name: "Held page" })])).toThrow(
      'Step 1 "Held page": a step\'s name is lower-case words',
    );
    expect(wrong([step(), step()])).toThrow('Step 2 "held": two steps have that name');
    expect(wrong([step({ as: "dana" })])).toThrow(
      '"as" is a handle the target has a cookie for (chris, robert)',
    );
    expect(wrong([step({ as: undefined })])).toThrow('"as" is a handle');
    expect(wrong([step({ path: "{question}" })])).toThrow(
      "{question} is not one of the target's words (today, held, task)",
    );
    expect(wrong([step({ path: "held" })])).toThrow(
      'the path is one on the target, starting with a single "/"',
    );
    expect(wrong([step({ path: "//portico.chat/sign-in" })])).toThrow(
      'not "//portico.chat/sign-in"',
    );
    expect(wrong([step({ says: " " })])).toThrow("the caption (says) is missing");
    expect(wrong([step({ do: [{ fill: "Answer" }] })])).toThrow(
      "action 1 is { click }, { fill, with } or { waitFor }, not { fill }",
    );
    expect(wrong([step({ do: [{ click: "" }] })])).toThrow("action 1 is missing");
  });

  test("the example board fits what the preview's seed prints", async () => {
    const seeded = parseTarget((await previewLines(makePortico({ setup: false }))).join("\n"));
    const { steps } = resolveBoard(example, seeded);
    expect(steps.map((s) => s.as)).toEqual([null, "chris", "chris", "chris", "chris", "robert"]);
    expect(steps.every((s) => s.path.startsWith("/") && !s.path.includes("{"))).toBe(true);
  });
});

describe("what a run leaves", () => {
  test("the folder is named after the branch, or the commit when there is none", () => {
    expect(folderName("agent/shots", "8c638d0")).toBe("agent-shots");
    expect(folderName("HEAD", "8c638d0")).toBe("8c638d0");
    expect(folderName("../x y", "8c638d0")).toBe("x-y");
  });

  test("an earlier run's files are known by name, and nothing else in the folder is", () => {
    for (const name of [
      "01-today-1280.png",
      "12-held-page-390.png",
      "captions.md",
      "board.pdf",
      "failed-02-held.png",
    ])
      expect(OUTPUT_FILE.test(name)).toBe(true);
    for (const name of [
      "notes.md",
      "01-today.png",
      "board.pdf.bak",
      "smoke.mp4",
      "01-today-1024.png",
    ])
      expect(OUTPUT_FILE.test(name)).toBe(false);
  });

  test("the board has a page per step with both shots and the caption, escaped; captions.md a row per step", () => {
    const { steps } = resolveBoard(
      board([step({ says: "Allow <b>this</b> & | that" }), step({ name: "today", path: "/" })]),
      parseTarget(lines),
    );
    const html = boardHtml("Chris's board", "Made here.", steps);
    expect(html.match(/<section>/g)?.length).toBe(2);
    expect(html).toContain('src="01-held-1280.png"');
    expect(html).toContain('src="01-held-390.png"');
    expect(html).toContain("Allow &#60;b&#62;this&#60;/b&#62; &#38; | that");
    expect(html).not.toContain("<b>this</b>");
    expect(html).toContain("step 2 of 2");
    const md = captionsMarkdown("Chris's board", "Made here.", steps);
    expect(md).toContain(
      "| 1 held | chris | /held/m1 | 01-held-1280.png | 01-held-390.png | Allow <b>this</b> & \\| that |",
    );
    expect(md.split("\n").filter((l) => l.startsWith("| 2 today"))).toHaveLength(1);
  });
});

describe("the output folder's lock: one run per folder", () => {
  const withFolder = async (fn: (dir: string) => void | Promise<void>) => {
    const dir = mkdtempSync(join(tmpdir(), "portico-shots-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const lock = (dir: string, n: number) => join(dir, `${LOCK_FILE}.${n}`);
  const pidIn = (dir: string, n: number) => readFileSync(lock(dir, n), "utf8").trim();
  // A PID that ran and has ended, as a run killed outright leaves behind.
  const gone = () => Bun.spawnSync(["true"]).pid;

  test("a second run is refused while the first runs, naming it, and gets the folder once it is let go", () =>
    withFolder((dir) => {
      const release = lockFolder(dir);
      expect(pidIn(dir, 1)).toBe(String(process.pid));
      expect(() => lockFolder(dir, process.pid + 1)).toThrow(
        `another shots run (PID ${process.pid}) is making a board in ${dir}`,
      );
      release();
      // Let go, the lock is empty and stays: the next run takes the next number, never one a run held.
      expect(pidIn(dir, 1)).toBe("");
      const second = lockFolder(dir, process.pid + 1);
      expect(readdirSync(dir)).toEqual([`${LOCK_FILE}.2`]);
      expect(pidIn(dir, 2)).toBe(String(process.pid + 1));
      second();
      // Nothing else is left: no half-written lock beside it.
      expect(readdirSync(dir)).toEqual([`${LOCK_FILE}.2`]);
    }));

  test("a lock left by a run that is gone is taken over with the next number, and the gone run's release removes nothing", () =>
    withFolder((dir) => {
      const dead = gone();
      writeFileSync(lock(dir, 1), `${dead}\n`);
      writeFileSync(lock(dir, 2), "");
      const release = lockFolder(dir);
      expect(readdirSync(dir)).toEqual([`${LOCK_FILE}.3`]);
      expect(pidIn(dir, 3)).toBe(String(process.pid));
      // Only the highest number counts: a lower one with a running PID in it is an old one.
      writeFileSync(lock(dir, 1), `${process.pid + 1}\n`);
      expect(() => lockFolder(dir, dead)).toThrow(`(PID ${process.pid})`);
      release();
      expect(pidIn(dir, 3)).toBe("");
    }));

  test(
    "runs that start at once on a gone run's lock and take turns: never two in the folder at once",
    () =>
      withFolder(async (dir) => {
        const board = join(import.meta.dir, "..", "..", "e2e", "smoke", "lib", "board.ts");
        // Each run tries until it has had the folder once: inside, it makes a marker no other run may have made, holds
        // the folder a moment, and lets go. A second run inside at the same time finds the marker there.
        const script = `
        const fs = await import("node:fs");
        const { lockFolder } = await import(${JSON.stringify(board)});
        const marker = ${JSON.stringify(join(dir, "inside"))};
        await Bun.sleep(Number(process.argv[2]) - Date.now());
        for (let tries = 0; tries < 400; tries++) {
          let release;
          try { release = lockFolder(${JSON.stringify(dir)}); } catch (e) {
            if (!String(e.message).startsWith("another shots run")) { console.log(e.message); process.exit(1); }
            await Bun.sleep(5 + Math.random() * 20);
            continue;
          }
          try { fs.writeFileSync(marker, String(process.pid), { flag: "wx" }); } catch { console.log("two runs in the folder"); process.exit(1); }
          await Bun.sleep(30);
          fs.rmSync(marker);
          release();
          console.log("had it");
          process.exit(0);
        }
        console.log("never had it");`;
        writeFileSync(lock(dir, 1), `${gone()}\n`);
        const at = String(Date.now() + 400);
        const runs = Array.from({ length: 8 }, () =>
          Bun.spawn(["bun", "-e", script, at], { stdout: "pipe" }),
        );
        const said = await Promise.all(
          runs.map(async (r) => (await new Response(r.stdout).text()).trim()),
        );
        expect(said).toEqual(Array(8).fill("had it"));
        // One lock file is left, empty: the last run's, let go.
        const left = readdirSync(dir);
        expect(left).toHaveLength(1);
        expect(readFileSync(join(dir, left[0]!), "utf8")).toBe("");
      }),
    30_000,
  );
});
