import { PorticoError } from "./errors";
import { HOUR_MS, LIMITS, MINUTE_MS } from "./limits";
import { DELIVERY_BATCH_MAX, type Messages } from "./messages";
import type { Agent, Message } from "./types";

/** How long after a session received a message with no finished turn Portico says so. */
export const NO_TURN_AFTER_MS = 5 * MINUTE_MS;
/** A closed terminal that holds no message is forgotten once it has said nothing for this long. */
const RUN_KEPT_MS = LIMITS.messageExpiryHours * HOUR_MS;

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
  /** When what a reader can see of this run last changed: its cause, the reset time, or `again`. Set by nextRun only, and never moved back. */
  changed: string | null;
}

export const NEW_RUN: RunState = { blocked: null, again: false, seq: null, changed: null };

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
 * | a delivery to the run, by any path (Messages.onDelivered) | unchanged                                             | what was delivered is held by this run                                             |
 * | sweep                                                  | unchanged; a closed run that holds nothing, silent for 72 hours, is forgotten | messages that are gone or whose task has ended leave; none leaves by age |
 *
 * So the cause ends in two ways only: the run says `blocked: null`, or a turn of the run newly marks a message.
 *
 * `changed` is set to the report's time exactly when the cause, the reset time or `again` after differs from before,
 * and in no other case: so it only grows, and it is the one time a task's update time reads from a run (see ofMessage).
 */
export function nextRun(run: RunState, report: Pick<TurnReport, "blocked" | "again" | "seq">, accepted: number, at: string): RunState {
  if (isLate(run, report)) return run;
  const blocked =
    report.blocked === undefined
      ? accepted > 0
        ? null
        : run.blocked
      : report.blocked && { ...report.blocked, at: run.blocked?.cause === report.blocked.cause ? run.blocked.at : at };
  const again = report.again ?? run.again;
  const same = blocked?.cause === run.blocked?.cause && blocked?.until === run.blocked?.until && again === run.again;
  return { blocked, again, seq: report.seq ?? run.seq, changed: same ? run.changed : at };
}

const isLate = (run: RunState, report: Pick<TurnReport, "seq">) => report.seq !== undefined && run.seq !== null && report.seq <= run.seq;

/** A message its agent received at least NO_TURN_AFTER_MS ago, with no finished turn since: why. */
export interface MessageNoTurn {
  cause: TurnCause | null;
  until: string | null;
  /** The plugin of the run that holds the message hands it over again once the run can work. */
  again: boolean;
  /**
   * When what is said here last changed: the latest of 5 minutes after receipt, when this run began to hold the message
   * and the run's `changed`. Each of the three only grows while the message is watched, so this never moves back.
   */
  since: string;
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

export interface TurnsDeps {
  messages: Messages;
  now: () => Date;
  /** The agent is still there and not revoked: nothing is kept about one that is gone. */
  active: (agentId: string) => boolean;
  /** Whether the run's stream is open now: a message held by a run that is gone can be taken by one that is here. */
  connected: (runId: string) => boolean;
  /** Whether the message's task is still in progress: a message is watched until its task ends, however long that is. */
  waits: (message: Message) => boolean;
}

interface Watched {
  /** When the session received the message. */
  at: string;
  /** The run (one terminal or conversation of the agent's folder) that holds the message: its cause is this message's cause. */
  run: string;
  /** When that run began to hold it: at receipt, or when a `waiting` list named it (after a restart, or taken from a run that is gone). */
  held: string;
}

interface State {
  watched: Map<string, Watched>;
  /** Each run that has reported turns since this process started, and when each last did (`heard`). */
  runs: Map<string, RunState>;
  heard: Map<string, string>;
}

/**
 * Which messages each run of a session received and has finished no turn after, and why that run can't work: in
 * memory only, as the sessions' status is, and per run (see nextRun). Only a run whose plugin has reported turns since
 * this process started is here, so nothing is claimed about an older plugin, an app or a connector. After a restart a
 * plugin says again which messages still wait. The fact that lasts is on the message: `turn_at`.
 */
export class Turns {
  private readonly states = new Map<string, State>();

