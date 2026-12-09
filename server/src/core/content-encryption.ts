import type { Database } from "bun:sqlite";
import type { Content } from "./content";
import { ContentKeyError, type ContentKeys, type ContentPlace } from "./content-keys";
import { decryptStream, ENCRYPTED_SUFFIX, encryptStream } from "./file-cipher";
import { type FileStore, workspaceFileKey } from "./file-store";
import { Secrets } from "./secrets";
import { scrubIfNeeded, scrubNeeded } from "./stored-secrets";

type Log = (msg: string, fields: Record<string, unknown>) => void;

/**
 * A table with columns stored encrypted. The passes below go over every table listed in SEALED_TABLES, so a table
 * added later (by its own migration) is covered by adding one entry: nothing here names a table or a column itself.
 *
 * - In a Portico's content database (`db: "content"`), the key is that Portico's, and the row's `mark` column is an
 *   integer: 1 when the row's `columns` are stored encrypted, 0 while they are plain text.
 * - In the directory (`db: "directory"`), a row belongs to no conversation, so the `mark` column holds the ID of the
 *   Portico whose key the row is under, or null while it is plain text, and `portico` is the SQL that gives that
 *   Portico for a plain row (null: none can be had, and the row stays plain).
 *
 * Each value is sealed for its own place, `{ portico, table, column, row: <the row's id> }`, with sealValue and
 * openValue (content-keys.ts). A null stays null.
 */
export interface SealedTable {
  db: "content" | "directory";
  table: string;
  /** The column that names the row: text, unique, never changed. */
  id: string;
  columns: readonly string[];
  /** The column that says whether the row is stored encrypted. */
  mark: string;
  /** Directory tables only: SQL over the row (alias `t`) giving the Portico whose key the row goes under. */
  portico?: string;
}

const PERSONAL =
  "SELECT w.id FROM workspaces w WHERE w.kind = 'personal' AND w.archived_at IS NULL AND w.owner_id =";

/** Every table with columns stored encrypted. Add an entry here for a new one; the passes need nothing else. */
export const SEALED_TABLES: SealedTable[] = [
  {
    db: "content",
    table: "messages",
    id: "id",
    columns: ["subject", "text", "summary"],
    mark: "enc",
  },
  // A signed message's signed note, and the salt of a message's fingerprint in the chain: each could be used to test
  // a guess at a message's words, so each is stored the way the words are.
  {
    db: "content",
    table: "message_signatures",
    id: "message_id",
    columns: ["envelope"],
    mark: "enc",
  },
  { db: "content", table: "message_chain", id: "message_id", columns: ["salt"], mark: "enc" },
  // What an agent asks its own person, and the answer: under the key of that person's personal Portico.
  {
    db: "directory",
    table: "questions",
    id: "id",
    columns: ["question", "detail", "options", "answer_text"],
    mark: "enc_workspace_id",
    portico: `(${PERSONAL} t.person_id)`,
  },
  // Portico's notices to an agent, which can repeat a question and its answer: the same key, by the agent's person.
  {
    db: "directory",
    table: "agent_notices",
    id: "id",
    columns: ["text"],
    mark: "enc_workspace_id",
    portico: `(${PERSONAL} (SELECT a.owner_id FROM agents a WHERE a.id = t.agent_id))`,
  },
];

