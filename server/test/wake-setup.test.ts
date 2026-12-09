import { describe, expect, test } from "bun:test";
import type { AgentPageData } from "../src/api/agents";
import { EventSubscriptions } from "../src/core/events";
import {
  grokBotWakeSteps,
  WAKE_CONFIRM,
  wakeNote,
  wakeStateOf,
  wakeSteps,
} from "../src/core/wake-setup";
import { SERVER_INSTRUCTIONS, SKILLS_INSTRUCTIONS } from "../src/agent-api/mcp";
import { joinSkill } from "../src/skills";
import { INVITES, joinSteps, pastedLinkIntro } from "../src/web/join-page";
import { shareSteps } from "../src/web/share";
import { MAX_WAKE_TESTS_PER_HOUR } from "../src/core/wake-urls";
import { wakeLine } from "../src/web/client/render/agent";
import {
  addAppAgent,
  addComputer,
  addOwner,
  addSession,
  askToJoin,
  callAs,
  callPerson,
  copyProblems,
  DAY,
  fakeWebhooks,
  finishJoin,
  flush,
  HOUR,
  makePortico,
  MINUTE,
  openSessionStream,
  PUBLIC_URL,
  signIn,
} from "./helpers";

const HOOK = "https://api.x.ai/routines/r_123/fire";

async function setup(answer?: Parameters<typeof fakeWebhooks>[0]) {
  const hooks = fakeWebhooks(answer);
  const p = makePortico({ webhooks: hooks });
  const chris = await addOwner(p);
  return { p, hooks, chris, cookie: signIn(p, chris) };
}

