import type { Database } from "bun:sqlite";
import {
  checkProof,
  PROOF_WINDOW_SECONDS,
  PUBLIC_KEY,
  type ProofProblem,
  publicKeyOf,
  thumbprint,
} from "../../../plugin-claude-code/src/signing";
import type { Activity } from "./activity";
import type { Changes } from "./changes";
import { PorticoError } from "./errors";
import type { Agent } from "./types";

/** Where a client says it keeps the private half of its key. Its own word: Portico can't check it. */
export type KeyStorage = "keychain" | "file" | "unknown";

/** Who a key belongs to: a computer (every session on it signs with the one key) or an app agent. */
export type KeyOwner = { computerId: string } | { agentId: string };

export interface SigningKey {
  id: string;
  computerId: string | null;
  agentId: string | null;
  /** The public half: 32 bytes, base64url. */
  publicKey: string;
  thumbprint: string;
  storage: KeyStorage;
  /** The person who pressed Allow on the join that brought the key. */
  allowedBy: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  retiredAt: string | null;
  /** `replaced`: a later join of the same computer or agent brought a new key. `removed`: its person took it off. */
  retiredReason: string | null;
}

interface Row {
  id: string;
  computer_id: string | null;
  agent_id: string | null;
  public_key: string;
  thumbprint: string;
  storage: string;
  allowed_by: string | null;
  created_at: string;
  last_used_at: string | null;
  retired_at: string | null;
  retired_reason: string | null;
}

function toKey(row: Row): SigningKey {
  return {
    id: row.id,
    computerId: row.computer_id,
    agentId: row.agent_id,
    publicKey: row.public_key,
    thumbprint: row.thumbprint,
    storage: row.storage === "keychain" || row.storage === "file" ? row.storage : "unknown",
    allowedBy: row.allowed_by,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    retiredAt: row.retired_at,
    retiredReason: row.retired_reason,
  };
}

/** A public key as a join sends it, or a bad_request. */
export function checkPublicKey(value: unknown): string {
  if (typeof value !== "string" || !PUBLIC_KEY.test(value) || !publicKeyOf(value)) {
    throw new PorticoError(
      "bad_request",
      "public_key must be an Ed25519 public key: its 32 bytes in base64url.",
    );
  }
  return value;
}

export function checkKeyStorage(value: unknown): KeyStorage {
  return value === "keychain" || value === "file" ? value : "unknown";
}

/** What a request without a usable proof is told. Never names a key or a token. */
const PROOF_WORDS: Record<ProofProblem | "missing" | "wrong_key" | "replayed", string> = {
  missing:
    "This computer or agent registered a signing key, so its token works only with that key's proof (a DPoP header) on every request, and this request carried none. " +
    "Portico can't tell why. On plugin 0.16 or later it means the key couldn't be read on that computer: unlock its keychain or make the key file readable again, then restart the session. " +
    "A plugin older than 0.16 can't make a proof at all: update it. Or remove the key on Portico's Settings page to go back to the token alone.",
  malformed: "The DPoP proof can't be read.",
  bad_signature: "The DPoP proof's signature doesn't match the key the proof names.",
  wrong_request:
    "The DPoP proof is for another request: its method or address differs from this one.",
  wrong_token: "The DPoP proof is for another token.",
  clock: `The DPoP proof's time is more than ${PROOF_WINDOW_SECONDS / 60} minutes from Portico's clock. Check this computer's clock.`,
  wrong_key:
    "The DPoP proof is signed with a key other than the one registered. If the key was lost, join again to register a new one.",
  replayed: "The DPoP proof was used already. Each request needs a new one.",
};

/** A request's proof and what it must be for. */
export interface ProofInput {
  /** The DPoP header, when the request had one. */
  proof: string | undefined;
  method: string;
  /** The addresses this request may be known by: the public one and the one the server saw. */
  urls: string[];
  /** The token the request carried. */
  token: string;
}

export interface SigningKeysDeps {
  db: Database;
  changes: Changes;
  activity?: Activity;
  now?: () => Date;
  newId?: () => string;
  log?: (msg: string, fields: Record<string, unknown>) => void;
}

/** A key's last_used_at is written at most this often. */
const TOUCH_INTERVAL_MS = 60 * 60_000;

/**
 * The signing keys computers and app agents registered, and the check that a request holds its key. A key comes to
 * exist when a person allows a join that brought one (core/consents.ts). From then on the computer's or agent's token
 * works only with that key's proof, so a copied token alone is useless; the same key signs the messages its holder
 * sends. Older plugins and connectors never register a key, and nothing here asks them for one.
 */
