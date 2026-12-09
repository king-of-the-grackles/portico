import type { Database } from "bun:sqlite";
import type { EventsEnded, EventsView } from "./events";
import { DAY_MS, HOUR_MS, LIMITS, MINUTE_MS } from "./limits";
import type { Agent, AgentKind } from "./types";
import { WAKE_NOT_CONFIRMED, type WakeUrlView } from "./wake-urls";

/**
 * How an agent learns that a message arrived. A session is pushed to when Portico can start it (Claude Code, Codex in a
 * terminal), and otherwise gets what arrived when each turn ends (the Codex app). An app whose waiting address is on
 * has a polling script that reads it about once a minute and starts the agent when something new waits.
 */
export type WakeHow =
  | "pushed"
  | "turn_end"
  | "wake_url"
  | "events"
  | "waiting_address"
  | "schedule"
  | "none";

/** Wake-ups that worked and stopped: which way, since when, and why. */
export interface WakeStopped {
  via: "wake_url" | "events" | "schedule";
  /** When they stopped: the first failure Portico recorded, the subscription's end, or the last check before a schedule went quiet. */
  at: string;
  /** "http_401", "timeout", "secret_unreadable"; "ran_out" for a subscription that ended; null for a schedule. */
  reason: string | null;
}

export interface WakeState {
  /** Portico starts the agent the moment a message arrives. */
  on: boolean;
  how: WakeHow;
  /** A wake went through, or the agent is a session that gets messages pushed. */
  tested: boolean;
  /** The agent said this app can't be woken and checks the inbox on a schedule: the minutes between checks. */
  scheduleMinutes: number | null;
  /** How the last wake failed ("http_401", "timeout"), while that is why wake-ups are off. */
  problem: string | null;
  /** Wake-ups stopped: the agent is told to turn wake-ups back on itself. Null while they are on, or if they never were. */
  stopped: WakeStopped | null;
  /** When the agent's own app stopped its event subscription: the person's choice there, which the agent leaves alone. */
  turnedOff: string | null;
}

/** The least and most minutes between scheduled checks an agent can state. */
export const SCHEDULE_MINUTES = { min: 5, max: 24 * 60 } as const;

/** A schedule counts as stopped once this many of its checks are missed in a row. */
const SCHEDULE_MISSED_CHECKS = 3;

/**
 * The last moment an agent's stated schedule still counts as running, in ms: counted from the agent's last call, or
 * from when the agent joined. Null for an agent that stated none.
 */
export function scheduleRunsUntil(
  agent: Pick<Agent, "type" | "checkMinutes" | "lastSeenAt" | "createdAt">,
): number | null {
  if (agent.type === "session" || agent.checkMinutes === null) return null;
  return (
    Date.parse(agent.lastSeenAt ?? agent.createdAt) +
    SCHEDULE_MISSED_CHECKS * agent.checkMinutes * MINUTE_MS
  );
}

/** The person's banner about stopped wake-ups waits this long for the agent to turn them back on itself... */
export const BANNER_AFTER_STOPPED_MS = DAY_MS;
/** ...or until a message has waited this long for the agent, whichever comes first. */
export const BANNER_AFTER_WAITING_MS = HOUR_MS;

/**
 * Whether the person is asked to step in: wake-ups stopped and the agent hasn't turned them back on itself within
 * BANNER_AFTER_STOPPED_MS, or a message has waited BANNER_AFTER_WAITING_MS. Until then the person sees only the calm
 * "Wake-ups stopped" line. `oldestWaiting` is when the oldest message waiting for the agent became deliverable.
 */
export function bannerDue(
  stopped: WakeStopped | null,
  oldestWaiting: string | null,
  now: number,
): boolean {
  if (!stopped) return false;
  if (now - Date.parse(stopped.at) >= BANNER_AFTER_STOPPED_MS) return true;
  return oldestWaiting !== null && now - Date.parse(oldestWaiting) >= BANNER_AFTER_WAITING_MS;
}

/**
 * The next moment the person's view of the agent's wake-ups changes with time alone, so an open page can read it again
 * then: the banner falling due, or a schedule's checks counting as missed. Null when only an event can change it.
 */
