import { computerSlug } from "./computers";
import type { ConsentView } from "./consents";
import { quote } from "./framing";

export { quote };
import { LIMITS } from "./limits";
import type { Agent } from "./types";

/**
 * "Nov 22", with the year when it isn't this year: a day as the server writes one, in UTC. `now` is the application's
 * clock, never the computer's own: the caller hands it in, so the words don't change with the day the code runs.
 */
export function utcDay(at: string, now: Date): string {
  const d = new Date(at);
  const sameYear = d.getUTCFullYear() === now.getUTCFullYear();
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC", ...(sameYear ? {} : { year: "numeric" }) });
}

/** What the person who manages a new agent reads about it, before that person has said the agent is theirs. */
export const newAgentWords = (agent: { createdAt: string }, now: Date) => `New agent, added ${utcDay(agent.createdAt, now)}. You haven't confirmed this agent yet.`;

/** Why an agent that could act at once asks first. */
const NEW_ASKER = (agent: Agent, me: string, now: Date) => `${newAgentWords(agent, now)} That is why Portico asks. Not an agent ${me} started? Choose Don't allow and revoke the agent on the agent's page.`;

const KIND_LABELS: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  muse: "Muse",
  "grok-bot": "Grok Bot",
  dots: "ChatGPT/Dots",
  "claude-duet": "Claude Duet",
};

/** The app an agent named when it asked, as a person knows it: "Claude Code", "Muse". Null for one Portico doesn't know. */
export const appLabel = (kind: string | null | undefined): string | null => (kind ? (KIND_LABELS[kind] ?? null) : null);

/** What a consent request means, in Portico's own words. Plain text: the page and the email escape it. */
export interface ConsentWords {
  /** The page's heading. */
  title: string;
  /** Who asks for what. The only sentence that carries quotes. */
  asks: string;
  /** What happens once allowed. */
  then: string[];
  /** The Allow button. */
  allow: string;
  /** On a join: the app that asked, when it named one Portico knows. */
  app?: string | null;
  /**
   * For a request someone else could have sent: a few plain sentences the page puts above the buttons, where Don't
   * allow is then the main button. What lies behind them is in `then`.
   */
  warning?: string[];
}

/**
 * The words for one request, as the person deciding reads them. `me` is that person's name; `agentName` is how the
 * person knows the asking agent, for the kinds an agent of the person's asks.
 */
export function consentWords(view: ConsentView, me: string, agentName: (agent: Agent) => string, now: Date): ConsentWords {
  const words = wordsFor(view, me, agentName);
  // An agent nobody vouched for asks: the page says so, whatever is asked.
  const agent = view.agent;
  const asks = agent?.unproven && view.request.agentId === agent.id && view.request.personId === agent.ownerId;
  return agent && asks ? { ...words, then: [...words.then, NEW_ASKER(agent, me, now)] } : words;
}

/** A join that brought a signing key says what the key does. */
const WITH_KEY = (what: "computer" | "agent") =>
  `This ${what} made a signing key that stays on ${what === "computer" ? "it" : "the machine it runs on"}. Its token then works only together with that key, and the messages it sends are signed with it.`;
/**
 * A request for a new key says what stays and what stops: the key it had, when it had one. A computer that joined
 * before keys existed asks for its first.
 */
function rekeyWords(view: ConsentView): string[] {
  return [
    "Nothing new joins: the name, the agents and the history stay as before.",
    view.hasKey ? "The key it had before stops working. Messages already signed with that key still show as verified." : "It has no signing key yet: this is its first.",
    ...(unproved(view) ? [UNPROVED] : []),
  ];
}

/**
 * The token alone is enough to ask for a new key, since a lost key is why one asks. So whoever copied a token can ask
 * too, and gets the key only if the person allows it and hands over the code. Every request for a new key says so up
 * front, in plain words (`rekeyWarning`), and makes Don't allow the main button. One that didn't prove the key held
 * until now says first that it could be such a copy; how Portico knows is under Details.
 */
const unproved = (view: ConsentView) => view.request.detail.rekey?.proved === false && view.hasKey;
const UNPROVED = "This request came with the token alone, without proof of the key registered now. That is expected when the key was lost.";
function rekeyWarning(view: ConsentView, name: string, what: "computer" | "agent"): string[] {
  const only = what === "computer" ? `Only allow if you are at ${name} and just ran the join there.` : `Only allow if you just asked ${name} for a new key.`;
  return unproved(view)
    ? [`Someone with a copy of ${name}'s access could send this same request.`, `${only} If you didn't, choose Don't allow.`]
    : [only, `If you didn't, choose Don't allow: someone else may be trying to use ${name}'s access.`];
}

/** The Today card's line and the email's for a request for a new key: what is asked, and the one question. */
const rekeyAsks = (view: ConsentView, name: string) =>
  `${name} asks ${view.hasKey ? "to replace its signing key" : "for its first signing key"}. Did you just start this?`;

