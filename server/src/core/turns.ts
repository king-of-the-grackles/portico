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
  /** Why the session can't work now, with the time the usage limit resets when the plugin knows it. Null when it can. */
  blocked: { cause: TurnCause; until: string | null } | null;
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
  let blocked: TurnReport["blocked"] = null;
  if (b.blocked !== undefined && b.blocked !== null) {
    const given = b.blocked as Record<string, unknown>;
    if (given.cause !== "usage_limit" && given.cause !== "prompt") throw new PorticoError("bad_request", "blocked.cause must be usage_limit or prompt.");
    const until = given.until === undefined || given.until === null ? null : typeof given.until === "string" ? Date.parse(given.until) : Number.NaN;
    if (Number.isNaN(until)) throw new PorticoError("bad_request", "blocked.until must be a time, such as 2026-12-03T14:00:00Z.");
    blocked = { cause: given.cause, until: until === null ? null : new Date(until).toISOString() };
  }
  return { finished: ids(b.finished, "finished"), waiting: ids(b.waiting, "waiting"), blocked };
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
  tellSender: (m: Message, said: NoTurn | { turnAt: string }) => void;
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
}

/**
 * Which messages each session received and has finished no turn after, and why it can't work: in memory only, as the
 * sessions' status is. Only an agent whose plugin has reported turns since this process started is here, so nothing is
 * claimed about an older plugin, an app or a connector: for those a message is "Received" and no more. After a restart
 * a plugin says again which messages still wait. The two facts that last are on the message: `turn_at` and
 * `sender_told_at`.
 */
export class Turns {
  private readonly states = new Map<string, { watched: Map<string, Watched>; blocked: TurnReport["blocked"]; mailed: string | null }>();

  constructor(private readonly deps: TurnsDeps) {}

  /** A plugin's report: finished turns are stored, and senders who were told there was none hear that there is one. */
  report(agent: Agent, report: TurnReport): void {
    const at = this.deps.now().toISOString();
    const state = this.states.get(agent.id) ?? { watched: new Map<string, Watched>(), blocked: null, mailed: null };
    this.states.set(agent.id, state);
    const finished = this.deps.messages.turnFinished(agent, report.finished, at);
    for (const id of report.finished) state.watched.delete(id);
    for (const m of finished) if (m.senderToldAt !== null) this.deps.tellSender(m, { turnAt: at });
    for (const m of this.deps.messages.awaitingTurn(agent.id, report.waiting)) {
      if (!state.watched.has(m.id)) state.watched.set(m.id, { at: m.deliveredAt ?? at, told: m.senderToldAt !== null });
    }
    state.blocked = report.blocked;
    this.deps.changed([agent.id, ...finished.map((m) => m.fromId)]);
  }

  /** A message was just delivered: watched when its receiver's plugin reports turns. */
  received(m: Message): void {
    const state = this.states.get(m.toId);
    if (state && m.deliveredAt) state.watched.set(m.id, { at: m.deliveredAt, told: false });
  }

  /** Whether the agent has finished no turn since messages it received long enough ago. With `messageId`: only when that message is one of them. */
  of(agentId: string, messageId?: string): NoTurn | null {
    const state = this.states.get(agentId);
    if (!state) return null;
    const before = new Date(this.deps.now().getTime() - NO_TURN_AFTER_MS).toISOString();
    const due = [...state.watched].filter(([, w]) => w.at <= before);
    if (due.length === 0 || (messageId !== undefined && !due.some(([id]) => id === messageId))) return null;
    return { cause: state.blocked?.cause ?? null, until: state.blocked?.until ?? null, since: due.map(([, w]) => w.at).sort()[0]!, count: due.length };
  }

  /** Each minute: senders are told about messages that came due, and a person hears about what has lasted. Returns how many senders were told. */
  sweep(): number {
    const now = this.deps.now();
    const at = now.toISOString();
    const before = new Date(now.getTime() - NO_TURN_AFTER_MS).toISOString();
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
      const noTurn = this.of(agentId);
      if (!noTurn) continue;
      const changed = [agentId];
      for (const [id, w] of state.watched) {
        if (w.told || w.at > before) continue;
        w.told = true;
        const m = this.deps.messages.senderTold(agentId, id, at);
        if (!m) continue;
        this.deps.tellSender(m, noTurn);
        changed.push(m.fromId);
      }
      if (changed.length > 1) {
        told += changed.length - 1;
        this.deps.changed(changed);
      }
      const lasting =
        noTurn.cause === "usage_limit" && noTurn.until !== null
          ? now.getTime() >= Date.parse(noTurn.until) + LIMIT_MAIL_AFTER_MS
          : now.getTime() >= Date.parse(noTurn.since) + NO_TURN_MAIL_AFTER_MS;
      // One per agent for as long as the same message has waited longest: the mail's own record keeps it to one after a restart too.
      const ref = `no-turn:${agentId}:${[...state.watched].sort(([, a], [, b]) => a.at.localeCompare(b.at))[0]![0]}`;
      if (lasting && state.mailed !== ref) {
        state.mailed = ref;
        this.deps.mail(agentId, ref, noTurn);
      }
    }
    return told;
  }
}