/** What one pass did, or with `dryRun` would do. Numbers only: never an ID, a name or a word of content. */
export interface PassResult {
  /** `encrypt`: toward everything stored encrypted. `decrypt`: back to plain text. */
  direction: "encrypt" | "decrypt";
  dryRun: boolean;
  /** Rows changed (or that would be), by table. */
  rows: Record<string, number>;
  /** Files whose stored bytes changed form (or would). */
  files: number;
  /** Rows and files left as they are because they can't be read: a key that is gone, or bytes that are. */
  unreadable: number;
  /**
   * What could not be changed for a reason other than its own bytes: rows whose Portico's key can't be had (the
   * secrets key is not the one that wrapped it), and steps that stopped with an error. Above zero, the pass did not
   * finish its work, whatever the other numbers say.
   */
  failed: number;
  /**
   * Counted again once the pass is done: rows and files still in the old form, whatever left them there (unreadable,
   * failed, skipped, changed under the pass, or written meanwhile by a server with the other setting). Uploads no
   * message carries are counted apart, in `uploadsLeft`. Zero in a dry run, where `rows` and `files` say the same.
   */
  left: number;
  /**
   * Cleaning up still owed after the pass: files whose bytes in the old form are still in storage, and databases
   * whose pages or log may still hold the old form because the rewrite did not go through. Also unfinished files of
   * writes into the data folder (`.part`) too new to tell from a write still under way: a write that was stopped
   * leaves one, in plain text when files are stored plain, and it is removed once nothing has written to it for a
   * quarter of an hour.
   */
  pending: number;
  /** Rows left plain because no Portico's key is theirs (a notice or question whose person is gone: pruned soon). */
  skipped: number;
  /** Uploads no message carries yet, in the other form: left alone, since each is gone within a day. */
  uploadsLeft: number;
  /** Content databases looked at. */
  porticos: number;
  /** Another pass over the same data folder is under way (the server's own, or another `portico encrypt`): this one did nothing. */
  busy: boolean;
}

export interface PassDeps {
  /** The directory. */
  db: Database;
  content: Content;
  keys: ContentKeys;
  store: FileStore;
  /** Which way text goes: the keys' own setting unless said. */
  encryptText?: boolean;
  /** Which way files' bytes go (PORTICO_FILE_ENCRYPTION). */
  encryptFiles: boolean;
  dryRun?: boolean;
  tables?: readonly SealedTable[];
  /** Rows per transaction. Between two, everything else Portico does gets its turn. */
  batch?: number;
  /** How long since its last byte a write's unfinished file counts as abandoned. Tests set it. */
  partStaleMs?: number;
  /** Tests only: run without taking the data folder's pass lock, to show that two passes at once still lose nothing. */
  unlocked?: boolean;
  log?: Log;
}

const SCRUB = "scrub_pending";
/** A write into the data folder that hasn't added a byte for this long was stopped: what it left is removed. */
const PART_STALE_MS = 15 * 60_000;
/**
 * A note in a content database: bytes of this file may be stored in a form its row doesn't name, and are to be removed.
 * Written before a second form is written, so a stop at any point after leaves the note, and whoever reads it removes
 * whichever form the row doesn't name by then.
 */
export const OLD_BYTES = "file_old:";

// ---- one pass at a time over a data folder ----

const LOCK = "content_encryption_pass";
/** A lock nobody has renewed for this long is nobody's: its holder stopped without letting go. */
const LOCK_STALE_MS = 10 * 60_000;
const LOCK_RENEW_MS = 20_000;
/** The passes under way in this process, by the ID each wrote into its lock. */
const running = new Set<string>();

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // No such process. (No permission to signal it means it is there.)
    return (err as { code?: string }).code === "EPERM";
  }
}

/**
 * Takes the data folder's pass lock, a row among the directory's settings, or returns null while another pass holds
 * it. Two passes at once (the server's at start, and `portico encrypt` beside it) would both rewrite the same files.
 * The lock names its holder's process: one whose process is gone (a server that was stopped mid-pass) is taken over at
 * once, so a restart never waits. Returns what lets go of the lock.
 */
