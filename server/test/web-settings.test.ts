import { describe, expect, test } from "bun:test";
import type {
  AgentView,
  ComputerView,
  InviteView,
  PasskeyView,
  PersonView,
} from "../src/api/views";
import { renderSettings, settingsState } from "../src/web/client/render/settings";
import type { PersonRow, SettingsState } from "../src/web/client/render/types";
import {
  addAppAgent,
  addComputer,
  addMember,
  addOwner,
  addSession,
  callPerson,
  copyProblems,
  makePortico,
  signIn,
  visibleCopy,
} from "./helpers";

// ---- fixtures shaped like GET /api/people, /api/computers and /api/passkeys, after the canvas's sample data ----

const NOW = new Date(2026, 9, 27, 12, 0).getTime();
const at = (h: number, m: number, daysAgo = 0) =>
  new Date(2026, 9, 27 - daysAgo, h, m).toISOString();

const ME: PersonView = {
  id: "p-chris",
  name: "Chris",
  role: "owner",
  status: "active",
  isMe: true,
  agentCount: 9,
};
const PEOPLE: PersonRow[] = [
  { ...ME, joinedAt: at(9, 0, 8) },
  {
    id: "p-maya",
    name: "Maya Okafor",
    role: "member",
    status: "active",
    isMe: false,
    agentCount: 2,
    joinedAt: at(9, 0, 4),
  },
];

function sessionOn(
  id: string,
  computer: { id: string; name: string },
  status: AgentView["status"],
  owner = { id: "p-chris", name: "Chris" },
): AgentView {
  return {
    signingKey: null,
    site: null,
    app: null,
    wake: null,
    state: null,
    reported: [],
    stateRecheckAt: null,
    id,
    name: "dialog-claude",
    address: `dialog-claude@${computer.name}`,
    display: "dialog-claude",
    label: "Claude Code (dialog)",
    runsIn: `Claude Code on ${computer.name}`,
    liveRuns: 0,
    kind: "claude-code",
    type: "session",
    description: "",
    owner,
    mine: owner.id === ME.id,
    computer,
    folder: "dialog",
    joinFromFolder: true,
    status,
    doing: null,
    repo: "dialog",
    branch: null,
    lastSeen: at(11, 50),
    checkInMinutes: null,
    approvalRequired: false,
    outboundHold: false,
    revokedAt: null,
    createdAt: at(9, 0, 8),
  };
}

const MACBOOK = { id: "c-macbook", name: "macbook" };
const STUDIO = { id: "c-studio", name: "studio" };
const COMPUTERS: ComputerView[] = [
  {
    ...MACBOOK,
    lastSeen: at(12, 0),
    alwaysAllowed: false,
    signingKey: null,
    sessions: [
      sessionOn("s1", MACBOOK, "busy"),
      sessionOn("s2", MACBOOK, "idle"),
      sessionOn("s3", MACBOOK, "waiting"),
    ],
  },
  {
    ...STUDIO,
    lastSeen: at(18, 4, 1),
    alwaysAllowed: false,
    signingKey: null,
    sessions: [sessionOn("s4", STUDIO, "idle"), sessionOn("s5", STUDIO, "offline")],
  },
];
const PASSKEYS: PasskeyView[] = [
  { id: "k1", name: "MacBook Touch ID", createdAt: at(9, 0, 8), lastUsedAt: at(8, 30) },
];
const INVITE: InviteView = {
  id: "i-priya",
  name: "Priya",
  createdAt: at(10, 0),
  expiresAt: at(10, 0, -6),
  status: "open",
  link: "https://portico.example.com/invite#q7Rk2mVb9XaP4tLw",
};

function settings(o: Partial<SettingsState> = {}): SettingsState {
  const base = settingsState({
    me: ME,
    publicUrl: "https://portico.example.com",
    agents: [],
    people: { people: PEOPLE, invites: [], claims: [] },
    canInvite: true,
    computers: COMPUTERS,
    passkeys: PASSKEYS,
    now: NOW,
  });
  return { ...base, passkeysSupported: true, ...o };
}

function render(state: SettingsState): string {
  const html = renderSettings(state);
  expect(copyProblems(visibleCopy(html))).toEqual([]);
  return html;
}

function text(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}

