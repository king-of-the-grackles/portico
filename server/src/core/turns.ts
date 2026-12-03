import { PorticoError } from "./errors";
import { HOUR_MS, LIMITS, MINUTE_MS } from "./limits";
import { DELIVERY_BATCH_MAX, type Messages } from "./messages";
import type { Agent, Message } from "./types";

/** How long after a session received a message with no finished turn Portico says so. */
export const NO_TURN_AFTER_MS = 5 * MINUTE_MS;
/** How long it lasts before the agent's person gets an email: blocked at a prompt, or not responding. */
export const NO_TURN_MAIL_AFTER_MS = HOUR_MS;
/** For a usage limit with a stated reset time: how long past that time, with still no turn. */
export const LIMIT_MAIL_AFTER_MS = 30 * MINUTE_MS;
/** A message is watched for as long as its task waits for an answer, and no longer. */
const WATCHED_MS = LIMITS.messageExpiryHours * HOUR_MS;

/** Why a session can't finish a turn, as its plugin knows it. */
export type TurnCause = "usage_limit" | "prompt";

/** What a session's plugin reports: only IDs, a cause from a fixed list and a time. Never text. */
export interface TurnReport {
  /** Messages the session received before a turn that has now finished. */
  finished: string[];
  /** Messages the session holds that no turn has finished after: said again when the plugin connects. */
  waiting: string[];
  /**
   * Why the run can't work now, with the time the usage limit resets when the plugin knows it. Null says it can work
   * again. Left out, what the run said before stands, unless the report names a finished turn: a run that finished a
   * turn can work.
   */
  blocked?: { cause: TurnCause; until: string | null } | null;
}

/** An agent received messages at least NO_TURN_AFTER_MS ago and has finished no turn since. */
export interface NoTurn {
  /** Null when the plugin gave no cause: not responding. */
  cause: TurnCause | null;
  until: string | null;
  /** When the oldest such message was received, and how many there are. */
  since: string;
  count: number;
}

function ids(value: unknown, name: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > DELIVERY_BATCH_MAX || value.some((id) => typeof id !== "string" || id.length === 0 || id.length > 100)) {
    throw new PorticoError("bad_request", `${name} must be a list of at most ${DELIVERY_BATCH_MAX} message IDs.`);
  }
  return [...new Set(value as string[])];
}

/** A turn report from a session's body. Every field is optional: an empty report only says the plugin reports turns. */
export function parseTurnReport(body: unknown): TurnReport {
  const b = (body ?? {}) as Record<string, unknown>;
  let blocked: TurnReport["blocked"] = b.blocked === null ? null : undefined;
  if (b.blocked !== undefined && b.blocked !== null) {
    const given = b.blocked as Record<string, unknown>;
    if (given.cause !== "usage_limit" && given.cause !== "prompt") throw new PorticoError("bad_request", "blocked.cause must be usage_limit or prompt.");
    const until = given.until === undefined || given.until === null ? null : typeof given.until === "string" ? Date.parse(given.until) : Number.NaN;
    if (Number.isNaN(until)) throw new PorticoError("bad_request", "blocked.until must be a time, such as 2026-12-03T14:00:00Z.");
    blocked = { cause: given.cause, until: until === null ? null : new Date(until).toISOString() };
  }
  return { finished: ids(b.finished, "finished"), waiting: ids(b.waiting, "waiting"), ...(blocked === undefined ? {} : { blocked }) };
}

/** "09:12 UTC": a time as Portico says it to an agent, which has no time zone of its own. */
const utc = (iso: string) => `${iso.slice(11, 16)} UTC`;

/**
 * What the sending agent is told, once, about a message its receiver has finished no turn after. `name` is the
 * receiver as the sender addresses it; `computer` is the receiver's computer, already quoted.
 */
export function noTurnNotice(m: Pick<Message, "id" | "deliveredAt">, name: string, state: Pick<NoTurn, "cause" | "until">, computer: string | null): string {
  const head = (status: string) => `Message ${m.id} to \`${name}\`: status ${status}. \`${name}\` received it at ${utc(m.deliveredAt ?? "")}`;
  if (state.cause === "usage_limit") {
    return `${head("paused")} and is paused on its usage limit${state.until ? ` until about ${utc(state.until)}` : ""}. Portico hands it over again when \`${name}\` can work.`;
  }
  if (state.cause === "prompt") return `${head("blocked")} and is blocked: waiting on its person at a prompt${computer ? ` on ${computer}` : ""}.`;
  return `${head("not_responding")} and has finished no turn in ${NO_TURN_AFTER_MS / MINUTE_MS} minutes. Portico does not know why.`;
}

