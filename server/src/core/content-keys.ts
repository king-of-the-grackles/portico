import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { Secrets, type SecretPlace, secretsKeyId } from "./secrets";

/**
 * Wraps each Portico's data key for storage. Portico ships one wrapper, `local`: the key is sealed with
 * PORTICO_SECRETS_KEY. A Portico run with its own KMS key gets another wrapper under another name; the `wrapper`
 * column beside each wrapped key says which one wrapped it.
 *
 * Both calls are synchronous, as every read and write of content is. A wrapper that needs the network (a KMS) does
 * that work before Portico starts: it fetches or unwraps a key of its own once, and wraps data keys with that.
 */
export interface KeyWrapper {
  /** Stored beside each key this wrapper wrapped. */
  readonly name: string;
  wrap(workspaceId: string, key: Uint8Array): string;
  /** The key, and whether it would be wrapped the same way today (false: wrap it again, the wrapping key changed). */
  unwrap(workspaceId: string, wrapped: string): { ok: true; key: Uint8Array; current: boolean } | { ok: false; reason: "unknown_key" | "damaged" | "plain" };
}

const KEY_BYTES = 32;

/** The wrapper Portico ships: each data key sealed with PORTICO_SECRETS_KEY, bound to its Portico's row. */
export class LocalKeyWrapper implements KeyWrapper {
  readonly name = "local";

  constructor(private readonly secrets: Secrets) {}

  private place(workspaceId: string): SecretPlace {
    return { table: "workspace_keys", column: "wrapped", row: workspaceId };
  }

  wrap(workspaceId: string, key: Uint8Array): string {
    return this.secrets.sealSync(this.place(workspaceId), Buffer.from(key).toString("base64"));
  }

  unwrap(workspaceId: string, wrapped: string) {
    const opened = this.secrets.openSync(this.place(workspaceId), wrapped);
    if (!opened.ok) return opened;
    const key = new Uint8Array(Buffer.from(opened.value, "base64"));
    if (key.length !== KEY_BYTES) return { ok: false as const, reason: "damaged" as const };
    return { ok: true as const, key, current: opened.current };
  }
}

/** What a read gives in place of text Portico can no longer open. Portico's own words, never an agent's. */
export const UNREADABLE_TEXT = "(Portico can no longer read this text: the key that encrypted it is gone, or the stored text was changed.)";

/** A Portico's data key can't be had: the stored one doesn't open, or the Portico is gone. Nothing is written in plain instead. */
export class ContentKeyError extends Error {
  constructor(
    readonly workspaceId: string,
    readonly reason: string,
  ) {
    super(`content_key_${reason}`);
    this.name = "ContentKeyError";
  }
}

interface Held {
  secrets: Secrets;
  bytes: Uint8Array;
  id: string;
}

type Log = (msg: string, fields: Record<string, unknown>) => void;

export interface ContentKeysDeps {
  /** The directory: `workspace_keys` holds each Portico's wrapped key. */
  db: Database;
  wrapper: KeyWrapper;
  /** PORTICO_CONTENT_ENCRYPTION: whether what is written now is encrypted. Reads take either form whatever this says. */
  on: boolean;
  now?: () => Date;
  log?: Log;
}

/**
 * One data key per Portico, for that Portico's content: message subjects, text and summaries, the files its messages
 * carry, and, under a person's personal Portico, what that person's agents ask and are told. The key is 32 random
 * bytes, made at the first write, stored wrapped in the directory (`workspace_keys`) and kept open in memory once the
 * row is committed. The row
 * goes with the Portico's own row, and with it the only copy of the key.
 *
 * Text is sealed in the form core/secrets.ts writes, `enc:v1:<key id>:<nonce>:<ciphertext>`, with the value's table,
 * column, row and Portico authenticated, so a value opens only where it was written.
 */
export class ContentKeys {
  private readonly db: Database;
  private readonly wrapper: KeyWrapper;
  readonly on: boolean;
  private readonly now: () => Date;
  private readonly log: Log;
  private readonly held = new Map<string, Held>();
  /** Rows already reported unreadable, so one damaged row is one log line, not one per read. */
  private readonly reported = new Set<string>();

