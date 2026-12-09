import type { Database } from "bun:sqlite";
import type { Bindings } from "../db";
import type { Activity } from "./activity";
import type { Changes } from "./changes";
import type { Computers } from "./computers";
import type { Content } from "./content";
import { PorticoError } from "./errors";
import { checkLength } from "./lengths";
import { defang } from "./framing";
import { isBroadcast } from "./guards";
import { DAY_MS, HOUR_MS, LIMITS, NAME } from "./limits";
import { nameKey, requireUnreservedName } from "./names";
import { busiest, liveState, type Presence, stateOf } from "./presence";
import { hashSecret, newToken, sessionKeyHash } from "./tokens";
import { endWakeUps, SCHEDULE_MINUTES, scheduleRunsUntil } from "./wake-setup";
import { AGENT_KINDS } from "./types";
import type {
  Agent,
  AgentKind,
  AgentType,
  Computer,
  DeliveryTier,
  DirectoryEntry,
  LiveStatus,
  SessionReport,
} from "./types";
import { slugify } from "./words";
import type { Workspaces } from "./workspaces";

/** What replacing a key answers anyone but an app with its own key. */
export const ONLY_APP_KEYS =
  "Only an app's own key is replaced here. A connector signs in again through OAuth, and a computer joins again.";

interface TokenRow {
  agent_id: string;
  kind: "api" | "access" | "refresh";
  expires_at: string | null;
  last_used_at: string | null;
  rotated_at: string | null;
}

interface AgentRow {
  id: string;
  owner_id: string;
  name: string;
  kind: string;
  type: string;
  description: string;
  computer_id: string | null;
  computer: string | null;
  folder: string | null;
  folder_id: string | null;
  approval_required: number;
  outbound_hold: number;
  unproven: number;
  revoked_at: string | null;
  created_at: string;
  last_seen_at: string | null;
  doing: string | null;
  doing_at: string | null;
  check_minutes: number | null;
  app: string | null;
}

function toAgent(row: AgentRow): Agent {
  return {
    id: row.id,
    ownerId: row.owner_id,
    name: row.name,
    kind: row.kind as AgentKind,
    type: row.type as AgentType,
    description: row.description,
    computerId: row.computer_id,
    computer: row.computer,
    folder: row.folder,
    folderId: row.folder_id,
    approvalRequired: row.approval_required === 1,
    outboundHold: row.outbound_hold === 1,
    unproven: row.unproven === 1,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    doing: row.doing,
    doingAt: row.doing_at,
    checkMinutes: row.check_minutes ?? null,
    app: row.app ?? null,
  };
}

const SELECT =
  "SELECT a.*, c.name AS computer FROM agents a LEFT JOIN computers c ON c.id = a.computer_id";

export function addressOf(agent: Pick<Agent, "name" | "computer">): string {
  return agent.computer ? `${agent.name}@${agent.computer}` : agent.name;
}

/** The coding agents whose sessions join from a computer: Claude Code through its plugin, Codex through its bridge. */
export const SESSION_CLIENTS = ["claude-code", "codex"] as const;
export type SessionClient = (typeof SESSION_CLIENTS)[number];

/** Each client's name suffix and label. Only Claude Code sessions are pushed to; Codex sessions check the inbox. */
const CLIENTS: Record<SessionClient, { suffix: string; label: string; push: boolean }> = {
  "claude-code": { suffix: "-claude", label: "Claude Code", push: true },
  codex: { suffix: "-codex", label: "Codex", push: false },
};

/** What people call each kind of agent. */
const KIND_LABELS: Record<AgentKind, string | null> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  muse: "Muse",
  "grok-bot": "Grok Bot",
  dots: "ChatGPT/Dots",
  "claude-duet": "Claude Duet",
  other: null,
};

/** A session's client, from its kind. */
function sessionClient(agent: Pick<Agent, "kind">): SessionClient {
  return agent.kind === "codex" ? "codex" : "claude-code";
}

/**
 * A session's name before deduplication: the slugged repo basename plus the client's suffix (`-claude`, `-codex`). The
 * repo part is clipped so the name, even with a `-99` suffix, stays within the 40 characters every agent name allows.
 */
export function sessionBaseName(repo: string, client: SessionClient = "claude-code"): string {
  const { suffix } = CLIENTS[client];
  const room = LIMITS.maxNameChars - suffix.length - "-99".length;
  return `${slugify(repo, "session").slice(0, room).replace(/-+$/, "")}${suffix}`;
}

/** What a session's plugin or bridge sends when it opens its stream. */
export interface Registration {
  /** The random ID the plugin made when it started: names the run. An identifier, not a secret. */
  key: string;
  /** The repo basename. */
  repo: string;
  /** HMAC of the full folder path, keyed with the computer token. */
  folderId: string;
  /** Which coding agent the session is. Absent, Claude Code (older plugins send none). */
  client?: SessionClient;
}

const KEY = /^[A-Za-z0-9_-]{8,100}$/;
const FOLDER_ID = /^[a-f0-9]{64}$/;
const MAX_REPO = 200;
const MAX_DEDUPE = 99;
/** A session's last_seen_at is written by its status reports at most this often. */
const TOUCH_INTERVAL_MS = 60_000;

/** One process start of a session agent: Claude Code or a Codex conversation, in the agent's folder. */
export interface Run {
  id: string;
  agentId: string;
  computerId: string;
  client: SessionClient;
  startedAt: string;
  lastSeenAt: string;
  /** When its stream closed; null while open, or when Portico stopped before it closed. */
  endedAt: string | null;
}

interface RunRow {
  id: string;
  agent_id: string;
  computer_id: string;
  client: string;
  started_at: string;
  last_seen_at: string;
  ended_at: string | null;
}

function toRun(row: RunRow): Run {
  return {
    id: row.id,
    agentId: row.agent_id,
    computerId: row.computer_id,
    client: row.client === "codex" ? "codex" : "claude-code",
    startedAt: row.started_at,
    lastSeenAt: row.last_seen_at,
    endedAt: row.ended_at,
  };
}

/** The registration headers and query, checked. The repo defaults to "session", the client to Claude Code (older plugins send none). */
export function parseRegistration(
  key: unknown,
  folderId: unknown,
  repo: unknown,
  client?: unknown,
): Registration {
  if (typeof key !== "string" || !KEY.test(key)) {
    throw new PorticoError(
      "bad_request",
      "X-Portico-Session must be 8 to 100 letters, digits, hyphens or underscores.",
    );
  }
  if (typeof folderId !== "string" || !FOLDER_ID.test(folderId)) {
    throw new PorticoError("bad_request", "X-Portico-Folder must be 64 lowercase hex characters.");
  }
  if (repo !== undefined && repo !== null && typeof repo !== "string") {
    throw new PorticoError("bad_request", "repo must be a string.");
  }
  if (typeof repo === "string" && repo.length > MAX_REPO) {
    throw new PorticoError("bad_request", `repo must be at most ${MAX_REPO} characters.`);
  }
  if (
    client !== undefined &&
    client !== null &&
    !SESSION_CLIENTS.some((known) => known === client)
  ) {
    throw new PorticoError(
      "bad_request",
      `X-Portico-Client must be one of: ${SESSION_CLIENTS.join(", ")}.`,
    );
  }
  // Stored as the session's folder and shown in its description, so it gets the same cleaning as status text, and
  // only its last path segment is kept, even if a client sends a path.
  const cleaned = typeof repo === "string" ? defang(repo).replace(/\s+/g, " ").trim() : "";
  const segment = cleaned.split(/[\\/]/).filter(Boolean).pop()?.trim() ?? "";
  return {
    key,
    folderId,
    repo: segment || "session",
    client: (client as SessionClient | undefined) ?? "claude-code",
  };
}

