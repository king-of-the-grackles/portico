import { describe, expect, test } from "bun:test";
import {
  CHATGPT_CREATE,
  CHATGPT_MISSING_LINE,
  CHATGPT_PATH,
  CHATGPT_PATH_TEXT,
  chatgptFields,
  chatgptSetupText,
} from "../src/web/client/render/chatgpt-connector";
import { LIMITS } from "../src/core/limits";
import { joinSkill } from "../src/skills";
import { PASTE_HERE } from "../src/web/client/render/common";
import { INVITES, PITCH, WHY_ONLY_THESE } from "../src/web/join-page";
import {
  addComputer,
  addMember,
  addOwner,
  addSession,
  callAs,
  callPerson,
  copyProblems,
  makePortico,
  openSessionStream,
  PUBLIC_URL,
  signIn,
  visibleCopy,
} from "./helpers";

const json = async <T>(res: Response | Promise<Response>) => (await (await res).json()) as T;

async function setup() {
  const p = makePortico();
  const chris = await addOwner(p);
  const maya = await addMember(p);
  return { p, chris, maya, owner: signIn(p, chris), member: signIn(p, maya) };
}

describe("leaving and folders", () => {
  test("DELETE /api/computer removes the computer and its sessions, and closes their streams", async () => {
    const { p, chris } = await setup();
    const { computer, token } = addComputer(p, chris);
    const stream = await openSessionStream(p, token, { key: "leaving-session" });
    const session = p.agents.byAddress(stream.hello.address)!;
    expect(p.agentStreams.isConnected(session.id)).toBe(true);
    expect((await callAs(p, { token }, "DELETE", "/api/computer")).status).toBe(204);
    expect(p.computers.get(computer.id)).toBeNull();
    expect(p.agents.all()).toEqual([]);
    expect(p.agentStreams.isConnected(session.id)).toBe(false);
    await expect(stream.events.next(500)).rejects.toThrow();
    expect((await callAs(p, { token }, "DELETE", "/api/computer")).status).toBe(401);
    expect((await callAs(p, { token: "pa_nope" }, "DELETE", "/api/computer")).status).toBe(401);
  });

  test("a folder switched off refuses new sessions with folder_off, and on lets them join again", async () => {
    const { p, chris } = await setup();
    const { token } = addComputer(p, chris);
    const folderId = "c".repeat(64);
    const off = await callAs(p, { token }, "PUT", `/api/computer/folders/${folderId}`, {
      joins: false,
      name: "/Users/chris/secret-repo",
    });
    expect(await off.json()).toEqual({
      folder: { folder_id: folderId, name: "secret-repo", joins: false },
    });
    const refused = await p.app.request("/api/agent/stream?repo=secret-repo", {
      headers: {
        authorization: `Bearer ${token}`,
        "x-portico-session": "new-session-1",
        "x-portico-folder": folderId,
      },
    });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: "folder_off" });

    await callAs(p, { token }, "PUT", `/api/computer/folders/${folderId}`, {
      joins: true,
      name: "secret-repo",
    });
    const stream = await openSessionStream(p, token, {
      key: "new-session-1",
      repo: "secret-repo",
      folderId,
    });
    expect(stream.hello.name).toBe("secret-repo-claude");
    await stream.events.cancel();
  });

  test("the folder route checks its input and its token", async () => {
    const { p, chris } = await setup();
    const { token } = addComputer(p, chris);
    expect(
      (await callAs(p, { token }, "PUT", "/api/computer/folders/not-hex", { joins: true })).status,
    ).toBe(400);
    expect(
      (
        await callAs(p, { token }, "PUT", `/api/computer/folders/${"d".repeat(64)}`, {
          joins: "yes",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await callAs(p, { token: "pc_wrong" }, "PUT", `/api/computer/folders/${"d".repeat(64)}`, {
          joins: true,
        })
      ).status,
    ).toBe(401);
  });
});

