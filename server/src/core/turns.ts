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
  /** Why the run can't work now, with the usage limit's reset time when known. Null: it can work again. Left out: as before (see nextRun). */
  blocked?: { cause: TurnCause; until: string | null } | null;
  /** This run's plugin hands a waiting message to the session again once the run can work. Left out, what the run said before stands; false until said. */
  again?: boolean;
  /** A number that only grows for the run, such as the plugin's clock in milliseconds: one not above the last taken is late (see nextRun). */
  seq?: number;
}

/** What Portico holds about one run, in memory. */
export interface RunState {
  /** Why the run can't work now, and since when it has said so (`at`). Null: it can work, as far as its plugin said. */
  blocked: { cause: TurnCause; until: string | null; at: string } | null;
  again: boolean;
  seq: number | null;
}

export const NEW_RUN: RunState = { blocked: null, again: false, seq: null };

/**
 * THE rule for what a report does to a run's state. One run is one terminal or conversation; another run's reports
 * never come through here for it. `accepted` is how many messages the report's `finished` list marked just now: a
 * message already marked, unknown, or not delivered to the caller marks nothing.
 *
 * | Event (per run)                                        | Cause after                                              | Watched messages after                                                             |
 * |--------------------------------------------------------|----------------------------------------------------------|------------------------------------------------------------------------------------|
 * | report with `blocked` set                              | that cause; its start stays when it had the same cause   | unchanged                                                                          |
 * | report with `blocked: null`                            | none                                                     | unchanged                                                                          |
 * | `blocked` left out, `finished` marks at least one now  | none: a run that finished a turn can work                | the marked ones leave                                                              |
 * | `blocked` left out, `finished` marks nothing (a retry) | unchanged                                                | unchanged                                                                          |
 * | `blocked` left out, `waiting` list                     | unchanged                                                | the named ones still awaiting a turn are held by this run, unless a connected run holds them |
 * | connect (an empty report)                              | unchanged (none for a new run)                           | unchanged                                                                          |
 * | a late or repeated report (`seq` not above the last)   | unchanged                                                | its `finished` still marks what was unmarked (a fact, stored once); `waiting` is not read |
 * | delivery ack or check_inbox by the run                 | unchanged                                                | what that call delivered is held by this run                                       |
 * | sweep                                                  | unchanged; a closed run silent for 72 hours is forgotten | messages gone or 72 hours old leave                                                |
 *
 * So the cause ends in two ways only: the run says `blocked: null`, or a turn of the run newly marks a message.
 */
export function nextRun(run: RunState, report: Pick<TurnReport, "blocked" | "again" | "seq">, accepted: number, at: string): RunState {
  if (isLate(run, report)) return run;
  const blocked =
    report.blocked === undefined
      ? accepted > 0
        ? null
        : run.blocked
      : report.blocked && { ...report.blocked, at: run.blocked?.cause === report.blocked.cause ? run.blocked.at : at };
  return { blocked, again: report.again ?? run.again, seq: report.seq ?? run.seq };
}

const isLate = (run: RunState, report: Pick<TurnReport, "seq">) => report.seq !== undefined && run.seq !== null && report.seq <= run.seq;

/** An agent received messages at least NO_TURN_AFTER_MS ago and has finished no turn since: one message's state. */
export interface MessageNoTurn {
  cause: TurnCause | null;
  until: string | null;
  /** The plugin of the run that holds the message hands it over again once the run can work. */
  again: boolean;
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
  if (b.again !== undefined && typeof b.again !== "boolean") throw new PorticoError("bad_request", "again must be true or false.");
  if (b.seq !== undefined && !(Number.isSafeInteger(b.seq) && (b.seq as number) >= 0)) throw new PorticoError("bad_request", "seq must be a whole number from 0.");
  return {
    finished: ids(b.finished, "finished"),
    waiting: ids(b.waiting, "waiting"),
    ...(blocked === undefined ? {} : { blocked }),
    ...(b.again === undefined ? {} : { again: b.again as boolean }),
    ...(b.seq === undefined ? {} : { seq: b.seq as number }),
  };
}

/** "09:12 UTC": a time as Portico says it to an agent, which has no time zone of its own. */
const utc = (iso: string) => `${iso.slice(11, 16)} UTC`;

/**
 * What the sending agent is told, once, about a message its receiver has finished no turn after. `name` is the
 * receiver as the sender addresses it; `computer` is the receiver's computer, already quoted.
 */