export function wakeRecheckAt(
  state: WakeState,
  agent: Pick<Agent, "type" | "checkMinutes" | "lastSeenAt" | "createdAt">,
  oldestWaiting: string | null,
  now: number,
): string | null {
  if (state.stopped) {
    if (bannerDue(state.stopped, oldestWaiting, now)) return null;
    const times = [Date.parse(state.stopped.at) + BANNER_AFTER_STOPPED_MS];
    if (oldestWaiting !== null) times.push(Date.parse(oldestWaiting) + BANNER_AFTER_WAITING_MS);
    return new Date(Math.min(...times)).toISOString();
  }
  const until = state.how === "schedule" ? scheduleRunsUntil(agent) : null;
  return until === null ? null : new Date(until + 1).toISOString();
}

/** What Portico holds about an app's or connector's wake-ups, read in one place. */
interface WakeFacts {
  wake: WakeUrlView | null;
  events: EventsView | null;
  /** How the last subscription to message.received ended, while none is live. */
  ended: EventsEnded | null;
  /** When Portico last recorded wake-ups stopping for this agent, for each way of waking. */
  stoppedAt: { wake_url: string | null; events: string | null };
  /** The agent's waiting address is on: it polls instead of being woken, and no schedule is counted as missed. */
  waitingAddress?: boolean;
  now: number;
}

const failed = (status: string | null) => status !== null && status !== "ok";

/**
 * Where an app's or connector's wake-ups stand. A wake URL or an event subscription counts as on until a wake fails. A
 * failed one, a subscription that ran out, or a schedule with SCHEDULE_MISSED_CHECKS checks missed counts as stopped,
 * so the agent and its person hear about it. A schedule is measured from the agent's last call: checking the inbox and
 * stating the schedule both count.
 */
function wakeState(
  agent: Pick<Agent, "type" | "checkMinutes" | "lastSeenAt" | "createdAt">,
  facts: WakeFacts,
): WakeState {
  const scheduleMinutes = agent.type === "session" ? null : agent.checkMinutes;
  const off = {
    on: false,
    tested: false,
    scheduleMinutes,
    problem: null,
    stopped: null,
    turnedOff: null,
  };
  const { wake, events, ended } = facts;
  if (wake && !failed(wake.lastStatus))
    return { ...off, on: true, how: "wake_url", tested: wake.lastStatus === "ok" };
  if (events?.healthy) return { ...off, on: true, how: "events", tested: events.tested };
  if (facts.waitingAddress) return { ...off, how: "waiting_address" };
  const how: WakeHow = scheduleMinutes === null ? "none" : "schedule";
  const problem = wake?.lastStatus ?? events?.lastStatus ?? null;
  if (problem !== null && wake) {
    // A wake URL stopped only when a stop of the wake URL was recorded since it was set: one whose test wake failed
    // never worked.
    const recorded = facts.stoppedAt.wake_url;
    const since = recorded !== null && recorded >= wake.createdAt ? recorded : null;
    return {
      ...off,
      how,
      problem,
      stopped: since ? { via: "wake_url", at: since, reason: problem } : null,
    };
  }
  if (problem !== null) {
    // A subscription's callback answered Portico's challenge when it subscribed, so a failed delivery means it stopped:
    // since the stop recorded for these subscriptions, or else the last failed delivery.
    const recorded = facts.stoppedAt.events;
    const since =
      (events && recorded !== null && recorded >= events.since ? recorded : events?.lastAt) ??
      new Date(facts.now).toISOString();
    return { ...off, how, problem, stopped: { via: "events", at: since, reason: problem } };
  }
  // A subscription that ran out stopped wake-ups, unless the agent has since said it checks on a schedule instead.
  if (ended?.why === "ran_out" && scheduleMinutes === null)
    return { ...off, how, stopped: { via: "events", at: ended.at, reason: "ran_out" } };
  const until = scheduleRunsUntil(agent);
  if (until !== null && facts.now > until)
    return {
      ...off,
      how,
      stopped: { via: "schedule", at: agent.lastSeenAt ?? agent.createdAt, reason: null },
    };
  return { ...off, how, turnedOff: ended?.why === "unsubscribed" ? ended.at : null };
}

