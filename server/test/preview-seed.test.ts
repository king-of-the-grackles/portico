import { describe, expect, test } from "bun:test";
import { PREVIEW_TASK, previewLines } from "../scripts/dev-seed";
import { callPerson, makePortico, PUBLIC_URL } from "./helpers";

// server/scripts/dev-seed.ts is what e2e/preview.sh starts. Run here on the current schema, so it can't drift again.
describe("the preview's seed", () => {
  test("prints the address, a cookie per person and the pages, and each page has its content", async () => {
    const p = makePortico({ setup: false });
    const lines = await previewLines(p);
    const word = (name: string) => lines.filter((line) => line.startsWith(`${name} `)).map((line) => line.slice(name.length + 1));

    expect(word("url")).toEqual([PUBLIC_URL]);
    expect(word("cookie").map((line) => line.split(" ")[0])).toEqual(["chris", "robert", "bill", "dana"]);
    expect(word("cookie").every((line) => /^\w+ portico_session=\S+$/.test(line))).toBe(true);
    expect(word("task")).toEqual([PREVIEW_TASK]);
    const pages = Object.fromEntries(word("page").map((line) => line.split(" ") as [string, string]));
    expect(Object.keys(pages)).toEqual(["today", "portico", "held", "question", "join"]);
    expect(p.settings.setupDone()).toBe(true);

    const chris = word("cookie")[0]!.split(" ")[1]!;
    const page = async (path: string) => {
      const res = await callPerson(p, chris, "GET", path);
      expect(res.status).toBe(200);
      return await res.text();
    };
    const today = await page(pages.today!);
    expect(today).toContain(PREVIEW_TASK);
    expect(today).toContain("Ship the announcement on Friday, or wait for the copy review?");
    expect(today).toContain("The press list");
    expect(await page(pages.portico!)).toContain("Launch");
    expect(await page(pages.held!)).toContain("May I have the press list for the launch?");
    expect(await page(pages.question!)).toContain("Ship on Friday");
    expect(await page(pages.join!)).toContain("atlas");

    // Robert's cookie is his: his Today has the finished deck task, and Chris's question isn't his to open.
    const robert = word("cookie")[1]!.split(" ")[1]!;
    expect(await (await callPerson(p, robert, "GET", "/")).text()).toContain("The investor deck");
    expect((await callPerson(p, robert, "GET", pages.question!)).status).toBe(404);
  });
});