function takeLock(db: Database): (() => void) | null {
  const id = crypto.randomUUID();
  const mine = () => JSON.stringify({ id, pid: process.pid, at: Date.now() });
  const taken = db
    .transaction(() => {
      const row = db.query("SELECT value FROM settings WHERE key = $key").get({ key: LOCK }) as {
        value: string;
      } | null;
      if (row) {
        let held: { id?: string; pid?: number; at?: number } = {};
        try {
          held = JSON.parse(row.value) as typeof held;
        } catch {
          // Not a lock anyone wrote: taken over.
        }
        const fresh = typeof held.at === "number" && Date.now() - held.at < LOCK_STALE_MS;
        const there =
          typeof held.pid === "number" &&
          (held.pid === process.pid ? running.has(held.id ?? "") : alive(held.pid));
        if (fresh && there) return false;
      }
      db.query(
        "INSERT INTO settings (key, value) VALUES ($key, $value) ON CONFLICT (key) DO UPDATE SET value = $value",
      ).run({ key: LOCK, value: mine() });
      return true;
    })
    .immediate();
  if (!taken) return null;
  running.add(id);
  const holds = "key = $key AND json_extract(value, '$.id') = $id";
  const renew = setInterval(() => {
    try {
      db.query(`UPDATE settings SET value = $value WHERE ${holds}`).run({
        key: LOCK,
        id,
        value: mine(),
      });
    } catch {
      // The database is closing: the pass is ending too.
    }
  }, LOCK_RENEW_MS);
  renew.unref?.();
  return () => {
    clearInterval(renew);
    running.delete(id);
    try {
      db.query(`DELETE FROM settings WHERE ${holds}`).run({ key: LOCK, id });
    } catch {
      // The database was closed under the pass: the lock names a pass this process no longer runs, so the next takes it.
    }
  };
}
const ident = (name: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`not a column or table name: ${name}`);
  return name;
};

/**
 * Brings everything stored into the form the settings ask for: encrypted under each Portico's key, or, with
 * encryption switched off, back to plain text. Runs in the background as the server starts, and from `portico encrypt`.
 *
 * It can stop at any point and start again: a row is changed in one step, only while it is still in the old form, and
 * a row already in the new form is passed over, so a second run does only what the first left. Until a row is
 * reached it reads as before, since every read goes by the row's own mark. A file is written in its new form under
 * its new name first; then the row is marked, with a note in the same step that its old bytes are still there; then
 * the old bytes are removed and the note with them. Stopped between the last two, the note is what the next run
 * finishes first.
 *
 * One pass at a time runs over a data folder (`takeLock`): a second one started meanwhile does nothing and says so.
 *
 * Replacing a value leaves its old bytes in the database file, so each database that had rows changed is rewritten
 * (VACUUM) at the end; a note in the database outlives a stop before that, and the next run does it.
 *
 * Never throws: one Portico that fails is logged and the rest go on.
 */
