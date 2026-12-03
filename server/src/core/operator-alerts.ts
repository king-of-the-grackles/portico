import type { LogLevel } from "../log";
import type { WebhookPost } from "./webhooks";

const RESEND_URL = "https://api.resend.com/emails";
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** After the first event, how long more are gathered into the same email. */
export const ALERT_GATHER_MS = MINUTE_MS;
/** After an email names an event, how long that event stays out of the next one: what happens meanwhile is counted. */
export const ALERT_QUIET_MS = 15 * MINUTE_MS;
/** The most emails in any hour, tries that failed included. What is over waits, counted, for the next email. */
export const ALERT_EMAILS_PER_HOUR = 6;
/** After a send that failed, when the next try is. */
const RETRY_MS = 5 * MINUTE_MS;
/** An event that could not be emailed for this long is dropped. */
const GIVE_UP_MS = 24 * HOUR_MS;
/** How many event names wait at once. */
const MAX_NAMES = 50;

/**
 * The security events, worst first: the email's subject names the first of these it carries, and says in a line what
 * each means and what to check first. Those at warn level alert only because they are listed here.
 */
const SECURITY: Record<string, { level: LogLevel; means: string; check: string }> = {
  message_signature_failed: {
    level: "error",
    means: "A stored message no longer matches its sender's signature: it was changed where it is stored, or Portico has a bug.",
    check: "Run `portico doctor --record` on the host, and look at who can reach the data folder and its backups.",
  },
  record_check_failed: {
    level: "error",
    means: "The check of a Portico's chained record found lines changed, missing or out of order since they were written.",
    check: "Run `portico doctor --record` on the host: it prints which record and where. Keep the data folder as it is until then.",
  },
  oauth_refresh_reused: {
    level: "warn",
    means: "A refresh token that had already been exchanged was handed in again: a copy of it may be in other hands. Portico ended every token of that client for that agent.",
    check: "Ask the agent's owner whether the client (client_id) was connected twice or restored from a copy; if not, treat that computer as exposed.",
  },
  oauth_code_reused: {
    level: "warn",
    means: "A sign-in code was used a second time: the code may have been seen on its way. Portico ended every token of that client for that agent.",
    check: "Ask the agent's owner whether the connection was tried twice by hand; if not, look at what sits between that client and Portico.",
  },
  signing_key_file_differs: {
    level: "warn",
    means: "PORTICO_SIGNING_KEY and the data folder's signing.key hold different keys, and Portico accepts links and cookies signed by either.",
    check: "If the key was changed on purpose, delete the file once the old links may end. If nobody changed it, find out who set which.",
  },
};
const OTHER = { means: "Something failed inside Portico.", check: "Read the server's log around these times for lines with this name." };

/** Whether a line of the log is one whoever runs Portico must hear about: every error, and the listed warnings. */
export function alertWorthy(level: LogLevel, msg: string): boolean {
  return level === "error" || (level === "warn" && SECURITY[msg]?.level === "warn");
}

const FIELD = /^(?:[a-z0-9_]{1,40}_id|kind|what|error|route|status|path)$/;
/** A run of eight or more letters and digits with a digit in it, as a token has: no event's name has one. */
const TOKEN_RUN = /(?=[a-z]*[0-9])[a-z0-9]{8,}/;

/** The name an event goes by in the email: the log line's own, unless it isn't shaped like a name or holds what may be a token. */
export function eventName(msg: string): string {
  return /^[a-z0-9_]{1,64}$/.test(msg) && !TOKEN_RUN.test(msg) ? msg : "unnamed_event";
}

/**
 * One line of text someone else may have written, made safe to email: the first line only, with email addresses,
 * the query of a URL, and anything shaped like a token or a key taken out, cut to 100 characters.
 */