/**
 * Ends what wakes the agents because a credential of theirs was taken away: whoever held it may have subscribed the
 * agent to events or set its wake URL, so nothing is sent to either afterwards. Every path that takes an agent's or a
 * client's credentials away calls this, inside its transaction.
 *
 * Subscriptions: every row with a secret and a callback goes, and a delivery waiting to be retried finds none. Wake
 * URLs: `all` when the person's own sign-in may have been used too (a recovery, a revoked agent); `agent_set` when
 * only an agent's credential was, which leaves a wake URL the person set on the agent's page and removes one set
 * with a token, which is also what a token holder's overwrite of the person's leaves.
 *
 * No "stopped" row is kept and nothing is recorded as wake-ups stopping: nothing ran out and the person stopped
 * nothing. An agent that signs in again finds wake-ups not set up, as after joining. What was kept of earlier endings
 * stays, the person's unsubscribe included, unless `records` is set: for an agent revoked for good, those go too.
 */
export function endWakeUps(
  db: Database,
  agentIds: string[],
  o: { wakeUrls: "all" | "agent_set"; records?: boolean },
): void {
  const subscriptions = db.query(
    `DELETE FROM event_subscriptions WHERE agent_id = $id${o.records ? "" : " AND secret != ''"}`,
  );
  const wakeUrls = db.query(
    `DELETE FROM wake_urls WHERE agent_id = $id${o.wakeUrls === "all" ? "" : " AND set_by IS NULL"}`,
  );
  for (const id of agentIds) {
    subscriptions.run({ id });
    wakeUrls.run({ id });
  }
}

/** What wakeStateOf reads. */
export interface WakeSources {
  wakeUrls: { view(agentId: string): WakeUrlView | null };
  events: { view(agentId: string): EventsView | null; ended(agentId: string): EventsEnded | null };
  activity: {
    lastAt(kind: "wake_stopped", agentId: string, via: "wake_url" | "events"): string | null;
  };
  agents: { canBeWoken(agent: Agent): boolean };
  beacons?: { on(agentId: string): boolean };
  now: () => Date;
}

/**
 * Where an agent's wake-ups stand, read from what Portico holds for the agent. A session is pushed to when Portico can
 * start it, and otherwise gets messages when each turn ends. Pass the agent as loaded before the call being answered:
 * its last-seen time is then the check before this one.
 */
export function wakeStateOf(core: WakeSources, agent: Agent): WakeState {
  if (agent.type === "session") {
    const on = core.agents.canBeWoken(agent);
    return {
      on,
      how: on ? "pushed" : "turn_end",
      tested: on,
      scheduleMinutes: null,
      problem: null,
      stopped: null,
      turnedOff: null,
    };
  }
  return wakeState(agent, {
    wake: core.wakeUrls.view(agent.id),
    events: core.events.view(agent.id),
    ended: core.events.ended(agent.id),
    stoppedAt: {
      wake_url: core.activity.lastAt("wake_stopped", agent.id, "wake_url"),
      events: core.activity.lastAt("wake_stopped", agent.id, "events"),
    },
    waitingAddress: core.beacons?.on(agent.id) ?? false,
    now: core.now().getTime(),
  });
}

/**
 * What every app agent reads before its wake steps: what the setup is, and that the person says yes first. Agents
 * refused the earlier wording, which told them to set this up at once without asking, as an untrusted instruction.
 */
export const WAKE_CONFIRM =
  "Wake-ups are how this agent learns that a Portico message arrived. Confirm with your person before creating any routine, schedule or subscription.";

/** Apps that nothing outside can start and that have no polling script: a repeating task there checks the inbox, at the interval the app allows. */
const SCHEDULED: Partial<Record<AgentKind, { task: string; minutes: number }>> = {
  "claude-duet": { task: "a routine", minutes: 60 },
};

/** Whether this app checks the inbox on a schedule because nothing outside can start it, as Claude Duet does. */
export const checksOnSchedule = (kind: AgentKind): boolean => SCHEDULED[kind] !== undefined;