  constructor(private readonly deps: TurnsDeps) {}

  /** The run a call belongs to: a caller with no run of its own (an app, a connector) is its agent's one run. */
  private static run = (agentId: string, runId: string | null) => runId ?? agentId;

  /** A run's report: finished turns are stored on their messages, and the run's state follows the table at nextRun. */
  report(agent: Agent, runId: string | null, report: TurnReport): void {
    const at = this.deps.now().toISOString();
    const run = Turns.run(agent.id, runId);
    const state = this.states.get(agent.id) ?? { watched: new Map<string, Watched>(), runs: new Map(), heard: new Map() };
    this.states.set(agent.id, state);
    const before = state.runs.get(run) ?? NEW_RUN;
    // A finished turn is a fact about a message, stored once whenever it is heard: only the ones marked just now count.
    const finished = this.deps.messages.turnFinished(agent, report.finished, at);
    for (const m of finished) state.watched.delete(m.id);
    if (!isLate(before, report)) {
      for (const m of this.deps.messages.awaitingTurn(agent.id, report.waiting)) {
        const known = state.watched.get(m.id);
        // Another run of the folder that is connected and holds the message keeps it.
        if (known && known.run !== run && state.runs.has(known.run) && this.deps.connected(known.run)) continue;
        if (known?.run !== run) state.watched.set(m.id, { at: known?.at ?? m.deliveredAt ?? at, run, held: at });
      }
    }
    state.runs.set(run, nextRun(before, report, finished.length, at));
    state.heard.set(run, at);
  }

  /**
   * Messages became delivered just now, through whichever path (Messages.onDelivered): each is watched when the run
   * that received it reports turns. This is the only way a delivery is registered; no route calls it.
   */
  received(delivered: Message[], runId: string | null): void {
    for (const m of delivered) {
      const state = this.states.get(m.toId);
      const run = Turns.run(m.toId, runId);
      if (state?.runs.has(run) && m.deliveredAt && m.turnAt === null) state.watched.set(m.id, { at: m.deliveredAt, run, held: m.deliveredAt });
    }
  }

  /** Whether this message is one the agent received long enough ago with no finished turn since, and why: the cause of the run that holds it. */
  ofMessage(agentId: string, messageId: string): MessageNoTurn | null {
    const state = this.states.get(agentId);
    const watched = state?.watched.get(messageId);
    if (!state || !watched) return null;
    const due = Date.parse(watched.at) + NO_TURN_AFTER_MS;
    if (due > this.deps.now().getTime()) return null;
    const run = state.runs.get(watched.run) ?? NEW_RUN;
    const since = [new Date(due).toISOString(), watched.held, run.changed ?? ""].sort().at(-1)!;
    return { cause: run.blocked?.cause ?? null, until: run.blocked?.until ?? null, again: run.again, since };
  }

  /** Each minute: what is no longer there to watch is forgotten. Returns how many messages and runs went. */
  sweep(): number {
    const stale = new Date(this.deps.now().getTime() - RUN_KEPT_MS).toISOString();
    let gone = 0;
    for (const [agentId, state] of this.states) {
      if (!this.deps.active(agentId)) {
        this.states.delete(agentId);
        continue;
      }
      // Watched until its task ends, never by age: one removed with its conversation or its sender, or whose task
      // was answered, expired or closed, is watched no longer. The task's own end time is then its update time.
      const there = new Set(this.deps.messages.awaitingTurn(agentId, [...state.watched.keys()]).filter((m) => this.deps.waits(m)).map((m) => m.id));
      for (const id of [...state.watched.keys()]) if (!there.has(id)) gone += Number(state.watched.delete(id));
      // A terminal that closed, holds nothing and said nothing for 72 hours is forgotten, and so is an agent with none left.
      const holding = new Set([...state.watched.values()].map((w) => w.run));
      for (const [run, heard] of state.heard) {
        if (heard > stale || holding.has(run) || this.deps.connected(run)) continue;
        gone += Number(state.runs.delete(run));
        state.heard.delete(run);
      }
      if (state.runs.size === 0) this.states.delete(agentId);
    }
    return gone;
  }
}
