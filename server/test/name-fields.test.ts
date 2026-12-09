import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dashSpaces } from "../src/web/client/name-field";
import { callPerson, makePortico, signIn, workedExample } from "./helpers";

// Name fields: a space typed or pasted into an agent's name or a handle becomes a dash as it lands. The browser only
// saves the person a correction; the server refuses a name with a space as it always has.

const SRC = join(import.meta.dir, "..", "src");
const inputTags = (text: string) => [...text.matchAll(/<input\b[^>]*>/g)].map((found) => found[0]);

describe("a space in a name becomes a dash", () => {
  test("each run of spaces is one dash, and the caret stays after what was typed", () => {
    expect(dashSpaces("launch ", 7)).toEqual({ value: "launch-", caret: 7 });
    expect(dashSpaces("launch helper", 13)).toEqual({ value: "launch-helper", caret: 13 });
    // A space typed in the middle: the caret stays just after the new dash.
    expect(dashSpaces("launch helper", 7)).toEqual({ value: "launch-helper", caret: 7 });
    // A paste with several spaces, a tab or a no-break space in a row: one dash.
    expect(dashSpaces("my  new\t agent", 15)).toEqual({ value: "my-new-agent", caret: 12 });
    expect(dashSpaces("launch-helper", 3)).toEqual({ value: "launch-helper", caret: 3 });
  });

  test("every agent-name and handle field in the pages carries data-name-field, and no field for a person's name does", () => {
    const files = [...new Bun.Glob("**/*.ts").scanSync(SRC)].sort();
    const inputs = files.flatMap((file) =>
      inputTags(readFileSync(join(SRC, file), "utf8")).map((tag) => ({ file, tag })),
    );
    const named = inputs.filter(({ tag }) =>
      /\sname="handle"|\sdata-handle\b|data-input="(edit-name|handle-field)"|\sid="\$\{id\}" name="name"/.test(
        tag,
      ),
    );
    // The agent page, Settings' handle, the welcome page, both consent pages (which share one agent-name field): the
    // agent's name and the handle.
    expect(named.length).toBeGreaterThanOrEqual(6);
    expect(
      named
        .filter(({ tag }) => !/\sdata-name-field[\s>]/.test(tag))
        .map(({ file, tag }) => `${file}: ${tag}`),
    ).toEqual([]);
    const people = inputs.filter(({ tag }) => /\sautocomplete="name"/.test(tag));
    expect(people.length).toBeGreaterThan(3);
    expect(
      people
        .filter(({ tag }) => tag.includes("data-name-field"))
        .map(({ file, tag }) => `${file}: ${tag}`),
    ).toEqual([]);
  });

  test("the server still refuses an agent's name with a space", async () => {
    const p = makePortico();
    const w = await workedExample(p);
    const cookie = signIn(p, w.chris);
    const res = await callPerson(p, cookie, "PATCH", `/api/agents/${w.grok.agent.id}`, {
      name: "launch helper",
    });
    expect(res.status).toBe(400);
    expect(p.agents.get(w.grok.agent.id)?.name).toBe(w.grok.agent.name);
  });
});
