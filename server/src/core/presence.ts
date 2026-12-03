import pluginPackage from "../../../plugin-claude-code/package.json";
import { PorticoError } from "./errors";
import { defang } from "./framing";
import { LIMITS } from "./limits";
import type { AgentStateWord, PluginFacts, SessionStatus, StatusReport } from "./types";

const STATUSES = new Set(["busy", "idle", "waiting"]);

/** Defanged, on one line, trimmed and clipped to `max` code points; null when nothing is left or it isn't a string. */
function oneLine(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = defang(value).replace(/\s+/g, " ").trim();
  return text ? Array.from(text).slice(0, max).join("") : null;
}

/** A status report from a session's body. Only `status` is required. */
export function parseStatusReport(body: unknown): StatusReport {
  const b = (body ?? {}) as Record<string, unknown>;
  if (typeof b.status !== "string" || !STATUSES.has(b.status)) {
    throw new PorticoError("bad_request", "status must be busy, idle or waiting.");
  }
  const repo = oneLine(b.repo, 100);
  const facts = parsePluginFacts(b);
  return {
    status: b.status as SessionStatus,
    doing: oneLine(b.doing, LIMITS.maxDoingChars),
    // A basename only, even if a client sends a path.
    repo: repo?.split(/[\\/]/).filter(Boolean).pop() ?? null,
    branch: oneLine(b.branch, 100),
    ...(facts ? { facts } : {}),
  };
}

const PLUGIN_STATES = new Set(["working", "available", "blocked", "paused"]);
/** A model ID as Claude Code and the cloud providers write one: `claude-fable-5-2`, `us.anthropic.claude-…-v1:0`, `claude-…@2026…`, `…[1m]`. */
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:@/[\]-]{0,99}$/;
const VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:[-+][0-9A-Za-z.-]{1,40})?$/;
const MAX_TOKENS = 10_000_000;
const FACT_FIELDS = ["state", "until", "model", "context_tokens", "context_window", "context_percent", "last_turn_at", "compacted_at", "plugin_version", "claude_code_version"];

/**
 * The plugin's typed fields in a status report, each checked: a state from a fixed list, times, whole numbers in range,
 * a model ID and versions matched to strict patterns. A value that fails is refused, naming the field; one left out or
 * null is "not reported". Undefined when the report has none of them: an older plugin.
 */
export function parsePluginFacts(b: Record<string, unknown>): PluginFacts | undefined {
  if (!FACT_FIELDS.some((field) => b[field] !== undefined && b[field] !== null)) return undefined;
  const given = (field: string) => b[field] !== undefined && b[field] !== null;
  const refuse = (field: string, what: string): never => {
    throw new PorticoError("bad_request", `${field} must be ${what}.`);
  };
  const matching = (field: string, pattern: RegExp, what: string) => {
    if (!given(field)) return null;
    const value = b[field];
    return typeof value === "string" && pattern.test(value) ? value : refuse(field, what);
  };
  const time = (field: string) => {
    if (!given(field)) return null;
    const at = typeof b[field] === "string" ? Date.parse(b[field] as string) : Number.NaN;
    return Number.isNaN(at) ? refuse(field, "a time, such as 2026-12-03T14:00:00Z") : new Date(at).toISOString();
  };
  const whole = (field: string, min: number, max: number) => {
    if (!given(field)) return null;
    const n = b[field];
    return typeof n === "number" && Number.isInteger(n) && n >= min && n <= max ? n : refuse(field, `a whole number from ${min} to ${max}`);
  };
  if (given("state") && !PLUGIN_STATES.has(b.state as string)) refuse("state", "working, available, blocked or paused");
  const state = given("state") ? (b.state as PluginFacts["state"]) : null;
  const until = time("until");
  const percent = b.context_percent;
  if (given("context_percent") && (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100)) {
    refuse("context_percent", "a number from 0 to 100");
  }
  return {
    state,
    // A reset time belongs to a pause only.
    until: state === "paused" ? until : null,
    model: matching("model", MODEL, "a model ID: letters, digits and . _ : @ / [ ] -, at most 100 characters"),
    contextTokens: whole("context_tokens", 0, MAX_TOKENS),
    contextWindow: whole("context_window", 1_000, MAX_TOKENS),
    contextPercent: given("context_percent") ? Math.round(percent as number) : null,
    lastTurnAt: time("last_turn_at"),
    compactedAt: time("compacted_at"),
    pluginVersion: matching("plugin_version", VERSION, "a version such as 0.17.0"),
    claudeCodeVersion: matching("claude_code_version", VERSION, "a version such as 2.1.334"),
  };
}

