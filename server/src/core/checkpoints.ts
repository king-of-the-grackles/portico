import type { Database } from "bun:sqlite";
import {
  type KeyPair,
  newKeyPair,
  publicKeyOf,
  signJws,
  thumbprint,
  validPair,
  verifyJws,
} from "../../../plugin-claude-code/src/signing";
import { type ChainCheck, checkActivityChain, type Marks, unreadableChain } from "./chain";
import { DAY_MS, LIMITS } from "./limits";
import type { Messages } from "./messages";
import type { Secrets, SecretPlace } from "./secrets";

/** Which of a Portico's two chains: its record (activity) or its messages. The server's own chain is activity only. */
export type ChainLog = "activity" | "messages";

/**
 * A chain's newest fingerprint at a moment, signed by this server. Held against the chain later, it shows whether
 * anything up to that place was changed since. Nothing here can show a chain rebuilt whole, checkpoints and all, by
 * someone who holds the server's keys: tamper-evident, not tamper-proof.
 */
export interface Checkpoint {
  id: string;
  /** The Portico the chain is of, or null for the server's own. */
  workspaceId: string | null;
  log: ChainLog;
  /** The place of the chain's newest link when the checkpoint was made, and how many links the chain had. */
  seq: number;
  entries: number;
  /** That link's fingerprint, and when the link was written. */
  head: string;
  headAt: string;
  at: string;
  keyId: string;
  signature: string;
}

interface Row {
  id: string;
  workspace_id: string | null;
  log: ChainLog;
  seq: number;
  entries: number;
  head: string;
  head_at: string;
  at: string;
  key_id: string;
  signature: string;
}

const toCheckpoint = (row: Row): Checkpoint => ({
  id: row.id,
  workspaceId: row.workspace_id,
  log: row.log,
  seq: row.seq,
  entries: row.entries,
  head: row.head,
  headAt: row.head_at,
  at: row.at,
  keyId: row.key_id,
  signature: row.signature,
});

/** How a stored checkpoint stands against the chain now. */
export type CheckpointState =
  /** The chain still has the link, with the fingerprint the checkpoint recorded. */
  | "matches"
  /** The chain has another fingerprint at that place: something up to there was changed. */
  | "differs"
  /**
   * The link is older than the history kept, so there is nothing left to hold the checkpoint against. Said only when
   * the chain's own note of where it now starts covers the place: a link that is simply gone is `differs`.
   */
  | "pruned"
  /** The checkpoint's own signature isn't this server's: the row was changed, or the server's key was replaced. */
  | "unsigned";

/** What checking one chain found: the chain itself, and each checkpoint held against it. */
export interface LogCheck {
  log: ChainLog;
  chain: ChainCheck;
  checkpoints: { seq: number; at: string; code: string; state: CheckpointState }[];
  ok: boolean;
}

/** What a check of the record finds for one Portico, or for the server's own chain. */
export interface RecordCheck {
  checkedAt: string;
  logs: LogCheck[];
  ok: boolean;
}

/** A fingerprint as an operator compares it: its first 16 characters in fours. */
function checkpointCode(head: string): string {
  return (head.slice(0, 16).match(/.{4}/g) ?? []).join(" ");
}

const KEY_PLACE: SecretPlace = { table: "settings", column: "value", row: "checkpoint_key" };
const TYPE = "portico-checkpoint+jws";
const MARK_TYPE = "portico-mark+jws";
const where = (workspaceId: string | null) =>
  workspaceId === null ? "workspace_id IS NULL" : "workspace_id = $workspaceId";
const bind = (workspaceId: string | null): Record<string, string> =>
  workspaceId === null ? {} : { workspaceId };

export interface CheckpointsDeps {
  db: Database;
  secrets: Secrets;
  /** A Portico's message chain. Absent where only the server's own key is wanted (a command that signs and checks nothing else). */
  messages?: Pick<Messages, "chainHead" | "chainAt" | "checkChain" | "chainAnchor">;
  /** The server's address, named in each checkpoint so one server's is no use as another's. */
  publicUrl: () => string;
  now?: () => Date;
  newId?: () => string;
  log?: (msg: string, fields: Record<string, unknown>) => void;
  /**
   * A line at error level, for whoever runs Portico to alert on: a check that found the record changed. Nobody else
   * is told, and nothing is paused. IDs and counts only.
   */
  alarm?: (msg: string, fields: Record<string, unknown>) => void;
}