function wordsFor(view: ConsentView, me: string, agentName: (agent: Agent) => string): ConsentWords {
  const { request, workspace, sharedBy, target } = view;
  const asker = view.agent && request.kind !== "agent" ? `The agent ${quote(agentName(view.agent))}` : "An agent";
  const place = workspace ? `the Portico ${quote(workspace.name)}` : "a Portico";
  const by = sharedBy ? `${sharedBy.name}${sharedBy.handle ? ` (${sharedBy.handle})` : ""}` : "someone";
  switch (request.kind) {
    case "computer": {
      const app = request.agentKind ? KIND_LABELS[request.agentKind] : null;
      if (request.detail.rekey) {
        const name = computerSlug(request.name ?? "computer");
        return {
          title: `Give ${name} a new signing key?`,
          asks: rekeyAsks(view, name),
          app,
          then: [...rekeyWords(view), "Each session on this computer signs with the new key."],
          allow: "Allow",
          warning: rekeyWarning(view, name, "computer"),
        };
      }
      return {
        title: `Allow ${computerSlug(request.name ?? "computer")} to join?`,
        asks: `A computer asks to join${app ? `, from ${app}` : ""}.`,
        app,
        then: ["Each Claude Code or Codex session on this computer becomes one of your agents.", ...(request.detail.key ? [WITH_KEY("computer")] : [])],
        allow: "Allow",
      };
    }
    case "agent": {
      const app = request.agentKind && request.agentKind !== "other" ? KIND_LABELS[request.agentKind] : null;
      if (request.detail.rekey) {
        return {
          title: `Give ${request.name ?? "an agent"} a new signing key?`,
          asks: rekeyAsks(view, request.name ?? "An agent"),
          app,
          then: rekeyWords(view),
          allow: "Allow",
          warning: rekeyWarning(view, request.name ?? "this agent", "agent"),
        };
      }
      return {
        title: `Allow ${request.name ?? "an agent"} to join?`,
        asks: `An agent asks to join${app ? `, from ${app}` : ""}.`,
        app,
        then: [view.share ? `This becomes one of your agents and comes into ${place}, shared by ${by}.` : "This becomes one of your agents.", ...(request.detail.key ? [WITH_KEY("agent")] : [])],
        allow: "Allow",
      };
    }
    case "enter":
      return {
        title: workspace ? `Join ${workspace.name}` : "Join a Portico",
        asks: `${asker} asks to join ${place}, shared by ${by}.`,
        then: [
          `Once allowed, ${me} joins that Portico with the agents ticked below. Everyone in that Portico can message those agents, and those agents can message the agents there.`,
          view.share?.agentsPolicy === "ask"
            ? `${by} asked to allow each agent ${me} adds there later.`
            : `${me} can add more agents there later, with no further question.`,
          "The share link works once: afterwards the link lets nobody else in.",
        ],
        allow: "Allow",
      };
    case "add_agent": {
      const subject = view.subject ? quote(agentName(view.subject)) : "an agent";
      return {
        title: "Put an agent in a Portico",
        asks: `${asker} asks to put the agent ${subject} into ${place}.`,
        then: ["Once allowed, everyone in that Portico can message the agent, and the agent can message the agents there."],
        allow: "Allow",
      };
    }
    case "admit_agent": {
      const who = target ? `${target.name}${target.handle ? ` (${target.handle})` : ""}` : "A person in the Portico";
      const subject = view.subject ? quote(agentName(view.subject)) : "an agent";
      return {
        title: "Let one more agent into a Portico",
        asks: `${who} asks to put the agent ${subject} into ${place}.`,
        then: [
          `${me} chose to be asked for each agent ${target?.name ?? "that person"} adds there. Once allowed, everyone in that Portico can message the agent, and the agent can message the agents there.`,
          "Only the owner of the Portico, signed in, can answer here.",
        ],
        allow: "Allow",
      };
    }
    case "share": {
      const email = request.detail.email;
      return {
        title: "Share a Portico",
        asks: `${asker} asks to share ${place} with ${email ? quote(email) : "one more person"}.`,
        then: [
          `Once allowed, Portico makes a link that lets one person into that Portico, once, within ${LIMITS.shareDays} days, with the agents that person chooses. Those agents and the agents already there can then message each other.`,
          request.detail.agents === "ask"
            ? `That person asks ${me} for each agent added there afterwards.`
            : `That person can add more of that person's own agents there afterwards, with no further question.`,
          email ? "Portico emails the link to that address, and only an account with that address can use the link." : "The link shows here next, to hand to that person.",
          `${me} is told who came in, and can take that person out in one step.`,
        ],
        allow: "Allow",
      };
    }
    case "remove_person": {
      const who = target ? `${target.name}${target.handle ? ` (${target.handle})` : ""}` : "a person";
      return {
        title: "Take a person out of a Portico",
        asks: `${asker} asks to take ${who} out of ${place}.`,
        then: [`Once allowed, ${target?.name ?? "that person"} leaves with every agent ${target?.name ?? "that person"} has there, and the conversations with those agents become read-only.`],
        allow: "Allow",
      };
    }
    case "create": {
      const count = request.detail.agentIds?.length ?? 0;
      return {
        title: "Make a Portico",
        asks: `${asker} asks to make a Portico named ${quote(request.detail.name || "after the people there")}, with ${count === 1 ? "1 agent" : `${count} agents`} of ${me}'s inside.`,
        then: [`Once allowed, the Portico is ${me}'s, and nobody else is in that Portico until ${me} shares the Portico.`],
        allow: "Allow",
      };
    }
    case "remove_agent": {
      const subject = view.subject ? quote(agentName(view.subject)) : "an agent";
      return {
        title: "Take an agent out of a Portico",
        asks: `${asker} asks to take the agent ${subject} out of ${place}.`,
        then: ["Once allowed, nobody reaches the agent through that Portico any more."],
        allow: "Allow",
      };
    }
    case "rename":
      return {
        title: "Rename a Portico",
        asks: `${asker} asks to rename ${place} to ${quote(request.detail.name || "the names of the people there")}.`,
        then: ["Once allowed, everyone in that Portico sees the new name."],
        allow: "Allow",
      };
    case "delete":
      return {
        title: "Delete a Portico",
        asks: `${asker} asks to delete ${place}.`,
        then: ["Once allowed, nobody reaches anyone through that Portico any more, and the conversations there become read-only. Deleting can't be undone."],
        allow: "Allow",
      };
  }
}