function inOrder(html: string, ...parts: string[]): void {
  let from = -1;
  for (const part of parts) {
    const i = html.indexOf(part, from + 1);
    expect(i, `"${part}" after position ${from}`).toBeGreaterThan(from);
    from = i;
  }
}

describe("Settings renders every board state", () => {
  test("the template: People, Computers and Account", () => {
    const html = render(settings());
    const t = text(html);
    inOrder(
      html,
      ">Today<",
      ">Settings<",
      'href="#people"',
      'href="#computers"',
      'href="#account"',
    );
    expect(t).toContain("Each invited person can add agents to Portico.");
    expect(t).toContain("Chris Owner. 9 agents.");
    expect(t).toContain("Maya Okafor Joined Oct 23. 2 agents.");
    expect(t).toContain("Removing a computer signs out every session on it.");
    expect(t).toContain("macbook 3 sessions. Seen just now.");
    expect(t).toContain("studio 2 sessions, 1 offline. Seen yesterday at 6:04 PM.");
    expect(t).toContain("Name Chris");
    expect(t).toContain("Changing the password removes passkeys and signs out other browsers.");
    expect(t).toContain("Passkeys Sign in without a password.");
    expect(t).toContain("MacBook Touch ID Added Oct 19. Used today.");
    expect(t).toContain("Sign out Ends the Portico session in this browser.");
    // The owner's own row has no Remove; each standalone action is a labeled row ending on the right.
    expect(
      html.slice(html.indexOf('data-key="p-p-chris"'), html.indexOf('data-key="p-p-maya"')),
    ).not.toContain("Remove");
    inOrder(
      html,
      ">Sign out<",
      "Ends the Portico session in this browser.",
      'data-action="sign-out"',
    );
  });

  test("How Portico protects you is a row in Account, after Passkeys and before Sign out, and nothing sits at the foot", () => {
    for (const html of [
      render(settings()),
      render(settings({ passkeys: null, passwords: false })),
    ]) {
      expect(text(html)).toContain(
        "How Portico protects you Who can reach your agents, and how your work is kept safe. Read",
      );
      inOrder(
        html,
        'id="account-h"',
        ">How Portico protects you<",
        '<a class="btn btn-link" href="/protection" aria-label="Read How Portico protects you">Read</a>',
        ">Sign out<",
      );
      expect(html.match(/href="\/protection"/g)).toHaveLength(1);
      expect(html).not.toContain("page-foot");
    }
    inOrder(render(settings()), ">Passkeys<", ">How Portico protects you<");
  });

  test("I1: naming the person to invite", () => {
    const html = render(settings({ invite: { name: "Priya", error: "" } }));
    const t = text(html);
    expect(html).toContain('aria-expanded="true" data-action="invite-open"');
    expect(html).toContain('value="Priya"');
    expect(t).toContain("One link per person. Single use, expires in 7 days.");
    inOrder(html, 'data-form="invite-create"', ">Cancel<", "Create invite link");
  });

  test("I1: a name is required", () => {
    expect(render(settings({ invite: { name: "", error: "Enter a name." } }))).toContain(
      'role="alert" class="field-error">Enter a name.<',
    );
  });

  test("I2: the invite link to copy", () => {
    const html = render(
      settings({
        invites: [INVITE],
        copied: { "i-priya": true },
        peopleNotice: "Invite for Priya created. Copy the link to send to Priya.",
      }),
    );
    const t = text(html);
    expect(t).toContain("Invite for Priya created. Copy the link to send to Priya.");
    expect(t).toContain("Invite for Priya Unclaimed. Single use, expires Nov 2.");
    expect(html).toContain('value="https://portico.example.com/invite#q7Rk2mVb9XaP4tLw"');
    expect(t).toContain("Copied");
    inOrder(html, "Invite for Priya", ">Revoke<", "Invite link for Priya", "Copied");
  });

  test("an invite without a link can still be revoked", () => {
    const html = render(settings({ invites: [{ ...INVITE, link: null }] }));
    expect(html).toContain('data-action="invite-revoke"');
    expect(html).not.toContain("Copy link");
  });

  test("I5: a claim to approve", () => {
    const html = render(
      settings({
        claims: [
          { personId: "p-priya", name: "Priya Shah", inviteName: "Priya", claimedAt: at(10, 12) },
        ],
      }),
    );
    const t = text(html);
    expect(t).toContain(
      "Priya Shah Claimed the invite for Priya at 10:12 AM. Approve to finish joining.",
    );
    inOrder(html, 'class="srow srow-claim"', ">Decline<", ">Approve<");
  });

  test("I6: joined", () => {
    const priya: PersonRow = {
      id: "p-priya",
      name: "Priya Shah",
      role: "member",
      status: "active",
      isMe: false,
      agentCount: 0,
      joinedAt: at(10, 14),
    };
    const t = text(
      render(settings({ people: [...PEOPLE, priya], peopleNotice: "Priya Shah joined." })),
    );
    expect(t).toContain("Priya Shah joined.");
    expect(t).toContain("Priya Shah Joined Oct 27. No agents yet.");
  });

  test("removing a member asks to confirm", () => {
    const html = render(settings({ confirmMember: "p-maya" }));
    inOrder(html, "Maya Okafor", ">Cancel<", "Confirm: remove Maya Okafor");
  });

  test("each computer has Remove computer, its Always allow line with Stop or Always allow, and its agents with Remove", () => {
    const on = { ...COMPUTERS[1]!, alwaysAllowed: true };
    const html = render(settings({ computers: [COMPUTERS[0]!, on] }));
    const mac = html.slice(
      html.indexOf('data-key="m-c-macbook"'),
      html.indexOf('data-key="m-c-studio"'),
    );
    const studio = html.slice(html.indexOf('data-key="m-c-studio"'));
    inOrder(
      text(mac),
      "macbook",
      "Remove computer",
      "Always allow",
      "Off. The first message from each new session here waits for a decision.",
      "Always allow",
      "dialog-claude",
      "Claude Code on macbook",
      "Folder dialog.",
      "Remove",
    );
    expect(text(mac)).not.toContain("Claude Code (dialog)");
    expect(mac).toContain('data-action="computer-allow" data-id="c-macbook"');
    expect(mac).not.toContain('data-action="computer-unallow"');
    expect((mac.match(/data-action="sagent-remove"/g) ?? []).length).toBe(3);
    expect(text(studio)).toContain(
      "On. Messages from new sessions here go through without asking.",
    );
    expect(studio).toContain('data-action="computer-unallow" data-id="c-studio"');
    // Removing an agent asks first.
    const asked = render(settings({ confirmAgent: "s4" }));
    inOrder(
      asked.slice(asked.indexOf('data-key="sa-s4"')),
      ">Cancel<",
      "Confirm: remove dialog-claude",
    );
  });

  test("agents on no computer, apps and connectors, are listed under Other agents", () => {
    const app: AgentView = {
      ...sessionOn("a-muse", MACBOOK, null),
      name: "muse",
      display: "muse",
      label: "Muse",
      runsIn: "Muse",
      kind: "muse",
      type: "app",
      computer: null,
      folder: null,
      repo: null,
    };
    const theirs: AgentView = {
      ...app,
      id: "a-theirs",
      label: "Dots",
      mine: false,
      owner: { id: "p-maya", name: "Maya Okafor" },
    };
    // A connector that only says which app it is: its own words never stand as its app, so only its name shows.
    const says: AgentView = {
      ...app,
      id: "a-says",
      name: "chatgpt",
      display: "chatgpt",
      label: "chatgpt",
      runsIn: null,
      app: "ChatGPT",
      kind: "other",
      type: "connector",
    };
    const html = render(settings({ agents: [app, theirs, says, COMPUTERS[0]!.sessions[0]!] }));
    const part = html.slice(html.indexOf("Other agents"));
    inOrder(
      text(part),
      "Other agents",
      "Apps and connectors",
      "muse",
      "Muse",
      "Remove",
      "chatgpt",
      "Remove",
    );
    expect(part).toContain('data-key="sa-a-says"');
    expect(part).not.toContain("ChatGPT");
    expect(part).toContain('data-key="sa-a-muse"');
    expect(part).not.toContain('data-key="sa-a-theirs"');
    expect(part).not.toContain('data-key="sa-s1"');
    expect(render(settings())).not.toContain("Other agents");
  });

  test("J3: removing a computer asks to confirm", () => {
    const html = render(settings({ confirmComputer: "c-studio" }));
    const row = html.slice(html.indexOf('data-key="m-c-studio"'));
    inOrder(row, "studio", ">Cancel<", "Confirm: remove", "studio</span>");
    expect(row).toContain('class="btn btn-danger"');
  });

  test("J4: computer removed", () => {
    const t = text(
      render(
        settings({
          computers: COMPUTERS.slice(0, 1),
          compNotice: "studio removed. 2 sessions disconnected.",
        }),
      ),
    );
    expect(t).toContain("studio removed. 2 sessions disconnected.");
    expect(t).not.toContain("studio 2 sessions");
  });

  test("a computer with a signing key says where the key is kept and offers Remove key; one without says how to get one", () => {
    const keyed: ComputerView = {
      ...MACBOOK,
      lastSeen: at(12, 0),
      alwaysAllowed: true,
      signingKey: { storage: "keychain", since: at(9, 0, 3), name: "Ab3dEf9h" },
      sessions: [],
    };
    const filed: ComputerView = {
      ...STUDIO,
      lastSeen: at(12, 0),
      alwaysAllowed: true,
      signingKey: { storage: "file", since: at(9, 0, 3), name: "Zz3dEf9h" },
      sessions: [],
    };
    const html = render(settings({ computers: [keyed, filed] }));
    const t = text(html);
    expect(t).toContain("Signing key On since");
    expect(t).toContain(
      "kept in the keychain on this computer. The computer's token works only together with the key.",
    );
    for (const word of ["signed", "verified", "relayed"]) expect(t).not.toContain(word);
    expect(t).toContain("kept in a private file on this computer.");
    expect(html).toContain('data-action="computer-key-remove" data-id="c-macbook"');
    const none = render(settings({ computers: COMPUTERS.slice(0, 1) }));
    expect(text(none)).toContain(
      "Signing key None. The computer's token works on its own. A plugin from 0.16 on adds a key when the computer joins again.",
    );
    expect(none).not.toContain("computer-key-remove");
  });

  test("a computer shared by someone else shows the owner", () => {
    const linux = { id: "c-linux", name: "maya-linux" };
    const theirs: ComputerView = {
      ...linux,
      lastSeen: null,
      alwaysAllowed: false,
      signingKey: null,
      sessions: [sessionOn("s9", linux, "busy", { id: "p-maya", name: "Maya Okafor" })],
    };
    expect(text(render(settings({ computers: [theirs] })))).toContain(
      "maya-linux Maya Okafor 1 session.",
    );
  });

  test("no computers yet", () => {
    expect(text(render(settings({ computers: [] })))).toContain("No computers yet.");
  });

  test("account: change name, with a taken name", () => {
    const html = render(
      settings({ nameForm: { name: "Maya Okafor", error: "Name already in use." } }),
    );
    expect(html).toContain('value="Maya Okafor"');
    expect(html).toContain('role="alert" class="field-error">Name already in use.<');
    inOrder(html, 'data-form="name-save"', ">Cancel<", ">Save<");
  });

  test("account: change password", () => {
    const html = render(settings({ passwordForm: { current: "", next: "", error: "" } }));
    const t = text(html);
    expect(t).toContain("Current password");
    expect(t).toContain("New password");
    expect(t).toContain(
      "At least 12 characters. Signs out every other browser and removes passkeys.",
    );
    expect(html).toContain('autocomplete="current-password"');
    expect(html).toContain('autocomplete="new-password"');
    expect(text(render(settings({ passwordChanged: true })))).toContain("Changed just now.");
  });

  test("passkeys: add asks for a name and the current password; hidden when the browser can't make one", () => {
    const html = render(settings({ passkeyForm: { name: "", current: "", error: "" } }));
    expect(text(html)).toContain("Shown in this list, such as MacBook Touch ID.");
    expect(text(html)).toContain("Current password Adding a passkey needs the current password.");
    inOrder(
      html,
      'data-form="passkey-add"',
      'id="pk-name"',
      'id="pk-current"',
      'autocomplete="current-password"',
      ">Cancel<",
      "Add passkey",
    );
    expect(render(settings({ passkeysSupported: false }))).not.toContain(
      'data-action="passkey-open"',
    );
    expect(render(settings({ passkeys: null }))).not.toContain("Passkeys");
  });

  test("a member sees people but can't invite or remove", () => {
    const maya: PersonView = { ...PEOPLE[1]!, isMe: true };
    const html = render(
      settings({
        me: maya,
        people: [
          { ...PEOPLE[0]!, isMe: false },
          { ...maya, joinedAt: at(9, 0, 4) },
        ],
      }),
    );
    expect(html).not.toContain("Invite a person");
    expect(html).not.toContain('data-action="member-remove"');
    expect(text(html)).toContain("Maya Okafor Joined Oct 23. 2 agents.");
  });

  test("the stream dropped", () => {
    expect(text(render(settings({ reconnecting: true })))).toContain(
      "Updates paused. Reconnecting.",
    );
  });

  test("names people wrote are escaped", () => {
    const evil = "<img src=x onerror=alert(1)>";
    const html = renderSettings(
      settings({
        people: [{ ...PEOPLE[1]!, name: evil }],
        invites: [{ ...INVITE, name: evil }],
        peopleNotice: evil,
      }),
    );
    expect(html).not.toContain("<img src=x");
    // No event handler attribute inside any real tag; the escaped text may still spell one out.
    expect(html).not.toMatch(/<[^>]*\son[a-z]+=/i);
  });
});