/** Whether this app checks about once a minute through its waiting address because nothing outside can start it, as Muse does. */
export const pollsWaitingAddress = (kind: AgentKind): boolean => kind === "muse";

/** Muse's fallback when it can't run a polling script: a repeating task, every this many minutes. */
const MUSE_FALLBACK_MINUTES = 10;

const STATUS_CARD =
  " Then call portico_status once: the answer confirms to the person that this agent is on Portico.";

/**
 * Grok Bot's wake setup, written here and nowhere else: the join page, the join skill, `next`, wake_note and
 * set_wake_url's text all read these five steps. Portico makes the secret, so no step asks the agent or the person
 * for a key, and the person does nothing.
 */
export function grokBotWakeSteps(o: { publicUrl: string; type: "app" | "connector" }): string[] {
  const tool = o.type === "connector";
  const check = tool
    ? "call check_inbox"
    : `call GET ${o.publicUrl}/api/agent/inbox (or check_inbox over MCP)`;
  const set = tool
    ? "set_wake_url with url"
    : `PUT ${o.publicUrl}/api/agent/wake with the agent's token and {"url": "<trigger address>"} (or set_wake_url over MCP)`;
  return [
    `Make a routine with a webhook trigger, with the instruction to ${check} and handle each message as the frame around the message says.`,
    `Call ${set}: the trigger's address only, never a key. Portico answers once with wake.signing_secret and wake.signature_header.`,
    "Write the secret to a private file, set it on the routine with the routine tool's set_sender_secret action and the header name from wake.signature_header, then delete the file. Never repeat the secret in the chat or to the person.",
    `Call ${set} again: the same address only. Portico sends a signed test wake, and wake.test "ok" means wake-ups are on.`,
    `Tell the person in one line that Portico now wakes this agent when a message arrives.${tool ? STATUS_CARD : ""}`,
  ];
}

/**
 * For a Grok Bot that began wake setup and isn't woken yet: two calm lines, the second with the one step that is
 * next. Null where the general note already fits: nothing begun yet, or a watch on events or a schedule that stopped.
 */
function grokBotNextNote(
  state: WakeState,
  o: { publicUrl: string; type: "app" | "connector" },
): string | null {
  if (state.problem === null || (state.stopped && state.stopped.via !== "wake_url")) return null;
  const set =
    o.type === "connector"
      ? "set_wake_url"
      : `PUT ${o.publicUrl}/api/agent/wake (or set_wake_url over MCP)`;
  if (state.problem === WAKE_NOT_CONFIRMED) {
    return `Wake-ups aren't on yet, and setup goes on.\nNext: set the secret Portico gave on the routine with set_sender_secret and the header name, then call ${set} with the same address only: that sends the test wake.`;
  }
  const what = state.stopped
    ? `Wake-ups stopped on ${day(state.stopped.at)}`
    : "Wake-ups aren't on yet";
  return `${what}: the last wake didn't get through (${state.problem}). Setup goes on without asking the person.\nNext: make the routine's trigger again if it's gone, then call ${set} with the trigger's address and new_secret: true, and go on from step 3 at ${o.publicUrl}/join#wake.`;
}

/**
 * The last step of joining, in the words for this agent's app and connection: an app with a token calls the HTTP API,
 * a connector calls the tools. Every surface that tells an agent how to set up wake-ups reads these.
 */