/** The plugin's version in the Portico release that is running: the newest one out, as far as this server knows. */
export const LATEST_PLUGIN: string = pluginPackage.version;

/**
 * Semantic versioning's precedence: below zero when `a` comes before `b`. Build metadata (`+…`) is ignored; a prerelease
 * (`-beta.1`) comes before its release; prerelease parts compare as numbers when both are numbers, a number before a
 * word, words by ASCII, and with every part equal the shorter list first.
 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core = "", pre] = v.split("+")[0]!.split(/-(.*)/s);
    return { core: core.split(".").map(Number), pre: pre ? pre.split(".") : [] };
  };
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i]! - y.core[i]!;
  if (x.pre.length === 0 || y.pre.length === 0) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i++) {
    const [p, q] = [x.pre[i]!, y.pre[i]!];
    if (p === q) continue;
    const [pn, qn] = [/^\d+$/.test(p), /^\d+$/.test(q)];
    if (pn && qn) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return x.pre.length - y.pre.length;
}

/** The newer plugin to tell a session about, when its own comes before LATEST_PLUGIN; otherwise null. */
export function newerPlugin(reported: string | null, latest: string = LATEST_PLUGIN): string | null {
  return reported && compareVersions(reported, latest) < 0 ? latest : null;
}

/**
 * A plugin that sends its typed fields sends its status again at least once a minute, changed or not. With the
 * session's stream still open, this long without a report (three missed beats) is Not responding: the plugin's process
 * holds the connection but no longer answers. An older plugin, which sends none of the fields, is never said to be.
 */
export const NOT_RESPONDING_AFTER_MS = 3 * 60_000;

/** The run's plugin sent its typed fields, and nothing for longer than NOT_RESPONDING_AFTER_MS. */
export function silent(report: Pick<Report, "facts" | "at">, now: number): boolean {
  return report.facts !== undefined && now - Date.parse(report.at) > NOT_RESPONDING_AFTER_MS;
}

/**
 * A session's state in the one vocabulary. Not running while no terminal is open; not responding while one is open
 * and its plugin has gone silent (see NOT_RESPONDING_AFTER_MS). Otherwise the plugin's own state, and for an older
 * plugin, Claude Code's status: busy is working, waiting is blocked, idle is available.
 */
export function liveState(connected: boolean, report: Pick<Report, "status" | "facts" | "at"> | null, now: number): { state: AgentStateWord; until: string | null } {
  if (!connected) return { state: "not_running", until: null };
  if (report && silent(report, now)) return { state: "not_responding", until: null };
  const own = report?.facts?.state ?? null;
  if (own) return { state: own, until: own === "paused" ? (report?.facts?.until ?? null) : null };
  const status = report?.status ?? "idle";
  return { state: status === "busy" ? "working" : status === "waiting" ? "blocked" : "available", until: null };
}

/**
 * What the pages show of a report, as one string: a heartbeat that changes none of it is no reason for every open page
 * to fetch again. Tokens in context count in steps of 10,000, since they change with every reply.
 */
export function shownOf(report: StatusReport | null): string {
  if (!report) return "";
  const f = report.facts ?? null;
  return JSON.stringify([report.status, report.doing, report.repo, report.branch, f && { ...f, contextTokens: f.contextTokens === null ? null : Math.round(f.contextTokens / 10_000) }]);
}

/** Check-ins kept per agent, for the usual interval between them. */
const CHECK_INS_KEPT = 5;

/**
 * Which run's report an agent shows when several are open: the busiest, then the latest. Busiest by the plugin's own
 * state when it sent one (a run can be idle to Claude Code and working to its plugin), else by Claude Code's status.
 */
