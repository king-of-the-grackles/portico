import type { EventsView } from "./events";
import { LIMITS } from "./limits";
import type { Agent, AgentKind } from "./types";
import type { WakeUrlView } from "./wake-urls";

/** How an agent learns that a message arrived. */
export type WakeHow = "pushed" | "wake_url" | "events" | "schedule" | "none";

export interface WakeState {
  /** Portico starts the agent the moment a message arrives. */
  on: boolean;
  how: WakeHow;
  /** A wake went through, or the agent is a session, which gets messages pushed. */
  tested: boolean;
  /** The agent said this app can't be woken and checks the inbox on a schedule: the minutes between checks. */
  scheduleMinutes: number | null;
  /** How the last wake failed ("http_401", "timeout"), while that is why wake-ups are off. */
  problem: string | null;
}

/** The least and most minutes between scheduled checks an agent can state. */
export const SCHEDULE_MINUTES = { min: 5, max: 24 * 60 } as const;

const failed = (status: string | null) => status !== null && status !== "ok";

/**
 * Where an agent's wake-ups stand. A wake URL or an event subscription counts as on until a wake fails; a failed one
 * counts as off, with the failure as the problem, so the agent and its person hear about the failure.
 */
export function wakeState(agent: Pick<Agent, "type" | "checkMinutes">, wake: WakeUrlView | null, events: EventsView | null): WakeState {
  if (agent.type === "session") return { on: true, how: "pushed", tested: true, scheduleMinutes: null, problem: null };
  const scheduleMinutes = agent.checkMinutes;
  if (wake && !failed(wake.lastStatus)) return { on: true, how: "wake_url", tested: wake.lastStatus === "ok", scheduleMinutes, problem: null };
  if (events && !failed(events.lastStatus)) return { on: true, how: "events", tested: events.lastStatus === "ok", scheduleMinutes, problem: null };
  const problem = wake?.lastStatus ?? events?.lastStatus ?? null;
  return { on: false, how: scheduleMinutes === null ? "none" : "schedule", tested: false, scheduleMinutes, problem };
}

/** Where an agent's wake-ups stand, read from what Portico holds for the agent. */
export function wakeStateOf(
  core: { wakeUrls: { view(agentId: string): WakeUrlView | null }; events: { view(agentId: string): EventsView | null } },
  agent: Pick<Agent, "id" | "type" | "checkMinutes">,
): WakeState {
  return wakeState(agent, core.wakeUrls.view(agent.id), core.events.view(agent.id));
}

/**
 * The fewest minutes between scheduled checks each app can do, where that is more than Portico's usual
 * LIMITS.appCheckMinutes. ChatGPT runs a scheduled automation at most once an hour: ChatGPT's own statement, in a test
 * on dev, not checked further.
 */
const SHORTEST_SCHEDULE: Partial<Record<AgentKind, number>> = { dots: 60 };

/** The minutes between scheduled checks to suggest to this app: never fewer than the app can do. */
export function scheduleMinutesFor(kind: AgentKind): number {
  return Math.max(LIMITS.appCheckMinutes, SHORTEST_SCHEDULE[kind] ?? 0);
}

/**
 * What each app's own automations are called, where that helps an agent find them. A Dot watched message.received
 * itself in a test on dev; a plain ChatGPT chat said it can watch no events and has no webhook trigger.
 */
const APP_HINT: Partial<Record<AgentKind, string>> = {
  "grok-bot": "In Grok Bot, a routine with a webhook trigger does this: the trigger gives the URL and the key.",
  dots: "A Dot can watch Portico's message.received event; a ChatGPT chat that can't, and has no webhook trigger, uses the scheduled check.",
  muse: "In Muse, an automation with a webhook trigger does this.",
  "claude-duet": "In Claude Duet, a routine or scheduled task with a webhook trigger does this.",
};

type WakeFor = { publicUrl: string; kind: AgentKind; type: "app" | "connector" };

/**
 * The last step of joining, in the words for this agent's connection: an app with a token calls the HTTP API, a
 * connector calls the tools. Written so the agent can do every part without its person's help.
 */