  constructor(deps: ContentKeysDeps) {
    this.db = deps.db;
    this.wrapper = deps.wrapper;
    this.on = deps.on;
    this.now = deps.now ?? (() => new Date());
    this.log = deps.log ?? (() => {});
  }

  /**
   * The Portico's key, open. With `create`, made when the Portico has none yet. Null when there is none and none is
   * made. Throws ContentKeyError when a key is stored and doesn't open: a second key is never made beside it.
   */
  private key(workspaceId: string, create: boolean): Held | null {
    const open = this.held.get(workspaceId);
    if (open) return open;
    let row = this.db.query("SELECT wrapper, wrapped FROM workspace_keys WHERE workspace_id = $id").get({ id: workspaceId }) as { wrapper: string; wrapped: string } | null;
    if (!row) {
      if (!create) return null;
      if (this.db.query("SELECT 1 FROM workspaces WHERE id = $id").get({ id: workspaceId }) === null) throw new ContentKeyError(workspaceId, "no_portico");
      const bytes = new Uint8Array(randomBytes(KEY_BYTES));
      // Another process (portico encrypt beside a running server) may have made one a moment ago: the first row stays.
      this.db
        .query("INSERT INTO workspace_keys (workspace_id, wrapper, wrapped, key_id, created_at) VALUES ($id, $wrapper, $wrapped, $keyId, $at) ON CONFLICT (workspace_id) DO NOTHING")
        .run({ id: workspaceId, wrapper: this.wrapper.name, wrapped: this.wrapper.wrap(workspaceId, bytes), keyId: secretsKeyId(bytes), at: this.now().toISOString() });
      row = this.db.query("SELECT wrapper, wrapped FROM workspace_keys WHERE workspace_id = $id").get({ id: workspaceId }) as { wrapper: string; wrapped: string };
      this.log("content_key_created", { workspace_id: workspaceId, wrapper: this.wrapper.name });
    }
    if (row.wrapper !== this.wrapper.name) throw new ContentKeyError(workspaceId, "other_wrapper");
    const unwrapped = this.wrapper.unwrap(workspaceId, row.wrapped);
    if (!unwrapped.ok) throw new ContentKeyError(workspaceId, unwrapped.reason);
    const held: Held = { secrets: new Secrets(unwrapped.key), bytes: unwrapped.key, id: secretsKeyId(unwrapped.key) };
    // Kept open in memory only once its row is sure to stay. Inside a caller's transaction on the directory the row
    // may be this transaction's own, made a moment ago: if the transaction is rolled back the row goes, and a key
    // still held here would seal later writes under a key stored nowhere. So in a transaction the row is read each time.
    if (!this.db.inTransaction) this.held.set(workspaceId, held);
    return held;
  }

  /** Whether the Portico has a key stored. */
  has(workspaceId: string): boolean {
    return this.held.has(workspaceId) || this.db.query("SELECT 1 FROM workspace_keys WHERE workspace_id = $id").get({ id: workspaceId }) !== null;
  }

  /** Seals one value for its place, under the place's Portico's key (made on first use). Throws ContentKeyError when the key can't be had. */
  seal(place: ContentPlace, value: string): string {
    return this.key(place.portico, true)!.secrets.sealSync(place, value);
  }

  /** Opens one sealed value, or says why not. Never throws. */
  tryOpen(place: ContentPlace, stored: string): { ok: true; value: string } | { ok: false; reason: string } {
    try {
      const held = this.key(place.portico, false);
      if (!held) return { ok: false, reason: "no_key" };
      const opened = held.secrets.openSync(place, stored);
      return opened.ok ? { ok: true, value: opened.value } : { ok: false, reason: opened.reason };
    } catch (err) {
      return { ok: false, reason: err instanceof ContentKeyError ? err.reason : "error" };
    }
  }

  /**
   * Opens one sealed value for a read. Text that can't be opened reads as UNREADABLE_TEXT, and the log says which row,
   * once: one lost row never takes a whole inbox or list with it.
   */
  open(place: ContentPlace, stored: string): string {
    const opened = this.tryOpen(place, stored);
    if (opened.ok) return opened.value;
    const mark = `${place.portico}/${place.table}/${place.row}`;
    if (!this.reported.has(mark)) {
      if (this.reported.size >= 10_000) this.reported.clear();
      this.reported.add(mark);
      this.log("content_unreadable", { workspace_id: place.portico, table: place.table, column: place.column, row: place.row, reason: opened.reason });
    }
    return UNREADABLE_TEXT;
  }