// ---- the page ----

async function setup() {
  const p = makePortico();
  const chris = await addOwner(p);
  const maya = await addMember(p, "Maya Okafor");
  addAppAgent(p, chris, "grok", { kind: "grok-bot" });
  addAppAgent(p, maya, "maya-dot", { kind: "dots" });
  const { computer } = addComputer(p, chris);
  addSession(p, computer, { repo: "dialog" });
  addComputer(p, maya, "maya-linux");
  return { p, chris, maya, owner: signIn(p, chris), member: signIn(p, maya) };
}

function firstData(html: string): Record<string, any> {
  const match = html.match(/<script type="application\/json" id="first-data">([\s\S]*?)<\/script>/);
  expect(match).not.toBeNull();
  return JSON.parse(match![1]!);
}

describe("the Settings page", () => {
  test("signed out goes to sign in; a claim still waiting goes to the invite page", async () => {
    const { p } = await setup();
    const res = await p.app.request("/settings");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/sign-in?next=%2Fsettings");
    const priya = await addMember(p, "Priya", "pending");
    expect(
      (await p.app.request("/settings", { headers: { cookie: signIn(p, priya) } })).headers.get(
        "location",
      ),
    ).toBe("/invite");
  });

  test("the first data matches the person API, and the owner's includes invites and claims", async () => {
    const { p, owner } = await setup();
    const invite = await (
      await callPerson(p, owner, "POST", "/api/invites", { name: "Priya" })
    ).json();
    const res = await p.app.request("/settings", { headers: { cookie: owner } });
    expect(res.status).toBe(200);
    const html = await res.text();
    const data = firstData(html);
    const api = async (path: string) => (await callPerson(p, owner, "GET", path)).json();
    expect(data.page).toBe("settings");
    expect(data.me).toEqual((await api("/api/me")).person);
    expect(data.people).toEqual(await api("/api/people"));
    expect(data.computers).toEqual((await api("/api/computers")).computers);
    expect(data.passkeys).toEqual((await api("/api/passkeys")).passkeys);
    expect(data.people.invites.map((i: { id: string }) => i.id)).toEqual([invite.invite.id]);
    expect(html).toContain('<script type="module" src="/assets/app.js">');
    expect(html).toContain("Invite for Priya");
    expect(html).toContain("macbook");
    expect(copyProblems(visibleCopy(html))).toEqual([]);
  });

  test("a member's Settings: own computers only, no invites, no Invite a person", async () => {
    const { p, member, owner } = await setup();
    await callPerson(p, owner, "POST", "/api/invites", { name: "Priya" });
    const html = await (await p.app.request("/settings", { headers: { cookie: member } })).text();
    const data = firstData(html);
    expect(data.people.invites).toEqual([]);
    expect(data.people.claims).toEqual([]);
    expect(data.computers.map((c: { name: string }) => c.name)).toEqual(["maya-linux"]);
    expect(html).not.toContain("Invite a person");
    expect(html).not.toContain("Invite for Priya");
    expect(copyProblems(visibleCopy(html))).toEqual([]);
  });
});
