import type { Database } from "bun:sqlite";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Activity } from "./activity";
import type { Changes } from "./changes";
import { PorticoError } from "./errors";
import type { Agent } from "./types";

/** The most polls of one waiting address, and from one client address, in a minute; and the least seconds between polls. */
export const [POLLS_PER_MINUTE, MIN_POLL_SECONDS] = [4, 30];
const RANDOM_SHAPE = /^[A-Za-z0-9_-]{43}$/;
const KEY = "beacon:";
const hashOf = (random: string): Buffer => createHash("sha256").update(random).digest();

const BEACON_NOTE =
  `Shown once: Portico keeps no copy of the address. Anyone who holds the address learns how many messages wait for this agent and when that changes, nothing else. ` +
  `Poll no more often than every ${MIN_POLL_SECONDS} seconds, start a real run only when mark changes, and confirm with this agent's person before putting the address in a script.`;

/** `waiting`: the count wakes and check_inbox use, and the IDs of what waits. `live`: the agent is there and not revoked. */
type BeaconsDeps = {
  db: Database;
  activity: Activity;
  changes: Changes;
  waiting: (agentId: string) => { count: number; ids: string[] };
  live: (agentId: string) => boolean;
  publicUrl: () => string;
};

/**
 * Waiting addresses: for an app Portico can't wake, a secret address its polling script reads with no token, at GET /b/<random part>.
 * One per agent, as one row in `settings`: key beacon:<agent ID>, value the SHA-256 of the random part. The address is stored nowhere,
 * so it is shown once, and nothing logs it or puts it in Activity. The rows are held in memory too, in step with every change.
 */
export class Beacons {
  private readonly hashes = new Map<string, Buffer>();

  constructor(private readonly deps: BeaconsDeps) {
    const rows = deps.db
      .query("SELECT key, value FROM settings WHERE key LIKE $prefix")
      .all({ prefix: `${KEY}%` }) as { key: string; value: string }[];
    for (const row of rows)
      this.hashes.set(row.key.slice(KEY.length), Buffer.from(row.value, "hex"));
  }

  on(agentId: string): boolean {
    return this.hashes.has(agentId);
  }

  /**
   * Makes the agent's waiting address and returns it, the only time it is shown. With one on, only `replace` makes
   * another, ending the old one in the same step: two plain calls at once can't each get an address. Nothing waits
   * between the checks and the write, and `signedIn` is asked last of all.
   */
  make(agent: Agent, replace: boolean, signedIn: () => boolean = () => true): string {
    if (agent.type === "session")
      throw new PorticoError(
        "not_allowed",
        "Sessions get messages pushed and don't use a waiting address.",
      );
    const replaced = this.on(agent.id);
    if (replaced && !replace)
      throw new PorticoError(
        "conflict",
        "This agent's waiting address is on already. Ask to replace it for a new address: the current one then stops working at once.",
      );
    const random = randomBytes(32).toString("base64url");
    if (!signedIn())
      throw new PorticoError("unauthorized", "This agent's sign-in ended during the call.");
    const hash = hashOf(random);
    this.deps.db
      .query(
        "INSERT INTO settings (key, value) VALUES ($key, $value) ON CONFLICT (key) DO UPDATE SET value = $value",
      )
      .run({ key: `${KEY}${agent.id}`, value: hash.toString("hex") });
    this.hashes.set(agent.id, hash);
    this.deps.activity.record("beacon_set", { agentId: agent.id, detail: { replaced } });
    this.deps.changes.about({ agents: [agent.id] }, "agents"); // Open agent lists show how the agent now checks.
    return `${this.deps.publicUrl()}/b/${random}`;
  }

  /** Switches the agent's waiting address off, by the agent or, with `personId`, by its person. Returns whether there was one. */
  off(agent: Agent, personId?: string): boolean {
    if (!this.forget([agent.id])) return false;
    this.deps.activity.record("beacon_removed", {
      agentId: agent.id,
      ...(personId ? { personId, detail: { by_person: true } } : {}),
    });
    this.deps.changes.about({ agents: [agent.id] }, "agents");
    return true;
  }

  /** Agents removed or revoked: their addresses stop at once, with no Activity entry of their own. Returns whether any had one. */
  forget(agentIds: string[]): boolean {
    for (const id of agentIds)
      this.deps.db.query("DELETE FROM settings WHERE key = $key").run({ key: `${KEY}${id}` });
    return agentIds.map((id) => this.hashes.delete(id)).includes(true);
  }

  /** The agent a polled random part belongs to, or null. Whatever came is hashed and compared with every stored hash in constant time. */
  find(random: string): string | null {
    const hash = hashOf(random);
    let found: string | null = null;
    for (const [agentId, stored] of this.hashes)
      if (stored.length === hash.length && timingSafeEqual(stored, hash)) found = agentId;
    if (found === null || !RANDOM_SHAPE.test(random)) return null;
    if (this.deps.live(found)) return found;
    this.forget([found]);
    return null;
  }

  /** A poll's answer: how many wait, and a mark that changes when the set does: an HMAC over the sorted IDs, keyed with the address's random part. Only reads. */
  state(agentId: string, random: string): { waiting: number; mark: string } {
    const { count, ids } = this.deps.waiting(agentId);
    return {
      waiting: count,
      mark: createHmac("sha256", random)
        .update([...ids].sort().join("\n"))
        .digest("base64url")
        .slice(0, 16),
    };
  }
}

/** What the agent's own routes and tool answer: whether the address is on and, right after making one, the address. */
export function beaconAnswer(on: boolean, address: string | null = null) {
  return {
    waiting_address: {
      on,
      ...(address ? { address, poll_seconds: MIN_POLL_SECONDS, note: BEACON_NOTE } : {}),
    },
  };
}