export function wakeSteps(o: {
  publicUrl: string;
  kind: AgentKind;
  type: "app" | "connector";
}): string[] {
  if (o.kind === "grok-bot") return grokBotWakeSteps(o);
  const tool = o.type === "connector";
  const check = tool
    ? "call check_inbox"
    : `call GET ${o.publicUrl}/api/agent/inbox (or check_inbox over MCP)`;
  const register = tool
    ? "call set_wake_url with the trigger's url and key"
    : `call PUT ${o.publicUrl}/api/agent/wake with the agent's token and {"url": "<trigger URL>", "key": "<trigger key>"} (or set_wake_url over MCP)`;
  const schedule = (minutes: number) =>
    tool
      ? `call set_inbox_schedule with minutes: ${minutes}`
      : `call PUT ${o.publicUrl}/api/agent/wake with {"schedule_minutes": ${minutes}} (or set_inbox_schedule over MCP)`;
  const handle = `with the instruction to ${check} and handle each message as the frame around the message says`;
  // A connector's app may draw the answer as a card: the one confirmation the person sees after joining.
  const status = tool ? STATUS_CARD : "";
  if (pollsWaitingAddress(o.kind)) {
    // Muse's hook polls the waiting address with no token: the address lives only in a private file, never in the hook.
    const make = tool
      ? 'call waiting_address with action "make"'
      : `call PUT ${o.publicUrl}/api/agent/beacon with the agent's token and {} (or waiting_address with action "make" over MCP)`;
    // An address left on would hide the fallback's schedule: Portico would count the agent as polling.
    const off = tool
      ? 'call waiting_address with action "off"'
      : `call DELETE ${o.publicUrl}/api/agent/beacon (or waiting_address with action "off" over MCP)`;
    return [
      `With your person's yes, ${make}. The answer holds this agent's waiting address once: write it straight to a private file (mode 600), never into the chat, a script or a log.`,
      "Create a polling script (a hook) that runs every 60 seconds: it reads the address from that private file, fetches it, keeps the last mark, and starts a real run of this agent only when mark changed and waiting is above 0. On any error it does nothing, and 404 means the address is off.",
      `The run it starts has the instruction to ${check} and handle each message as the frame around the message says.`,
      `Tell your person that this agent now checks for messages about once a minute through its waiting address, which tells only how many messages wait.${status}`,
      `If a polling script is not available: ${off}, then create a repeating scheduled task (cron) that runs every ${MUSE_FALLBACK_MINUTES} minutes ${handle}, then ${schedule(MUSE_FALLBACK_MINUTES)}.`,
    ];
  }
  const scheduled = SCHEDULED[o.kind];
  if (scheduled) {
    return [
      `With your person's yes, create ${scheduled.task} that runs every ${scheduled.minutes} minutes (its shortest interval), ${handle}.`,
      `Then ${schedule(scheduled.minutes)}, so Portico and your person know how often this agent checks.`,
      `Tell your person that messages are picked up at the next check, so up to ${scheduled.minutes} minutes late.${status}`,
    ];
  }
  if (o.kind === "dots" && tool) {
    return [
      `With your person's yes, subscribe this Dot to Portico's message.received event, ${handle}. No key or secret is needed.`,
      `Tell your person which agent name you connected as, and that new messages now wake this Dot: whether it replies depends on your person's instructions.${status}`,
    ];
  }
  return [
    ...(tool
      ? [
          `If this app can watch MCP events, watch Portico's message.received event, ${handle}. Portico then starts this app the moment a message arrives, and this step is done.`,
        ]
      : []),
    `${tool ? "Otherwise create" : "Create"} a routine, automation or task in this app that a webhook can start, ${handle}. Then ${register}. Portico sends one test wake at once, and the answer says whether the test got through: "ok" means wake-ups are on. Never post the key in a chat.`,
    `Only when this app has no webhook trigger and can't watch events: create a scheduled task that does the same check every ${LIMITS.appCheckMinutes} minutes, then ${schedule(LIMITS.appCheckMinutes)}, so Portico and the person know. Tell the person that messages can arrive up to ${LIMITS.appCheckMinutes} minutes late, and name what the app is missing.`,
    `Tell the person how messages now arrive: right away, or on the schedule.${status}`,
  ];
}

