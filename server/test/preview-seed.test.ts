import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PREVIEW_HOST, PREVIEW_TASK, previewConfig, previewLines } from "../scripts/dev-seed";
import { verifyPassword } from "../src/core/accounts";
import { callPerson, makePortico, PASSWORD, PUBLIC_URL } from "./helpers";

// server/scripts/dev-seed.ts is what e2e/preview.sh starts. Run here on the current schema, so it can't drift again.
describe("the preview's seed", () => {
  test("prints the address, a cookie per person and the pages, and each page has its content", async () => {
    const p = makePortico({ setup: false });
    const lines = await previewLines(p);
    const word = (name: string) =>
      lines
        .filter((line) => line.startsWith(`${name} `))
        .map((line) => line.slice(name.length + 1));

    expect(word("url")).toEqual([PUBLIC_URL]);
    expect(word("cookie").map((line) => line.split(" ")[0])).toEqual([
      "chris",
      "robert",
      "bill",
      "dana",
    ]);
    expect(word("cookie").every((line) => /^\w+ portico_session=\S+$/.test(line))).toBe(true);
    expect(word("task")).toEqual([PREVIEW_TASK]);
    const pages = Object.fromEntries(
      word("page").map((line) => line.split(" ") as [string, string]),
    );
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

    // The tests' password is in the repository: nobody on the preview has it, so the cookies are the only way in.
    for (const person of p.people.list())
      expect(await verifyPassword(PASSWORD, p.people.passwordHash(person.id)!)).toBe(false);
  });

  test("listens on 127.0.0.1 whatever the environment says, makes its own key, and starts only on a new local data folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "portico-preview-"));
    // A signing key set, so loadConfig makes no signing.key and says nothing about one.
    const env = { PORTICO_DATA_DIR: dir, PORTICO_SIGNING_KEY: "a".repeat(64) };
    try {
      const config = previewConfig({ ...env, PORTICO_LISTEN_HOST: "0.0.0.0" });
      expect(PREVIEW_HOST).toBe("127.0.0.1");
      expect(config.listenHost).toBe(PREVIEW_HOST);
      expect(config.secretsKey).not.toBeNull();
      expect(previewConfig(env).secretsKey).not.toBe(config.secretsKey);
      expect(() =>
        previewConfig({ ...env, PORTICO_PUBLIC_URL: "https://portico.example.com" }),
      ).toThrow("for a Portico on this computer");
      expect(() => previewConfig({ ...env, PORTICO_DESCOPE_PROJECT_ID: "P2abcdefgh" })).toThrow(
        "local accounts",
      );
      writeFileSync(join(dir, "portico.db"), "");
      expect(() => previewConfig(env)).toThrow("exists already");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
