// Hands a message over again, once, when it arrived while the session couldn't work on it: paused on its usage limit, or
// blocked, waiting on its person at a prompt. Claude Code took the message into the session either way, so Portico
// counts it delivered; only this plugin, which posted it, can see that no turn worked on it.
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomically } from "./computer";
import { frameNotice } from "./delivery";
import { errorName, type Logger } from "./log";
import { type HookState, readHookState, type SessionFacts } from "./session-state";
import { SocketError } from "./socket";

/** Why the session couldn't work on a message when it arrived. */
export type HandOverCause = "paused" | "blocked";

interface Watched {
  id: string;
  /** When the plugin posted it into the session (epoch ms). */
  at: number;
  /** The text posted, as the session first read it. */
  frame: string;
  /** Null while the plugin waits for a finished turn; then why the session couldn't work on it. */
  cause: HandOverCause | null;
}

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MESSAGE_ID = /^[A-Za-z0-9_-]{1,80}$/;
/** Idle this long, the session can work: Claude Code starts a turn for a message it queued well within it. */
export const SETTLE_MS = 10_000;
/** A usage limit counts as over this long after the reset time Claude Code stated. */
export const RESET_GRACE_MS = 60_000;
const MAX_WATCHED = 200;
const MAX_HANDED = 500;
const MAX_FRAME_CHARS = 256 * 1024;

/** What the session reads: the plugin's note, then the message as it first arrived. */
export function handOverText(cause: HandOverCause, frame: string): string {
  const why =
    cause === "paused"
      ? "paused on its usage limit, so no turn worked on it"
      : "blocked, waiting on its person at a prompt, and no turn ran for it after";
  return `${frameNotice(`Handed over again: this message arrived while this session was ${why}. It follows as it first arrived. Act once per message ID: skip it if it was handled already.`)}\n${frame}`;
}

/**
 * Why the session can't work right now, from the hooks' own times, fresher than the last poll: a permission prompt after
 * everything else in the turn, or a turn that last ended on the usage limit.
 */
function causeNow(h: HookState): HandOverCause | null {
  const ended = Math.max(h.stop ?? 0, h.failure?.at ?? 0);
  if ((h.permission ?? 0) > Math.max(h.prompt ?? 0, ended)) return "blocked";
  if (h.failure?.error === "rate_limit" && h.failure.at >= Math.max(h.prompt ?? 0, h.stop ?? 0)) return "paused";
  return null;
}

/** The usage limit the session last stopped on: when, and its reset time when Claude Code stated one. */
interface Pause {
  at: number;
  until: number | null;
}

export interface HandOverDeps {
  /** `~/.portico/state`: what waits for a hand-over is kept there per session, so a restarted plugin still hands it over. */
  dir: string | null;
  /** Posts into the session's inbox socket. */
  post: (text: string) => Promise<void>;
  log: Logger;
  now?: () => number;
}

/**
 * Each message the plugin posts is watched until a turn finishes after it (worked on: forgotten). A message the session
 * was paused or blocked for first is handed over again once the session can work: available for SETTLE_MS, and past
 * the usage limit's reset time (plus RESET_GRACE_MS) or a turn that finished after the limit. A message that arrived
 * while blocked is skipped when Claude Code ran a turn for it after all. An ID is handed over at most once: it is
 * recorded as handed over before the post, in memory and in the session's file.
 */
export class HandOver {
  private readonly now: () => number;
  private session: string | null = null;
  private watched: Watched[] = [];
  private handed: string[] = [];
  private state: SessionFacts["state"] = "available";
  private blockedSince: number | null = null;
  /** Kept in the session's file too: a resumed session's hooks start empty, and the limit may not be over. */
  private pause: Pause | null = null;
  private availableSince: number | null = null;
  private handing = false;