/** A day as an agent reads it in a note: "Dec 30", in UTC. */
function day(at: string): string {
  return new Date(at).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

/** What a failed wake means, for an agent whose wake URL never worked. */
function problemLine(problem: string): string {
  if (problem === "secret_unreadable")
    return "Portico can't read the stored key any more: register the wake URL and key again.";
  if (/^http_40[13]$/.test(problem))
    return `The last wake was refused (${problem}): the key is wrong or was replaced. Register the trigger's URL and key again.`;
  return `The last wake failed (${problem}): check that the trigger still exists, then register the URL and key again.`;
}

/** What a failed wake means, for an agent whose wake-ups worked and stopped. */
function failedWake(problem: string): string {
  if (problem === "secret_unreadable") return "Portico can't read the stored key any more";
  if (/^http_40[13]$/.test(problem))
    return `Portico's wake was refused (${problem}), so the trigger's key changed or the trigger is gone`;
  return `Portico's wake failed (${problem}), so the trigger may be gone`;
}

/** The note for wake-ups that stopped: what happened, and the one step that turns them back on, without asking. */
function stoppedNote(
  stopped: WakeStopped,
  minutes: number | null,
  o: { publicUrl: string; type: "app" | "connector" },
): string {
  const again = "Your person already said yes, so don't ask again.";
  if (stopped.via === "schedule") {
    const set =
      o.type === "connector"
        ? "call set_inbox_schedule"
        : `call PUT ${o.publicUrl}/api/agent/wake with {"schedule_minutes": ${minutes}} (or set_inbox_schedule over MCP)`;
    return (
      `Your scheduled check seems to have stopped: before this one, your last check was ${day(stopped.at)}, and you said every ${minutes} minutes. ` +
      `Turn the scheduled task back on, or make it again, then ${set}${o.type === "connector" ? ` with minutes: ${minutes}` : ""}. ${again}`
    );
  }
  if (stopped.via === "events") {
    const what = stopped.reason === "ran_out" ? "ran out" : `failed (${stopped.reason})`;
    return (
      `Wake-ups stopped on ${day(stopped.at)}: your watch on Portico's message.received event ${what}, so new messages wait for your next check. ` +
      `Watch message.received again now, with the instruction to call check_inbox and handle each message. ${again}`
    );
  }
  const register =
    o.type === "connector"
      ? "call set_wake_url with its URL and key"
      : `call PUT ${o.publicUrl}/api/agent/wake with its URL and key (or set_wake_url over MCP)`;
  return `Wake-ups stopped on ${day(stopped.at)}: ${failedWake(stopped.reason ?? "")}. Make the trigger again if it's gone, then ${register}. ${again} The steps are at ${o.publicUrl}/join#wake.`;
}

/**
 * What Portico says to an agent whose wake-ups aren't on: in the answer that finishes joining, and with every inbox
 * check and agent list until they are. Null once wake-ups are on, for a session, while its waiting address is on, or
 * once the agent said it checks on a schedule that is still running.
 */
export function wakeNote(
  state: WakeState,
  o: { publicUrl: string; kind: AgentKind; type: "app" | "connector" },
): string | null {
  if (
    state.on ||
    state.how === "pushed" ||
    state.how === "turn_end" ||
    state.how === "waiting_address"
  )
    return null;
  const grokBot = o.kind === "grok-bot" ? grokBotNextNote(state, o) : null;
  if (grokBot) return grokBot;
  if (state.stopped) return stoppedNote(state.stopped, state.scheduleMinutes, o);
  if (state.problem === WAKE_NOT_CONFIRMED) {
    const test =
      o.type === "connector"
        ? "call set_wake_url"
        : `call PUT ${o.publicUrl}/api/agent/wake (or set_wake_url over MCP)`;
    return `Wake-ups aren't confirmed yet. One step is left: set the signing secret and the header name Portico gave on the trigger, then ${test} with the same url and no key. Portico then sends a test wake and keeps the secret as it is.`;
  }
  if (state.problem !== null)
    return `Wake-ups are off for this agent, so new messages wait for the next check. ${problemLine(state.problem)} The steps are at ${o.publicUrl}/join#wake.`;
  if (state.how === "schedule") return null;
  if (state.turnedOff !== null) {
    return `Wake-ups are off: the watch on Portico's message.received event was stopped in your app on ${day(state.turnedOff)}, which is your person's choice. New messages wait for your next check. Turn wake-ups back on only if your person asks.`;
  }
  const steps = wakeSteps(o)
    .map((step, i) => `${i + 1}. ${step}`)
    .join(" ");
  return (
    "Joining isn't finished: wake-ups aren't on for this agent yet, so new messages wait until this agent next checks the inbox. " +
    `${WAKE_CONFIRM} ${steps} The same steps are at ${o.publicUrl}/join#wake.`
  );
}