export async function runContentEncryptionPass(deps: PassDeps): Promise<PassResult> {
  const { db, content, keys } = deps;
  const log = deps.log ?? (() => {});
  const dryRun = deps.dryRun ?? false;
  const encrypt = deps.encryptText ?? keys.on;
  const batch = deps.batch ?? 200;
  const tables = deps.tables ?? SEALED_TABLES;
  const result: PassResult = {
    direction: encrypt ? "encrypt" : "decrypt",
    dryRun,
    rows: {},
    files: 0,
    unreadable: 0,
    failed: 0,
    left: 0,
    pending: 0,
    skipped: 0,
    uploadsLeft: 0,
    porticos: 0,
    busy: false,
  };
  const count = (table: string, n: number) => (result.rows[table] = (result.rows[table] ?? 0) + n);
  const pause = () => new Promise<void>((done) => setTimeout(done, 0));

  /** One step stopped with an error: counted, so no caller takes the pass for finished, and logged without the error's words. */
  const failedStep = (fields: Record<string, unknown>, err: unknown) => {
    result.failed++;
    log("content_encryption_failed", {
      ...fields,
      error: err instanceof Error ? err.name : typeof err,
      ...(err instanceof ContentKeyError ? { reason: err.reason } : {}),
    });
  };
  /** Porticos whose key couldn't be had, so each is one log line and not one per row. */
  const keyless = new Set<string>();

  /** How far the run has got in the table at hand, by rowid: rows it left alone aren't read again. */
  let cursor = 0;

  /** How many rows of the table are in the old form now. */
  const countOld = (target: Database, t: SealedTable, inContent: boolean): number => {
    const mark = ident(t.mark);
    // A dry run may look at a folder this version hasn't upgraded yet: a table without the mark holds only plain rows.
    const there = new Set(
      (
        target.query("SELECT name FROM pragma_table_info($table)").all({ table: t.table }) as {
          name: string;
        }[]
      ).map((c) => c.name),
    );
    if (there.size === 0) return 0;
    const old = inContent
      ? `t.${mark} = ${encrypt ? 0 : 1}`
      : `t.${mark} IS ${encrypt ? "" : "NOT "}NULL`;
    const where = there.has(t.mark) ? old : encrypt ? "1" : "0";
    return (
      target.query(`SELECT COUNT(*) AS n FROM ${ident(t.table)} t WHERE ${where}`).get() as {
        n: number;
      }
    ).n;
  };

  /** One table of one database. `fixed` is the Portico of every row (a content database); null reads it per row. */
  const convert = (
    target: Database,
    t: SealedTable,
    fixed: string | null,
  ): { changed: number; more: boolean } => {
    const table = ident(t.table);
    const id = ident(t.id);
    const mark = ident(t.mark);
    const columns = t.columns.map(ident);
    // Rows still in the old form. For the directory, the Portico whose key a plain row goes under comes with it.
    const old =
      fixed !== null
        ? `t.${mark} = ${encrypt ? 0 : 1}`
        : `t.${mark} IS ${encrypt ? "" : "NOT "}NULL`;
    const portico = fixed !== null ? "NULL" : encrypt ? (t.portico ?? "NULL") : `t.${mark}`;
    if (dryRun) {
      count(t.table, countOld(target, t, fixed !== null));
      return { changed: 0, more: false };
    }
    let changed = 0;
    let seen = 0;
    target.transaction(() => {
      // Past the rows this run already left alone (unreadable, or with no key of theirs): by rowid, upward.
      const rows = target
        .query(
          `SELECT t.rowid AS _row, t.${id} AS _id, ${portico} AS _portico, ${columns.map((c) => `t.${c}`).join(", ")} FROM ${table} t WHERE ${old} AND t.rowid > $after ORDER BY t.rowid LIMIT $batch`,
        )
        .all({ after: cursor, batch }) as Record<string, string | number | null>[];
      seen = rows.length;
      for (const row of rows) {
        cursor = row._row as number;
        const rowPortico = fixed ?? (row._portico as string | null);
        if (rowPortico === null) {
          result.skipped++;
          continue;
        }
        const next: Record<string, string | null> = {};
        let readable = true;
        try {
          for (const column of columns) {
            const value = row[column] as string | null;
            if (value === null) {
              next[column] = null;
              continue;
            }
            const place: ContentPlace = {
              portico: rowPortico,
              table: t.table,
              column,
              row: String(row._id),
            };
            if (encrypt) next[column] = keys.seal(place, value);
            else {
              const opened = keys.tryOpen(place, value);
              if (!opened.ok) {
                readable = false;
                break;
              }
              next[column] = opened.value;
            }
          }
        } catch (err) {
          // The Portico's key can't be had (it was wrapped under another secrets key): the row stays plain, and counts.
          if (!(err instanceof ContentKeyError)) throw err;
          result.failed++;
          if (!keyless.has(rowPortico)) {
            keyless.add(rowPortico);
            log("content_key_unusable", { workspace_id: rowPortico, reason: err.reason });
          }
          continue;
        }
        if (!readable) {
          result.unreadable++;
          continue;
        }
        // Before the row changes, so a stop right after still ends in a rewritten file.
        if (changed === 0)
          fixed !== null
            ? target
                .query(
                  "INSERT INTO meta (key, value) VALUES ($key, '1') ON CONFLICT (key) DO NOTHING",
                )
                .run({ key: SCRUB })
            : scrubNeeded(target);
        const sets = [...columns.map((c) => `${c} = $${c}`), `${mark} = $mark`].join(", ");
        // Only while the row is still what was read: a value written meanwhile (an answer) is never overwritten.
        const same = columns.map((c) => `${c} IS $was_${c}`).join(" AND ");
        const was = Object.fromEntries(columns.map((c) => [`was_${c}`, row[c] as string | null]));
        const newMark = fixed !== null ? (encrypt ? 1 : 0) : encrypt ? rowPortico : null;
        changed += target
          .query(`UPDATE ${table} SET ${sets} WHERE ${id} = $id AND ${same}`)
          .run({ ...next, ...was, mark: newMark, id: row._id as string }).changes;
      }
    })();
    count(t.table, changed);
    return { changed, more: seen === batch };
  };
  const convertAll = async (
    target: () => Database | null,
    t: SealedTable,
    fixed: string | null,
  ) => {
    cursor = 0;
    for (;;) {
      const at = target();
      if (!at) return;
      const { more } = convert(at, t, fixed);
      if (!more) return;
      await pause();
    }
  };

  // A dry run changes nothing, so it needs no turn.
  let release: (() => void) | null;
  try {
    release = dryRun || deps.unlocked ? () => {} : takeLock(db);
  } catch (err) {
    // The directory can't be written (it was closed, or is locked by something else): nothing was done.
    failedStep({ step: "lock" }, err);
    return result;
  }
  if (!release) {
    result.busy = true;
    log("content_encryption_busy", {});
    return result;
  }
  try {
    // The directory's own rows first: questions, answers and notices.
    for (const t of tables) {
      if (t.db !== "directory") continue;
      try {
        await convertAll(() => db, t, null);
      } catch (err) {
        failedStep({ table: t.table }, err);
      }
    }
    // The rewrite ends by emptying the write-ahead log. When something else holds the log, the note goes back.
    if (!dryRun && scrubIfNeeded(db, log) && !logEmptied(db)) scrubNeeded(db);

    // Then each Portico: its rows, then its files.
    await content.eachAsync(async ({ db: contentDb, workspaceId }) => {
      result.porticos++;
      // Caught here, not left to eachAsync, which goes on to the next Portico without saying one stopped.
      try {
        for (const t of tables)
          if (t.db === "content") await convertAll(() => contentDb, t, workspaceId);
        await convertFiles(deps, result, contentDb, workspaceId);
      } catch (err) {
        failedStep({ workspace_id: workspaceId }, err);
      }
      if (!dryRun) scrubContent(contentDb, workspaceId, log);
    });

    // In a folder not upgraded yet (a dry run), uploads carry no mark: every one is plain.
    const marked =
      (
        db
          .query(
            "SELECT COUNT(*) AS n FROM pragma_table_info('uploads') WHERE name = 'enc_workspace_id'",
          )
          .get() as { n: number }
      ).n > 0;
    const other = !marked
      ? deps.encryptFiles
        ? "1"
        : "0"
      : deps.encryptFiles
        ? "enc_workspace_id IS NULL"
        : "enc_workspace_id IS NOT NULL";
    result.uploadsLeft = (
      db.query(`SELECT COUNT(*) AS n FROM uploads WHERE status = 'ready' AND ${other}`).get() as {
        n: number;
      }
    ).n;

    // Last, what is there now, counted again from what is stored: no path above can leave something in the old form
    // without it showing here.
    if (!dryRun) {
      for (const t of tables) if (t.db === "directory") result.left += countOld(db, t, false);
      if (db.query("SELECT 1 FROM settings WHERE key = 'scrub_pending'").get() !== null)
        result.pending++;
      const folders = ["uploads"];
      content.each(({ db: contentDb, workspaceId }) => {
        folders.push(`${workspaceFileKey(workspaceId, "")}`.replace(/\/$/, ""));
        try {
          for (const t of tables)
            if (t.db === "content") result.left += countOld(contentDb, t, true);
          result.left += (
            contentDb
              .query("SELECT COUNT(*) AS n FROM files WHERE source IS NULL AND enc = $old")
              .get({ old: deps.encryptFiles ? 0 : 1 }) as { n: number }
          ).n;
          result.pending += (
            contentDb
              .query("SELECT COUNT(*) AS n FROM meta WHERE key = $scrub OR key LIKE $old")
              .get({ scrub: SCRUB, old: `${OLD_BYTES}%` }) as { n: number }
          ).n;
        } catch (err) {
          failedStep({ workspace_id: workspaceId, step: "count" }, err);
        }
      });
      // What a write that was stopped left beside a file's place, whatever the file's row says now: a decryption
      // stopped halfway leaves plain bytes there under a row still marked encrypted.
      for (const folder of folders) {
        try {
          const parts = await deps.store.sweepParts?.(folder, deps.partStaleMs ?? PART_STALE_MS);
          if (!parts) break;
          result.pending += parts.left;
          if (parts.removed + parts.left > 0)
            log("file_parts_swept", { removed: parts.removed, left: parts.left });
        } catch (err) {
          failedStep({ step: "parts" }, err);
        }
      }
    }
  } catch (err) {
    failedStep({}, err);
  } finally {
    release();
  }
  const total = Object.values(result.rows).reduce((sum, n) => sum + n, 0) + result.files;
  if (dryRun || total + result.unreadable + result.failed + result.left + result.pending > 0) {
    log("content_encryption_pass", {
      direction: result.direction,
      dry_run: dryRun,
      ...Object.fromEntries(Object.entries(result.rows).map(([table, n]) => [`rows_${table}`, n])),
      files: result.files,
      unreadable: result.unreadable,
      failed: result.failed,
      left: result.left,
      pending: result.pending,
      skipped: result.skipped,
      porticos: result.porticos,
    });
  }
  return result;
}

