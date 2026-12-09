// The people, agents and Porticos the tests are told in, without anything only a test wants (a fake clock, cheap
// password hashes): the tests reach this through helpers.ts, and server/scripts/dev-seed.ts seeds e2e/preview.sh's
// Portico with it on the real clock.
import { hashPassword } from "../src/core/accounts";
import type { Agent, AgentKind, Person } from "../src/core/types";
import type { Portico } from "../src/portico";

export const PASSWORD = "correct-horse-battery";

/** The password's hash, made once, at whatever cost is set when the first person is added. */
let passwordHash: Promise<string> | null = null;
function examplePasswordHash(): Promise<string> {
  passwordHash ??= hashPassword(PASSWORD);
  return passwordHash;
}

/**
 * People made here get a handle from the name (`chris`, `maya`), as every person on a server with its own sign-in
 * does. With `accountCheck`, a person starts without one, as before the welcome page.
 */
export async function addOwner(p: Portico, name = "Chris"): Promise<Person> {
  return p.people.create({
    name,
    role: "owner",
    status: "active",
    passwordHash: await examplePasswordHash(),
  });
}

export async function addMember(
  p: Portico,
  name = "Maya",
  status: "active" | "pending" = "active",
): Promise<Person> {
  return p.people.create({
    name,
    role: "member",
    status,
    passwordHash: await examplePasswordHash(),
  });
}

/** An app agent with its API token. */
export function addAppAgent(
  p: Portico,
  owner: Person,
  name: string,
  opts: { kind?: AgentKind; approvalRequired?: boolean } = {},
): { agent: Agent; token: string } {
  let agent = p.agents.create({ ownerId: owner.id, name, kind: opts.kind ?? "muse", type: "app" });
  if (opts.approvalRequired)
    agent = p.agents.update(owner.id, agent.id, { approvalRequired: true });
  return { agent, token: p.agents.issueToken(agent.id, "api") };
}

/**
 * The people have each said "always for this person" about the others, so their agents' messages aren't held as a
 * first contact. Tests of the first-contact rule itself leave this out.
 */
export function acquaint(p: Portico, ...personIds: string[]): void {
  const at = p.now().toISOString();
  for (const a of personIds) for (const b of personIds) if (a !== b) p.contacts.add(a, b, at);
}

/**
 * The plan's worked example. Chris has grok-bot, claude-code and muse. Three Porticos: his own (all three), an unnamed
 * one with Robert, so "Chris and Robert" (grok-bot, robert/dots), and "Launch" with Robert, Bill and Dana (grok-bot,
 * robert/dots, bill/scout, dana/muse).
 */
export async function workedExample(p: Portico) {
  const person = async (name: string, owner = false) =>
    p.people.setHandle(
      (owner ? await addOwner(p, name) : await addMember(p, name)).id,
      name.toLowerCase(),
    );
  const chris = await person("Chris", true);
  const robert = await person("Robert");
  const bill = await person("Bill");
  const dana = await person("Dana");
  const grok = addAppAgent(p, chris, "grok-bot", { kind: "grok-bot" });
  const claude = addAppAgent(p, chris, "claude-code", { kind: "other" });
  const muse = addAppAgent(p, chris, "muse");
  const dots = addAppAgent(p, robert, "dots", { kind: "dots" });
  const scout = addAppAgent(p, bill, "scout", { kind: "other" });
  const dmuse = addAppAgent(p, dana, "muse");
  const own = p.workspaces.personal(chris.id);
  const pair = p.workspaces.create(chris.id);
  p.workspaces.admit(pair.id, robert.id);
  p.workspaces.addAgent(chris.id, pair.id, grok.agent.id);
  p.workspaces.addAgent(robert.id, pair.id, dots.agent.id);
  const launch = p.workspaces.create(chris.id, "Launch");
  for (const other of [robert, bill, dana]) p.workspaces.admit(launch.id, other.id);
  p.workspaces.addAgent(chris.id, launch.id, grok.agent.id);
  p.workspaces.addAgent(robert.id, launch.id, dots.agent.id);
  p.workspaces.addAgent(bill.id, launch.id, scout.agent.id);
  p.workspaces.addAgent(dana.id, launch.id, dmuse.agent.id);
  acquaint(p, chris.id, robert.id, bill.id, dana.id);
  for (const { agent } of [grok, claude, muse, dots, scout, dmuse]) p.agentNotices.take(agent.id);
  return {
    chris,
    robert,
    bill,
    dana,
    grok,
    claude,
    muse,
    dots,
    scout,
    dmuse,
    own,
    pair: p.workspaces.get(pair.id)!,
    launch,
  };
}

/** A browser sign-in for the person: the Cookie header value to send. */
export function signIn(p: Portico, person: Person): string {
  const { token } = p.accounts.startSession(person.id);
  return `portico_session=${token}`;
}