/**
 * Checkpoints of the chained record (chain.ts). One is made as a Portico's chain starts, then one a day for every
 * chain that moved, signed with a key this server makes for itself once and keeps encrypted under
 * PORTICO_SECRETS_KEY, like the other secrets it stores: no new setting, and a change of that key keeps this one.
 */
export class Checkpoints {
  private readonly db: Database;
  private readonly secrets: Secrets;
  private readonly messages: NonNullable<CheckpointsDeps["messages"]>;
  private readonly publicUrl: () => string;
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly log: (msg: string, fields: Record<string, unknown>) => void;
  private readonly alarm: (msg: string, fields: Record<string, unknown>) => void;
  /** Chains known to have a checkpoint, so first() costs nothing after a chain's first. In memory only. */
  private readonly started = new Set<string>();

  constructor(deps: CheckpointsDeps) {
    this.db = deps.db;
    this.secrets = deps.secrets;
    this.messages = deps.messages ?? {
      chainHead: () => null,
      chainAt: () => null,
      checkChain: () => null,
      chainAnchor: () => 0,
    };
    this.publicUrl = deps.publicUrl;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => crypto.randomUUID());
    this.log = deps.log ?? (() => {});
    this.alarm = deps.alarm ?? (() => {});
  }

  /**
   * The server's own signing key, made on first use. One that can no longer be read (the secrets key it was stored
   * under is gone) is replaced: checkpoints signed with it then show as `unsigned`, and their fingerprints still compare.
   */
  /** The key as stored, when there is one this server can read. Makes nothing. */
  private storedKey(): KeyPair | null {
    // Read from where it is stored every time, never from a copy kept in memory: a key taken out of the database or
    // replaced there has to show at the next check, not at the next restart.
    const row = this.db.query("SELECT value FROM settings WHERE key = 'checkpoint_key'").get() as {
      value: string;
    } | null;
    if (!row) return null;
    const opened = this.secrets.openSync(KEY_PLACE, row.value);
    if (opened.ok) {
      try {
        const pair = JSON.parse(opened.value) as KeyPair;
        if (validPair(pair)) return pair;
      } catch {
        // Not a key.
      }
    }
    return null;
  }

  /**
   * At each start: a key still stored under the secrets key from before a change of that key is stored again under
   * the current one, as a start does for every other stored secret. Without this, taking PORTICO_SECRETS_KEY_OLD
   * away afterwards would leave the key unreadable and every checkpoint it signed reading as not this server's.
   * Returns whether the key was stored again. Makes no key.
   */
  reseal(): boolean {
    const row = this.db.query("SELECT value FROM settings WHERE key = 'checkpoint_key'").get() as {
      value: string;
    } | null;
    if (!row) return false;
    const opened = this.secrets.openSync(KEY_PLACE, row.value);
    if (!opened.ok || opened.current) return false;
    this.db
      .query("UPDATE settings SET value = $value WHERE key = 'checkpoint_key'")
      .run({ value: this.secrets.sealSync(KEY_PLACE, opened.value) });
    this.log("checkpoint_key_resealed", {});
    return true;
  }

  private key(): KeyPair {
    const stored = this.storedKey();
    if (stored) return stored;
    if (this.db.query("SELECT 1 FROM settings WHERE key = 'checkpoint_key'").get())
      this.log("checkpoint_key_replaced", {});
    const pair = newKeyPair();
    this.db
      .query(
        "INSERT INTO settings (key, value) VALUES ('checkpoint_key', $value) ON CONFLICT (key) DO UPDATE SET value = $value",
      )
      .run({ value: this.secrets.sealSync(KEY_PLACE, JSON.stringify(pair)) });
    return pair;
  }

  /**
   * The marks Portico leaves when it removes a message or lets its files go, signed with the same key: so a mark
   * someone wrote into the database, with no key, is told from Portico's own.
   */
  readonly marks: Marks = {
    sign: (kind, workspaceId, messageId, at) => {
      const pair = this.key();
      return signJws(
        pair,
        { typ: MARK_TYPE, kid: thumbprint(pair.x) },
        { kind, chain: workspaceId, message: messageId, at },
      );
    },
    verify: (kind, workspaceId, messageId, at, signature) => {
      const pair = this.storedKey();
      const key = pair ? publicKeyOf(pair.x) : null;
      const verified = key && signature ? verifyJws(signature, key) : null;
      const p = verified?.payload;
      return (
        !!p &&
        verified!.header.typ === MARK_TYPE &&
        p.kind === kind &&
        p.chain === workspaceId &&
        p.message === messageId &&
        p.at === at
      );
    },
  };

  /** The public half of the server's checkpoint key, for anyone who wants to check a signature elsewhere. */
  publicKey(): string {
    return this.key().x;
  }

  private headOf(
    workspaceId: string | null,
    log: ChainLog,
  ): { seq: number; hash: string; at: string; entries: number } | null {
    if (log === "messages")
      return workspaceId === null ? null : this.messages.chainHead(workspaceId);
    const head = this.db
      .query(
        `SELECT seq, hash, at FROM activity_chain WHERE ${where(workspaceId)} ORDER BY seq DESC LIMIT 1`,
      )
      .get(bind(workspaceId)) as { seq: number; hash: string; at: string } | null;
    if (!head) return null;
    return {
      ...head,
      entries: (
        this.db
          .query(`SELECT COUNT(*) AS n FROM activity_chain WHERE ${where(workspaceId)}`)
          .get(bind(workspaceId)) as { n: number }
      ).n,
    };
  }

  private newest(workspaceId: string | null, log: ChainLog): Checkpoint | null {
    const row = this.db
      .query(
        `SELECT * FROM log_checkpoints WHERE ${where(workspaceId)} AND log = $log ORDER BY seq DESC, at DESC LIMIT 1`,
      )
      .get({ ...bind(workspaceId), log }) as Row | null;
    return row ? toCheckpoint(row) : null;
  }

  private signed(
    c: Pick<Checkpoint, "workspaceId" | "log" | "seq" | "entries" | "head" | "headAt" | "at">,
    pair: KeyPair,
  ): string {
    return signJws(
      pair,
      { typ: TYPE, kid: thumbprint(pair.x) },
      {
        server: this.publicUrl(),
        chain: c.workspaceId ?? "server",
        log: c.log,
        seq: c.seq,
        entries: c.entries,
        head: c.head,
        head_at: c.headAt,
        at: c.at,
      },
    );
  }

  /**
   * A checkpoint of one chain as it stands now. Nothing is made for an empty chain, or one that hasn't moved since its
   * last. Nor for a chain that can't be read (its table is gone, say): no checkpoint is put over damage, the log says
   * which chain was passed over, and the check of the record is what reports it.
   */
  private makeOne(workspaceId: string | null, log: ChainLog): Checkpoint | null {
    try {
      return this.makeOneOrThrow(workspaceId, log);
    } catch (err) {
      this.log("checkpoint_skipped", {
        workspace_id: workspaceId,
        log,
        error: err instanceof Error ? err.name : typeof err,
      });
      return null;
    }
  }

  private makeOneOrThrow(workspaceId: string | null, log: ChainLog): Checkpoint | null {
    const head = this.headOf(workspaceId, log);
    if (!head) return null;
    const last = this.newest(workspaceId, log);
    if (last && last.seq === head.seq && last.head === head.hash) return null;
    const pair = this.key();
    const made = {
      id: this.newId(),
      workspaceId,
      log,
      seq: head.seq,
      entries: head.entries,
      head: head.hash,
      headAt: head.at,
      at: this.now().toISOString(),
      keyId: thumbprint(pair.x),
    };
    const checkpoint: Checkpoint = { ...made, signature: this.signed(made, pair) };
    this.db
      .query(
        "INSERT INTO log_checkpoints (id, workspace_id, log, seq, entries, head, head_at, at, key_id, signature) VALUES ($id, $workspaceId, $log, $seq, $entries, $head, $headAt, $at, $keyId, $signature)",
      )
      .run({ ...checkpoint });
    return checkpoint;
  }

  /**
   * The daily pass, after the history prune: a checkpoint for every chain that moved, and the checkpoints older than
   * the history kept are dropped, all but each chain's newest. Returns how many were made.
   */
  make(): number {
    let made = 0;
    // Each chain on its own: one that can't be read is passed over and logged, and the rest get their checkpoints.
    // And only of a chain that checks clean: nothing here signs a checkpoint over a record that was changed.
    const clean = (workspaceId: string | null): Set<ChainLog> => {
      try {
        const found = this.check(workspaceId, { quiet: true });
        for (const log of found.logs)
          if (!log.ok)
            this.log("checkpoint_skipped", {
              workspace_id: workspaceId,
              log: log.log,
              error: "not_clean",
            });
        return new Set(found.logs.filter((log) => log.ok).map((log) => log.log));
      } catch (err) {
        this.log("checkpoint_skipped", {
          workspace_id: workspaceId,
          log: "all",
          error: err instanceof Error ? err.name : typeof err,
        });
        return new Set();
      }
    };
    if (clean(null).has("activity") && this.makeOne(null, "activity")) made++;
    const workspaces = this.db.query("SELECT id FROM workspaces").all() as { id: string }[];
    for (const { id } of workspaces) {
      const ok = clean(id);
      if (ok.has("activity") && this.makeOne(id, "activity")) made++;
      // A Portico with no messages yet has no message chain to check, and none to checkpoint.
      if (ok.has("messages") && this.makeOne(id, "messages")) made++;
    }
    const cutoff = new Date(this.now().getTime() - LIMITS.historyDays * DAY_MS).toISOString();
    try {
      this.db
        .query(
          `DELETE FROM log_checkpoints WHERE at < $cutoff AND id NOT IN (
             SELECT id FROM log_checkpoints c WHERE c.seq = (SELECT MAX(seq) FROM log_checkpoints n WHERE n.log = c.log AND n.workspace_id IS c.workspace_id))`,
        )
        .run({ cutoff });
    } catch (err) {
      this.log("checkpoint_skipped", {
        workspace_id: null,
        log: "all",
        error: err instanceof Error ? err.name : typeof err,
      });
    }
    if (made > 0) this.log("checkpoints_made", { made });
    return made;
  }

  /**
   * A Portico chain's first checkpoint, made as the chain starts (its first entry or first message) instead of at the
   * next daily pass. Only of a chain that checks clean, as the daily pass does. One try per chain while the server
   * runs, whatever it found: after that the daily pass makes the rest, and raises any alarm. Never throws.
   */
  first(workspaceId: string, log: ChainLog): void {
    const chain = `${workspaceId}:${log}`;
    if (this.started.has(chain)) return;
    this.started.add(chain);
    try {
      if (this.newest(workspaceId, log) !== null) return;
      if (this.check(workspaceId, { quiet: true }).logs.find((found) => found.log === log)?.ok)
        this.makeOne(workspaceId, log);
    } catch (err) {
      this.log("checkpoint_skipped", {
        workspace_id: workspaceId,
        log,
        error: err instanceof Error ? err.name : typeof err,
      });
    }
  }

  /** A chain's checkpoints, newest first. */
  list(workspaceId: string | null, limit = 30): Checkpoint[] {
    return this.listOrThrow(workspaceId, limit);
  }

  private listOrThrow(workspaceId: string | null, limit: number): Checkpoint[] {
    return (
      this.db
        .query(
          `SELECT * FROM log_checkpoints WHERE ${where(workspaceId)} ORDER BY at DESC, seq DESC LIMIT $limit`,
        )
        .all({ ...bind(workspaceId), limit }) as Row[]
    ).map(toCheckpoint);
  }

  private stateOf(
    c: Checkpoint,
    hashAt: (seq: number) => string | null,
    prunedThrough: number,
  ): CheckpointState {
    // Checking never makes a key: with none this server can read, no checkpoint is this server's.
    const pair = this.storedKey();
    const key = pair ? publicKeyOf(pair.x) : null;
    const verified =
      pair && c.keyId === thumbprint(pair.x) && key ? verifyJws(c.signature, key) : null;
    const p = verified?.payload;
    if (
      !p ||
      verified.header.typ !== TYPE ||
      p.chain !== (c.workspaceId ?? "server") ||
      p.log !== c.log ||
      p.seq !== c.seq ||
      p.head !== c.head ||
      p.head_at !== c.headAt ||
      p.entries !== c.entries ||
      p.at !== c.at
    )
      return "unsigned";
    const now = hashAt(c.seq);
    // A link that isn't there was pruned only if the sweep that prunes says it got that far. Otherwise the record was
    // cut short after the checkpoint was taken: the newest entries removed along with their links.
    // And the sweep takes only links older than the history kept: a place whose link was written more recently than
    // that (the checkpoint itself says when, under the server's signature) can't have been pruned, whatever the
    // chain's note of where it starts says now.
    const prunable = Date.parse(c.headAt) < this.now().getTime() - LIMITS.historyDays * DAY_MS;
    if (now === null) return c.seq <= prunedThrough && prunable ? "pruned" : "differs";
    return now === c.head ? "matches" : "differs";
  }

  /**
   * Checks a Portico's chains (or, with null, the server's own) against what is stored now, and every checkpoint
   * against its chain. Reads everything the chains cover, so it is asked for, never run on a page load.
   */
  check(workspaceId: string | null, opts: { quiet?: boolean } = {}): RecordCheck {
    const logs: LogCheck[] = [];
    let all: Checkpoint[] = [];
    let checkpointsGone = false;
    try {
      all = this.listOrThrow(workspaceId, 500);
    } catch {
      // The table checkpoints are kept in can't be read: a finding of its own, below.
      checkpointsGone = true;
    }
    const one = (
      log: ChainLog,
      chain: ChainCheck,
      hashAt: (seq: number) => string | null,
      prunedThrough: number,
    ) => {
      const checkpoints = all
        .filter((c) => c.log === log)
        .map((c) => ({
          seq: c.seq,
          at: c.at,
          code: checkpointCode(c.head),
          state: this.stateOf(c, hashAt, prunedThrough),
        }));
      logs.push({
        log,
        chain,
        checkpoints,
        ok: chain.ok && checkpoints.every((c) => c.state === "matches" || c.state === "pruned"),
      });
    };
    const safely = (run: () => ChainCheck | null): ChainCheck | null => {
      try {
        return run();
      } catch {
        // A chain whose tables can't be read is a finding, never a reason to skip it.
        return unreadableChain();
      }
    };
    const none: ChainCheck = {
      entries: 0,
      head: null,
      removed: 0,
      broken: [],
      changed: [],
      missing: [],
      unlinked: 0,
      anchorAhead: false,
      ok: true,
    };
    const lookup = <T>(run: () => T, otherwise: T): T => {
      try {
        return run();
      } catch {
        return otherwise;
      }
    };
    one(
      "activity",
      safely(() => checkActivityChain(this.db, workspaceId, this.marks))!,
      (seq) =>
        lookup(() => {
          const row = this.db
            .query(`SELECT hash FROM activity_chain WHERE ${where(workspaceId)} AND seq = $seq`)
            .get({ ...bind(workspaceId), seq }) as { hash: string } | null;
          return row?.hash ?? null;
        }, null),
      lookup(
        () =>
          (
            this.db
              .query(`SELECT seq FROM chain_anchors WHERE ${where(workspaceId)}`)
              .get(bind(workspaceId)) as { seq: number } | null
          )?.seq ?? 0,
        0,
      ),
    );
    if (workspaceId !== null) {
      // A Portico's messages. A checkpoint of them is held against the chain whether or not there is still a chain,
      // or a content database at all: with a checkpoint saved and nothing to hold it against, that is the finding.
      const chain = safely(() => this.messages.checkChain(workspaceId));
      // The directory's own line that this Portico's chain of messages was begun. With that line and no chain to
      // read, the content database is gone, before any checkpoint of it or after: Portico removes one only together
      // with the Portico's row here, and that line with it.
      const begun = lookup(
        () =>
          this.db
            .query("SELECT 1 FROM content_chain_starts WHERE workspace_id = $workspaceId")
            .get({ workspaceId }) !== null,
        false,
      );
      if (chain || begun || all.some((c) => c.log === "messages")) {
        one(
          "messages",
          chain ?? (begun ? unreadableChain() : none),
          (seq) => lookup(() => this.messages.chainAt(workspaceId, seq), null),
          lookup(() => this.messages.chainAnchor(workspaceId), 0),
        );
      }
    }
    const ok = logs.every((log) => log.ok) && !checkpointsGone;
    if (checkpointsGone) for (const log of logs) log.ok = false;
    if (!opts.quiet) this.log("record_checked", { workspace_id: workspaceId, ok });
    // The alarm: one line per chain that didn't check, whoever asked. The daily pass is what asks on a running server.
    for (const log of logs.filter((found) => !found.ok)) {
      const { chain } = log;
      this.alarm("record_check_failed", {
        workspace_id: workspaceId,
        log: log.log,
        broken: chain.broken.length + (chain.anchorAhead ? 1 : 0),
        changed: chain.changed.length,
        missing: chain.missing.length + chain.unlinked,
        checkpoints_differ: log.checkpoints.filter(
          (c) => c.state === "differs" || c.state === "unsigned",
        ).length,
        checkpoints_unreadable: checkpointsGone,
      });
    }
    return { checkedAt: this.now().toISOString(), logs, ok };
  }
}