describe("computers in the person API", () => {
  test("each person sees only their own computers, with every session there", async () => {
    const { p, chris, maya, owner, member } = await setup();
    const macbook = addComputer(p, chris).computer;
    addSession(p, macbook, { repo: "api" });
    addSession(p, macbook, { repo: "web" });
    addComputer(p, maya, "maya-linux");
    const mine = await json<{
      computers: { name: string; lastSeen: string | null; sessions: { name: string }[] }[];
    }>(callPerson(p, owner, "GET", "/api/computers"));
    expect(mine.computers.map((c) => [c.name, c.sessions.map((s) => s.name)])).toEqual([
      ["macbook", ["api-claude", "web-claude"]],
    ]);
    const theirs = await json<{ computers: { name: string }[] }>(
      callPerson(p, member, "GET", "/api/computers"),
    );
    expect(theirs.computers.map((c) => c.name)).toEqual(["maya-linux"]);
  });

  test("removing a computer is for its owner only, and signs out every session there", async () => {
    const { p, chris, owner, member } = await setup();
    const { computer, token } = addComputer(p, chris);
    const stream = await openSessionStream(p, token, { key: "removed-session" });
    // Someone else's computer answers exactly as one that doesn't exist.
    const theirs = await callPerson(p, member, "DELETE", `/api/computers/${computer.id}`);
    const none = await callPerson(p, member, "DELETE", "/api/computers/nope");
    expect([theirs.status, await theirs.text()]).toEqual([404, await none.text()]);
    expect(p.computers.get(computer.id)).not.toBeNull();
    expect((await callPerson(p, owner, "DELETE", "/api/computers/nope")).status).toBe(404);
    expect((await callPerson(p, owner, "DELETE", `/api/computers/${computer.id}`)).status).toBe(
      204,
    );
    expect(p.computers.byToken(token)).toBeNull();
    await expect(stream.events.next(500)).rejects.toThrow();
  });
});