export function safeText(value: string): string {
  const line = (value.split(/[\r\n]/).find((part) => part.trim() !== "") ?? "").trim();
  return line
    .replace(/[?#][^\s"'<>]*/g, "?[removed]")
    .replace(/[^\s<>"'(),;:]+@[^\s<>"'(),;:]+/g, "[address]")
    .replace(/\b(bearer|basic|dpop)\s+\S+/gi, "$1 [removed]")
    .replace(/\b(sk|pk|rk|re|key|tok|token|secret|whsec|ghp|xox[a-z])[_-][A-Za-z0-9_-]{6,}/gi, "[removed]")
    .replace(/\b(password|passwd|secret|token|key|authorization|signature|cookie)(["']?\s*[=:]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi, "$1$2[removed]")
    .replace(/[0-9a-f]{32,}/gi, "[removed]")
    .replace(/[A-Za-z0-9_+/=-]{24,}/g, (run) => (/[0-9]/.test(run) && /[A-Z]/.test(run) && /[a-z]/.test(run) ? "[removed]" : run))
    .slice(0, 100);
}

/** What the email says in place of a field's value that was text, not one name, code, ID, route or path. */
export const TEXT_LEFT_OUT = "[text left out]";

/**
 * The fields of a log line that may go in an email: IDs, the kind, the route, the status, the path and the error.
 * A value is one word or it is not sent: text with a space in it may be what somebody wrote, and no cleaning can
 * tell, so TEXT_LEFT_OUT goes in its place. The one word still goes through safeText, a bare name or code too: one
 * shaped like a token is taken out, any other comes through as it was. Every other field is left out, whatever a
 * later log line carries.
 */
export function safeFields(fields: Record<string, unknown>): Record<string, string | number | boolean> {
  const safe: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!FIELD.test(key)) continue;
    if (typeof value === "number" || typeof value === "boolean") safe[key] = value;
    else if (typeof value === "string" && value.trim() !== "") safe[key] = /\s/.test(value.trim()) ? TEXT_LEFT_OUT : safeText(value);
  }
  return safe;
}

/** What was noted of one event since its last email: how often, from when to when, and the first line's fields. */
interface Pending {
  count: number;
  first: Date;
  last: Date;
  fields: Record<string, string | number | boolean>;
}

export interface OperatorAlertsDeps {
  /** PORTICO_OPERATOR_EMAIL. */
  to: string;
  /** Resend's key and the sender, as for every other email. */
  mail: { apiKey: string; from: string };
  post: WebhookPost;
  publicUrl: () => string;
  commit: string;
  now?: () => Date;
  /** Runs fn after ms; tests run it by hand. */
  schedule?: (fn: () => void, ms: number) => void;
  /** Where this class says how its own sending went: lines that never alert. */
  log?: (level: LogLevel, msg: string, fields: Record<string, unknown>) => void;
}

/**
 * Emails whoever runs Portico when the log has a line they must know about (alertWorthy), so nobody has to watch the
 * log. `note` only counts, in memory: it is called from inside whatever logged and must never slow it or throw. The
 * email leaves later, from a timer: one email with everything gathered, then a quiet time per event name, and a cap
 * per hour, so a burst is one email with counts. Nothing is stored: a restart loses what had not been sent yet.
 * The email goes straight to Resend, past the mails table and its limits, which are about email to people.
 */
export class OperatorAlerts {
  private readonly deps: OperatorAlertsDeps;
  private readonly now: () => Date;
  private readonly schedule: (fn: () => void, ms: number) => void;
  private readonly pending = new Map<string, Pending>();
  /** What the email now on its way carries. What is noted meanwhile starts anew in `pending`. */
  private readonly flying = new Map<string, Pending>();
  private readonly quietUntil = new Map<string, number>();
  /** When each email of the last hour left, or was tried. */
  private tries: number[] = [];
  private timerAt: number | null = null;
  /** After a send that failed, nothing is tried before this. */
  private retryAt = 0;
  private sending = false;
  private own = false;
  private total = 0;

  constructor(deps: OperatorAlertsDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
    this.schedule = deps.schedule ?? ((fn, ms) => void setTimeout(fn, ms).unref());
  }

  /** How many alert-worthy lines were logged since this server started. A number only: /healthz shows it to anyone. */
  get count(): number {
    return this.total;
  }

  /** Called for every line logged. */
  note(level: LogLevel, msg: string, fields: Record<string, unknown> = {}): void {
    try {
      if (this.own || !alertWorthy(level, msg)) return;
      this.total += 1;
      const at = this.now();
      const name = eventName(msg);
      let batch = this.pending.get(name);
      if (batch) {
        batch.count += 1;
        batch.last = at;
      } else if (this.flying.has(name) || this.pending.size + this.flying.size < MAX_NAMES) {
        batch = { count: 1, first: at, last: at, fields: safeFields(fields) };
        this.pending.set(name, batch);
      }
      if (batch) this.arm(this.dueAt(name, batch));
    } catch {
      // An alert that can't be noted is lost; what logged goes on.
    }
  }

  /** Sends what is due now, if anything is and the hour's cap allows. The timer calls this; tests may too. */
  async flush(): Promise<void> {
    if (this.sending) return;
    const at = this.now().getTime();
    for (const [name, event] of this.pending) {
      if (at - event.first.getTime() < GIVE_UP_MS) continue;
      this.pending.delete(name);
      this.say("operator_alert_dropped", { event: name, count: event.count });
    }
    if (at < this.retryAt) return this.pending.size > 0 ? this.arm(this.retryAt) : undefined;
    const due = [...this.pending]
      .filter(([name, batch]) => this.dueAt(name, batch) <= at)
      .sort(([a, one], [b, other]) => rank(a) - rank(b) || one.first.getTime() - other.first.getTime());
    if (due.length === 0) return this.armNext();
    this.tries = this.tries.filter((sent) => at - sent < HOUR_MS);
    if (this.tries.length >= ALERT_EMAILS_PER_HOUR) return this.arm(this.tries[0]! + HOUR_MS);
    this.tries.push(at);
    this.sending = true;
    // What is noted while the email is on its way is a new batch, with its own times and fields, for the next one.
    for (const [name, batch] of due) {
      this.pending.delete(name);
      this.flying.set(name, batch);
    }
    let status: number | null = null;
    try {
      const { subject, text } = this.email(due);
      const result = await this.deps.post({
        url: RESEND_URL,
        headers: { authorization: `Bearer ${this.deps.mail.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ from: this.deps.mail.from, to: [this.deps.to], subject, text }),
      });
      status = result.status;
    } catch {
      // As a send that got no answer.
    } finally {
      this.sending = false;
    }
    const failed = status === null || status < 200 || status >= 300;
    for (const [name, batch] of due) {
      this.flying.delete(name);
      if (!failed) {
        this.quietUntil.set(name, at + ALERT_QUIET_MS);
        continue;
      }
      // Back to wait, in front of what was noted meanwhile: the first line and its time stay the first.
      const later = this.pending.get(name);
      this.pending.set(name, later ? { count: batch.count + later.count, first: batch.first, last: later.last, fields: batch.fields } : batch);
    }
    if (failed) {
      this.retryAt = at + RETRY_MS;
      this.say("operator_alert_failed", { status, events: due.length });
      return this.arm(this.retryAt);
    }
    this.retryAt = 0;
    for (const [name, until] of this.quietUntil) if (until <= at && !this.pending.has(name)) this.quietUntil.delete(name);
    this.say("operator_alert_sent", { events: due.length });
    this.armNext();
  }

  private email(events: [string, Pending][]): { subject: string; text: string } {
    const server = host(this.deps.publicUrl());
    const [worst, first] = events[0]!;
    const others = events.length - 1;
    const subject = `Portico ${server}: ${worst}${first.count > 1 ? ` (${first.count} times)` : ""}${others > 0 ? ` and ${others} other ${others === 1 ? "event" : "events"}` : ""}`;
    const blocks = events.map(([name, event]) => {
      const about = SECURITY[name] ?? OTHER;
      const when = event.count === 1 ? `once, at ${event.first.toISOString()}` : `${event.count} times, from ${event.first.toISOString()} to ${event.last.toISOString()}`;
      const fields = Object.entries(event.fields).map(([key, value]) => `  ${key}: ${value}`);
      return [`${name}: ${when}`, ...(fields.length > 0 ? [event.count === 1 ? "What the line said:" : "What the first line said:", ...fields] : []), `What it means: ${about.means}`, `Check first: ${about.check}`].join("\n");
    });
    const text = [
      `Portico at ${server} (commit ${this.deps.commit}) logged ${events.length === 1 ? "an event" : `${events.length} events`} for whoever runs it.`,
      ...blocks,
      `Each event is quiet for ${ALERT_QUIET_MS / MINUTE_MS} minutes after an email names it; what happens meanwhile is counted in the next email. At most ${ALERT_EMAILS_PER_HOUR} emails an hour. This email carries IDs, names and codes only, never what anyone wrote. It is sent to the address in PORTICO_OPERATOR_EMAIL: unset it to stop these emails.`,
    ].join("\n\n");
    return { subject, text };
  }

  /** When a batch may be sent: gathered for its own minute, and past the quiet time of its event. Each batch has its own. */
  private dueAt(name: string, batch: Pending): number {
    return Math.max(batch.first.getTime() + ALERT_GATHER_MS, this.quietUntil.get(name) ?? 0);
  }

  /** The next time something waiting may be sent. */
  private armNext(): void {
    let next: number | null = null;
    for (const [name, batch] of this.pending) next = Math.min(next ?? Infinity, this.dueAt(name, batch));
    if (next !== null) this.arm(Math.max(next, this.now().getTime() + 1000));
  }

  /** One timer at a time, for the earliest moment asked for. A timer an earlier one replaced does nothing. */
  private arm(at: number): void {
    if (this.timerAt !== null && this.timerAt <= at) return;
    this.timerAt = at;
    this.schedule(() => {
      if (this.timerAt !== at) return;
      this.timerAt = null;
      void this.flush().catch(() => undefined);
    }, Math.max(0, at - this.now().getTime()));
  }

  /** This class's own lines. They are not alerts, so a failed email can never cause another. */
  private say(msg: string, fields: Record<string, unknown>): void {
    this.own = true;
    try {
      this.deps.log?.(msg === "operator_alert_sent" ? "info" : "warn", msg, fields);
    } catch {
      // Nothing to do about a log that fails.
    } finally {
      this.own = false;
    }
  }
}

function rank(name: string): number {
  const at = Object.keys(SECURITY).indexOf(name);
  return at === -1 ? Object.keys(SECURITY).length : at;
}

function host(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "unknown";
  }
}