/** The agent list's order: connected sessions by status, then apps and connectors (null), then offline sessions. */
const ORDER: Record<LiveStatus, number> = { busy: 0, waiting: 1, idle: 2, offline: 4 };
const PULL_ORDER = 3;

function order(entry: DirectoryEntry): number {
  return entry.status === null ? PULL_ORDER : ORDER[entry.status];
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The later of two timestamps, either of which may be missing. */
function later(a: string | null, b: string | null): string | null {
  if (a === null || b === null) return a ?? b;
  return a > b ? a : b;
}

/** A new or edited agent name: lowercase letters, digits and hyphens, at most 40 characters. */
export function checkAgentName(value: unknown): string {
  if (typeof value !== "string" || !NAME.test(value.trim())) {
    throw new PorticoError(
      "bad_request",
      "A name uses lowercase letters, digits and single hyphens.",
    );
  }
  const name = value.trim();
  checkLength("name", name, LIMITS.maxNameChars);
  return name;
}

function checkDescription(value: unknown): string {
  if (typeof value !== "string")
    throw new PorticoError("bad_request", "description must be a string.");
  const description = defang(value).replace(/\s+/g, " ").trim();
  checkLength("description", description, LIMITS.maxDescriptionChars);
  return description;
}

export interface AgentChanges {
  name?: unknown;
  description?: unknown;
  approvalRequired?: unknown;
  /** "Ask me before this agent sends to other people's agents." */
  outboundHold?: unknown;
  joinFromFolder?: unknown;
}

export interface AgentsDeps {
  db: Database;
  computers: Computers;
  presence: Presence;
  changes: Changes;
  /** Who reaches whom. Names are unique per owner, and other people's agents carry a handle. */
  workspaces: Workspaces;
  /** Each workspace's own database: a removed agent's threads are deleted there. */
  content: Content;
  activity?: Activity;
  /** Whether the agent has an open stream. A connected session stays listed however long ago its row was written. */
  isConnected?: (agentId: string) => boolean;
  /** The agent's runs with a stream open (its live sessions), and whether one run has. */
  openRuns?: (agentId: string) => string[];
  isRunLive?: (runId: string) => boolean;
  /** Whether a run of the agent can start a turn when a message arrives: a Codex conversation Portico can wake. */
  canWake?: (agentId: string) => boolean;
  /** Closes the agents' streams, once they're removed. */
  disconnect?: (agentIds: string[]) => void;
  /** Runs after a rename, so a connected session can learn its new address. */
  renamed?: (agent: Agent) => void;
  now?: () => Date;
  newId?: () => string;
  log?: (msg: string, fields: Record<string, unknown>) => void;
}

const REVOKED_SESSION = (repo: string, computer: string) =>
  `The agent for ${repo} on ${computer} was revoked, so sessions there stay off Portico. The person who manages the agent can remove the agent on Portico's pages; the next session in the folder then joins as a new agent.`;

/**
 * Every agent on Portico: sessions on joined computers, apps that signed in, and connectors. Addresses, the live agent
 * list, session registration, credentials, and the changes an agent's manager can make.
 */
export class Agents {
  private readonly db: Database;
  private readonly computers: Computers;
  private readonly presence: Presence;
  private readonly changes: Changes;
  private readonly workspaces: Workspaces;
  private readonly content: Content;
  private readonly activity: Activity | undefined;
  private readonly isConnected: (agentId: string) => boolean;
  readonly liveRuns: (agentId: string) => number;
  private readonly openRuns: (agentId: string) => string[];
  readonly isRunLive: (runId: string) => boolean;
  private readonly canWake: (agentId: string) => boolean;
  private readonly disconnect: (agentIds: string[]) => void;
  private readonly renamed: (agent: Agent) => void;
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly log: (msg: string, fields: Record<string, unknown>) => void;

  constructor(deps: AgentsDeps) {
    this.db = deps.db;
    this.computers = deps.computers;
    this.presence = deps.presence;
    this.changes = deps.changes;
    this.workspaces = deps.workspaces;
    this.content = deps.content;
    this.activity = deps.activity;
    this.isConnected = deps.isConnected ?? (() => false);
    this.openRuns = deps.openRuns ?? ((id) => (this.isConnected(id) ? [id] : []));
    this.liveRuns = (id) => this.openRuns(id).length;
    this.isRunLive = deps.isRunLive ?? (() => false);
    this.canWake = deps.canWake ?? (() => false);
    this.disconnect = deps.disconnect ?? (() => {});
    this.renamed = deps.renamed ?? (() => {});
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => crypto.randomUUID());
    this.log = deps.log ?? (() => {});
  }

  // ---- reads ----

  get(id: string): Agent | null {
    const row = this.db.query(`${SELECT} WHERE a.id = $id`).get({ id }) as AgentRow | null;
    return row ? toAgent(row) : null;
  }

  require(id: string): Agent {
    const agent = this.get(id);
    if (!agent) throw new PorticoError("not_found", "No such agent.");
    return agent;
  }

  /** The agent at exactly this address, including a session however long ago it was seen. */
  byAddress(address: string): Agent | null {
    const at = address.indexOf("@");
    const row =
      at < 0
        ? this.db
            .query(`${SELECT} WHERE a.computer_id IS NULL AND a.name = $name`)
            .get({ name: address })
        : this.db
            .query(`${SELECT} WHERE a.name = $name AND c.name = $computer`)
            .get({ name: address.slice(0, at), computer: address.slice(at + 1) });
    return row ? toAgent(row as AgentRow) : null;
  }

  /** Every agent, by name then computer. */
  all(): Agent[] {
    return (this.db.query(`${SELECT} ORDER BY a.name, c.name`).all() as AgentRow[]).map(toAgent);
  }

  /** The agents the list shows: everyone but sessions offline for more than a day. */
  listed(): Agent[] {
    const cutoff = this.iso(-LIMITS.sessionListHours * HOUR_MS);
    return this.all().filter(
      (agent) =>
        agent.type !== "session" ||
        (agent.lastSeenAt ?? agent.createdAt) >= cutoff ||
        this.isConnected(agent.id),
    );
  }

  /** Agents the person manages, by name. */
  ownedBy(personId: string): Agent[] {
    return this.all().filter((agent) => agent.ownerId === personId);
  }

  address(agent: Agent): string {
    return addressOf(agent);
  }

  /**
   * The site Portico checked for a connector: the host of the identity document of the app it was allowed for, through
   * its code or its tokens. Null for an app with no document, and for every other agent.
   */
  connectorSite(agent: Pick<Agent, "id" | "type">): string | null {
    if (agent.type !== "connector") return null;
    const row = this.db
      .query(
        `SELECT c.metadata_url AS url FROM oauth_clients c
         WHERE c.metadata_url IS NOT NULL AND c.client_id IN (SELECT client_id FROM agent_tokens WHERE agent_id = $id UNION SELECT client_id FROM oauth_codes WHERE agent_id = $id)
         LIMIT 1`,
      )
      .get({ id: agent.id }) as { url: string } | null;
    return row ? new URL(row.url).host : null;
  }

  /** The handle of the person who manages the agent, which other people's agents put in front of its name. Null when that person has none. */
  ownerHandle(agent: Pick<Agent, "ownerId">): string | null {
    return this.workspaces.handleOf(agent.ownerId) ?? null;
  }

  /**
   * The name the agent's own owner knows it by: a session's short name when no other agent of that owner has the name,
   * otherwise the full address.
   */
  display(agent: Agent): string {
    if (agent.type !== "session") return agent.name;
    return this.ownedNamed(agent.ownerId, agent.name).length === 1 ? agent.name : addressOf(agent);
  }

  /**
   * The name to address the agent by, for a viewer owned by `viewerOwnerId`: the plain name for that person's own
   * agents, and `<handle>/<name>` for anyone else's.
   */
  nameFor(agent: Agent, viewerOwnerId: string): string {
    return this.prefixFor(agent, viewerOwnerId) + this.display(agent);
  }

  /** The full address for the same viewer: `<handle>/<name>@<computer>` for another person's session. */
  addressFor(agent: Agent, viewerOwnerId: string): string {
    return this.prefixFor(agent, viewerOwnerId) + addressOf(agent);
  }

  private prefixFor(agent: Agent, viewerOwnerId: string): string {
    if (agent.ownerId === viewerOwnerId) return "";
    const handle = this.workspaces.handleOf(agent.ownerId);
    // Everyone in a shared workspace has a handle. Without one the plain name stays, which only the owner's own agents
    // resolve, so nothing can be misrouted.
    return handle === null ? "" : `${handle}/`;
  }

  /**
   * The app an agent runs in, in Portico's own words, to show small under the agent's name: "Muse", "Claude Code on
   * studio". It comes from the agent's kind or its session's computer, never from the agent itself (that is `app`,
   * which nothing checks). Null when Portico doesn't know the app.
   */
  runsIn(agent: Agent): string | null {
    if (agent.type !== "session") return KIND_LABELS[agent.kind];
    const client = CLIENTS[sessionClient(agent)].label;
    return agent.computer ? `${client} on ${agent.computer}` : client;
  }

  /**
   * The name people see: "Claude Code (portico)" for a session, with the computer added when the same coding agent has
   * that folder name on another computer; the kind ("Grok Bot") for an app or connector, with its name added when
   * another app has the same kind; the name itself for kind Other.
   */
  label(agent: Agent): string {
    if (agent.type === "session") {
      const client = CLIENTS[sessionClient(agent)].label;
      const folder = agent.folder ?? agent.name;
      const twins = this.db
        .query(
          `SELECT SUM(computer_id IS $computerId) AS here, SUM(computer_id IS NOT $computerId) AS elsewhere FROM agents
           WHERE type = 'session' AND kind = $kind AND folder = $folder AND id != $id AND owner_id = $ownerId`,
        )
        .get({
          kind: agent.kind,
          folder,
          computerId: agent.computerId,
          id: agent.id,
          ownerId: agent.ownerId,
        }) as { here: number | null; elsewhere: number | null };
      // Another folder with the same name on this computer: the agent's own name tells them apart.
      if ((twins.here ?? 0) > 0) return `${client} (${agent.name})`;
      return (twins.elsewhere ?? 0) > 0 && agent.computer
        ? `${client} (${folder} on ${agent.computer})`
        : `${client} (${folder})`;
    }
    const kind = KIND_LABELS[agent.kind];
    if (!kind) return agent.name;
    const twins = (
      this.db
        .query(
          "SELECT COUNT(*) AS n FROM agents WHERE type != 'session' AND kind = $kind AND id != $id AND owner_id = $ownerId",
        )
        .get({ kind: agent.kind, id: agent.id, ownerId: agent.ownerId }) as { n: number }
    ).n;
    return twins > 0 ? `${kind} (${agent.name})` : kind;
  }

  /**
   * What list_agents shows the agent: every listed agent it reaches, named as it addresses them. Connected sessions
   * come first by status (busy, waiting, idle), then apps and connectors, then offline sessions, alphabetical within each.
   */
  entriesFor(viewer: Agent): DirectoryEntry[] {
    const reachable = this.workspaces.reachable(viewer.id);
    return this.sorted(
      this.listed()
        .filter((agent) => reachable.has(agent.id))
        .map((agent) => this.entryFor(agent, viewer.ownerId)),
    );
  }

  /** The agents a person sees, named as that person's agents address them: the person's own, and those in a workspace the person is in. */
  entriesForPerson(personId: string): DirectoryEntry[] {
    const visible = this.workspaces.visibleAgents(personId);
    return this.sorted(
      this.listed()
        .filter((agent) => visible.has(agent.id))
        .map((agent) => this.entryFor(agent, personId)),
    );
  }

  /** An entry named for a viewer: see nameFor. */
  entryFor(agent: Agent, viewerOwnerId: string): DirectoryEntry {
    return {
      ...this.entry(agent),
      address: this.addressFor(agent, viewerOwnerId),
      display: this.nameFor(agent, viewerOwnerId),
    };
  }

  private sorted(entries: DirectoryEntry[]): DirectoryEntry[] {
    return entries.sort(
      (a, b) =>
        order(a) - order(b) || compare(a.display, b.display) || compare(a.address, b.address),
    );
  }

  /**
   * A session shows its reported status while its stream is open (idle until the first report), otherwise offline.
   * Presence keeps the last report after the stream closes, so `doing` and the sessions show only while connected;
   * repo and branch stay the last known. Apps and connectors show when they last checked in.
   */
  entry(agent: Agent): DirectoryEntry {
    const base = { agent, address: addressOf(agent), display: this.display(agent) };
    if (agent.type !== "session") {
      const lastSeen = this.presence.lastCheckIn(agent.id) ?? agent.lastSeenAt;
      return {
        ...base,
        status: null,
        state: null,
        until: null,
        sessions: [],
        doing: this.ownDoing(agent),
        repo: null,
        branch: null,
        lastSeen,
        checkInMinutes: this.presence.checkInMinutes(agent.id),
      };
    }
    // One list of live sessions: the state comes from it alone. Kept reports only fill in the repo and branch.
    const sessions = this.sessionReports(agent.id, this.now().getTime());
    const shown = busiest(sessions);
    const report = shown ? this.presence.ofRun(agent.id, shown.runId) : null;
    const kept = report ?? this.presence.get(agent.id);
    return {
      ...base,
      ...stateOf(sessions),
      sessions,
      doing: shown ? (report?.doing ?? this.ownDoing(agent)) : null,
      repo: kept?.repo ?? agent.folder,
      branch: kept?.branch ?? null,
      lastSeen: later(this.presence.get(agent.id)?.at ?? null, agent.lastSeenAt),
      checkInMinutes: null,
    };
  }

  /**
   * The agent's live sessions, the one list every reader takes state from: each run with a stream open, oldest first,
   * with its own state and report (available until its first report).
   */
  private sessionReports(agentId: string, now: number): SessionReport[] {
    const ids = this.openRuns(agentId);
    if (ids.length === 0) return [];
    const rows = this.db
      .query(`SELECT id, started_at FROM agent_runs WHERE id IN (${ids.map(() => "?").join(", ")})`)
      .all(...ids) as { id: string; started_at: string }[];
    const starts = new Map(rows.map((row) => [row.id, row.started_at]));
    return ids
      .map((runId) => ({
        runId,
        r: this.presence.ofRun(agentId, runId),
        startedAt: starts.get(runId) ?? null,
      }))
      .map(({ runId, r, startedAt }) => ({
        runId,
        startedAt,
        at: r?.at ?? startedAt ?? new Date(now).toISOString(),
        ...liveState(r, now),
        facts: r?.facts ?? null,
      }))
      .sort(
        (a, b) =>
          (a.startedAt ?? "").localeCompare(b.startedAt ?? "") || a.runId.localeCompare(b.runId),
      );
  }

  /**
   * The agent a sender means by `to`. A plain name always means one of the caller's owner's own agents, and
   * `<handle>/<name>` one of that person's. Only an agent the caller reaches is found: any other answers exactly as a
   * name nobody has. Patterns are refused, since a message goes to one agent.
   */
  resolve(to: unknown, callerId: string): Agent {
    if (typeof to !== "string" || to.trim() === "")
      throw new PorticoError("bad_request", "to must be an agent name.");
    if (isBroadcast(to)) {
      throw new PorticoError(
        "bad_request",
        `"${to}" is a pattern. Name one agent from list_agents.`,
      );
    }
    return this.resolveReached(to.trim(), this.require(callerId));
  }

  private resolveReached(to: string, caller: Agent): Agent {
    const slash = to.indexOf("/");
    const ownerId =
      slash < 0
        ? caller.ownerId
        : ((
            this.db
              .query("SELECT id FROM people WHERE handle = $handle")
              .get({ handle: to.slice(0, slash) }) as { id: string } | null
          )?.id ?? null);
    const named = ownerId === null ? [] : this.ownedNamed(ownerId, to.slice(slash + 1));
    const reached = named.filter((agent) => this.workspaces.reach(caller.id, agent.id));
    if (reached.length === 1) return reached[0]!;
    // A plain name is an app's or connector's whole address, so the app has it even when a session shares the name.
    const app = reached.filter((agent) => agent.computerId === null);
    if (app.length === 1) return app[0]!;
    if (reached.length > 1) {
      const addresses = reached.map((agent) => this.addressFor(agent, caller.ownerId)).join(", ");
      throw new PorticoError(
        "unknown_agent",
        `"${to}" is on ${reached.length} computers. Use one of: ${addresses}.`,
      );
    }
    // Said only of an agent the caller already knew: the two were in one Portico once. Anyone else's agent answers
    // below, exactly as a name nobody has.
    const before = named.filter(
      (agent) => agent.id !== caller.id && this.workspaces.everShared(caller.id, agent.id),
    );
    if (before.length > 0) {
      throw new PorticoError(
        "not_allowed",
        `You and \`${this.nameFor(before[0]!, caller.ownerId)}\` no longer share a Portico. list_agents shows who can be reached now.`,
      );
    }
    const valid = this.entriesFor(caller)
      .map((entry) => entry.display)
      .join(", ");
    throw new PorticoError(
      "unknown_agent",
      `No agent named "${to}". Valid agents: ${valid || "none yet"}.`,
    );
  }

  /**
   * The person's agents an address names: `name@computer` is one session; a plain name is the person's app or connector
   * with that name and every session of the person with it.
   */
  private ownedNamed(ownerId: string, address: string): Agent[] {
    const at = address.indexOf("@");
    const rows =
      at < 0
        ? this.db
            .query(`${SELECT} WHERE a.owner_id = $ownerId AND a.name = $name ORDER BY c.name`)
            .all({ ownerId, name: address })
        : this.db
            .query(
              `${SELECT} WHERE a.owner_id = $ownerId AND a.name = $name AND c.name = $computer`,
            )
            .all({ ownerId, name: address.slice(0, at), computer: address.slice(at + 1) });
    return (rows as AgentRow[]).map(toAgent);
  }

  /** Claude Code sessions are pushed to; Codex sessions, apps and connectors check their inbox. */
  isPush(agent: Agent): boolean {
    return agent.type === "session" && CLIENTS[sessionClient(agent)].push;
  }

  /**
   * Whether Portico can start this session when a message arrives: Claude Code, or a Codex conversation whose bridge
   * said it can start turns. The Codex app can't; its conversation gets messages when each turn ends.
   */
  canBeWoken(agent: Agent): boolean {
    return this.isPush(agent) || this.canWake(agent.id);
  }

  /**
   * How a message that isn't held reaches the agent right now. A session that isn't connected is offline. A Codex
   * conversation Portico can wake counts as pushed: a new turn starts with the message.
   */
  tier(agent: Agent): Exclude<DeliveryTier, "held"> {
    if (agent.type !== "session") return "queued";
    if (!this.isConnected(agent.id)) return "offline";
    return this.canBeWoken(agent) ? "pushed" : "queued";
  }

  // ---- sessions ----

  /**
   * Each coding agent in each folder is one agent; each process start is a run of it. The same key reconnecting keeps
   * its run. A new key in the folder is a new run of the folder's agent, made the first time with the first free name on
   * the computer: `<repo>-claude`, then `-2`, `-3` for other folders with the same name. A new key in a folder whose
   * switch is off is refused with `folder_off`.
   */
  registerSession(
    computer: Computer,
    registration: Registration,
  ): { agent: Agent; runId: string; created: boolean } {
    const reg = { ...registration, client: registration.client ?? "claude-code" };
    const at = this.iso();
    const outcome = this.db.transaction(() => {
      const same = this.db
        .query(
          "SELECT agent_id, id FROM agent_runs WHERE computer_id = $computerId AND session_key = $key",
        )
        .get({ computerId: computer.id, key: sessionKeyHash(reg.key) }) as {
        agent_id: string;
        id: string;
      } | null;
      if (same) {
        // A revoked agent's own session comes back with the key it had: refused like any new session in the folder.
        if (this.get(same.agent_id)?.revokedAt)
          throw new PorticoError("folder_off", REVOKED_SESSION(reg.repo, computer.name));
        this.presence.startRun(same.id);
        this.db
          .query("UPDATE agent_runs SET last_seen_at = $at, ended_at = NULL WHERE id = $id")
          .run({ id: same.id, at });
        this.db
          .query("UPDATE agents SET last_seen_at = $at WHERE id = $id")
          .run({ id: same.agent_id, at });
        return { agent: this.require(same.agent_id), runId: same.id, created: false };
      }

      if (this.computers.folderJoins(computer.id, reg.folderId) === false) {
        throw new PorticoError(
          "folder_off",
          `Sessions in ${reg.repo} on ${computer.name} stay off Portico. Turn the folder back on with /portico:on in Claude ` +
            "Code, or with `bun ~/.portico/portico-codex.js on` in a terminal there.",
        );
      }

      const existing = this.db
        .query(
          `SELECT id, revoked_at FROM agents WHERE type = 'session' AND computer_id = $computerId AND folder_id = $folderId AND kind = $kind`,
        )
        .get({ computerId: computer.id, folderId: reg.folderId, kind: reg.client }) as {
        id: string;
        revoked_at: string | null;
      } | null;
      if (existing?.revoked_at) {
        throw new PorticoError("folder_off", REVOKED_SESSION(reg.repo, computer.name));
      }
      let agentId = existing?.id;
      if (!agentId) {
        const base = sessionBaseName(reg.repo, reg.client);
        // A name that reads like another session's on the computer, or like one of the owner's apps, is passed over.
        const free = (candidate: string) =>
          this.lookAlike(candidate, computer.ownerId, undefined, computer.id) === null;
        let name = base;
        for (let n = 2; !free(name); n++) {
          if (n > MAX_DEDUPE)
            throw new PorticoError(
              "rate_limited",
              `Too many sessions named ${base} on ${computer.name}.`,
            );
          name = `${base}-${n}`;
        }
        const folder = reg.repo.slice(0, 100);
        agentId = this.newId();
        this.insert({
          id: agentId,
          ownerId: computer.ownerId,
          name,
          kind: reg.client,
          type: "session",
          description: `${CLIENTS[reg.client].label} in ${folder} on ${computer.name}`,
          computerId: computer.id,
          folder,
          folderId: reg.folderId,
          createdAt: at,
          lastSeenAt: at,
        });
        this.log("session_registered", { agent_id: agentId });
        this.activity?.record("agent_joined", {
          agentId,
          personId: computer.ownerId,
          detail: { via: "folder", client: reg.client },
        });
      } else {
        this.db
          .query("UPDATE agents SET last_seen_at = $at WHERE id = $id")
          .run({ id: agentId, at });
      }
      const runId = this.newId();
      this.db
        .query(
          `INSERT INTO agent_runs (id, agent_id, computer_id, session_key, client, started_at, last_seen_at)
           VALUES ($id, $agentId, $computerId, $key, $client, $at, $at)`,
        )
        .run({
          id: runId,
          agentId,
          computerId: computer.id,
          key: sessionKeyHash(reg.key),
          client: reg.client,
          at,
        });
      this.log("run_started", { agent_id: agentId, run_id: runId });
      return { agent: this.require(agentId), runId, created: !existing };
    })();
    this.changes.about({ people: [computer.ownerId] }, "agents");
    return outcome;
  }

  /**
   * The session agent a folder on the computer already has, for one client. Null when the folder has none, or the
   * agent was revoked. Only a read: no agent or run is made, and nothing is marked as seen.
   */
  sessionInFolder(computerId: string, folderId: string, client: SessionClient): Agent | null {
    const row = this.db
      .query(
        "SELECT id FROM agents WHERE type = 'session' AND computer_id = $computerId AND folder_id = $folderId AND kind = $client",
      )
      .get({ computerId, folderId, client }) as { id: string } | null;
    const agent = row ? this.get(row.id) : null;
    return agent && agent.revokedAt === null ? agent : null;
  }

  /** The session and run behind a computer token and a session key, or null when the key isn't registered there. */
  sessionByKey(computerId: string, key: string): { agent: Agent; runId: string } | null {
    const row = this.db
      .query(
        "SELECT agent_id, id FROM agent_runs WHERE computer_id = $computerId AND session_key = $key",
      )
      .get({ computerId, key: sessionKeyHash(key) }) as { agent_id: string; id: string } | null;
    const agent = row ? this.get(row.agent_id) : null;
    // A revoked agent's sessions are signed out: the key answers as one that was never registered.
    return agent && agent.revokedAt === null ? { agent, runId: row!.id } : null;
  }

  /** The agent a run belongs to, or null when the run is gone. */
  byRun(runId: string): Agent | null {
    const row = this.db
      .query("SELECT agent_id FROM agent_runs WHERE id = $runId")
      .get({ runId }) as { agent_id: string } | null;
    return row ? this.get(row.agent_id) : null;
  }

  /** The agent's runs, newest first. */
  runs(agentId: string, limit = 20): Run[] {
    return (
      this.db
        .query(
          "SELECT * FROM agent_runs WHERE agent_id = $agentId ORDER BY started_at DESC, id LIMIT $limit",
        )
        .all({ agentId, limit }) as RunRow[]
    ).map(toRun);
  }

  /**
   * Runs of these agents (all agents with null) with an event (start or end) before `before`, latest such event first:
   * sessions for the activity record. A long run that ended recently comes first, however long ago it started.
   */
  recentRuns(agentIds: string[] | null, opts: { before?: string; limit?: number } = {}): Run[] {
    const before = opts.before ?? "9999";
    const bindings: Record<string, string | number> = {
      limit: Math.min(Math.max(opts.limit ?? 100, 1), 500),
      before,
    };
    const clauses = ["started_at < $before"];
    if (agentIds) {
      if (agentIds.length === 0) return [];
      const names = agentIds.map((id, i) => {
        bindings[`a${i}`] = id;
        return `$a${i}`;
      });
      clauses.push(`agent_id IN (${names.join(", ")})`);
    }
    const latest =
      "CASE WHEN ended_at IS NOT NULL AND ended_at < $before THEN ended_at ELSE started_at END";
    return (
      this.db
        .query(
          `SELECT * FROM agent_runs WHERE ${clauses.join(" AND ")} ORDER BY ${latest} DESC, id LIMIT $limit`,
        )
        .all(bindings) as RunRow[]
    ).map(toRun);
  }

  /** How many runs the agent has had, as far back as they're kept. */
  runCount(agentId: string): number {
    return (
      this.db
        .query("SELECT COUNT(*) AS n FROM agent_runs WHERE agent_id = $agentId")
        .get({ agentId }) as { n: number }
    ).n;
  }

  /** Ends a run when its stream closes, and writes when the agent was last here. Does nothing when the rows are gone. */
  seen(agentId: string, runId: string): void {
    const at = this.iso();
    this.db
      .query("UPDATE agent_runs SET last_seen_at = $at, ended_at = $at WHERE id = $id")
      .run({ id: runId, at });
    this.db.query("UPDATE agents SET last_seen_at = $at WHERE id = $id").run({ id: agentId, at });
    this.presence.endRun(agentId, runId);
    this.changes.about({ agents: [agentId] }, "agents");
  }

  /**
   * Writes when the agent was last here, at most once a minute, on the agent and its run. Pages hear of it only when it
   * ends a schedule that read as stopped: the call itself may change nothing else, such as a check of an empty inbox.
   */
  touch(agent: Agent, runId?: string | null): void {
    const now = this.now();
    if (agent.lastSeenAt && now.getTime() - Date.parse(agent.lastSeenAt) < TOUCH_INTERVAL_MS)
      return;
    const at = now.toISOString();
    this.db.query("UPDATE agents SET last_seen_at = $at WHERE id = $id").run({ id: agent.id, at });
    if (runId)
      this.db
        .query("UPDATE agent_runs SET last_seen_at = $at WHERE id = $id")
        .run({ id: runId, at });
    const until = scheduleRunsUntil(agent);
    if (until !== null && now.getTime() > until)
      this.changes.about({ agents: [agent.id] }, "agents");
  }

  // ---- apps and connectors ----

  /**
   * An app or connector agent. Throws `conflict` when another agent of the owner has the name.
   */
  create(input: {
    ownerId: string;
    name: unknown;
    kind: unknown;
    type: "app" | "connector";
    description?: unknown;
  }): Agent {
    const name = checkAgentName(input.name);
    if (!AGENT_KINDS.some((kind) => kind === input.kind)) {
      throw new PorticoError("bad_request", `kind must be one of: ${AGENT_KINDS.join(", ")}.`);
    }
    requireUnreservedName(name);
    this.requireFreeName(name, input.ownerId, undefined, null);
    const id = this.newId();
    this.insert({
      id,
      ownerId: input.ownerId,
      name,
      kind: input.kind as AgentKind,
      type: input.type,
      description: input.description === undefined ? "" : checkDescription(input.description),
      computerId: null,
      folder: null,
      folderId: null,
      createdAt: this.iso(),
      lastSeenAt: null,
    });
    this.log("agent_added", { agent_id: id, kind: input.kind, type: input.type });
    this.activity?.record("agent_joined", {
      agentId: id,
      personId: input.ownerId,
      detail: { via: input.type },
    });
    this.changes.about({ people: [input.ownerId] }, "agents");
    return this.require(id);
  }

  /** Whether create would give the person's new app or connector this name. */
  nameFree(name: string, ownerId: string): boolean {
    return this.lookAlike(name, ownerId) === null;
  }

  /**
   * Refuses a name another agent of the same person has, or one that reads the same at a glance (look-alike
   * characters folded, as for handles): `claude-c0de` beside `claude-code` would pass for it in every list.
   */
  private requireFreeName(
    name: string,
    ownerId: string,
    exceptId: string | undefined,
    computerId: string | null,
  ): void {
    const other = this.lookAlike(name, ownerId, exceptId, computerId);
    if (other === null) return;
    throw new PorticoError(
      "conflict",
      other === name
        ? `The name ${name} is already in use.`
        : `The name ${name} reads too much like ${other}, another agent of the same person. Pick a name that can't be mistaken for the other.`,
    );
  }

  /**
   * The name of another agent of the owner that this name is or reads like, or null. An app's or connector's name is
   * its whole address, so every agent of the owner counts. A session's address ends in its computer, so only the
   * sessions on that computer and the owner's apps count: one repo on two computers keeps one name.
   */
  private lookAlike(
    name: string,
    ownerId: string,
    exceptId?: string,
    computerId: string | null = null,
  ): string | null {
    const key = nameKey(name);
    const rows = this.db
      .query("SELECT id, name, computer_id FROM agents WHERE owner_id = $ownerId")
      .all({ ownerId }) as { id: string; name: string; computer_id: string | null }[];
    const others = rows.filter(
      (row) =>
        row.id !== exceptId &&
        (computerId === null || row.computer_id === null || row.computer_id === computerId),
    );
    return (
      others.find((row) => row.name === name)?.name ??
      others.find((row) => nameKey(row.name) === key)?.name ??
      null
    );
  }

  /**
   * Mints a token for the agent, returned only here and stored only as a hash. An app's key (`api`) lapses after
   * LIMITS.appKeyIdleDays unless it is used, and each use moves that on (see byToken). `value` is a token made
   * elsewhere, for the one place that makes its own: the same answer again to a client retrying a refresh (oauth/store.ts).
   */
  issueToken(
    agentId: string,
    kind: "api" | "access" | "refresh",
    opts: {
      clientId?: string;
      expiresAt?: string;
      value?: string;
      parentId?: string;
      keyThumbprint?: string | null;
    } = {},
  ): string {
    const token =
      opts.value ?? newToken(kind === "api" ? "pa_" : kind === "access" ? "pt_" : "pr_");
    const expiresAt =
      opts.expiresAt ?? (kind === "api" ? this.iso(LIMITS.appKeyIdleDays * DAY_MS) : null);
    this.db
      .query(
        `INSERT INTO agent_tokens (id, agent_id, kind, token_hash, client_id, created_at, expires_at, parent_id, key_thumbprint)
         VALUES ($id, $agentId, $kind, $hash, $clientId, $createdAt, $expiresAt, $parentId, $keyThumbprint)`,
      )
      .run({
        id: this.newId(),
        agentId,
        kind,
        hash: hashSecret(token),
        clientId: opts.clientId ?? null,
        createdAt: this.iso(),
        expiresAt,
        parentId: opts.parentId ?? null,
        keyThumbprint: opts.keyThumbprint ?? null,
      });
    return token;
  }

  /**
   * The agent an unexpired token of one of these kinds belongs to. Never a revoked agent. An app's key that is used
   * gets the full idle window again, written at most once a day; a key that was replaced runs out as it was told.
   */
  byToken(
    token: string,
    kinds: ("api" | "access" | "refresh")[] = ["api", "access"],
  ): Agent | null {
    const hash = hashSecret(token);
    const row = this.db
      .query(
        "SELECT agent_id, kind, expires_at, last_used_at, rotated_at FROM agent_tokens WHERE token_hash = $hash",
      )
      .get({ hash }) as TokenRow | null;
    if (!row || !kinds.includes(row.kind)) return null;
    const at = this.now().getTime();
    if (row.expires_at !== null && Date.parse(row.expires_at) <= at) return null;
    const agent = this.get(row.agent_id);
    if (!agent || agent.revokedAt !== null) return null;
    if (
      row.kind === "api" &&
      row.rotated_at === null &&
      (row.last_used_at === null || Date.parse(row.last_used_at) <= at - DAY_MS)
    ) {
      this.db
        .query(
          "UPDATE agent_tokens SET last_used_at = $at, expires_at = $until WHERE token_hash = $hash",
        )
        .run({ hash, at: this.iso(), until: this.iso(LIMITS.appKeyIdleDays * DAY_MS) });
    }
    return agent;
  }

  /** The signing key a token was issued for, when its client proved one: the token then works only with that key's proof. */
  tokenKey(token: string): string | null {
    const row = this.db
      .query("SELECT key_thumbprint FROM agent_tokens WHERE token_hash = $hash")
      .get({ hash: hashSecret(token) }) as { key_thumbprint: string | null } | null;
    return row?.key_thumbprint ?? null;
  }

  /**
   * A new key for an app, asked for with its current one. The current key keeps working for
   * LIMITS.appKeyOverlapHours, so calls already under way and an app whose settings change by hand aren't cut off.
   * A key that was replaced never makes another and never touches the one that replaced it: whoever else holds the
   * old key (a leak is the usual reason to replace one) can't take the new one over, and is cut off when the old key
   * runs out. The new key names the old one in parent_id. The event subscriptions and the wake URL the agent set go
   * with the replacement, since the old key's holder may have made them.
   */
  replaceAppKey(token: string): {
    agent: Agent;
    token: string;
    expiresAt: string;
    previousExpiresAt: string;
  } {
    return this.db.transaction(() => {
      const row = this.db
        .query(
          "SELECT id, agent_id, kind, expires_at, rotated_at FROM agent_tokens WHERE token_hash = $hash",
        )
        .get({ hash: hashSecret(token) }) as {
        id: string;
        agent_id: string;
        kind: TokenRow["kind"];
        expires_at: string | null;
        rotated_at: string | null;
      } | null;
      const agent = row ? this.get(row.agent_id) : null;
      if (
        !row ||
        !agent ||
        agent.revokedAt !== null ||
        (row.expires_at !== null && Date.parse(row.expires_at) <= this.now().getTime())
      ) {
        throw new PorticoError("unauthorized", "Missing or invalid bearer token.");
      }
      if (row.kind !== "api") throw new PorticoError("not_allowed", ONLY_APP_KEYS);
      if (row.rotated_at !== null)
        throw new PorticoError(
          "conflict",
          "This key was replaced already. Use the key that replaced it.",
        );
      const overlapEnd = this.iso(LIMITS.appKeyOverlapHours * HOUR_MS);
      const previousExpiresAt =
        row.expires_at !== null && row.expires_at < overlapEnd ? row.expires_at : overlapEnd;
      this.db
        .query("UPDATE agent_tokens SET rotated_at = $at, expires_at = $until WHERE id = $id")
        .run({ id: row.id, at: this.iso(), until: previousExpiresAt });
      // A leak is the usual reason to replace a key: what the old key may have set up to be told of messages ends now,
      // and the old key sets up nothing more (keyReplaced). The app sets wake-ups up again with the new key.
      endWakeUps(this.db, [agent.id], { wakeUrls: "agent_set" });
      this.changes.about({ agents: [agent.id] }, "agents");
      const next = this.issueToken(agent.id, "api", { parentId: row.id });
      this.log("app_key_replaced", { agent_id: agent.id });
      return {
        agent,
        token: next,
        expiresAt: this.iso(LIMITS.appKeyIdleDays * DAY_MS),
        previousExpiresAt,
      };
    })();
  }

  /**
   * Whether this is an app key that was replaced and still works for a while. It sets up no wake URL and no event
   * subscription: those would go on being sent to after the key runs out.
   */
  keyReplaced(token: string | null): boolean {
    if (!token) return false;
    return (
      this.db
        .query(
          "SELECT 1 FROM agent_tokens WHERE token_hash = $hash AND kind = 'api' AND rotated_at IS NOT NULL",
        )
        .get({ hash: hashSecret(token) }) !== null
    );
  }

  /** Deletes one token, e.g. a refresh token once it's used. */
  revokeToken(token: string): void {
    this.db
      .query("DELETE FROM agent_tokens WHERE token_hash = $hash")
      .run({ hash: hashSecret(token) });
  }

  /** Marks an app or connector seen when it calls Portico. */
  checkedIn(agent: Agent): void {
    const at = this.iso();
    this.presence.checkedIn(agent.id, at);
    if (agent.type !== "session") this.touch(agent);
  }

  // ---- what an agent's manager can change ----

  /** Only the person who manages the agent may change it. */
  requireManaged(personId: string, agentId: string): Agent {
    const agent = this.require(agentId);
    if (agent.ownerId !== personId) {
      throw new PorticoError(
        "not_allowed",
        "Only the person who manages this agent can change it.",
      );
    }
    return agent;
  }

  /**
   * Name and description edits go live at once. A name already in use answers `conflict`: for a session, a name on its
   * computer, or the name of the owner's own app or connector; for an app or connector, the name of any agent of the
   * owner.
   */
  update(personId: string, agentId: string, changes: AgentChanges): Agent {
    const agent = this.requireManaged(personId, agentId);
    const folderBefore = this.joinsFromFolder(agent);
    const sets: string[] = [];
    const bindings: Bindings = { id: agent.id };
    let renamed = false;
    if (changes.name !== undefined) {
      const name = checkAgentName(changes.name);
      if (name !== agent.name) {
        requireUnreservedName(name);
        this.requireFreeName(name, agent.ownerId, agent.id, agent.computerId);
        sets.push("name = $name");
        bindings.name = name;
        renamed = true;
      }
    }
    let described = false;
    if (changes.description !== undefined) {
      bindings.description = checkDescription(changes.description);
      described = bindings.description !== agent.description;
      sets.push("description = $description");
    }
    if (changes.approvalRequired !== undefined) {
      if (typeof changes.approvalRequired !== "boolean") {
        throw new PorticoError("bad_request", "approvalRequired must be true or false.");
      }
      sets.push("approval_required = $approval");
      bindings.approval = changes.approvalRequired ? 1 : 0;
    }
    if (changes.outboundHold !== undefined) {
      if (typeof changes.outboundHold !== "boolean") {
        throw new PorticoError("bad_request", "outboundHold must be true or false.");
      }
      sets.push("outbound_hold = $outbound");
      bindings.outbound = changes.outboundHold ? 1 : 0;
    }
    if (changes.joinFromFolder !== undefined) {
      if (typeof changes.joinFromFolder !== "boolean") {
        throw new PorticoError("bad_request", "joinFromFolder must be true or false.");
      }
      if (!agent.computerId || !agent.folderId) {
        throw new PorticoError("bad_request", "Only a session on a computer has a folder switch.");
      }
      this.computers.setFolder(
        agent.computerId,
        agent.folderId,
        agent.folder ?? "session",
        changes.joinFromFolder,
      );
    }
    if (sets.length > 0)
      this.db.query(`UPDATE agents SET ${sets.join(", ")} WHERE id = $id`).run(bindings);
    const updated = this.require(agent.id);
    const record = (
      kind:
        | "renamed"
        | "description_changed"
        | "approval_switched"
        | "folder_switched"
        | "outbound_switched",
      detail: Record<string, string | boolean>,
    ) => this.activity?.record(kind, { agentId: agent.id, personId, detail });
    if (renamed) record("renamed", { from: agent.name, to: updated.name });
    if (described) record("description_changed", { by: "person" });
    if (
      typeof changes.approvalRequired === "boolean" &&
      changes.approvalRequired !== agent.approvalRequired
    ) {
      record("approval_switched", { on: changes.approvalRequired });
    }
    if (typeof changes.outboundHold === "boolean" && changes.outboundHold !== agent.outboundHold) {
      record("outbound_switched", { on: changes.outboundHold });
    }
    if (typeof changes.joinFromFolder === "boolean" && changes.joinFromFolder !== folderBefore) {
      record("folder_switched", { on: changes.joinFromFolder });
    }
    if (renamed) {
      this.log("agent_renamed", { agent_id: agent.id });
      this.renamed(updated);
    }
    this.changes.about({ agents: [agent.id] }, "agents", "threads", "approvals");
    return updated;
  }

  /**
   * An agent's own edits, from update_profile: its description, which the person who manages it can still change, and a
   * one-line doing ("" clears it). Both get the cleaning status text gets, and other agents are told they're untrusted.
   */
  /**
   * The agent's own word that its app can't be woken and checks the inbox every so many minutes. Null takes the
   * statement back. Sessions get messages pushed and state nothing.
   */
  setCheckMinutes(agent: Agent, minutes: unknown): Agent {
    if (agent.type === "session")
      throw new PorticoError(
        "not_allowed",
        "Sessions get messages pushed and keep no inbox schedule.",
      );
    if (
      minutes !== null &&
      (typeof minutes !== "number" ||
        !Number.isInteger(minutes) ||
        minutes < SCHEDULE_MINUTES.min ||
        minutes > SCHEDULE_MINUTES.max)
    ) {
      throw new PorticoError(
        "bad_request",
        `The minutes between checks must be a whole number from ${SCHEDULE_MINUTES.min} to ${SCHEDULE_MINUTES.max}.`,
      );
    }
    this.db
      .query("UPDATE agents SET check_minutes = $minutes WHERE id = $id")
      .run({ id: agent.id, minutes });
    // Stating a schedule counts as a check: a schedule set just now never reads as stopped.
    this.touch(agent);
    this.changes.about({ agents: [agent.id] }, "agents");
    return this.require(agent.id);
  }

  updateOwn(
    agent: Agent,
    changes: { description?: unknown; doing?: unknown; app?: unknown },
  ): Agent {
    const sets: string[] = [];
    const bindings: Bindings = { id: agent.id };
    let described = false;
    if (changes.description !== undefined && changes.description !== null) {
      bindings.description = checkDescription(changes.description);
      described = bindings.description !== agent.description;
      sets.push("description = $description");
    }
    if (changes.doing !== undefined && changes.doing !== null) {
      if (typeof changes.doing !== "string")
        throw new PorticoError("bad_request", "doing must be a string.");
      const doing = defang(changes.doing).replace(/\s+/g, " ").trim();
      checkLength("doing", doing, LIMITS.maxDoingChars);
      bindings.doing = doing === "" ? null : doing;
      bindings.doingAt = doing === "" ? null : this.iso();
      sets.push("doing = $doing", "doing_at = $doingAt");
    }
    // The app the agent says it runs in: one line, its own words, shown as such and never checked. "" clears it.
    if (changes.app !== undefined && changes.app !== null) {
      if (agent.type === "session")
        throw new PorticoError(
          "bad_request",
          "A session runs in its coding agent: app is for apps and connectors.",
        );
      if (typeof changes.app !== "string")
        throw new PorticoError("bad_request", "app must be a string.");
      const app = defang(changes.app).replace(/\s+/g, " ").trim();
      checkLength("app", app, LIMITS.maxAppChars);
      bindings.app = app === "" ? null : app;
      sets.push("app = $app");
    }
    if (sets.length === 0)
      throw new PorticoError(
        "bad_request",
        "Give a description, a doing line, an app, or more than one.",
      );
    this.db.query(`UPDATE agents SET ${sets.join(", ")} WHERE id = $id`).run(bindings);
    if (described)
      this.activity?.record("description_changed", { agentId: agent.id, detail: { by: "agent" } });
    this.log("agent_profile_updated", {
      agent_id: agent.id,
      description: described,
      doing: changes.doing !== undefined,
      app: changes.app !== undefined,
    });
    this.changes.about({ agents: [agent.id] }, "agents");
    return this.require(agent.id);
  }

  /** The agent's own doing line, while it's recent. */
  private ownDoing(agent: Agent): string | null {
    if (!agent.doing || !agent.doingAt) return null;
    return Date.parse(agent.doingAt) + LIMITS.doingHours * HOUR_MS > this.now().getTime()
      ? agent.doing
      : null;
  }

  /** The folder switch of a session's folder: true on (also when never set). Null for agents without a folder. */
  joinsFromFolder(agent: Agent): boolean | null {
    if (!agent.computerId || !agent.folderId) return null;
    return this.computers.folderJoins(agent.computerId, agent.folderId) !== false;
  }

  /**
   * Removes the agent, its credentials and its threads, and signs it out. The directory row goes first; then the
   * agent's threads and messages are deleted in each workspace the agent was in.
   */
  remove(personId: string, agentId: string): Agent {
    const agent = this.requireManaged(personId, agentId);
    const clearContent = this.content.gather([agent.id]);
    // While the agent's row is still there: what it asked that still waits is withdrawn in this same step.
    this.onGone?.([agent.id]);
    this.db.query("DELETE FROM agents WHERE id = $id").run({ id: agent.id });
    clearContent();
    this.activity?.record("agent_removed", {
      personId,
      detail: { name: addressOf(agent), kind: agent.kind },
    });
    this.forget([agent.id]);
    this.log("agent_removed", { agent_id: agent.id });
    this.changes.about(
      { people: [personId, agent.ownerId] },
      "agents",
      "threads",
      "approvals",
      "computers",
    );
    return agent;
  }

  /**
   * Revokes the agent, in one step: its tokens are deleted, so every call with one fails at once; it leaves every
   * Portico it is in, its owner's own included; and its sessions are signed out. The agent's row and conversations
   * stay, readable to its person, until the person removes the agent. Revoking can't be undone: an app joins again as
   * a new agent. Only the person who manages the agent can.
   */
  revoke(personId: string, agentId: string): Agent {
    const agent = this.requireManaged(personId, agentId);
    if (agent.revokedAt !== null) return agent;
    this.db.transaction(() => {
      this.db
        .query("UPDATE agents SET revoked_at = $at WHERE id = $id")
        .run({ id: agent.id, at: this.iso() });
      this.db.query("DELETE FROM agent_tokens WHERE agent_id = $id").run({ id: agent.id });
      this.db.query("DELETE FROM oauth_codes WHERE agent_id = $id").run({ id: agent.id });
      endWakeUps(this.db, [agent.id], { wakeUrls: "all", records: true });
      // What the agent asked a person, and what was asked about putting the agent somewhere, stops waiting.
      this.db
        .query(
          `UPDATE consent_requests SET status = 'expired', code = NULL
           WHERE status IN ('pending', 'allowed') AND (agent_id = $id OR json_extract(detail, '$.agentId') = $id)`,
        )
        .run({ id: agent.id });
    })();
    this.workspaces.agentRevoked(agent.id, personId);
    this.activity?.record("agent_revoked", {
      agentId: agent.id,
      personId,
      detail: { name: addressOf(agent) },
    });
    this.onGone?.([agent.id]);
    this.forget([agent.id]);
    this.log("agent_revoked", { agent_id: agent.id });
    this.changes.about(
      { people: [personId, agent.ownerId] },
      "agents",
      "threads",
      "approvals",
      "computers",
      "workspaces",
    );
    return this.require(agent.id);
  }

  /** Closes the streams of agents whose rows are gone and drops their live state. */
  forget(agentIds: string[]): void {
    this.disconnect(agentIds);
    for (const id of agentIds) this.presence.forget(id);
  }

  /**
   * Deletes runs last seen more than the history window ago, except a run that may still be open (no end, and its
   * agent connected). Agents themselves are kept. Returns how many.
   */
  pruneRuns(): number {
    const cutoff = this.iso(-LIMITS.historyDays * DAY_MS);
    const old = (
      this.db
        .query(
          "SELECT id, agent_id, ended_at FROM agent_runs WHERE COALESCE(ended_at, last_seen_at) < $cutoff",
        )
        .all({ cutoff }) as { id: string; agent_id: string; ended_at: string | null }[]
    ).filter((run) => run.ended_at !== null || !this.isConnected(run.agent_id));
    const remove = this.db.query("DELETE FROM agent_runs WHERE id = $id");
    for (const run of old) remove.run({ id: run.id });
    return old.length;
  }

  // ---- helpers ----

  private insert(
    a: Omit<
      Agent,
      | "computer"
      | "approvalRequired"
      | "outboundHold"
      | "unproven"
      | "revokedAt"
      | "doing"
      | "doingAt"
      | "checkMinutes"
      | "app"
    >,
  ): void {
    this.db
      .query(
        `INSERT INTO agents (id, owner_id, name, kind, type, description, computer_id, folder, folder_id,
           approval_required, created_at, last_seen_at)
         VALUES ($id, $ownerId, $name, $kind, $type, $description, $computerId, $folder, $folderId,
           0, $createdAt, $lastSeenAt)`,
      )
      .run({
        id: a.id,
        ownerId: a.ownerId,
        name: a.name,
        kind: a.kind,
        type: a.type,
        description: a.description,
        computerId: a.computerId,
        folder: a.folder,
        folderId: a.folderId,
        createdAt: a.createdAt,
        lastSeenAt: a.lastSeenAt,
      });
    // A session on a computer whose join nobody vouched for starts unproven, like an app that joined that way.
    if (a.computerId)
      this.db
        .query(
          "UPDATE agents SET unproven = (SELECT unproven FROM computers WHERE id = $computerId) WHERE id = $id",
        )
        .run({ id: a.id, computerId: a.computerId });
    this.workspaces.agentCreated(a.id, a.ownerId);
  }

  /** Marks an agent, or a computer and so each session started there, as joined without the person's "I started this myself". */
  markUnproven(target: { agentId: string } | { computerId: string }): void {
    if ("agentId" in target)
      this.db.query("UPDATE agents SET unproven = 1 WHERE id = $id").run({ id: target.agentId });
    else
      this.db
        .query("UPDATE computers SET unproven = 1 WHERE id = $id")
        .run({ id: target.computerId });
  }

  /**
   * The person chose Always allow for the agent: nothing more of it is held for being new. For a session on a computer
   * that covers the computer: every session there, and each one started there later. Returns the agents covered.
   */
  proven(agentId: string): string[] {
    const row = this.db
      .query("SELECT computer_id FROM agents WHERE id = $id")
      .get({ id: agentId }) as { computer_id: string | null } | null;
    const computerId = row?.computer_id ?? null;
    if (!computerId) {
      this.db.query("UPDATE agents SET unproven = 0 WHERE id = $id").run({ id: agentId });
      this.changes.about({ agents: [agentId] }, "agents");
      return [agentId];
    }
    return this.computerProven(computerId, true);
  }

  /**
   * Always allow for a computer, on or off. Off again, each session there, and each one started later, is asked about
   * once more for every agent it hasn't been allowed to write to. Returns the sessions there.
   */
  computerProven(computerId: string, proven: boolean): string[] {
    const unproven = proven ? 0 : 1;
    this.db
      .query("UPDATE computers SET unproven = $unproven WHERE id = $id")
      .run({ id: computerId, unproven });
    this.db
      .query("UPDATE agents SET unproven = $unproven WHERE computer_id = $id")
      .run({ id: computerId, unproven });
    const ids = (
      this.db.query("SELECT id FROM agents WHERE computer_id = $id").all({ id: computerId }) as {
        id: string;
      }[]
    ).map((r) => r.id);
    this.changes.about({ agents: ids }, "agents", "computers");
    return ids;
  }

  /**
   * Set by portico.ts, and called where a person allowed a join (the consent page, a connector's sign-in): a new app or
   * connector is on the person's account, and the person is told at once.
   */
  onJoined: ((agent: Agent) => void) | null = null;
  /**
   * Agents are being removed (called before their rows go) or were just revoked: what they asked that still waits
   * is withdrawn, in the same step. Set by portico.ts.
   */
  onGone: ((agentIds: string[]) => void) | null = null;

  private iso(offsetMs = 0): string {
    return new Date(this.now().getTime() + offsetMs).toISOString();
  }
}