/**
 * One Portico's own copies of files, into the form files are stored in now. A copy still on its way in (`source`) is
 * left: the copy itself writes it in the right form when it lands.
 */
async function convertFiles(
  deps: PassDeps,
  result: PassResult,
  contentDb: Database,
  workspaceId: string,
): Promise<void> {
  const { keys, store } = deps;
  const log = deps.log ?? (() => {});
  const encrypt = deps.encryptFiles;
  if (deps.dryRun) {
    // In a folder not upgraded yet, files carry no mark: every one is plain.
    const marked =
      (
        contentDb
          .query("SELECT COUNT(*) AS n FROM pragma_table_info('files') WHERE name = 'enc'")
          .get() as { n: number }
      ).n > 0;
    const where = marked ? `enc = ${encrypt ? 0 : 1}` : encrypt ? "1" : "0";
    result.files += (
      contentDb
        .query(`SELECT COUNT(*) AS n FROM files WHERE source IS NULL AND ${where}`)
        .get() as { n: number }
    ).n;
    return;
  }
  const rows = contentDb
    .query("SELECT id FROM files WHERE source IS NULL AND enc = $old")
    .all({ old: encrypt ? 0 : 1 }) as { id: string }[];
  const bare = (id: string) => workspaceFileKey(workspaceId, id);
  const sealed = (id: string) => `${bare(id)}${ENCRYPTED_SUFFIX}`;
  const now = (id: string) =>
    contentDb.query("SELECT enc, source FROM files WHERE id = $id").get({ id }) as {
      enc: number;
      source: string | null;
    } | null;
  /** Removes the bytes in the form the row doesn't name, and the note that there may be some. */
  const finish = async (id: string) => {
    const row = now(id);
    if (!row) {
      // The row went meanwhile, and what removed it may have looked before the second form was written: both go.
      await store.remove(bare(id));
      await store.remove(sealed(id));
    } else if (row.source === null) await store.remove(row.enc ? bare(id) : sealed(id));
    // (A row whose copy is still on its way in has no bytes of its own yet: the copy tidies up when it lands.)
    contentDb.query("DELETE FROM meta WHERE key = $key").run({ key: `${OLD_BYTES}${id}` });
  };
  // First what an earlier run marked and then didn't get to remove.
  const left = contentDb
    .query("SELECT key FROM meta WHERE key LIKE $prefix")
    .all({ prefix: `${OLD_BYTES}%` }) as { key: string }[];
  for (const { key } of left) {
    try {
      await finish(key.slice(OLD_BYTES.length));
    } catch (err) {
      // Still not removed: the bytes in the old form are in storage, and the pass must not pass for finished.
      result.failed++;
      log("file_cleanup_failed", {
        file_id: key.slice(OLD_BYTES.length),
        workspace_id: workspaceId,
        error: err instanceof Error ? err.name : typeof err,
      });
    }
  }
  for (const { id } of rows) {
    const [from, to] = encrypt ? [bare(id), sealed(id)] : [sealed(id), bare(id)];
    const place = { table: "files", column: "bytes", row: id, portico: workspaceId };
    try {
      if ((await store.stat(from)) === null) {
        // Another pass may have just finished this one: then there is nothing left to do, and nothing is missing.
        const row = now(id);
        if (row && row.enc === (encrypt ? 0 : 1)) {
          result.unreadable++;
          log("file_bytes_missing", { file_id: id, workspace_id: workspaceId });
        }
        continue;
      }
      let key: ReturnType<ContentKeys["fileKey"]>;
      try {
        key = keys.fileKey(workspaceId, encrypt);
      } catch (err) {
        if (!(err instanceof ContentKeyError)) throw err;
        // The key is there and can't be opened with this secrets key: nothing is wrong with the file.
        result.failed++;
        log("file_convert_failed", {
          file_id: id,
          workspace_id: workspaceId,
          error: err.name,
          reason: err.reason,
        });
        continue;
      }
      if (!key) {
        result.unreadable++;
        continue;
      }
      // The note first: from the moment the second form is in storage, a stop at any point leaves word of it. Without
      // it, a decryption stopped before the row is marked would leave the plain file beside a row that says
      // "encrypted", which no later pass would look at.
      contentDb
        .query("INSERT INTO meta (key, value) VALUES ($key, '1') ON CONFLICT (key) DO NOTHING")
        .run({ key: `${OLD_BYTES}${id}` });
      await store.writeFrom(
        to,
        encrypt
          ? encryptStream(key, place, store.read(from))
          : decryptStream(key, place, store.read(from)),
      );
      // The database is the caller's, pinned for this Portico's whole step. The row is marked only while it is as it was read.
      const marked =
        contentDb
          .query("UPDATE files SET enc = $next WHERE id = $id AND source IS NULL AND enc = $old")
          .run({ id, next: encrypt ? 1 : 0, old: encrypt ? 0 : 1 }).changes === 1;
      // Whatever the row says now, the form it doesn't name goes: the old bytes when this pass marked it or another
      // did, what was just written when the row stayed as it was, both when the row is gone.
      await finish(id);
      if (marked) result.files++;
    } catch (err) {
      // What was written so far is removed now when it can be; when not, the note stays and the next pass does it.
      await finish(id).catch(() => {});
      result.unreadable++;
      log("file_convert_failed", {
        file_id: id,
        workspace_id: workspaceId,
        error: err instanceof Error ? err.name : typeof err,
      });
    }
  }
}