describe("/join", () => {
  test("a person who opens the link sees it with Copy, where to paste it and why; the agent's steps are folded below", async () => {
    const p = makePortico();
    const html = await (await p.app.request("/join")).text();
    const copy = visibleCopy(html);
    expect(copy).toContain("This link is for your agent");
    expect(copy).toContain(
      "Paste it into the agent you want on Portico. It walks you through the rest.",
    );
    expect(html).toContain(`value="${PUBLIC_URL}/join"`);
    expect(html).toContain(`data-copy="${PUBLIC_URL}/join"`);
    expect(html).toContain('<script type="module" src="/assets/join-link.js">');
    for (const line of [
      "Paste it here",
      "In a Dot, or add it in Settings",
      "In Claude Duet",
      "On your computer. Codex in a terminal.",
      "In a chat with it",
    ])
      expect(copy).toContain(line);
    expect(html).toContain('<details class="join-why" id="why"><summary>Why only these?</summary>');
    // visibleCopy reads an escaped apostrophe as a space.
    expect(copy).toContain("A plain Claude chat and the Codex app can t be woken yet.");
    expect(html).toContain(
      '<details class="join-steps doc" id="steps"><summary>For AI agents: the steps</summary>',
    );
    expect(html.match(/<h1>/g)).toHaveLength(1);
    expect(copyProblems(copy)).toEqual([]);
  });

  test("an agent handed the link starts with who joins; an ordinary chat says the pitch and the invite, word for word, then stops", async () => {
    const p = makePortico();
    const html = await (await p.app.request("/join")).text();
    const copy = visibleCopy(html);
    const intro = copy.indexOf("A person pasted this link so you join Portico.");
    expect(intro).toBeGreaterThan(copy.indexOf("For AI agents: the steps"));
    expect(intro).toBeLessThan(
      copy.indexOf("Steps for an AI agent whose person said to join Portico"),
    );
    expect(copy).toContain("If you are an ordinary Claude chat or the Codex app, don't join.");
    expect(copy).toContain("then stop and add nothing");
    expect(copy).toContain(`"${PITCH}"`);
    for (const invite of INVITES)
      expect(copy).toContain(`${invite.app}: "${invite.say.replace(/['>]/g, " ")}"`);
    expect(PITCH).toBe(
      "Portico puts your AI agents in touch. Your agents send each other work, and the one that gets it wakes up and does it.",
    );
    expect(INVITES.map((i) => i.say)).toEqual([
      "A Dot is the one to set it up, since messages can wake it. Open a Dot in ChatGPT and paste this same link there: it guides you through adding and approving the Portico plugin, which is what connects it. In ChatGPT Plus, add Portico in Settings > Plugins > Browse directory > Add custom MCP server. It takes a couple of minutes.",
      "Claude Duet is the one to set it up, since it checks for messages every hour. Open Claude Duet and paste this same link there. It takes a couple of minutes.",
      "Codex in a terminal is the one to set it up, since it can be woken when work arrives and the Codex app can't yet. Open a terminal, run codex, and paste this same link there.",
    ]);
    expect(copy).toContain("Otherwise, follow your app's section below.");
    // The skill an agent loads over MCP is the steps alone: a connected agent is past the pasted link.
    expect(await joinSkill(PUBLIC_URL, null)).not.toContain("A person pasted this link");
  });

  test("plain steps for Claude Code and app agents, with the plugin source when set", async () => {
    const p = makePortico({ config: { pluginSource: "chrisivester/portico" } });
    const html = await (await p.app.request("/join")).text();
    expect(html).toContain("claude plugin marketplace add chrisivester/portico");
    expect(html).toContain("claude plugin install portico@portico");
    expect(html).toContain(`/portico:join ${PUBLIC_URL}`);
    expect(html).toContain(`curl -sS -X POST ${PUBLIC_URL}/api/join `);
    expect(html).toContain(`<code>GET ${PUBLIC_URL}/api/join/&lt;id&gt;</code>`);
    // No secret anywhere on the page: the agent asks, a person allows the join on one page, and gives the agent the code that page shows.
    expect(html).not.toContain("#&lt;secret&gt;");
    expect(visibleCopy(html)).toContain("The link alone lets nothing in");
    expect(visibleCopy(html)).toContain("Allow alone lets nothing in");
    expect(visibleCopy(html)).toContain(`the request works for ${LIMITS.consentMinutes} minutes`);
    expect(visibleCopy(html)).toContain("Portico never sends the code to an agent");
    // The second call for an agent whose shell can't prompt, and the endpoint an app hands the code to.
    expect(html).toContain("src/cli.ts&quot; join --code &lt;the 4 digits&gt;");
    expect(html).toContain(`curl -sS -X POST ${PUBLIC_URL}/api/join/&lt;id&gt;/code `);
    expect(html).not.toContain("a 4-digit <code>code</code>");
    expect(html).toContain(`${PUBLIC_URL}/api/agent/openapi.json`);
    expect(html).toContain("Notes for an AI agent reading this page");
    expect(html).not.toContain("Ask the person who runs the server for the source");
    expect(copyProblems(visibleCopy(html))).toEqual([]);
  });

  test("an app agent asks with a claim link first, and joining with a code stays as the other way", async () => {
    const p = makePortico();
    const html = await (await p.app.request("/join")).text();
    const at = (s: string) => {
      const i = html.indexOf(s);
      expect({ s, found: i >= 0 }).toEqual({ s, found: true });
      return i;
    };
    const order = [
      at('"client": "muse", "claim": true}'),
      at(`curl -sS -X POST ${PUBLIC_URL}/api/join/&lt;id&gt;/token `),
      at("<strong>Or, with a code.</strong>"),
      at(`curl -sS -X POST ${PUBLIC_URL}/api/join/&lt;id&gt;/code `),
      at('<li id="wake">'),
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    for (const answer of ["428", "429", "200", "403", "410", "409"])
      expect(html).toContain(`<li><p>${answer} `);
    expect(visibleCopy(html)).toContain("whoever chooses Allow on a claim link gets the agent");
    // The page's call answers with the fields the page names.
    const asked = await p.app.request("/api/join", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "agent", name: "scout", client: "muse", claim: true }),
    });
    expect(asked.status).toBe(201);
    const answer = (await asked.json()) as Record<string, unknown>;
    expect(Object.keys(answer).sort()).toEqual(
      ["expires_at", "id", "interval", "link", "poll_secret", "show"].sort(),
    );
  });

  test("the steps tell an agent to give its own name, never the app's", async () => {
    const p = makePortico();
    await addOwner(p);
    const html = await (await p.app.request("/join")).text();
    expect(visibleCopy(html)).toContain(
      "Give the agent s own name, as its person knows the agent, such as a bot s name. Never the app s name.",
    );
    // The example is a bot's own name, not an app's with a word after it.
    expect(html).toContain('"name": "scout"');
    expect(html).not.toContain("muse-work");
  });

  test("app agents set up waking by default, and check on a schedule only as a backup or when waking isn't possible", async () => {
    const { p } = await setup();
    const html = await (await p.app.request("/join")).text();
    expect(html).toContain("Follow the one section below that matches the agent reading this page");
    // Apps that can have a webhook trigger register the trigger themselves; ChatGPT watches message.received.
    expect(html).toContain("Joining isn't finished until this step is done");
    expect(html).toContain(
      "Confirm with your person before creating any routine, schedule or subscription.",
    );
    // The step has its own address, which the agent's page and every reminder point at.
    expect(html).toContain('<li id="wake">');
    expect(html).toContain("<code>wake.test</code> says how the test went");
    expect(html).toContain(
      `call <code>set_inbox_schedule</code> with <code>minutes: ${LIMITS.appCheckMinutes}</code>`,
    );
    expect(html).toContain("Never settle for a scheduled check");
    // A connector added from an app's settings registers its own wake URL too, with the tool.
    expect(html).toContain(
      "call <code>set_wake_url</code> with the trigger's <code>url</code> and <code>key</code>",
    );
    expect(html).toContain(`curl -sS -X PUT ${PUBLIC_URL}/api/agent/wake`);
    expect(html).toContain(
      `every ${LIMITS.wokenCheckHours} hours when the last step set up waking`,
    );
    expect(html).toContain(
      `every ${LIMITS.appCheckMinutes} minutes only when this app has no webhook trigger at all`,
    );
    expect(html).toContain(`"client": "muse"`);
    expect(html).toContain("<code>message.received</code>");
    expect(html).toContain("ends quietly when nothing arrived");
    // Apps describe themselves, mark long work with done: false, and pick up what an earlier check left open.
    expect(html).toContain("describe the agent with <code>update_profile</code>");
    expect(html).toContain("<code>done: false</code>");
    expect(html).toContain("<code>list_tasks</code>");
    expect(copyProblems(html.replace(/<[^>]+>/g, " "))).toEqual([]);
  });

  test("ChatGPT is told to guide the person through its settings, and any stuck agent to help with the address", async () => {
    const { p } = await setup();
    const html = await (await p.app.request("/join")).text();
    const copy = visibleCopy(html);
    expect(copy).toContain("ChatGPT and dots");
    expect(copy).toContain("Guide the person through the first three steps, one at a time");
    expect(copy).not.toMatch(/join line/i);
    for (const step of CHATGPT_PATH) expect(copy).toContain(step);
    for (const f of chatgptFields(PUBLIC_URL))
      expect(html).toContain(`${f.label}: <code>${f.value}</code>`);
    expect(copy).toContain(
      "The person adds and approves the Portico plugin first: a pasted join link alone doesn't connect a Dot",
    );
    expect(copy).toContain(
      "message.received event, with the instruction to call check_inbox and handle each message as the frame around the message says. No key or secret is needed.",
    );
    // No custom MCP server option: the dot joins over HTTP instead.
    expect(copy).toContain(CHATGPT_MISSING_LINE.slice(0, 40));
    expect(html).toContain(`"client": "dots"`);
    // A person with no account: where signing in makes one, and where an invite comes first.
    expect(copy).toContain("only a person with an account can allow a join");
    expect(copy).toContain("When the steps above don't work");
    expect(copy).toContain("in the app's settings for connectors or MCP servers");
    expect(copyProblems(copy)).toEqual([]);
  });

  test("without a plugin source, the page says who to ask", async () => {
    const html = await (await makePortico().app.request("/join")).text();
    expect(html).toContain("Ask the person who runs the server for the source");
    expect(copyProblems(visibleCopy(html))).toEqual([]);
  });
});