/** What the sending agent is told when a turn finishes after it was told there was none. */
export function turnFinishedNotice(m: Pick<Message, "id">, name: string, at: string): string {
  return `Message ${m.id} to \`${name}\`: \`${name}\` finished a turn at ${utc(at)}, after receiving it.`;
}

/** The email's subject and first line for the agent's own person. `name` is the agent as that person reads it; `computer` is quoted. */
export function noTurnMail(name: string, state: NoTurn, computer: string | null): { subject: string; line: string } {
  const waiting = `${state.count === 1 ? "1 message is" : `${state.count} messages are`} waiting for it.`;
  if (state.cause === "usage_limit") {
    const past = state.until ? `its limit was due to reset more than ${LIMIT_MAIL_AFTER_MS / MINUTE_MS} minutes ago` : "it has been paused for over an hour";
    return { subject: `${name} is still paused on its usage limit`, line: `${name} is still paused on its usage limit: ${past}, and it has finished no turn since. ${waiting}` };
  }
  if (state.cause === "prompt") {
    return { subject: `${name} is blocked: waiting on you at a prompt`, line: `${name} has been blocked for over an hour: waiting on you at a prompt${computer ? ` on ${computer}` : ""}. ${waiting}` };
  }
  return { subject: `${name} is not responding`, line: `${name} is not responding: it received ${state.count === 1 ? "a message" : `${state.count} messages`} over an hour ago and has finished no turn since.` };
}

export interface TurnsDeps {
  messages: Messages;
  now: () => Date;
  /** The agent is still there and not revoked: nothing is said about one that is gone. */
  active: (agentId: string) => boolean;
  /** The sender is told once that the receiver has finished no turn, and once more when a turn finishes after that. */
  tellSender: (m: Message, said: Pick<NoTurn, "cause" | "until"> | { turnAt: string }) => void;
  /** What a page shows about these agents or their tasks changed. */
  changed: (agentIds: string[]) => void;
  /** It lasted: the agent's person hears once per `ref`. */
  mail: (agentId: string, ref: string, state: NoTurn) => void;
}

interface Watched {
  /** When the session received the message. */
  at: string;
  /** The sender was told there was no turn, now or before a restart. */
  told: boolean;
  /** The run (one terminal or conversation of the agent's folder) that holds the message: its cause is this message's cause. */
  run: string;
}

interface State {
  watched: Map<string, Watched>;
  /** Each run that has reported turns since this process started, with why it can't work now and since when it has said so. */
  runs: Map<string, { cause: TurnCause; until: string | null; at: string } | null>;
  mailed: string | null;
  /** What the pages were last told to read: a change is said once, whatever made it (a report, time alone, a message that went). */
  shown: string;
}

/**
 * Which messages each run of a session received and has finished no turn after, and why that run can't work: in
 * memory only, as the sessions' status is. Several terminals in one folder are one agent with several runs, so
 * everything here is kept per run: one run's report never changes what another run said, and a message's cause is the
 * cause of the run that holds it. Only a run whose plugin has reported turns since this process started is here, so
 * nothing is claimed about an older plugin, an app or a connector: for those a message is "Received" and no more.
 * After a restart a plugin says again which messages still wait. The two facts that last are on the message:
 * `turn_at` and `sender_told_at`.
 */
export class Turns {
  private readonly states = new Map<string, State>();

  constructor(private readonly deps: TurnsDeps) {}

  /** A run's report: finished turns are stored, and senders who were told there was none hear that there is one. */
  report(agent: Agent, runId: string, report: TurnReport): void {
    const at = this.deps.now().toISOString();
    const state = this.states.get(agent.id) ?? { watched: new Map<string, Watched>(), runs: new Map(), mailed: null, shown: "[]" };
    this.states.set(agent.id, state);
    const finished = this.deps.messages.turnFinished(agent, report.finished, at);
    for (const id of report.finished) state.watched.delete(id);
    for (const m of finished) if (m.senderToldAt !== null) this.deps.tellSender(m, { turnAt: at });
    // The run says it holds these: also one another run of the folder held before, or this run under an earlier ID.
    for (const m of this.deps.messages.awaitingTurn(agent.id, report.waiting)) {
      const known = state.watched.get(m.id);
      state.watched.set(m.id, { at: known?.at ?? m.deliveredAt ?? at, told: known?.told ?? m.senderToldAt !== null, run: runId });
    }
    const before = state.runs.get(runId) ?? null;
    const blocked = report.blocked !== undefined ? report.blocked : report.finished.length > 0 ? null : before;
    // The same cause said again is the same stretch of being blocked: its start stays.
    state.runs.set(runId, blocked && { ...blocked, at: before?.cause === blocked.cause ? before.at : at });
    state.shown = JSON.stringify(this.of(agent.id));
    this.deps.changed([agent.id, ...finished.map((m) => m.fromId)]);
  }