/** Moves the write-ahead log into the database file and empties it. False when something else was using the log, so it still holds old pages. */
function logEmptied(db: Database): boolean {
  const row = db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy?: number } | null;
  return (row?.busy ?? 0) === 0;
}

/** Rewrites a content database's file when rows in it changed form, so the old form's bytes are in no page. Never throws. */
function scrubContent(contentDb: Database, workspaceId: string, log: Log): void {
  try {
    if (contentDb.query("SELECT 1 FROM meta WHERE key = $key").get({ key: SCRUB }) === null) return;
    contentDb.run("PRAGMA secure_delete = ON");
    // The note goes only once the file is rewritten: a stop during the rewrite leaves the note, and the next pass
    // rewrites again. Then the log is emptied, which also takes the note's own removal out of it.
    contentDb.run("VACUUM");
    contentDb.query("DELETE FROM meta WHERE key = $key").run({ key: SCRUB });
    if (!logEmptied(contentDb)) {
      contentDb
        .query("INSERT INTO meta (key, value) VALUES ($key, '1') ON CONFLICT (key) DO NOTHING")
        .run({ key: SCRUB });
      throw new Error("log_busy");
    }
    log("database_scrubbed", { workspace_id: workspaceId, reason: "content_changed_form" });
  } catch (err) {
    log("database_scrub_failed", {
      workspace_id: workspaceId,
      error: err instanceof Error ? err.name : typeof err,
    });
  }
}