  constructor(private readonly deps: HandOverDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** A message the plugin just posted into the session. */
  posted(id: string, frame: string): void {
    if (!MESSAGE_ID.test(id) || this.handed.includes(id) || this.watched.some((w) => w.id === id)) return;
    // A message posted into a paused or blocked session waits from the start: the hooks say so at once, the last poll
    // up to a poll later.
    const hooks = this.deps.dir && this.session ? readHookState(this.deps.dir, this.session) : null;
    const cause = (hooks && causeNow(hooks)) ?? (this.state === "paused" || this.state === "blocked" ? this.state : null);
    if (cause === "paused" && hooks?.failure) this.pause ??= { at: hooks.failure.at, until: null };
    this.watched.push({ id, at: this.now(), frame, cause });
    const loose = this.watched.filter((w) => w.cause === null);
    if (loose.length > MAX_WATCHED) this.watched = this.watched.filter((w) => w !== loose[0]);
    if (cause) this.save();
  }

  /** After each poll: the session's facts, the hooks' own times and the session's ID. */
  observe(facts: SessionFacts, hooks: HookState | null, sessionId: string | null): void {
    const now = this.now();
    if (sessionId && sessionId !== this.session && SESSION_ID.test(sessionId)) this.load(sessionId);
    const h = hooks ?? {};
    const stop = h.stop ?? 0;
    this.state = facts.state;
    if (facts.state === "blocked") {
      const permission = h.permission ?? 0;
      this.blockedSince ??= permission > Math.max(h.prompt ?? 0, stop) ? permission : now;
    } else this.blockedSince = null;
    if (facts.state === "available") this.availableSince ??= now;
    else this.availableSince = null;

    let changed = false;
    const failure = h.failure?.error === "rate_limit" ? h.failure : null;
    if (facts.state === "paused" && failure && (this.pause?.at !== failure.at || this.pause.until !== facts.until)) {
      this.pause = { at: failure.at, until: facts.until };
      changed = true;
    }
    // Available while the limit is still the latest end: the reset time Claude Code stated has passed, by now at least.
    if (this.pause && this.pause.until === null && facts.state === "available" && failure?.at === this.pause.at && failure.at > stop) {
      this.pause = { ...this.pause, until: now };
      changed = true;
    }
    // A turn finished after the limit: it is over.
    if (this.pause && stop > this.pause.at) {
      this.pause = null;
      changed = true;
    }
    this.watched = this.watched.filter((w) => {
      if (w.cause !== null) return true;
      // A turn finished after it arrived: the session worked on it.
      if (stop > w.at) return false;
      if (facts.state === "paused" || (facts.state === "blocked" && w.at >= (this.blockedSince ?? now))) {
        w.cause = facts.state;
        changed = true;
      }
      return true;
    });
    if (changed) this.save();

    // Can work again: idle for a while, and the usage limit is over: a turn finished after it, or a minute passed since
    // its reset time. With no reset time, only a finished turn says so.
    const limitOver = this.pause === null || (this.pause.until !== null && now >= this.pause.until + RESET_GRACE_MS);
    const ready = facts.state === "available" && this.availableSince !== null && now - this.availableSince >= SETTLE_MS && limitOver;
    if (ready && !this.handing && this.watched.some((w) => w.cause !== null)) void this.handOver(h);
  }

  private async handOver(h: HookState): Promise<void> {
    this.handing = true;
    try {
      for (const w of this.watched.filter((x) => x.cause !== null)) {
        this.watched = this.watched.filter((x) => x !== w);
        this.handed = [...this.handed, w.id].slice(-MAX_HANDED);
        // Recorded first: a plugin that stops halfway never hands this ID over a second time.
        this.save();
        // Claude Code queued it while blocked and ran a turn for it once the prompt was answered: nothing to hand over.
        if (w.cause === "blocked" && (h.prompt ?? 0) > w.at && (h.stop ?? 0) > (h.prompt ?? 0)) continue;
        try {
          await this.deps.post(handOverText(w.cause!, w.frame));
          this.deps.log("info", "message_handed_over", { message_id: w.id, cause: w.cause });
        } catch (err) {
          // The socket didn't take it: it waits for the next poll.
          this.handed = this.handed.filter((id) => id !== w.id);
          this.watched.push(w);
          this.save();
          this.deps.log("warn", "hand_over_failed", err instanceof SocketError ? { code: err.code } : { error: errorName(err) });
          return;
        }
      }
    } finally {
      this.handing = false;
    }
  }

  private path(): string | null {
    return this.deps.dir && this.session ? join(this.deps.dir, `${this.session}.handover.json`) : null;
  }

  /** The session's file, kept beside the hooks' state: what waits (with its text) and the IDs handed over. */
  private load(sessionId: string): void {
    this.session = sessionId;
    const path = this.path();
    if (!path) return;
    let data: { waiting?: unknown; handed?: unknown; pause?: Partial<Pause> } = {};
    try {
      data = JSON.parse(readFileSync(path, "utf8")) ?? {};
    } catch {
      // none yet
    }
    const handed = Array.isArray(data.handed) ? data.handed.filter((id): id is string => typeof id === "string" && MESSAGE_ID.test(id)) : [];
    this.handed = [...new Set([...handed, ...this.handed])].slice(-MAX_HANDED);
    const pause = data.pause;
    if (!this.pause && typeof pause?.at === "number" && (pause.until === null || typeof pause.until === "number")) this.pause = { at: pause.at, until: pause.until };
    const kept = Array.isArray(data.waiting) ? (data.waiting as Partial<Watched>[]) : [];
    for (const w of kept) {
      if (typeof w?.id !== "string" || !MESSAGE_ID.test(w.id) || typeof w.at !== "number" || typeof w.frame !== "string" || w.frame.length > MAX_FRAME_CHARS) continue;
      if ((w.cause !== "paused" && w.cause !== "blocked") || this.handed.includes(w.id) || this.watched.some((x) => x.id === w.id)) continue;
      this.watched.push({ id: w.id, at: w.at, frame: w.frame, cause: w.cause });
    }
    this.watched = this.watched.filter((w) => !this.handed.includes(w.id));
    // What waited before the session was known is kept from now on.
    if (this.watched.some((w) => w.cause !== null)) this.save();
  }

  private save(): void {
    const path = this.path();
    if (!path || !this.deps.dir) return;
    const waiting = this.watched.filter((w) => w.cause !== null);
    try {
      if (waiting.length === 0 && this.handed.length === 0) {
        rmSync(path, { force: true });
        return;
      }
      mkdirSync(this.deps.dir, { recursive: true, mode: 0o700 });
      writeFileAtomically(path, `${JSON.stringify({ waiting, handed: this.handed, ...(this.pause ? { pause: this.pause } : {}) })}\n`, 0o600);
    } catch (err) {
      this.deps.log("warn", "hand_over_save_failed", { error: errorName(err) });
    }
  }
}