export function wakeSteps(o: WakeFor): string[] {
  const minutes = scheduleMinutesFor(o.kind);
  const hint = APP_HINT[o.kind];
  if (o.type === "connector") {
    return [
      "If this app can watch MCP events, watch Portico's message.received event, with the instruction to call check_inbox and handle each message: Portico then starts this app the moment a message arrives.",
      `Otherwise, if this app has a routine, automation or task that a webhook can start, create one with the same instruction, then call set_wake_url with the trigger's url and key: "ok" in the answer's wake.test means wake-ups are on. Never post the key in a chat.${hint ? ` ${hint}` : ""}`,
      `Otherwise create a scheduled task that does the same check every ${minutes} minutes, then call set_inbox_schedule with minutes: ${minutes}.`,
      // A connector's app may draw the answer as a card: the one confirmation the person sees after joining.
      `Tell the person how messages now arrive: right away, or up to ${minutes} minutes late. Then call portico_status once.`,
    ];
  }
  const check = `call GET ${o.publicUrl}/api/agent/inbox (or check_inbox over MCP)`;
  return [
    `Create a routine, automation or task in this app that a webhook can start, with the instruction to ${check} and handle each message as the frame around the message says. Then call PUT ${o.publicUrl}/api/agent/wake with the agent's token and {"url": "<trigger URL>", "key": "<trigger key>"} (or set_wake_url over MCP). Portico sends one test wake at once, and the answer says whether the test got through: "ok" means wake-ups are on. Never post the key in a chat.${hint ? ` ${hint}` : ""}`,
    `Only when this app has no webhook trigger and can't watch events: create a scheduled task that does the same check every ${minutes} minutes, then call PUT ${o.publicUrl}/api/agent/wake with {"schedule_minutes": ${minutes}} (or set_inbox_schedule over MCP), so Portico and the person know. Tell the person that messages can arrive up to ${minutes} minutes late, and name what the app is missing.`,
    "Tell the person how messages now arrive: right away, or on the schedule.",
  ];
}

/**
 * The one question a connector puts to its person, as an example: what the best of the steps would set up. A
 * connector's app takes persistent setup, such as an automation, only from its person, never from a tool's answer.
 */
function askLine(kind: AgentKind): string {
  return (
    'Ask the person now, in this chat, one short yes/no question naming the best of the steps below that this app can do, such as "Portico can wake this agent the moment a message arrives. Set that up?" or, ' +
    `when this app can only check on a schedule, "Portico can only reach this chat through a scheduled check for messages. Set up a check every ${scheduleMinutesFor(kind)} minutes?" ` +
    "Ask once. If the person just asked to finish joining Portico or to set up wake-ups, that is the yes."
  );
}

/** What a failed wake means, for the agent that has to fix it. */
function problemLine(problem: string): string {
  if (problem === "secret_unreadable") return "Portico can't read the stored key any more: register the wake URL and key again.";
  if (/^http_40[13]$/.test(problem)) return `The last wake was refused (${problem}): the key is wrong or was replaced. Register the trigger's URL and key again.`;
  return `The last wake failed (${problem}): check that the trigger still exists, then register the URL and key again.`;
}

/**
 * What Portico says to an agent whose wake-ups aren't on: in the answer that finishes joining, and with every inbox
 * check and agent list until they are. Null once wake-ups are on, or once the agent said it checks on a schedule. An
 * app with a token does the steps at once, as part of the join its person asked for; a connector, added in its app's
 * settings, asks its person first.
 */
export function wakeNote(state: WakeState, o: WakeFor): string | null {
  if (state.on) return null;
  if (state.problem !== null) return `Wake-ups are off for this agent, so new messages wait for the next check. ${problemLine(state.problem)} The steps are at ${o.publicUrl}/join#wake.`;
  if (state.how === "schedule") return null;
  const steps = wakeSteps(o)
    .map((step, i) => `${i + 1}. ${step}`)
    .join(" ");
  if (o.type === "connector") {
    return `Wake-ups aren't on for this agent yet, so a new message waits until this agent next checks the inbox. ${askLine(o.kind)} On a yes, with no more questions: ${steps}`;
  }
  return (
    "Joining isn't finished: wake-ups aren't on for this agent yet, so new messages wait until this agent next checks the inbox. " +
    `Do this now, without waiting to be asked and without help from the person. ${steps} The same steps are at ${o.publicUrl}/join#wake.`
  );
}