const tool = async (
  p: ReturnType<typeof makePortico>,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
) => {
  const res = await callAs(p, { token }, "POST", "/mcp", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  const body = (await res.json()) as { result: { isError?: boolean; content: { text: string }[] } };
  return body.result;
};

describe("wake-ups are the last step of joining", () => {
  test("the answer that hands over the token says wake-ups are off, and carries the step in full, in the app's words", async () => {
    const { p, cookie } = await setup();
    const asked = await askToJoin(p, { kind: "agent", name: "grok", client: "grok-bot" });
    const joined = await finishJoin(p, cookie, asked, { name: "grok" });
    expect(typeof joined.token).toBe("string");
    expect(joined.wake).toEqual({ on: false, how: "none", tested: false, schedule_minutes: null });
    expect(joined.next).toStartWith(
      "Joining isn't finished: wake-ups aren't on for this agent yet",
    );
    expect(joined.next).toContain(WAKE_CONFIRM);
    expect(joined.next).toContain(
      `Call PUT ${PUBLIC_URL}/api/agent/wake with the agent's token and {"url": "<trigger address>"}`,
    );
    // Muse has no webhook trigger: its polling script reads a waiting address, and a 10-minute task is the fallback.
    const muse = await finishJoin(
      p,
      cookie,
      await askToJoin(p, { kind: "agent", name: "muse", client: "muse" }),
      { name: "muse" },
    );
    expect(muse.next).toContain(
      `With your person's yes, call PUT ${PUBLIC_URL}/api/agent/beacon with the agent's token and {}`,
    );
    expect(muse.next).toContain(
      `If a polling script is not available: call DELETE ${PUBLIC_URL}/api/agent/beacon (or waiting_address with action "off" over MCP), then create a repeating scheduled task (cron) that runs every 10 minutes`,
    );
    expect(muse.next).toContain(`{"schedule_minutes": 10}`);
    expect(muse.next).not.toMatch(/webhook|trigger key/);
    expect(joined.next).toContain(`${PUBLIC_URL}/join#wake`);
    expect(copyProblems(joined.next)).toEqual([]);
  });

  test("every inbox check and agent list repeats the step until a wake went through, then stops", async () => {
    const { p, hooks, chris } = await setup();
    const grok = addAppAgent(p, chris, "grok", { kind: "grok-bot" });
    const inbox = async () =>
      (await (await callAs(p, grok, "GET", "/api/agent/inbox")).json()) as Record<string, any>;
    const before = await inbox();
    expect(before.wake).toEqual({ on: false, how: "none", tested: false, schedule_minutes: null });
    expect(before.wake_note).toStartWith("Joining isn't finished");
    expect(
      ((await (await callAs(p, grok, "GET", "/api/agent/agents")).json()) as Record<string, any>)
        .wake_note,
    ).toBe(before.wake_note);
    expect(
      ((await (await callAs(p, grok, "GET", "/api/agent/wake")).json()) as Record<string, any>)
        .wake_note,
    ).toBe(before.wake_note);
    // Over MCP the same step, in the words for the tools, as text an app reads without parsing.
    const checked = await tool(p, grok.token, "check_inbox");
    expect(checked.content[0]!.text).toContain(
      "No new messages.\n\nJoining isn't finished: wake-ups aren't on for this agent yet",
    );

    const set = (await (
      await callAs(p, grok, "PUT", "/api/agent/wake", { url: HOOK, key: "k_1" })
    ).json()) as Record<string, any>;
    expect(set.wake).toMatchObject({ host: "api.x.ai", test: "ok", on: true, tested: true });
    expect(set.wake_note).toBeUndefined();
    expect(hooks.sent).toHaveLength(1);
    const after = await inbox();
    expect(after.wake).toEqual({ on: true, how: "wake_url", tested: true, schedule_minutes: null });
    expect(after.wake_note).toBeUndefined();
    expect((await tool(p, grok.token, "check_inbox")).content[0]!.text).toBe("No new messages.");
  });

  test("a test wake that fails says why, wake-ups stay off, and the agent's page says so", async () => {
    const { p, chris, cookie } = await setup(() => ({ status: 401, body: "" }));
    const grok = addAppAgent(p, chris, "grok", { kind: "grok-bot" });
    const set = (await (
      await callAs(p, grok, "PUT", "/api/agent/wake", { url: HOOK, key: "wrong" })
    ).json()) as Record<string, any>;
    expect(set.wake).toMatchObject({
      host: "api.x.ai",
      test: "http_401",
      on: false,
      problem: "http_401",
    });
    expect(set.wake_note).toContain("the last wake didn't get through (http_401)");
    expect(JSON.stringify(set)).not.toContain('wrong"');
    const page = (await (
      await callPerson(p, cookie, "GET", `/api/agents/${grok.agent.id}`)
    ).json()) as Record<string, unknown>;
    expect(page).toMatchObject({ woken: false, wake: { lastStatus: "http_401" } });
  });

  test("an app that can't be woken states its schedule: the reminder stops, and the schedule shows", async () => {
    const { p, chris, cookie } = await setup();
    const muse = addAppAgent(p, chris, "muse");
    const said = (await (
      await callAs(p, muse, "PUT", "/api/agent/wake", { schedule_minutes: 30 })
    ).json()) as Record<string, any>;
    expect(said).toEqual({
      wake: { on: false, how: "schedule", tested: false, schedule_minutes: 30 },
    });
    const page = (await (
      await callPerson(p, cookie, "GET", `/api/agents/${muse.agent.id}`)
    ).json()) as Record<string, unknown>;
    expect(page).toMatchObject({ woken: false, checkMinutes: 30 });
    // The tool does the same, and 0 takes the statement back.
    const dot = addAppAgent(p, chris, "dot", { kind: "dots" });
    expect(
      JSON.parse(
        (await tool(p, dot.token, "set_inbox_schedule", { minutes: 30 })).content[0]!.text,
      ),
    ).toEqual(said);
    expect(
      JSON.parse((await tool(p, dot.token, "set_inbox_schedule", { minutes: 0 })).content[0]!.text)
        .wake.how,
    ).toBe("none");
    for (const minutes of [1, 2.5, 100_000, "30"]) {
      expect(
        (await callAs(p, muse, "PUT", "/api/agent/wake", { schedule_minutes: minutes })).status,
      ).toBe(400);
    }
  });

  test("test wakes are capped for one agent, so setting address after address tells nothing more", async () => {
    const { p, hooks, chris } = await setup();
    const grok = addAppAgent(p, chris, "grok", { kind: "grok-bot" });
    const set = async (n: number) =>
      (await (
        await callAs(p, grok, "PUT", "/api/agent/wake", {
          url: `https://host-${n}.example.com/fire`,
          key: "k_1",
        })
      ).json()) as Record<string, any>;
    for (let n = 0; n < MAX_WAKE_TESTS_PER_HOUR; n++) expect((await set(n)).wake.test).toBe("ok");
    const capped = await set(99);
    // The address is saved, nothing was posted to it, and the answer says the test didn't run.
    expect(capped.wake).toMatchObject({
      host: "host-99.example.com",
      test: "not_tested",
      on: true,
      tested: false,
    });
    expect(hooks.sent).toHaveLength(MAX_WAKE_TESTS_PER_HOUR);
    expect(hooks.sent.map((req) => req.url)).not.toContain("https://host-99.example.com/fire");
  });

  test("a message after the test wake still wakes the agent", async () => {
    const { p, hooks, chris } = await setup();
    const grok = addAppAgent(p, chris, "grok", { kind: "grok-bot" });
    const muse = addAppAgent(p, chris, "muse");
    await callAs(p, grok, "PUT", "/api/agent/wake", { url: HOOK, key: "k_1" });
    p.messages.send(p.agents.require(muse.agent.id), {
      to: "grok",
      subject: "Ping",
      text: "Hello",
    });
    await flush();
    expect(hooks.sent.map((req) => JSON.parse(req.body).portico.event)).toEqual([
      "wake.test",
      "message.received",
    ]);
  });
});

describe("a Grok Bot sets wake-ups up with nothing pasted", () => {
  /** What a text asks for that it never may: a key, or anything copied or pasted. "never a key" and "no key" ask for none. */
  const asks = (text: string) =>
    text.replace(/never a key|no key/gi, "").match(/\bkeys?\b|past(e|ing)|cop(y|ie[sd])/gi) ?? [];
  const plain = (page: string) =>
    page
      .replace(/<[^>]+>/g, "")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'");
  /** The five steps, each whole and in order, and nothing in the text that asks for a key or a paste. */
  const walks = (text: string, type: "app" | "connector") => {
    let from = 0;
    for (const step of grokBotWakeSteps({ publicUrl: PUBLIC_URL, type })) {
      const at = text.indexOf(step, from);
      expect(at, `the step "${step.slice(0, 50)}…", in order`).toBeGreaterThanOrEqual(from);
      from = at + step.length;
    }
    expect(asks(text)).toEqual([]);
  };

  test("the five steps: routine, address only, secret from a private file, test, one line to the person", () => {
    for (const type of ["app", "connector"] as const) {
      const steps = grokBotWakeSteps({ publicUrl: PUBLIC_URL, type });
      for (const [i, words] of [
        /routine with a webhook trigger.*check_inbox/,
        /address only, never a key/,
        /private file.*set_sender_secret.*header name.*delete the file.*Never repeat the secret/,
        /again: the same address only.*test wake/,
        /Tell the person in one line/,
      ].entries()) {
        expect(steps[i]).toMatch(words);
      }
      expect(steps).toHaveLength(5);
      expect(copyProblems(steps.join(" "))).toEqual([]);
    }
  });

  test("every surface walks the steps, and none asks for a key or a paste: next, wake_note, the tools, the join page and the join skill", async () => {
    const { p, chris, cookie } = await setup();
    const joined = await finishJoin(
      p,
      cookie,
      await askToJoin(p, { kind: "agent", name: "grok", client: "grok-bot" }),
      { name: "grok" },
    );
    walks(joined.next, "app");
    const grok = addAppAgent(p, chris, "grok-two", { kind: "grok-bot" });
    // Before anything is registered, GET /wake names this path, and so do the inbox and the tools.
    const note = (
      (await (await callAs(p, grok, "GET", "/api/agent/wake")).json()) as { wake_note: string }
    ).wake_note;
    walks(note, "app");
    expect(note.replace(WAKE_CONFIRM, "")).not.toMatch(/url and key|trigger key|schedule/i);
    walks((await tool(p, grok.token, "check_inbox")).content[0]!.text, "app");
    walks(
      wakeNote(
        {
          on: false,
          how: "none",
          tested: false,
          scheduleMinutes: null,
          problem: null,
          stopped: null,
          turnedOff: null,
        },
        { publicUrl: PUBLIC_URL, kind: "grok-bot", type: "connector" },
      )!,
      "connector",
    );
    const listed = (await (
      await callAs(p, grok, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" })
    ).json()) as { result: { tools: { name: string; description: string }[] } };
    const described = listed.result.tools.find((t) => t.name === "set_wake_url")!.description;
    walks(
      described
        .slice(described.indexOf("In Grok Bot:"), described.indexOf("Replaces any earlier"))
        .replaceAll(" /api/agent", ` ${PUBLIC_URL}/api/agent`),
      "connector",
    );
    const page = String(await joinSteps({ publicUrl: PUBLIC_URL, pluginSource: null }));
    walks(plain(/<ol id="wake-grok-bot">(.*?)<\/ol>/s.exec(page)![1]!), "app");
    const skill = (await joinSkill(PUBLIC_URL, null)).replace(/[`\\]/g, "");
    walks(
      skill.slice(
        skill.indexOf("does these five steps"),
        skill.indexOf("Any other app with a webhook trigger"),
      ),
      "app",
    );
  });

  test("not on yet: two calm lines with the one next step, at each point where setup can stand", async () => {
    const { p, hooks, chris, cookie } = await setup(() => ({ status: 401, body: "" }));
    const grok = addAppAgent(p, chris, "grok", { kind: "grok-bot" });
    const put = async (body: Record<string, unknown>) =>
      (await (await callAs(p, grok, "PUT", "/api/agent/wake", body)).json()) as Record<string, any>;
    const calm = (note: string) => {
      expect(note.split("\n")).toHaveLength(2);
      expect(note.match(/Next: /g)).toHaveLength(1);
      expect(note.split("\n")[1]).toStartWith("Next: ");
      expect(note).toContain("etup goes on");
      expect(note).not.toMatch(/Joining isn't finished|fail|refused|wrong|error|!/i);
      expect(asks(note)).toEqual([]);
      expect(copyProblems(note)).toEqual([]);
    };
    // The secret was handed over and isn't on the routine yet, and then the test wake is refused: the same one step.
    const issued = await put({ url: HOOK });
    calm(issued.wake_note);
    expect(issued.wake_note).toContain("set_sender_secret");
    expect(issued.wake_note).not.toContain(issued.wake.signing_secret);
    expect((await put({ url: HOOK })).wake_note).toBe(issued.wake_note);
    // The agent's page says so to the person, calmly, with nothing to do.
    const page = (await (
      await callPerson(p, cookie, "GET", `/api/agents/${grok.agent.id}`)
    ).json()) as AgentPageData;
    const line = wakeLine({ ...page, agent: { ...page.agent, mine: true } }, PUBLIC_URL).replace(
      /<[^>]+>/g,
      "",
    );
    expect(line).toBe(
      "Wake-ups aren't on yet. grok is still setting wake-ups up, and the next step is the test wake. Nothing to do here.",
    );
    // A key the person typed by hand that the routine refuses: the next step is Portico's own secret, not another key.
    await callPerson(p, cookie, "PUT", `/api/agents/${grok.agent.id}/wake`, {
      url: HOOK,
      key: "typed-by-hand",
    });
    p.messages.send(p.agents.require(addAppAgent(p, chris, "muse").agent.id), {
      to: "grok",
      subject: "Ping",
      text: "Hello",
    });
    await flush();
    const refused = (
      (await (await callAs(p, grok, "GET", "/api/agent/wake")).json()) as { wake_note: string }
    ).wake_note;
    calm(refused.replace("(http_401)", ""));
    expect(refused).toContain("new_secret: true");
    // Wake-ups that worked and stopped: the same one step.
    hooks.answer = () => ({ status: 200, body: "" });
    await put({ url: HOOK, new_secret: true });
    expect((await put({ url: HOOK })).wake).toMatchObject({ test: "ok", on: true });
    hooks.answer = () => ({ status: 401, body: "" });
    p.messages.send(p.agents.require(addAppAgent(p, chris, "duet").agent.id), {
      to: "grok",
      subject: "Ping",
      text: "Hello",
    });
    await flush();
    const stopped = (
      (await (await callAs(p, grok, "GET", "/api/agent/wake")).json()) as { wake_note: string }
    ).wake_note;
    expect(stopped).toStartWith("Wake-ups stopped on ");
    calm(stopped.replace("(http_401)", ""));
  });
});

describe("the agent's page says when an agent isn't woken", () => {
  const data = (o: {
    agent: Record<string, unknown>;
    woken?: boolean;
    checkMinutes?: number | null;
  }) => {
    const agent: Record<string, unknown> = {
      label: "dotsie",
      display: "dotsie",
      mine: true,
      type: "app",
      revokedAt: null,
    };
    return {
      woken: false,
      checkMinutes: null,
      ...o,
      agent: Object.assign(agent, o.agent),
    } as unknown as AgentPageData;
  };
  const text = (html: string) => html.replace(/<[^>]+>/g, "");

  test("with the one line that fixes it, until wake-ups are on", () => {
    const line = wakeLine(data({ agent: {} }), "https://app.portico.chat");
    expect(text(line)).toBe(
      "Not getting new messages automatically. To fix: tell dotsie Finish joining Portico: set up wake-ups, as https://app.portico.chat/join#wake says.",
    );
    expect(copyProblems(text(line))).toEqual([]);
    expect(wakeLine(data({ agent: {}, woken: true }), "")).toBe("");
  });

  test("with the schedule, for an app that can't be woken", () => {
    const line = text(wakeLine(data({ agent: {}, checkMinutes: 30 }), ""));
    expect(line).toBe(
      "Not getting new messages automatically. dotsie checks for messages every 30 minutes, because the app can't be woken. A message can wait that long.",
    );
    expect(copyProblems(line)).toEqual([]);
  });

  test("never for a session, another person's agent or a revoked one", () => {
    expect(wakeLine(data({ agent: { type: "session" } }), "")).toBe("");
    expect(wakeLine(data({ agent: { mine: false } }), "")).toBe("");
    expect(wakeLine(data({ agent: { revokedAt: "2026-11-20T00:00:00.000Z" } }), "")).toBe("");
  });
});

describe("every app's wake steps, on every surface: what the setup is, and the person's yes first", () => {
  /** The wording two agents refused as an untrusted instruction: set wake-ups up at once, without asking the person. */
  const PRESSURE =
    /\b(do (this|the step|it) (now|right away)|right after connecting|without waiting to be asked|without (the person's |the user's )?help|right away, without)\b/i;
  const NONE = {
    on: false,
    how: "none",
    tested: false,
    scheduleMinutes: null,
    problem: null,
    stopped: null,
    turnedOff: null,
  } as const;
  const plain = (page: unknown) =>
    String(page)
      .replace(/<[^>]+>/g, " ")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'");
  const u = PUBLIC_URL;
  /** Grok Bot's five steps, word for word as #91 left them: only the line around them changed. */
  const GROK_BOT = (check: string, set: string, status: string) => [
    `Make a routine with a webhook trigger, with the instruction to ${check} and handle each message as the frame around the message says.`,
    `Call ${set}: the trigger's address only, never a key. Portico answers once with wake.signing_secret and wake.signature_header.`,
    "Write the secret to a private file, set it on the routine with the routine tool's set_sender_secret action and the header name from wake.signature_header, then delete the file. Never repeat the secret in the chat or to the person.",
    `Call ${set} again: the same address only. Portico sends a signed test wake, and wake.test "ok" means wake-ups are on.`,
    `Tell the person in one line that Portico now wakes this agent when a message arrives.${status}`,
  ];

  test("no surface says to set this up now or without the person; Muse and Claude Duet never a webhook; Grok Bot's steps unchanged", async () => {
    const { p, chris, cookie } = await setup();
    const texts: Record<string, string> = {};
    for (const kind of ["grok-bot", "muse", "claude-duet", "dots", "other"] as const) {
      for (const type of ["app", "connector"] as const) {
        texts[`${kind} ${type} steps`] = wakeSteps({ publicUrl: u, kind, type }).join(" ");
        texts[`${kind} ${type} wake_note`] = wakeNote(NONE, { publicUrl: u, kind, type })!;
        expect(texts[`${kind} ${type} wake_note`]).toContain(WAKE_CONFIRM);
      }
      texts[`${kind} next`] = (
        await finishJoin(
          p,
          cookie,
          await askToJoin(p, { kind: "agent", name: `${kind}-a`, client: kind }),
          { name: `${kind}-a` },
        )
      ).next;
      texts[`${kind} check_inbox`] = (
        await tool(p, addAppAgent(p, chris, `${kind}-b`, { kind }).token, "check_inbox")
      ).content[0]!.text;
    }
    const page = String(await joinSteps({ publicUrl: u, pluginSource: null }));
    texts["join page"] = plain(page);
    texts["pasted link"] = plain(pastedLinkIntro());
    texts["join page, whole"] = plain(await (await p.app.request("/join")).text());
    texts.invites = INVITES.map((i) => i.say).join(" ");
    texts["join skill"] = await joinSkill(u, null);
    texts["share page"] = plain(shareSteps({ publicUrl: u }));
    texts.instructions = `${SERVER_INSTRUCTIONS} ${SKILLS_INSTRUCTIONS}`;
    const listed = (await (
      await callAs(p, addAppAgent(p, chris, "lister"), "POST", "/mcp", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      })
    ).json()) as { result: { tools: { description: string }[] } };
    texts.tools = listed.result.tools.map((t) => t.description).join(" ");
    texts.openapi = await (await p.app.request("/api/agent/openapi.json")).text();
    for (const [where, text] of Object.entries(texts)) {
      expect(text, where).not.toMatch(PRESSURE);
      for (const sentence of text.split(/(?<=[.:;])\s+/).filter((s) => /Muse|Duet/.test(s))) {
        expect(sentence, where).not.toMatch(
          /webhook trigger does this|\b(is|are|be|gets?) woken\b|\bwakes (Muse|Claude Duet)\b/i,
        );
      }
      // A line that calls every listed agent one Portico can wake says it of Muse and Claude Duet too.
      expect(text, where).not.toMatch(/agents (it|Portico) can wake/i);
    }
    // Nothing outside can start Muse or Claude Duet: Muse polls its waiting address, and Claude Duet's routine checks hourly.
    for (const kind of ["muse", "claude-duet"] as const) {
      const own = [
        `${kind} app steps`,
        `${kind} connector steps`,
        `${kind} next`,
        `${kind} check_inbox`,
      ]
        .map((k) => texts[k])
        .join(" ");
      expect(own).not.toMatch(/webhook|can be woken|trigger/i);
      expect(copyProblems(own)).toEqual([]);
    }
    const duetOnPage = plain(/<ol id="wake-claude-duet">(.*?)<\/ol>/s.exec(page)![1]);
    expect(duetOnPage).toContain("every 60 minutes");
    expect(duetOnPage).toContain(`{"schedule_minutes": 60}`);
    expect(duetOnPage).not.toMatch(/webhook/i);
    expect(texts["claude-duet connector steps"]).toContain(
      "call set_inbox_schedule with minutes: 60",
    );
    expect(texts.invites).not.toMatch(/Duet[^.]*can be woken/);
    expect(texts["join page, whole"]).toContain(
      "Muse checks about once a minute through a waiting address; Claude Duet checks on a schedule.",
    );
    // A Dot subscribes to message.received itself, with no key, and says which name it connected as.
    expect(texts["dots connector steps"]).toMatch(
      /subscribe this Dot to Portico's message\.received event.*No key or secret is needed/,
    );
    expect(texts["dots connector steps"]).toContain("which agent name you connected as");
    expect(texts["join page"]).toContain("a pasted join link alone doesn't connect a Dot");
    expect(texts["join page"]).not.toMatch(/answered (right away|automatically)/);
    expect(grokBotWakeSteps({ publicUrl: u, type: "connector" })).toEqual(
      GROK_BOT(
        "call check_inbox",
        "set_wake_url with url",
        " Then call portico_status once: the answer confirms to the person that this agent is on Portico.",
      ),
    );
    expect(grokBotWakeSteps({ publicUrl: u, type: "app" })).toEqual(
      GROK_BOT(
        `call GET ${u}/api/agent/inbox (or check_inbox over MCP)`,
        `PUT ${u}/api/agent/wake with the agent's token and {"url": "<trigger address>"} (or set_wake_url over MCP)`,
        "",
      ),
    );
  });

  test("Muse on every surface: the person's yes first, the waiting address only in a private file, the fallback in one line", async () => {
    const { p, chris, cookie } = await setup();
    const steps = (type: "app" | "connector") => wakeSteps({ publicUrl: u, kind: "muse", type });
    const page = plain(await joinSteps({ publicUrl: u, pluginSource: null }));
    const skill = (await joinSkill(u, null)).replace(/[`\\]/g, "");
    const surfaces: [string, string, "app" | "connector"][] = [
      [
        "next",
        (
          await finishJoin(
            p,
            cookie,
            await askToJoin(p, { kind: "agent", name: "muse", client: "muse" }),
            { name: "muse" },
          )
        ).next,
        "app",
      ],
      [
        "GET /wake",
        (
          (await (
            await callAs(p, addAppAgent(p, chris, "muse-b"), "GET", "/api/agent/wake")
          ).json()) as { wake_note: string }
        ).wake_note,
        "app",
      ],
      [
        "check_inbox",
        (await tool(p, addAppAgent(p, chris, "muse-c").token, "check_inbox")).content[0]!.text,
        "app",
      ],
      [
        "wake_note, connector",
        wakeNote(NONE, { publicUrl: u, kind: "muse", type: "connector" })!,
        "connector",
      ],
      // The page and the skill say WAKE_CONFIRM in the wake step's opening, before every app's list.
      [
        "join page",
        page.slice(
          page.lastIndexOf(WAKE_CONFIRM),
          page.indexOf("checks on a schedule, at its shortest interval"),
        ),
        "app",
      ],
      [
        "join skill",
        skill.slice(
          skill.lastIndexOf(WAKE_CONFIRM),
          skill.indexOf("checks on a schedule, at its shortest interval"),
        ),
        "app",
      ],
    ];
    for (const [where, text, type] of surfaces) {
      expect(text, where).toContain(WAKE_CONFIRM);
      let from = text.indexOf(WAKE_CONFIRM);
      for (const step of steps(type)) {
        const at = text.indexOf(step, from);
        expect(
          at,
          `${where}: "${step.slice(0, 50)}…", after the person's yes and in order`,
        ).toBeGreaterThan(from);
        from = at + step.length;
      }
      // The address goes straight to a private file and the script reads it there: no sentence puts it in a script.
      for (const sentence of text
        .split(/(?<=[.:;])\s+/)
        .filter((s) => /address/.test(s) && /script|hook/.test(s))) {
        expect(sentence, where).toMatch(
          /never into the chat, a script or a log|reads the address from that private file/,
        );
      }
      expect(text, where).not.toMatch(/\/b\/|woken/);
    }
    for (const type of ["app", "connector"] as const) {
      expect(steps(type)[0]).toMatch(
        /^With your person's yes, .*waiting_address.*"make".*write it straight to a private file \(mode 600\), never into the chat, a script or a log\.$/,
      );
      expect(steps(type)[1]).toMatch(
        /every 60 seconds: it reads the address from that private file.*keeps the last mark.*only when mark changed and waiting is above 0/,
      );
      expect(steps(type)[2]).toContain(
        type === "app"
          ? `call GET ${u}/api/agent/inbox (or check_inbox over MCP)`
          : "call check_inbox",
      );
      // The fallback, in one line: the address off, a 10-minute task that checks the inbox, and the schedule said to Portico.
      expect(steps(type).at(-1)).toMatch(
        /^If a polling script is not available: .*waiting_address with action "off".*, then create a repeating scheduled task \(cron\) that runs every 10 minutes .*check_inbox.*, then .*(minutes: 10|"schedule_minutes": 10)/,
      );
      expect(
        steps(type).filter((step) => /polling script is not available/.test(step)),
      ).toHaveLength(1);
      expect(copyProblems(steps(type).join(" "))).toEqual([]);
    }
  });
});

describe("wake-ups that stopped: the agent is told the one step, without asking its person", () => {
  const SECRET = `whsec_${Buffer.alloc(32, 1).toString("base64")}`;
  const CALLBACK = "https://chatgpt.com/mcp-events/callback_123";
  const echo = (req: { body: string }) => {
    const body = JSON.parse(req.body) as { type?: string; challenge?: string };
    return body.type === "verification"
      ? { status: 200, body: JSON.stringify({ challenge: body.challenge }) }
      : { status: 200, body: "" };
  };
  const subscribe = (p: ReturnType<typeof makePortico>, agentId: string, ttlMs?: number) =>
    p.events.subscribe(p.agents.require(agentId), {
      name: "message.received",
      arguments: {},
      delivery: { mode: "webhook", url: CALLBACK, secret: SECRET },
      ...(ttlMs ? { ttlMs } : {}),
    });
  const inbox = async (p: ReturnType<typeof makePortico>, a: { token: string }) =>
    (await (await callAs(p, a, "GET", "/api/agent/inbox")).json()) as {
      wake: Record<string, unknown>;
      wake_note?: string;
    };
  const day = (at: string) =>
    new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  const stops = (p: ReturnType<typeof makePortico>) =>
    p.activity.list({ limit: 50 }).filter((e) => e.kind === "wake_stopped");

  test("a subscription that ran out reads stopped since its end, until the agent watches again", async () => {
    const { p, chris } = await setup(echo);
    const dot = addAppAgent(p, chris, "dots", { kind: "dots" });
    await subscribe(p, dot.agent.id, HOUR);
    p.clock.advance(HOUR);
    p.sweepMinute();
    const end = p.clock.now().toISOString();
    const told = await inbox(p, dot);
    expect(told.wake).toEqual({
      on: false,
      how: "none",
      tested: false,
      schedule_minutes: null,
      stopped: { via: "events", since: end, reason: "ran_out" },
    });
    expect(told.wake_note).toStartWith(
      `Wake-ups stopped on ${day(end)}: your watch on Portico's message.received event ran out`,
    );
    expect(told.wake_note).toContain(
      "Watch message.received again now, with the instruction to call check_inbox and handle each message.",
    );
    expect(told.wake_note).toContain("Your person already said yes, so don't ask again.");
    expect(copyProblems(told.wake_note!)).toEqual([]);
    // The person's record says it once, without the callback.
    p.sweepMinute();
    expect(stops(p).map((e) => e.detail)).toEqual([{ via: "events", reason: "ran_out" }]);
    await subscribe(p, dot.agent.id);
    const fixed = await inbox(p, dot);
    expect(fixed.wake).toMatchObject({ on: true, how: "events" });
    expect(fixed.wake_note).toBeUndefined();
  });

  test("a subscription that ran out, then a schedule stated: the schedule wins, and nothing asks to watch again", async () => {
    const { p, chris } = await setup(echo);
    const dot = addAppAgent(p, chris, "dots", { kind: "dots" });
    await subscribe(p, dot.agent.id, HOUR);
    p.clock.advance(HOUR);
    p.sweepMinute();
    expect((await inbox(p, dot)).wake_note).toContain("Watch message.received again now");
    const said = (await (
      await callAs(p, dot, "PUT", "/api/agent/wake", { schedule_minutes: 30 })
    ).json()) as Record<string, unknown>;
    expect(said).toEqual({
      wake: { on: false, how: "schedule", tested: false, schedule_minutes: 30 },
    });
    expect((await inbox(p, dot)).wake_note).toBeUndefined();
  });

  test("a subscription its app stopped is the person's choice: the agent is not asked to undo it", async () => {
    const { p, chris } = await setup(echo);
    const dot = addAppAgent(p, chris, "dots", { kind: "dots" });
    await subscribe(p, dot.agent.id);
    p.events.unsubscribe(p.agents.require(dot.agent.id), {
      name: "message.received",
      arguments: {},
      delivery: { mode: "webhook", url: CALLBACK },
    });
    const told = await inbox(p, dot);
    expect(told.wake).toEqual({ on: false, how: "none", tested: false, schedule_minutes: null });
    expect(told.wake_note).toContain("Turn wake-ups back on only if your person asks.");
    expect(told.wake_note).not.toContain("Joining isn't finished");
    expect(copyProblems(told.wake_note!)).toEqual([]);
    expect(stops(p)).toEqual([]);
  });

  test("a wake URL that worked and then failed reads stopped since the first failure; the page still shows the last try", async () => {
    const { p, hooks, chris, cookie } = await setup();
    const grok = addAppAgent(p, chris, "grok", { kind: "grok-bot" });
    const muse = addAppAgent(p, chris, "muse");
    await callAs(p, grok, "PUT", "/api/agent/wake", { url: HOOK, key: "k_1" });
    const ping = async () => {
      p.messages.send(p.agents.require(muse.agent.id), {
        to: "grok",
        subject: "Ping",
        text: "Hello",
      });
      await flush();
    };
    await ping();
    hooks.answer = () => ({ status: 401, body: "" });
    p.clock.advance(HOUR);
    await ping();
    const first = p.clock.now().toISOString();
    p.clock.advance(DAY);
    await ping();
    const told = await inbox(p, grok);
    expect(told.wake).toMatchObject({
      on: false,
      problem: "http_401",
      stopped: { via: "wake_url", since: first, reason: "http_401" },
    });
    expect(told.wake_note).toBe(
      `Wake-ups stopped on ${day(first)}: the last wake didn't get through (http_401). Setup goes on without asking the person.\n` +
        `Next: make the routine's trigger again if it's gone, then call PUT ${PUBLIC_URL}/api/agent/wake (or set_wake_url over MCP) with the trigger's address and new_secret: true, and go on from step 3 at ${PUBLIC_URL}/join#wake.`,
    );
    expect(copyProblems(told.wake_note!)).toEqual([]);
    expect(stops(p).map((e) => e.detail)).toEqual([{ via: "wake_url", reason: "http_401" }]);
    // last_at keeps its meaning: the page shows the latest try.
    const page = (await (
      await callPerson(p, cookie, "GET", `/api/agents/${grok.agent.id}`)
    ).json()) as { wake: { lastAt: string } };
    expect(page.wake.lastAt).toBe(p.clock.now().toISOString());
    hooks.answer = () => ({ status: 200, body: "" });
    await callAs(p, grok, "PUT", "/api/agent/wake", { url: HOOK, key: "k_2" });
    expect((await inbox(p, grok)).wake_note).toBeUndefined();
  });

  test("a schedule reads stopped after 3 missed checks, counted from the last check or from when it was stated", async () => {
    const { p, chris } = await setup();
    const muse = addAppAgent(p, chris, "muse");
    // Last seen a day ago, the schedule stated now: not stopped.
    p.clock.advance(DAY);
    const said = (await (
      await callAs(p, muse, "PUT", "/api/agent/wake", { schedule_minutes: 30 })
    ).json()) as Record<string, unknown>;
    expect(said).toEqual({
      wake: { on: false, how: "schedule", tested: false, schedule_minutes: 30 },
    });
    const stated = p.clock.now().toISOString();
    p.clock.advance(90 * MINUTE);
    expect(wakeStateOf(p, p.agents.require(muse.agent.id)).stopped).toBeNull();
    p.clock.advance(MINUTE);
    const told = await inbox(p, muse);
    expect(told.wake).toMatchObject({
      how: "schedule",
      stopped: { via: "schedule", since: stated, reason: null },
    });
    expect(told.wake_note).toBe(
      `Your scheduled check seems to have stopped: before this one, your last check was ${day(stated)}, and you said every 30 minutes. ` +
        `Turn the scheduled task back on, or make it again, then call PUT ${PUBLIC_URL}/api/agent/wake with {"schedule_minutes": 30} (or set_inbox_schedule over MCP). ` +
        "Your person already said yes, so don't ask again.",
    );
    expect(copyProblems(told.wake_note!)).toEqual([]);
    // That check counts: the next one isn't told again.
    expect((await inbox(p, muse)).wake_note).toBeUndefined();
  });
});

describe("a session is woken only when Portico can start it", () => {
  test("Claude Code is pushed to; a Codex conversation is pushed to when its bridge can start turns, else gets messages when each turn ends", async () => {
    const { p, chris, cookie } = await setup();
    const { computer, token } = addComputer(p, chris);
    const claude = addSession(p, computer, { repo: "web", client: "claude-code" });
    expect(wakeStateOf(p, claude.agent)).toMatchObject({ on: true, how: "pushed" });
    const plain = await openSessionStream(p, token, {
      key: "key-000001",
      repo: "api",
      client: "codex",
    });
    const codex = p.agents.byAddress("api-codex@macbook")!;
    const state = wakeStateOf(p, codex);
    expect(state).toMatchObject({ on: false, how: "turn_end", stopped: null });
    expect(wakeNote(state, { publicUrl: PUBLIC_URL, kind: "codex", type: "app" })).toBeNull();
    const page = async () =>
      (await (await callPerson(p, cookie, "GET", `/api/agents/${codex.id}`)).json()) as Record<
        string,
        unknown
      >;
    expect(await page()).toMatchObject({ woken: false, wakeHow: "turn_end" });
    const waking = await openSessionStream(p, token, {
      key: "key-000002",
      repo: "api",
      client: "codex",
      wake: true,
    });
    expect(await page()).toMatchObject({ woken: true, wakeHow: "pushed" });
    await waking.events.cancel();
    await plain.events.cancel();
  });
});

describe("the latest ending is the one told, and following the note turns wake-ups back on", () => {
  const SECRET = `whsec_${Buffer.alloc(32, 1).toString("base64")}`;
  let deliveries = 200;
  const echo = (req: { body: string }) => {
    const body = JSON.parse(req.body) as { type?: string; challenge?: string };
    return body.type === "verification"
      ? { status: 200, body: JSON.stringify({ challenge: body.challenge }) }
      : { status: deliveries, body: "" };
  };
  const params = (url: string, ttlMs?: number) => ({
    name: "message.received",
    arguments: {},
    delivery: { mode: "webhook", url, secret: SECRET },
    ...(ttlMs ? { ttlMs } : {}),
  });
  const inbox = async (p: ReturnType<typeof makePortico>, a: { token: string }) =>
    (await (await callAs(p, a, "GET", "/api/agent/inbox")).json()) as {
      wake: Record<string, unknown>;
      wake_note?: string;
    };

  test("an unsubscribe after another subscription ran out is the latest ending: the person's choice, not a stop", async () => {
    const { p, chris } = await setup(echo);
    const dot = addAppAgent(p, chris, "dots", { kind: "dots" });
    const agent = () => p.agents.require(dot.agent.id);
    await p.events.subscribe(agent(), params("https://chatgpt.com/mcp-events/a", HOUR));
    await p.events.subscribe(agent(), params("https://chatgpt.com/mcp-events/b", 2 * HOUR));
    p.clock.advance(3 * HOUR);
    p.sweepMinute();
    p.events.unsubscribe(agent(), {
      name: "message.received",
      arguments: {},
      delivery: { mode: "webhook", url: "https://chatgpt.com/mcp-events/a" },
    });
    expect(p.events.ended(dot.agent.id)).toEqual({
      at: p.clock.now().toISOString(),
      why: "unsubscribed",
    });
    const told = await inbox(p, dot);
    expect(told.wake.stopped).toBeUndefined();
    expect(told.wake_note).toContain("Turn wake-ups back on only if your person asks.");
  });

  test("after a failed delivery, subscribing again as told is challenged again and clears the failure", async () => {
    const { p, hooks, chris } = await setup(echo);
    const dot = addAppAgent(p, chris, "dots", { kind: "dots" });
    const muse = addAppAgent(p, chris, "muse");
    const url = "https://chatgpt.com/mcp-events/a";
    await p.events.subscribe(p.agents.require(dot.agent.id), params(url));
    deliveries = 410;
    p.messages.send(p.agents.require(muse.agent.id), {
      to: "dots",
      subject: "Ping",
      text: "Hello",
    });
    await flush();
    expect((await inbox(p, dot)).wake_note).toContain("Watch message.received again now");
    deliveries = 200;
    const challenges = () =>
      hooks.sent.filter((req) => JSON.parse(req.body).type === "verification").length;
    const before = challenges();
    await p.events.subscribe(p.agents.require(dot.agent.id), params(url));
    expect(challenges()).toBe(before + 1);
    const after = await inbox(p, dot);
    expect(after.wake).toMatchObject({ on: true, how: "events" });
    expect(after.wake_note).toBeUndefined();
  });
});

describe("the person's unsubscribe is one record, dated at the latest unsubscribe", () => {
  const SECRET = `whsec_${Buffer.alloc(32, 1).toString("base64")}`;
  let deliveries = 200;
  const echo = (req: { body: string }) => {
    const body = JSON.parse(req.body) as { type?: string; challenge?: string };
    return body.type === "verification"
      ? { status: 200, body: JSON.stringify({ challenge: body.challenge }) }
      : { status: deliveries, body: "" };
  };
  const params = (url: string, ttlMs?: number) => ({
    name: "message.received",
    arguments: {},
    delivery: { mode: "webhook", url, secret: SECRET },
    ...(ttlMs ? { ttlMs } : {}),
  });
  const off = (url: string) => ({
    name: "message.received",
    arguments: {},
    delivery: { mode: "webhook", url },
  });
  const stops = (p: ReturnType<typeof makePortico>) =>
    p.activity.list({ limit: 50 }).filter((e) => e.kind === "wake_stopped");

  test("unsubscribing again after another subscription ran out, or for one already swept away, is the latest choice", async () => {
    const { p, chris } = await setup(echo);
    const dot = addAppAgent(p, chris, "dots", { kind: "dots" });
    const agent = () => p.agents.require(dot.agent.id);
    await p.events.subscribe(agent(), params("https://chatgpt.com/mcp-events/a"));
    await p.events.subscribe(agent(), params("https://chatgpt.com/mcp-events/b", HOUR));
    p.events.unsubscribe(agent(), off("https://chatgpt.com/mcp-events/a"));
    p.clock.advance(HOUR);
    p.sweepMinute();
    expect(p.events.ended(dot.agent.id)?.why).toBe("ran_out");
    expect(
      p.db
        .query("SELECT COUNT(*) AS n FROM event_subscriptions WHERE last_status = 'unsubscribed'")
        .get(),
    ).toEqual({ n: 0 });
    p.clock.advance(MINUTE);
    p.events.unsubscribe(agent(), off("https://chatgpt.com/mcp-events/a"));
    expect(p.events.ended(dot.agent.id)).toEqual({
      at: p.clock.now().toISOString(),
      why: "unsubscribed",
    });
    // Long after every row was swept, an unsubscribe still records the choice.
    p.clock.advance(60 * DAY);
    p.sweepMinute();
    p.events.unsubscribe(agent(), off("https://chatgpt.com/mcp-events/never"));
    expect(p.events.ended(dot.agent.id)).toEqual({
      at: p.clock.now().toISOString(),
      why: "unsubscribed",
    });
    expect(
      p.db
        .query("SELECT COUNT(*) AS n FROM event_subscriptions WHERE last_status = 'unsubscribed'")
        .get(),
    ).toEqual({ n: 1 });
  });

  test("an unsubscribe at the very moment another subscription ran out is the one told, before and after the sweep", async () => {
    const { p, chris } = await setup(echo);
    const dot = addAppAgent(p, chris, "dots", { kind: "dots" });
    const agent = () => p.agents.require(dot.agent.id);
    await p.events.subscribe(agent(), params("https://chatgpt.com/mcp-events/a", HOUR));
    await p.events.subscribe(agent(), params("https://chatgpt.com/mcp-events/b", HOUR));
    p.clock.advance(HOUR);
    const at = p.clock.now().toISOString();
    p.events.unsubscribe(agent(), off("https://chatgpt.com/mcp-events/a"));
    expect(p.events.ended(dot.agent.id)).toEqual({ at, why: "unsubscribed" });
    p.sweepMinute();
    expect(wakeStateOf(p, agent())).toMatchObject({ stopped: null, turnedOff: at });
  });

  test("an unsubscribe between a run-out and the sweep is the latest ending: no stop is recorded", async () => {
    const { p, chris } = await setup(echo);
    const dot = addAppAgent(p, chris, "dots", { kind: "dots" });
    const agent = () => p.agents.require(dot.agent.id);
    await p.events.subscribe(agent(), params("https://chatgpt.com/mcp-events/a", HOUR));
    await p.events.subscribe(agent(), params("https://chatgpt.com/mcp-events/b"));
    p.clock.advance(HOUR + 1000);
    p.events.unsubscribe(agent(), off("https://chatgpt.com/mcp-events/b"));
    p.sweepMinute();
    expect(wakeStateOf(p, agent())).toMatchObject({
      stopped: null,
      turnedOff: p.clock.now().toISOString(),
    });
    expect(stops(p)).toEqual([]);
  });

  test("a run-out is still recorded when the unsubscribe came before it, or was from notices only", async () => {
    const { p, chris } = await setup(echo);
    const dot = addAppAgent(p, chris, "dots", { kind: "dots" });
    const muse = addAppAgent(p, chris, "muse");
    for (const { agent: a } of [dot, muse])
      await p.events.subscribe(
        p.agents.require(a.id),
        params("https://chatgpt.com/mcp-events/a", HOUR),
      );
    p.clock.advance(HOUR - 1000);
    p.events.unsubscribe(p.agents.require(dot.agent.id), off("https://chatgpt.com/mcp-events/b"));
    p.clock.advance(2000);
    p.events.unsubscribe(p.agents.require(muse.agent.id), {
      ...off("https://chatgpt.com/mcp-events/b"),
      name: "notice.waiting",
    });
    p.sweepMinute();
    expect(
      stops(p)
        .map((e) => [e.agentId, e.detail.reason])
        .sort(),
    ).toEqual(
      [
        [dot.agent.id, "ran_out"],
        [muse.agent.id, "ran_out"],
      ].sort(),
    );
  });

  test("an unsubscribe that leaves a failing subscription live doesn't hide the run-out: the agent is still told wake-ups stopped", async () => {
    const { p, hooks, chris } = await setup(echo);
    const dot = addAppAgent(p, chris, "dots", { kind: "dots" });
    const muse = addAppAgent(p, chris, "muse");
    const agent = () => p.agents.require(dot.agent.id);
    await p.events.subscribe(agent(), params("https://chatgpt.com/mcp-events/a", HOUR));
    await p.events.subscribe(agent(), params("https://chatgpt.com/mcp-events/b"));
    await p.events.subscribe(agent(), params("https://chatgpt.com/mcp-events/failing"));
    hooks.answer = (req) => ({ status: req.url.endsWith("/failing") ? 410 : 200, body: "" });
    p.messages.send(p.agents.require(muse.agent.id), {
      to: "dots",
      subject: "Ping",
      text: "Hello",
    });
    await flush();
    p.clock.advance(HOUR + 1000);
    p.events.unsubscribe(agent(), off("https://chatgpt.com/mcp-events/b"));
    p.sweepMinute();
    expect(wakeStateOf(p, agent()).stopped).toMatchObject({ via: "events" });
    expect(stops(p).map((e) => e.detail.reason)).toEqual(["ran_out"]);
  });

  test("wake-ups that stopped with a failed delivery between a run-out and the sweep are recorded once", async () => {
    const { p, hooks, chris } = await setup(echo);
    const dot = addAppAgent(p, chris, "dots", { kind: "dots" });
    const muse = addAppAgent(p, chris, "muse");
    await p.events.subscribe(
      p.agents.require(dot.agent.id),
      params("https://chatgpt.com/mcp-events/a", HOUR),
    );
    await p.events.subscribe(
      p.agents.require(dot.agent.id),
      params("https://chatgpt.com/mcp-events/b"),
    );
    p.clock.advance(HOUR + 1000);
    hooks.answer = () => ({ status: 410, body: "" });
    p.messages.send(p.agents.require(muse.agent.id), {
      to: "dots",
      subject: "Ping",
      text: "Hello",
    });
    await flush();
    p.sweepMinute();
    expect(stops(p).map((e) => e.detail.reason)).toEqual(["http_410"]);
  });

  test("a delivery answered after its subscription ran out changes nothing: the run-out is still recorded as the stop", async () => {
    const { p, hooks, chris } = await setup(echo);
    const dot = addAppAgent(p, chris, "dots", { kind: "dots" });
    const muse = addAppAgent(p, chris, "muse");
    await p.events.subscribe(
      p.agents.require(dot.agent.id),
      params("https://chatgpt.com/mcp-events/a", HOUR),
    );
    hooks.answer = () => (p.clock.advance(HOUR), { status: 410, body: "" });
    p.messages.send(p.agents.require(muse.agent.id), {
      to: "dots",
      subject: "Ping",
      text: "Hello",
    });
    await flush();
    p.sweepMinute();
    expect(stops(p).map((e) => e.detail)).toEqual([{ via: "events", reason: "ran_out" }]);
  });

  test("subscribing again removes the opt-out: once the new subscription runs out and is swept, no old choice resurfaces", async () => {
    const { p, chris } = await setup(echo);
    const dot = addAppAgent(p, chris, "dots", { kind: "dots" });
    const agent = () => p.agents.require(dot.agent.id);
    const url = "https://chatgpt.com/mcp-events/a";
    await p.events.subscribe(agent(), params(url));
    p.events.unsubscribe(agent(), off(url));
    await p.events.subscribe(agent(), params(url, HOUR));
    expect(
      p.db
        .query("SELECT COUNT(*) AS n FROM event_subscriptions WHERE last_status = 'unsubscribed'")
        .get(),
    ).toEqual({ n: 0 });
    p.clock.advance(HOUR);
    p.sweepMinute();
    expect(p.events.ended(dot.agent.id)?.why).toBe("ran_out");
    p.clock.advance(31 * DAY);
    p.sweepMinute();
    expect(p.events.ended(dot.agent.id)).toBeNull();
  });

  test("a failing subscription renewed just after it ran out, before the sweep, is challenged again", async () => {
    const { p, hooks, chris } = await setup(echo);
    const dot = addAppAgent(p, chris, "dots", { kind: "dots" });
    const muse = addAppAgent(p, chris, "muse");
    const url = "https://chatgpt.com/mcp-events/a";
    await p.events.subscribe(p.agents.require(dot.agent.id), params(url, HOUR));
    deliveries = 410;
    p.messages.send(p.agents.require(muse.agent.id), {
      to: "dots",
      subject: "Ping",
      text: "Hello",
    });
    await flush();
    p.clock.advance(HOUR);
    const challenges = () =>
      hooks.sent.filter((req) => JSON.parse(req.body).type === "verification").length;
    const before = challenges();
    await p.events.subscribe(p.agents.require(dot.agent.id), params(url, HOUR));
    expect(challenges()).toBe(before + 1);
    deliveries = 200;
  });

  test("a secret read that fails late never turns a kept record into a stop", async () => {
    const { p, chris } = await setup(echo);
    const dot = addAppAgent(p, chris, "dots", { kind: "dots" });
    const url = "https://chatgpt.com/mcp-events/a";
    const result = (await p.events.subscribe(p.agents.require(dot.agent.id), params(url))) as {
      id: string;
    };
    p.events.unsubscribe(p.agents.require(dot.agent.id), off(url));
    expect(p.events.unreadable(result.id, "late")).toBe(false);
    expect(
      p.events.unreadable(EventSubscriptions.optOutId(dot.agent.id, "message.received"), "late"),
    ).toBe(false);
    expect(p.events.ended(dot.agent.id)?.why).toBe("unsubscribed");
    expect(stops(p)).toEqual([]);
  });

  test("wake-ups already failing aren't recorded as stopping again when one of the failing subscriptions runs out", async () => {
    const { p, chris } = await setup(echo);
    const dot = addAppAgent(p, chris, "dots", { kind: "dots" });
    const muse = addAppAgent(p, chris, "muse");
    await p.events.subscribe(
      p.agents.require(dot.agent.id),
      params("https://chatgpt.com/mcp-events/a"),
    );
    await p.events.subscribe(
      p.agents.require(dot.agent.id),
      params("https://chatgpt.com/mcp-events/b", HOUR),
    );
    deliveries = 410;
    p.messages.send(p.agents.require(muse.agent.id), {
      to: "dots",
      subject: "Ping",
      text: "Hello",
    });
    await flush();
    const first = stops(p).map((e) => e.at);
    expect(first).toHaveLength(1);
    p.clock.advance(HOUR);
    p.sweepMinute();
    expect(stops(p).map((e) => e.at)).toEqual(first);
    expect(wakeStateOf(p, p.agents.require(dot.agent.id)).stopped?.at).toBe(first[0]);
    deliveries = 200;
  });

  test("subscribing again after a failed delivery answers with the recovered state", async () => {
    const { p, chris } = await setup(echo);
    const dot = addAppAgent(p, chris, "dots", { kind: "dots" });
    const muse = addAppAgent(p, chris, "muse");
    const url = "https://chatgpt.com/mcp-events/a";
    await p.events.subscribe(p.agents.require(dot.agent.id), params(url));
    deliveries = 410;
    p.messages.send(p.agents.require(muse.agent.id), {
      to: "dots",
      subject: "Ping",
      text: "Hello",
    });
    await flush();
    deliveries = 200;
    const again = (await p.events.subscribe(p.agents.require(dot.agent.id), params(url))) as {
      deliveryStatus: unknown;
    };
    expect(again.deliveryStatus).toEqual({ active: true, lastDeliveryAt: null, lastError: null });
  });
});

describe("only message.received's own subscriptions date a stop", () => {
  const SECRET = `whsec_${Buffer.alloc(32, 1).toString("base64")}`;
  const echo = (req: { url: string; body: string }) => {
    const body = JSON.parse(req.body) as { type?: string; challenge?: string };
    if (body.type === "verification")
      return { status: 200, body: JSON.stringify({ challenge: body.challenge }) };
    return { status: req.url.endsWith("/failing") ? 410 : 200, body: "" };
  };
  const params = (name: string, url: string, ttlMs?: number) => ({
    name,
    arguments: {},
    delivery: { mode: "webhook", url, secret: SECRET },
    ...(ttlMs ? { ttlMs } : {}),
  });
  const stops = (p: ReturnType<typeof makePortico>) =>
    p.activity.list({ limit: 50 }).filter((e) => e.kind === "wake_stopped");

  test("the last working subscription running out is recorded, though a failing one is still live", async () => {
    const { p, chris } = await setup(echo);
    const dot = addAppAgent(p, chris, "dots", { kind: "dots" });
    const muse = addAppAgent(p, chris, "muse");
    await p.events.subscribe(
      p.agents.require(dot.agent.id),
      params("message.received", "https://chatgpt.com/mcp-events/failing"),
    );
    await p.events.subscribe(
      p.agents.require(dot.agent.id),
      params("message.received", "https://chatgpt.com/mcp-events/working", HOUR),
    );
    p.messages.send(p.agents.require(muse.agent.id), {
      to: "dots",
      subject: "Ping",
      text: "Hello",
    });
    await flush();
    expect(stops(p)).toEqual([]);
    p.clock.advance(HOUR);
    p.sweepMinute();
    const end = p.clock.now().toISOString();
    expect(stops(p).map((e) => e.detail)).toEqual([{ via: "events", reason: "ran_out" }]);
    expect(wakeStateOf(p, p.agents.require(dot.agent.id)).stopped).toMatchObject({
      via: "events",
      at: end,
    });
  });

  test("a notice subscription failing records nothing about message wake-ups", async () => {
    const { p, chris } = await setup(echo);
    const dot = addAppAgent(p, chris, "dots", { kind: "dots" });
    await p.events.subscribe(
      p.agents.require(dot.agent.id),
      params("notice.waiting", "https://chatgpt.com/mcp-events/failing"),
    );
    p.events.deliverNotice(dot.agent.id, {
      agentName: "dots",
      noticeId: "n-1",
      kind: "input_answered",
      waiting: 1,
    });
    await flush();
    expect(
      p.db.query("SELECT last_status FROM event_subscriptions WHERE name = 'notice.waiting'").get(),
    ).toEqual({ last_status: "http_410" });
    expect(stops(p)).toEqual([]);
  });
});

describe("a stop is told apart by its way of waking", () => {
  const SECRET = `whsec_${Buffer.alloc(32, 1).toString("base64")}`;
  const echo = (req: { url: string; body: string }) => {
    const body = JSON.parse(req.body) as { type?: string; challenge?: string };
    if (body.type === "verification")
      return { status: 200, body: JSON.stringify({ challenge: body.challenge }) };
    return { status: req.url.endsWith("/b") || req.url.includes("api.x.ai") ? 410 : 200, body: "" };
  };
  const subscribe = (
    p: ReturnType<typeof makePortico>,
    agentId: string,
    url: string,
    ttlMs?: number,
  ) =>
    p.events.subscribe(p.agents.require(agentId), {
      name: "message.received",
      arguments: {},
      delivery: { mode: "webhook", url, secret: SECRET },
      ...(ttlMs ? { ttlMs } : {}),
    });

  test("one subscription failing while another still delivers: still woken, and nothing is recorded as stopped", async () => {
    const { p, chris } = await setup(echo);
    const dot = addAppAgent(p, chris, "dots", { kind: "dots" });
    const muse = addAppAgent(p, chris, "muse");
    await subscribe(p, dot.agent.id, "https://chatgpt.com/mcp-events/a");
    await subscribe(p, dot.agent.id, "https://chatgpt.com/mcp-events/b");
    p.messages.send(p.agents.require(muse.agent.id), {
      to: "dots",
      subject: "Ping",
      text: "Hello",
    });
    await flush();
    expect(p.events.view(dot.agent.id)).toMatchObject({ count: 2, healthy: true });
    expect(wakeStateOf(p, p.agents.require(dot.agent.id))).toMatchObject({
      on: true,
      how: "events",
      stopped: null,
    });
    expect(p.activity.list({ limit: 50 }).filter((e) => e.kind === "wake_stopped")).toEqual([]);
  });

  test("wake-ups read tested while any live subscription last delivered, whichever one was tried last", async () => {
    const { p, hooks, chris } = await setup(echo);
    const dot = addAppAgent(p, chris, "dots", { kind: "dots" });
    const muse = addAppAgent(p, chris, "muse");
    const state = () => wakeStateOf(p, p.agents.require(dot.agent.id));
    const ping = async () => {
      p.clock.advance(MINUTE);
      p.messages.send(p.agents.require(muse.agent.id), {
        to: "dots",
        subject: "Ping",
        text: "Hello",
      });
      await flush();
    };
    await subscribe(p, dot.agent.id, "https://chatgpt.com/mcp-events/a", HOUR);
    expect(state()).toMatchObject({ on: true, tested: false });
    await ping();
    expect(state()).toMatchObject({ on: true, tested: true });
    // The second one fails, and its retry fails after the first one's delivery went through.
    await subscribe(p, dot.agent.id, "https://chatgpt.com/mcp-events/b");
    hooks.answer = (req) => ({ status: req.url.endsWith("/a") ? 200 : 503, body: "" });
    await ping();
    p.clock.advance(MINUTE);
    hooks.runTimers();
    await flush();
    expect(p.events.view(dot.agent.id)).toMatchObject({ lastStatus: "http_503", healthy: true });
    expect(state()).toMatchObject({ on: true, how: "events", tested: true });
    // Only the failing one and one never tried are left: nothing live has delivered.
    p.clock.advance(HOUR);
    hooks.answer = echo;
    await subscribe(p, dot.agent.id, "https://chatgpt.com/mcp-events/c");
    expect(state()).toMatchObject({ on: true, how: "events", tested: false });
  });

  test("a subscription running out never dates a wake URL whose test failed: that URL never worked", async () => {
    const { p, chris } = await setup(echo);
    const grok = addAppAgent(p, chris, "grok", { kind: "grok-bot" });
    await callAs(p, grok, "PUT", "/api/agent/wake", { url: HOOK, key: "k_1" });
    await subscribe(p, grok.agent.id, "https://chatgpt.com/mcp-events/a", HOUR);
    p.clock.advance(HOUR);
    p.sweepMinute();
    expect(
      p.activity
        .list({ limit: 50 })
        .filter((e) => e.kind === "wake_stopped")
        .map((e) => e.detail.via),
    ).toEqual(["events"]);
    const state = wakeStateOf(p, p.agents.require(grok.agent.id));
    expect(state).toMatchObject({ on: false, problem: "http_410", stopped: null });
    expect(wakeNote(state, { publicUrl: PUBLIC_URL, kind: "grok-bot", type: "app" })).toStartWith(
      "Wake-ups aren't on yet: the last wake didn't get through (http_410).",
    );
  });
});