export function noTurnNotice(m: Pick<Message, "id" | "deliveredAt">, name: string, state: MessageNoTurn, computer: string | null): string {
  const head = (status: string) => `Message ${m.id} to \`${name}\`: status ${status}. \`${name}\` received it at ${utc(m.deliveredAt ?? "")}`;
  if (state.cause === "usage_limit") {
    return `${head("paused")} and is paused on its usage limit${state.until ? ` until about ${utc(state.until)}` : ""}.${state.again ? ` Its plugin hands the message over again when \`${name}\` can work.` : ""}`;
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
  /** Whether the run's stream is open now: a message held by a run that is gone can be taken by one that is here. */
  connected: (runId: string) => boolean;
  tellSender: (m: Message, said: MessageNoTurn | { turnAt: string }) => void;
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
  /** Each run that has reported turns since this process started, and when each last did (`heard`). */
  runs: Map<string, RunState>;
  heard: Map<string, string>;
  mailed: string | null;
  /** What the pages were last told to read: a change is said once, whatever made it (a report, time alone, a message that went). */
  shown: string;
}

/**
 * Which messages each run of a session received and has finished no turn after, and why that run can't work: in
 * memory only, as the sessions' status is, and per run (see nextRun). Only a run whose plugin has reported turns since
 * this process started is here, so nothing is claimed about an older plugin, an app or a connector. After a restart a
 * plugin says again which messages still wait. The two facts that last are on the message: `turn_at`, `sender_told_at`.
 */
export class Turns {
  private readonly states = new Map<string, State>();

  constructor(private readonly deps: TurnsDeps) {}

  /** A run's report: finished turns are stored, and senders who were told there was none hear that there is one. */
  report(agent: Agent, runId: string, report: TurnReport): void {
    const at = this.deps.now().toISOString();
    const state = this.states.get(agent.id) ?? { watched: new Map<string, Watched>(), runs: new Map(), heard: new Map(), mailed: null, shown: "[]" };
    this.states.set(agent.id, state);
    const run = state.runs.get(runId) ?? NEW_RUN;
    // A finished turn is a fact about a message, stored once whenever it is heard: only the ones marked just now count.
    const finished = this.deps.messages.turnFinished(agent, report.finished, at);
    for (const m of finished) {
      state.watched.delete(m.id);
      if (m.senderToldAt !== null) this.deps.tellSender(m, { turnAt: at });
    }
    if (!isLate(run, report)) {
      for (const m of this.deps.messages.awaitingTurn(agent.id, report.waiting)) {
        const known = state.watched.get(m.id);
        // Another run of the folder that is connected and holds the message keeps it.
        if (known && known.run !== runId && state.runs.has(known.run) && this.deps.connected(known.run)) continue;
        state.watched.set(m.id, { at: known?.at ?? m.deliveredAt ?? at, told: known?.told ?? m.senderToldAt !== null, run: runId });
      }
    }
    state.runs.set(runId, nextRun(run, report, finished.length, at));
    state.heard.set(runId, at);
    state.shown = JSON.stringify(this.of(agent.id));
    this.deps.changed([agent.id, ...finished.map((m) => m.fromId)]);
  }

  /**
   * A run's plugin acked a delivery: what that ack delivered (received at `since` or later) is watched when the run
   * reports turns. An ack sent twice, or one naming a message delivered earlier, adds nothing.
   */
  received(agent: Agent, runId: string, messageIds: string[], since: string): void {
    const state = this.states.get(agent.id);
    if (!state?.runs.has(runId)) return;
    for (const m of this.deps.messages.awaitingTurn(agent.id, messageIds)) {
      if (m.deliveredAt && m.deliveredAt >= since && !state.watched.has(m.id)) state.watched.set(m.id, { at: m.deliveredAt, told: false, run: runId });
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
      const blocked = state.runs.get(w.run)?.blocked ?? null;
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
  ofMessage(agentId: string, messageId: string): MessageNoTurn | null {
    const state = this.states.get(agentId);
    const watched = state && this.due(state).find(([id]) => id === messageId)?.[1];
    if (!state || !watched) return null;
    const run = state.runs.get(watched.run) ?? NEW_RUN;
    return { cause: run.blocked?.cause ?? null, until: run.blocked?.until ?? null, again: run.again };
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
      // A terminal that closed, holds nothing and said nothing for 72 hours is forgotten, and so is an agent with none left.
      const holding = new Set([...state.watched.values()].map((w) => w.run));
      for (const [run, heard] of state.heard) {
        if (heard > stale || holding.has(run) || this.deps.connected(run)) continue;
        state.runs.delete(run);
        state.heard.delete(run);
      }
      if (state.runs.size === 0 && state.shown === "[]") {
        this.states.delete(agentId);
        continue;
      }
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