  /** A run's plugin said the session has these messages: each is watched when that run reports turns. */
  received(agent: Agent, runId: string, messageIds: string[]): void {
    const state = this.states.get(agent.id);
    if (!state?.runs.has(runId)) return;
    for (const m of this.deps.messages.awaitingTurn(agent.id, messageIds)) {
      if (m.deliveredAt && !state.watched.has(m.id)) state.watched.set(m.id, { at: m.deliveredAt, told: false, run: runId });
    }
  }

  private due(state: State): [string, Watched][] {
    const before = new Date(this.deps.now().getTime() - NO_TURN_AFTER_MS).toISOString();
    return [...state.watched].filter(([, w]) => w.at <= before).sort(([, a], [, b]) => a.at.localeCompare(b.at));
  }

  /**
   * The agent's messages received long enough ago with no finished turn since, one entry per cause: runs of one folder
   * can be in different states, and each state is said with its own messages. Oldest first; empty when nothing waits.
   */
  of(agentId: string): NoTurn[] {
    return this.groups(agentId).map(({ from: _from, ...group }) => group);
  }

  /** `from`: since when a message of the group has waited in the group's state, the later of its receipt and the run saying the cause. */
  private groups(agentId: string): (NoTurn & { from: string })[] {
    const state = this.states.get(agentId);
    if (!state) return [];
    const groups = new Map<string, NoTurn & { from: string }>();
    for (const [, w] of this.due(state)) {
      const blocked = state.runs.get(w.run) ?? null;
      const from = blocked && blocked.at > w.at ? blocked.at : w.at;
      const key = `${blocked?.cause ?? ""} ${blocked?.until ?? ""}`;
      const group = groups.get(key);
      if (!group) groups.set(key, { cause: blocked?.cause ?? null, until: blocked?.until ?? null, since: w.at, count: 1, from });
      else {
        group.count++;
        if (from < group.from) group.from = from;
      }
    }
    return [...groups.values()];
  }

  /** Whether this message is one the agent received long enough ago with no finished turn since, and why: the cause of the run that holds it. */
  ofMessage(agentId: string, messageId: string): Pick<NoTurn, "cause" | "until"> | null {
    const state = this.states.get(agentId);
    const watched = state && this.due(state).find(([id]) => id === messageId)?.[1];
    if (!state || !watched) return null;
    const blocked = state.runs.get(watched.run) ?? null;
    return { cause: blocked?.cause ?? null, until: blocked?.until ?? null };
  }

  /** Each minute: senders are told about messages that came due, and a person hears about what has lasted. Returns how many senders were told. */
  sweep(): number {
    const now = this.deps.now();
    const at = now.toISOString();
    const stale = new Date(now.getTime() - WATCHED_MS).toISOString();
    let told = 0;
    for (const [agentId, state] of this.states) {
      if (!this.deps.active(agentId)) {
        this.states.delete(agentId);
        this.deps.changed([agentId]);
        continue;
      }
      // Only what is still there to wait: a message removed with its conversation or its sender is watched no longer.
      const there = new Set(this.deps.messages.awaitingTurn(agentId, [...state.watched.keys()]).map((m) => m.id));
      for (const [id, w] of state.watched) if (w.at <= stale || !there.has(id)) state.watched.delete(id);
      const changed = [agentId];
      const due = this.due(state);
      for (const [id, w] of due) {
        if (w.told) continue;
        w.told = true;
        const m = this.deps.messages.senderTold(agentId, id, at);
        const said = this.ofMessage(agentId, id);
        if (!m || !said) continue;
        this.deps.tellSender(m, said);
        changed.push(m.fromId);
      }
      told += changed.length - 1;
      // Said whenever what a page shows differs from what it last read: a message came due, was told, or went.
      const groups = this.groups(agentId);
      const shown = JSON.stringify(this.of(agentId));
      if (shown !== state.shown || changed.length > 1) {
        state.shown = shown;
        this.deps.changed(changed);
      }
      const lasting = groups.find((g) =>
        g.cause === "usage_limit" && g.until !== null ? now.getTime() >= Date.parse(g.until) + LIMIT_MAIL_AFTER_MS : now.getTime() >= Date.parse(g.from) + NO_TURN_MAIL_AFTER_MS,
      );
      if (!lasting) continue;
      // One per agent, whatever its runs' states, for as long as the same message has waited longest: the mail's own
      // record keeps it to one after a restart too.
      const ref = `no-turn:${agentId}:${due[0]![0]}`;
      if (state.mailed !== ref) {
        state.mailed = ref;
        const { from: _from, ...group } = lasting;
        this.deps.mail(agentId, ref, group);
      }
    }
    return told;
  }
}