  /** The Portico's key for a file's bytes (file-cipher.ts): made on first use with `create`. Throws like `seal`. */
  fileKey(workspaceId: string, create: boolean): { bytes: Uint8Array; id: string } | null {
    const held = this.key(workspaceId, create);
    return held ? { bytes: held.bytes, id: held.id } : null;
  }

  /** The Portico's row is gone, and its key with it (the row cascades): the open copy in memory goes too. */
  forget(workspaceId: string): void {
    this.held.delete(workspaceId);
  }

  /**
   * Destroys the Portico's key now: the stored row, then the copy in memory. Everything encrypted under it is
   * unreadable from here on. Removing the Portico's own row does the same through the cascade; this is for a caller
   * that wants the key gone before the row.
   */
  destroy(workspaceId: string): boolean {
    const gone = this.db.query("DELETE FROM workspace_keys WHERE workspace_id = $id").run({ id: workspaceId }).changes > 0;
    this.held.delete(workspaceId);
    if (gone) this.log("content_key_destroyed", { workspace_id: workspaceId });
    return gone;
  }

  /**
   * At start: every data key wrapped under the previous secrets key (PORTICO_SECRETS_KEY_OLD) is wrapped again under
   * the current one. Only the small wrapped keys change: no message or file is touched. One that doesn't open is
   * left as it is, in case its key comes back, and the log says so. Never throws.
   */
  rewrap(): { rewrapped: number; unreadable: number } {
    const counts = { rewrapped: 0, unreadable: 0 };
    try {
      const rows = this.db.query("SELECT workspace_id, wrapper, wrapped FROM workspace_keys").all() as { workspace_id: string; wrapper: string; wrapped: string }[];
      for (const row of rows) {
        if (row.wrapper !== this.wrapper.name) continue;
        const unwrapped = this.wrapper.unwrap(row.workspace_id, row.wrapped);
        if (!unwrapped.ok) {
          counts.unreadable++;
          this.log("content_key_unreadable", { workspace_id: row.workspace_id, reason: unwrapped.reason });
          continue;
        }
        if (unwrapped.current) continue;
        this.db
          .query("UPDATE workspace_keys SET wrapped = $next WHERE workspace_id = $id AND wrapped = $was")
          .run({ id: row.workspace_id, was: row.wrapped, next: this.wrapper.wrap(row.workspace_id, unwrapped.key) });
        counts.rewrapped++;
      }
      if (counts.rewrapped + counts.unreadable > 0) this.log("content_keys_checked", counts);
    } catch (err) {
      this.log("content_keys_failed", { error: err instanceof Error ? err.name : typeof err });
    }
    return counts;
  }
}

/** A place in one Portico's content: the Portico is always named. */
export type ContentPlace = SecretPlace & { portico: string };

/**
 * The two calls anything that stores text in a Portico needs. `place` names the Portico (its workspace ID), the table,
 * the column and the row; a value opens only at the place it was sealed for.
 *
 *   sealValue(keys, { portico, table: "messages", column: "text", row: id }, text)   // -> "enc:v1:…"
 *   openValue(keys, { portico, table: "messages", column: "text", row: id }, stored) // -> text
 *
 * A table that stores sealed values carries a mark saying so (see SealedTable in content-encryption.ts), and is listed
 * there so the passes that turn encryption on and off cover it.
 */
export function sealValue(keys: ContentKeys, place: ContentPlace, value: string): string {
  return keys.seal(place, value);
}

export function openValue(keys: ContentKeys, place: ContentPlace, stored: string): string {
  return keys.open(place, stored);
}

/** The person's personal Portico, when the person has one: the key for what belongs to a person and to no conversation. Makes nothing. */
export function personalWorkspaceId(db: Database, personId: string): string | null {
  const row = db.query("SELECT id FROM workspaces WHERE owner_id = $personId AND kind = 'personal' AND archived_at IS NULL").get({ personId }) as { id: string } | null;
  return row?.id ?? null;
}