/** What `portico encrypt` prints: the result in plain words. Numbers only. */
export function passWords(result: PassResult): string[] {
  const toward = result.direction === "encrypt" ? "encrypted" : "plain text";
  const verb = result.dryRun ? "would become" : "became";
  const rows = Object.entries(result.rows).filter(([, n]) => n > 0);
  if (result.busy)
    return [
      "Another pass over this data folder is under way (the server runs one as it starts). Nothing was done: run this again once that one has finished.",
    ];
  const lines = [
    result.dryRun
      ? `Dry run: nothing was changed. Stored content is being moved to: ${toward}.`
      : `Stored content is being moved to: ${toward}.`,
    `Porticos looked at: ${result.porticos}.`,
    ...(rows.length === 0
      ? result.failed + result.left > 0
        ? []
        : [`No rows left to change: every row is ${toward} already.`]
      : rows.map(([table, n]) => `${table}: ${n} row${n === 1 ? "" : "s"} ${verb} ${toward}.`)),
    `Files: ${result.files} ${verb} ${toward}.`,
  ];
  if (result.unreadable > 0)
    lines.push(
      `${result.unreadable} rows or files could not be read and were left as they are. The log names each.`,
    );
  if (result.failed > 0) {
    lines.push(
      `${result.failed} rows, files or steps could not be changed and are still as they were. The usual cause is a PORTICO_SECRETS_KEY that is not the one this data folder's keys were wrapped with. The log says which.`,
    );
  }
  const unexplained = result.left - result.skipped;
  if (unexplained > 0)
    lines.push(
      `${unexplained} rows or files are still ${result.direction === "encrypt" ? "in plain text" : "encrypted"} after this run. Run it again; the log says what stopped.`,
    );
  if (result.pending > 0) {
    lines.push(
      `${result.pending} clean-ups are still owed: bytes in the old form are still in storage or in a database file, or a write into the data folder left an unfinished file too new to tell from one still under way (those are removed after 15 minutes). Run this again; the log says what stopped.`,
    );
  }
  if (result.skipped > 0)
    lines.push(
      `${result.skipped} rows belong to nobody who is still on Portico and were left as they are: the daily sweep deletes them.`,
    );
  if (result.uploadsLeft > 0)
    lines.push(
      `${result.uploadsLeft} uploads no message carries yet are in the other form and were left: each is deleted within a day.`,
    );
  return lines;
}

/** Whether the stored text is sealed at all: for tests and checks that look at what is stored. */
export const isSealed = (stored: string) => Secrets.sealed(stored);