export class SigningKeys {
  private readonly db: Database;
  private readonly changes: Changes;
  private readonly activity: Activity | undefined;
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly log: (msg: string, fields: Record<string, unknown>) => void;
  /** Proof IDs seen within the window, with when each can be forgotten: a proof works once. */
  private readonly seen = new Map<string, number>();
  private readonly touchedAt = new Map<string, number>();

  constructor(deps: SigningKeysDeps) {
    this.db = deps.db;
    this.changes = deps.changes;
    this.activity = deps.activity;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => crypto.randomUUID());
    this.log = deps.log ?? (() => {});
  }

  /** The key the computer or agent holds now, when it registered one. */
  active(owner: KeyOwner): SigningKey | null {
    const row =
      "computerId" in owner
        ? this.db
            .query("SELECT * FROM signing_keys WHERE computer_id = $id AND retired_at IS NULL")
            .get({ id: owner.computerId })
        : this.db
            .query("SELECT * FROM signing_keys WHERE agent_id = $id AND retired_at IS NULL")
            .get({ id: owner.agentId });
    return row ? toKey(row as Row) : null;
  }

  /** The key an agent signs with: its computer's for a session, its own for an app agent. */
  activeFor(agent: Pick<Agent, "id" | "computerId">): SigningKey | null {
    return this.active(agent.computerId ? { computerId: agent.computerId } : { agentId: agent.id });
  }

  /** Any key by its thumbprint, a retired one too: what it signed before still checks. */
  byThumbprint(print: string): SigningKey | null {
    const row = this.db
      .query("SELECT * FROM signing_keys WHERE thumbprint = $print")
      .get({ print }) as Row | null;
    return row ? toKey(row) : null;
  }

  /** Portico took in a message this agent signed under this address (its own, checked then): noted, once. */
  signedAs(agentId: string, address: string): void {
    this.db
      .query(
        "INSERT INTO agent_addresses (agent_id, address, first_at) VALUES ($agentId, $address, $at) ON CONFLICT DO NOTHING",
      )
      .run({ agentId, address, at: this.now().toISOString() });
  }

  /** Whether the agent ever signed a message as this address, as Portico noted when it took one in. */
  hasSignedAs(agentId: string, address: string): boolean {
    return (
      this.db
        .query("SELECT 1 FROM agent_addresses WHERE agent_id = $agentId AND address = $address")
        .get({ agentId, address }) !== null
    );
  }

  /** Every key the computer or agent has had, newest first. */
  history(owner: KeyOwner): SigningKey[] {
    const rows =
      "computerId" in owner
        ? this.db
            .query(
              "SELECT * FROM signing_keys WHERE computer_id = $id ORDER BY created_at DESC, rowid DESC",
            )
            .all({ id: owner.computerId })
        : this.db
            .query(
              "SELECT * FROM signing_keys WHERE agent_id = $id ORDER BY created_at DESC, rowid DESC",
            )
            .all({ id: owner.agentId });
    return (rows as Row[]).map(toKey);
  }

  /**
   * Registers the key a join brought, for the person who allowed it. A key the computer or agent held before is
   * retired, never deleted. A key that was ever registered, by anyone, is refused: a new join makes a new key.
   */
  register(
    owner: KeyOwner,
    input: { publicKey: string; storage: KeyStorage; allowedBy: string; name: string },
  ): SigningKey {
    const print = thumbprint(input.publicKey);
    if (this.byThumbprint(print))
      throw new PorticoError(
        "conflict",
        "That signing key was registered before. Make a new key and join again.",
      );
    const at = this.now().toISOString();
    const id = this.newId();
    const replaced = this.db.transaction(() => {
      const before = this.active(owner);
      if (before)
        this.db
          .query(
            "UPDATE signing_keys SET retired_at = $at, retired_reason = 'replaced' WHERE id = $id",
          )
          .run({ id: before.id, at });
      this.db
        .query(
          `INSERT INTO signing_keys (id, computer_id, agent_id, public_key, thumbprint, storage, allowed_by, created_at)
           VALUES ($id, $computerId, $agentId, $publicKey, $thumbprint, $storage, $allowedBy, $at)`,
        )
        .run({
          id,
          computerId: "computerId" in owner ? owner.computerId : null,
          agentId: "agentId" in owner ? owner.agentId : null,
          publicKey: input.publicKey,
          thumbprint: print,
          storage: input.storage,
          allowedBy: input.allowedBy,
          at,
        });
      return before !== null;
    })();
    this.log(replaced ? "signing_key_replaced" : "signing_key_registered", {
      key_id: id,
      storage: input.storage,
      owner: "computerId" in owner ? "computer" : "agent",
    });
    this.activity?.record(replaced ? "key_replaced" : "key_registered", {
      agentId: "agentId" in owner ? owner.agentId : null,
      personId: input.allowedBy,
      detail: { name: input.name, storage: input.storage, computer: "computerId" in owner },
    });
    this.changes.about({ people: [input.allowedBy] }, "computers", "agents");
    return this.byThumbprint(print)!;
  }

  /**
   * The person takes the key off: the computer or agent goes back to its token alone, and what it sends is no longer
   * signed. For a computer downgraded to a plugin that can't make proofs. Returns whether there was a key.
   */
  remove(owner: KeyOwner, by: { personId: string; name: string }): boolean {
    const before = this.active(owner);
    if (!before) return false;
    this.db
      .query("UPDATE signing_keys SET retired_at = $at, retired_reason = 'removed' WHERE id = $id")
      .run({ id: before.id, at: this.now().toISOString() });
    this.log("signing_key_removed", {
      key_id: before.id,
      owner: "computerId" in owner ? "computer" : "agent",
    });
    this.activity?.record("key_removed", {
      agentId: "agentId" in owner ? owner.agentId : null,
      personId: by.personId,
      detail: { name: by.name, computer: "computerId" in owner },
    });
    this.changes.about({ people: [by.personId] }, "computers", "agents");
    return true;
  }

  /**
   * Checks that a request holds the key. With no key registered, nothing is asked: a bearer token works as it always
   * did. With one, the request must carry a proof signed by that key, for this method, address and token, made within
   * the last few minutes and not seen before. Throws `unauthorized` with what is wrong; the words name no key or token.
   * Returns the key the request proved, or null when there is none to prove.
   */
  require(owner: KeyOwner, input: ProofInput): SigningKey | null {
    const key = this.active(owner);
    if (!key) return null;
    this.prove(key.thumbprint, input);
    const at = this.now().getTime();
    if (at - (this.touchedAt.get(key.id) ?? 0) >= TOUCH_INTERVAL_MS) {
      this.touchedAt.set(key.id, at);
      this.db
        .query("UPDATE signing_keys SET last_used_at = $at WHERE id = $id")
        .run({ id: key.id, at: new Date(at).toISOString() });
    }
    return key;
  }

  /** The proof check itself, against the thumbprint a token or a join is bound to. Throws `unauthorized`. */
  prove(expected: string, input: ProofInput): void {
    if (!input.proof) throw new PorticoError("key_required", PROOF_WORDS.missing);
    const now = this.now().getTime();
    const checked = checkProof(input.proof, {
      method: input.method,
      urls: input.urls,
      token: input.token,
      now,
    });
    if (!checked.ok) throw new PorticoError("key_required", PROOF_WORDS[checked.problem]);
    if (checked.thumbprint !== expected)
      throw new PorticoError("key_required", PROOF_WORDS.wrong_key);
    this.once(`${checked.thumbprint}:${checked.jti}`, now);
  }

  /** A proof of a key nothing is bound to yet (a join's, a token request's): who signed it, once. Throws `unauthorized`. */
  proofOf(input: Omit<ProofInput, "token"> & { token?: string }): {
    publicKey: string;
    thumbprint: string;
  } {
    if (!input.proof)
      throw new PorticoError(
        "unauthorized",
        "This request needs a DPoP proof made with the key it names.",
      );
    const now = this.now().getTime();
    const checked = checkProof(input.proof, {
      method: input.method,
      urls: input.urls,
      token: input.token,
      now,
    });
    if (!checked.ok) throw new PorticoError("key_required", PROOF_WORDS[checked.problem]);
    this.once(`${checked.thumbprint}:${checked.jti}`, now);
    return { publicKey: checked.x, thumbprint: checked.thumbprint };
  }

  private once(id: string, now: number): void {
    if (this.seen.size > 10_000)
      for (const [seenId, until] of this.seen) if (until < now) this.seen.delete(seenId);
    if ((this.seen.get(id) ?? 0) >= now)
      throw new PorticoError("key_required", PROOF_WORDS.replayed);
    // Kept for twice the window: a proof this old is refused for its time anyway.
    this.seen.set(id, now + 2 * PROOF_WINDOW_SECONDS * 1000);
  }
}