const RANK: Record<SessionStatus | NonNullable<PluginFacts["state"]>, number> = { busy: 0, working: 0, waiting: 1, blocked: 1, idle: 2, available: 2, paused: 2 };
const rank = (r: StatusReport) => RANK[r.facts?.state ?? r.status];

/** A run's report and when it came. */
export type Report = StatusReport & { at: string };

/** Ended runs remembered, so a report that races the stream's close is ignored. */
const ENDED_KEPT = 1000;

/**
 * Live state, in memory only, by agent ID: each open run's last status report, the agent's last report from any run,
 * and each agent's recent check-ins. After a restart, sessions report again within seconds of their plugins
 * reconnecting.
 */
export class Presence {
  private readonly runs = new Map<string, Map<string, Report>>();
  private readonly last = new Map<string, Report>();
  private readonly ended = new Set<string>();
  private readonly checkIns = new Map<string, string[]>();

  /** A run's report. `runId` is the agent's own ID for an agent without runs. A run that already ended is ignored. */
  report(agentId: string, runId: string, report: StatusReport, at: string): void {
    if (this.ended.has(runId)) return;
    const runs = this.runs.get(agentId) ?? new Map<string, Report>();
    runs.set(runId, { ...report, at });
    this.runs.set(agentId, runs);
    this.last.set(agentId, { ...report, at });
  }

  /**
   * The busiest open run's report (then the latest), a run whose plugin has gone silent only after every other, or
   * with none open, the last report from any run.
   */
  get(agentId: string, now: number = Date.now()): Report | null {
    const open = [...(this.runs.get(agentId)?.values() ?? [])];
    if (open.length === 0) return this.last.get(agentId) ?? null;
    const quiet = (r: Report) => (silent(r, now) ? 1 : 0);
    return open.sort((a, b) => quiet(a) - quiet(b) || rank(a) - rank(b) || b.at.localeCompare(a.at))[0]!;
  }

  /** Each open run's own report, by run ID. */
  openRuns(agentId: string): [string, Report][] {
    return [...(this.runs.get(agentId) ?? [])];
  }

  /** What one run itself last reported, while it is open. */
  ofRun(agentId: string, runId: string): Report | null {
    return this.runs.get(agentId)?.get(runId) ?? null;
  }

  /**
   * The run's stream closed: its report no longer counts toward the agent's status, and a report that arrives after
   * the close (a process's last heartbeat) is ignored until the run reconnects.
   */
  endRun(agentId: string, runId: string): void {
    const runs = this.runs.get(agentId);
    runs?.delete(runId);
    if (runs?.size === 0) this.runs.delete(agentId);
    this.ended.add(runId);
    // Kept short: only a report racing the close needs it.
    if (this.ended.size > ENDED_KEPT) this.ended.delete(this.ended.values().next().value!);
  }

  /** The run's stream opened (again): its reports count. */
  startRun(runId: string): void {
    this.ended.delete(runId);
  }

  checkedIn(agentId: string, at: string): void {
    const times = this.checkIns.get(agentId) ?? [];
    times.push(at);
    if (times.length > CHECK_INS_KEPT) times.shift();
    this.checkIns.set(agentId, times);
  }

  lastCheckIn(agentId: string): string | null {
    return this.checkIns.get(agentId)?.at(-1) ?? null;
  }

  /**
   * The usual minutes between check-ins: the median gap, rounded, once there are two. Gaps under a minute (a burst of
   * calls in one turn) don't count.
   */
  checkInMinutes(agentId: string): number | null {
    const times = (this.checkIns.get(agentId) ?? []).map((at) => Date.parse(at));
    const gaps = times
      .slice(1)
      .map((at, i) => (at - times[i]!) / 60_000)
      .filter((gap) => gap >= 1)
      .sort((a, b) => a - b);
    if (gaps.length === 0) return null;
    return Math.round(gaps[Math.floor((gaps.length - 1) / 2)]!);
  }

  /** Drops everything known about the agent, e.g. once it's removed. */
  forget(agentId: string): void {
    this.runs.delete(agentId);
    this.last.delete(agentId);
    this.checkIns.delete(agentId);
  }
}