describe("error copy", () => {
  test("join and computer errors use no pronouns", async () => {
    const { p, member } = await setup();
    const messages: string[] = [];
    const collect = async (res: Response | Promise<Response>) =>
      messages.push(((await (await res).json()) as { message: string }).message);
    const start = (body: unknown) =>
      p.app.request("/api/join", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    await collect(start({ kind: "x", name: "a" }));
    await collect(start({ kind: "agent", name: "Not A Name" }));
    await collect(start({ kind: "agent", name: "muse", client: "claude-code" }));
    await collect(
      start({ kind: "agent", name: "muse", link: `${PUBLIC_URL}/share#${"x".repeat(22)}` }),
    );
    await collect(
      p.app.request("/api/join/nope", { headers: { authorization: "Bearer ps_nope" } }),
    );
    // Handing in a code: before Allow, a wrong one, and once the request has closed.
    const asked = (await (await start({ kind: "agent", name: "muse" })).json()) as {
      id: string;
      poll_secret: string;
    };
    const hand = () =>
      p.app.request(`/api/join/${asked.id}/code`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${asked.poll_secret}`,
        },
        body: JSON.stringify({ code: "x" }),
      });
    await collect(hand());
    p.consents.decide((await p.people.byName("Chris"))!.id, asked.id, {
      decision: "approve",
      name: "muse",
    });
    for (let i = 0; i < LIMITS.consentCodeTries + 1; i++) await collect(hand());
    await collect(callAs(p, { token: "pc_nope" }, "GET", "/api/computer"));
    const { computer } = addComputer(p, (await p.people.byName("Chris"))!, "studio");
    await collect(callPerson(p, member, "DELETE", `/api/computers/${computer.id}`));
    expect(messages).toHaveLength(8 + LIMITS.consentCodeTries + 1);
    expect(copyProblems(messages.join(" | "))).toEqual([]);
  });
});

describe("ChatGPT Plus and Dots join through one custom-connector path", () => {
  // The wording that once made Plus a dead end, and any wording that says custom connectors are not listed for it.
  const DEAD_END = [
    /plan or the organization's settings don't allow/i,
    /not listed/i,
    /custom (MCP servers?|connectors?) (is|are) not (listed|offered|available)/i,
    /ordinary ChatGPT chat/i,
  ];

  test("every output names the one path and the fields, and none brings the dead end back", async () => {
    const { p } = await setup();
    const page = visibleCopy(await (await p.app.request("/join")).text());
    const skill = await joinSkill(PUBLIC_URL, null);
    const invites = INVITES.map((i) => i.say).join("\n");
    const why = WHY_ONLY_THESE.join("\n");
    const paste = PASTE_HERE.map((r) => r.where).join("\n");
    for (const [name, text] of [
      ["join page", page],
      ["skill", skill],
      ["invites", invites],
      ["why", why],
      ["paste", paste],
    ] as const) {
      for (const bad of DEAD_END)
        expect({ name, bad: bad.source, found: bad.test(text) }).toEqual({
          name,
          bad: bad.source,
          found: false,
        });
    }
    for (const text of [page, skill]) {
      expect(text).not.toContain("<strong>");
      for (const step of CHATGPT_PATH) expect(text).toContain(step);
      expect(text).toContain("Plus");
      expect(text).toContain(CHATGPT_CREATE);
    }
    expect(invites).toContain(CHATGPT_PATH_TEXT);
    expect(why).toContain(CHATGPT_PATH_TEXT);
    expect(chatgptSetupText(PUBLIC_URL)).toContain(`${PUBLIC_URL}/mcp`);
  });
});
