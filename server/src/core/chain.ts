import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";

// The chained record. Each activity entry and each message written from this version on gets a fingerprint that
// includes the fingerprint of the one before it in the same chain, so changing or removing an old one stops every
// later fingerprint from matching. A chain is tamper-evident, not tamper-proof: Portico checks its own record, and
// someone who can rewrite the whole database can rebuild a chain. The signed checkpoints (checkpoints.ts) stand against
// that only for someone without the server's keys; nothing on the server stands against someone with them.
//
// Fingerprints are over what was written, as plain text, never over stored bytes: turning content encryption on or
// off, or changing a key, rewrites stored bytes and must not break a chain.

/**
 * Signs and checks the marks Portico leaves when it removes something itself: a link whose message went with a
 * removed agent, and the files of a declined or withdrawn message. Made with the server's own key (checkpoints.ts),
 * which nobody holding only the database has, so a mark written in by hand is no mark.
 */
export interface Marks {
  sign(kind: MarkKind, workspaceId: string, subject: string, at: string): string;
  verify(
    kind: MarkKind,
    workspaceId: string,
    subject: string,
    at: string,
    signature: string | null,
  ): boolean;
}

/**
 * `removed` and `released` are about one message (the subject is its ID). `start` is where a chain begins: from which
 * entry or message on each one has a link. `anchor` is where a chain starts now, after its oldest links were pruned.
 * The last two are what is left to go by when links are gone, so they count only under the server's signature. What
 * is signed names which chain it is of (`activity:` or `messages:` in the subject), so a note of a Portico's record
 * is no use as a note of its messages.
 */
type MarkKind = "removed" | "released" | "start" | "anchor";

/** The chain a mark of the server's own record is filed under, where a Portico's ID would be. */
const SERVER_CHAIN = "server";

/**
 * Signs where the directory's chains begin, for a directory this process just made or upgraded. Called once, by the
 * process whose opening of the database ran the migration: only that process knows the start is the migration's own.
 */
export function signDirectoryStart(db: Database, marks: Marks): void {
  const row = db.query("SELECT seq FROM chain_start WHERE one = 1 AND sig IS NULL").get() as {
    seq: number;
  } | null;
  if (row)
    db.query("UPDATE chain_start SET sig = $sig WHERE one = 1").run({
      sig: marks.sign("start", SERVER_CHAIN, `activity:${row.seq}`, ""),
    });
}

/**
 * The same for one Portico's content database. The directory keeps a line for each Portico whose start was signed:
 * a content database that turns up made or upgraded anew for a Portico that has such a line was put back to before
 * the chain, and its start is left unsigned, which every check then reports. (With the directory put back too, there
 * is no line: that is the whole folder put back, which nothing in the folder shows.)
 */
export function signContentStart(
  db: Database,
  workspaceId: string,
  marks: Marks,
  directory: Database | null = null,
): void {
  if (directory) {
    try {
      if (
        directory
          .query("SELECT 1 FROM content_chain_starts WHERE workspace_id = $workspaceId")
          .get({ workspaceId })
      )
        return;
      directory
        .query("INSERT INTO content_chain_starts (workspace_id, at) VALUES ($workspaceId, $at)")
        .run({ workspaceId, at: new Date().toISOString() });
    } catch {
      // A directory with no such table (a bare one in a test), or one that can't be written: signed as before.
    }
  }
  const row = db.query("SELECT at, place FROM chain_start WHERE one = 1 AND sig IS NULL").get() as {
    at: string;
    place: number;
  } | null;
  if (row)
    db.query("UPDATE chain_start SET sig = $sig WHERE one = 1").run({
      sig: marks.sign("start", workspaceId, `messages:${row.place}`, row.at),
    });
}

/** What the first entry of a chain names as the one before it. */
export const GENESIS = "0".repeat(64);

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

// ---- activity (the directory) ----

/** The columns of `activity` that name someone or something by ID. Removing an agent or a person blanks them. */
const REF_COLUMNS = ["agent_id", "other_id", "person_id", "workspace_id", "subject_id"] as const;

export interface ChainedActivity {
  seq: number;
  id: string;
  at: string;
  kind: string;
  agent_id: string | null;
  other_id: string | null;
  person_id: string | null;
  workspace_id: string | null;
  subject_id: string | null;
  /** The detail as stored: the JSON text. */
  detail: string;
}

/** A fingerprint of one ID an entry named. The entry's own ID is in it, so the same agent reads differently in each entry. */
function refPrint(entryId: string, column: string, value: string | null): string | null {
  return value === null ? null : sha256(`${entryId}\n${column}\n${value}`).slice(0, 32);
}

function refsOf(entry: ChainedActivity): (string | null)[] {
  return REF_COLUMNS.map((column) => refPrint(entry.id, column, entry[column]));
}

function activityHash(
  prev: string,
  entry: Pick<ChainedActivity, "seq" | "id" | "at" | "kind" | "detail">,
  refs: (string | null)[],
): string {
  return sha256(
    JSON.stringify([
      "portico-activity-v1",
      prev,
      entry.seq,
      entry.id,
      entry.at,
      entry.kind,
      entry.detail,
      refs,
    ]),
  );
}

const chainWhere = (workspaceId: string | null) =>
  workspaceId === null ? "workspace_id IS NULL" : "workspace_id = $workspaceId";
const chainBind = (workspaceId: string | null): Record<string, string> =>
  workspaceId === null ? {} : { workspaceId };

/** The newest link of a chain: its place and fingerprint, or where a pruned chain now starts, or the very start. */
function activityHead(db: Database, workspaceId: string | null): { seq: number; hash: string } {
  const last = db
    .query(
      `SELECT seq, hash FROM activity_chain WHERE ${chainWhere(workspaceId)} ORDER BY seq DESC LIMIT 1`,
    )
    .get(chainBind(workspaceId)) as { seq: number; hash: string } | null;
  if (last) return last;
  const anchor = db
    .query(`SELECT seq, hash FROM chain_anchors WHERE ${chainWhere(workspaceId)}`)
    .get(chainBind(workspaceId)) as { seq: number; hash: string } | null;
  return anchor ?? { seq: 0, hash: GENESIS };
}

/** Links an entry that was just written into its chain: a Portico's own, or the server's. Call in the entry's transaction. */
export function chainActivity(db: Database, entry: ChainedActivity): void {
  const refs = refsOf(entry);
  const prev = activityHead(db, entry.workspace_id).hash;
  db.query(
    "INSERT INTO activity_chain (seq, workspace_id, at, prev, hash, refs) VALUES ($seq, $workspaceId, $at, $prev, $hash, $refs)",
  ).run({
    seq: entry.seq,
    workspaceId: entry.workspace_id,
    at: entry.at,
    prev,
    hash: activityHash(prev, entry, refs),
    refs: JSON.stringify(refs),
  });
}

/**
 * Drops the links of entries older than the cutoff, oldest first and with no gap, and notes where each chain now
 * starts. Call beside the activity record's own prune, in one transaction.
 */
export function pruneActivityChain(
  db: Database,
  cutoff: string,
  marks: Marks | null = null,
): number {
  const chains = db
    .query("SELECT DISTINCT workspace_id FROM activity_chain WHERE at < $cutoff")
    .all({ cutoff }) as { workspace_id: string | null }[];
  let removed = 0;
  for (const { workspace_id: workspaceId } of chains) {
    const bind = { ...chainBind(workspaceId), cutoff };
    const last = db
      .query(
        `SELECT seq, hash, at FROM activity_chain WHERE ${chainWhere(workspaceId)} AND at < $cutoff ORDER BY seq DESC LIMIT 1`,
      )
      .get(bind) as { seq: number; hash: string; at: string } | null;
    if (!last) continue;
    db.query(`DELETE FROM chain_anchors WHERE ${chainWhere(workspaceId)}`).run(
      chainBind(workspaceId),
    );
    const sig = marks
      ? marks.sign(
          "anchor",
          workspaceId ?? SERVER_CHAIN,
          `activity:${last.seq}:${last.hash}`,
          last.at,
        )
      : null;
    db.query(
      "INSERT INTO chain_anchors (workspace_id, seq, hash, at, sig) VALUES ($workspaceId, $seq, $hash, $at, $sig)",
    ).run({ workspaceId, seq: last.seq, hash: last.hash, at: last.at, sig });
    removed += db
      .query(`DELETE FROM activity_chain WHERE ${chainWhere(workspaceId)} AND seq <= $seq`)
      .run({ ...chainBind(workspaceId), seq: last.seq }).changes;
  }
  return removed;
}

/** What checking a chain found. Numbers and places only: never a name or a word of content. */
export interface ChainCheck {
  /** Links in the chain now. */
  entries: number;
  /** The newest link: its place and fingerprint. Null for a chain with nothing in it. */
  head: { seq: number; hash: string } | null;
  /** Links whose entry or message Portico itself removed (a removed agent, a declined message): expected. */
  removed: number;
  /** Places where a link doesn't follow from the one before. */
  broken: number[];
  /** Places where the entry or message no longer matches its fingerprint. */
  changed: number[];
  /** Places where the entry or message is gone though Portico never removed it. */
  missing: number[];
  /** Entries or messages written since the chain began that have no link in it: a link was taken out. */
  unlinked: number;
  /** The chain's own note of where it starts is ahead of links it still has: the note was changed. */
  anchorAhead: boolean;
  /** True when nothing is broken, changed or missing. */
  ok: boolean;
}

const MAX_REPORTED = 20;

function finish(check: Omit<ChainCheck, "ok">): ChainCheck {
  const cut = (places: number[]) => places.slice(0, MAX_REPORTED);
  const findings =
    check.broken.length +
    check.changed.length +
    check.missing.length +
    check.unlinked +
    (check.anchorAhead ? 1 : 0);
  return {
    ...check,
    broken: cut(check.broken),
    changed: cut(check.changed),
    missing: cut(check.missing),
    ok: findings === 0,
  };
}

/** What a chain that can't be read at all answers: its tables are gone or damaged, which is itself the finding. */
export function unreadableChain(): ChainCheck {
  return {
    entries: 0,
    head: null,
    removed: 0,
    broken: [0],
    changed: [],
    missing: [],
    unlinked: 0,
    anchorAhead: false,
    ok: false,
  };
}

/**
 * Checks one activity chain against the entries as they are now. An ID blanked in an entry (its agent or person was
 * removed) is expected and passes; any other difference is a change. An entry gone from inside the chain is missing:
 * the record is only ever pruned from its old end, together with its links.
 */
export function checkActivityChain(
  db: Database,
  workspaceId: string | null,
  marks: Marks | null = null,
): ChainCheck {
  const links = db
    .query(
      `SELECT seq, prev, hash, refs FROM activity_chain WHERE ${chainWhere(workspaceId)} ORDER BY seq`,
    )
    .all(chainBind(workspaceId)) as { seq: number; prev: string; hash: string; refs: string }[];
  const anchor = db
    .query(`SELECT seq, hash, at, sig FROM chain_anchors WHERE ${chainWhere(workspaceId)}`)
    .get(chainBind(workspaceId)) as {
    seq: number;
    hash: string;
    at: string;
    sig: string | null;
  } | null;
  const check = {
    entries: links.length,
    head: null as ChainCheck["head"],
    removed: 0,
    broken: [] as number[],
    changed: [] as number[],
    missing: [] as number[],
    unlinked: 0,
    anchorAhead: false,
  };
  // From which entry on every entry has a link: the directory's own start, written when the chain began, and after
  // it whatever the prune took since. Both are the server's word only under its signature: with every link gone
  // they are all there is to say which entries should have had one.
  const began = db.query("SELECT seq, sig FROM chain_start WHERE one = 1").get() as {
    seq: number;
    sig: string | null;
  } | null;
  const startOk =
    began !== null &&
    (!marks || marks.verify("start", SERVER_CHAIN, `activity:${began.seq}`, "", began.sig));
  const anchorOk =
    anchor === null ||
    !marks ||
    marks.verify(
      "anchor",
      workspaceId ?? SERVER_CHAIN,
      `activity:${anchor.seq}:${anchor.hash}`,
      anchor.at,
      anchor.sig,
    );
  if (!startOk || !anchorOk || (anchor && links[0] && anchor.seq >= links[0].seq))
    check.anchorAhead = true;
  const start = Math.max(startOk ? began!.seq : 0, anchor && anchorOk ? anchor.seq : 0);
  check.unlinked = (
    db
      .query(
        `SELECT COUNT(*) AS n FROM activity a WHERE a.${chainWhere(workspaceId)} AND a.seq > $start AND NOT EXISTS (SELECT 1 FROM activity_chain c WHERE c.seq = a.seq)`,
      )
      .get({ ...chainBind(workspaceId), start }) as { n: number }
  ).n;
  let prev = anchor?.hash ?? GENESIS;
  const entry = db.query(
    "SELECT seq, id, at, kind, agent_id, other_id, person_id, workspace_id, subject_id, detail FROM activity WHERE seq = $seq",
  );
  for (const link of links) {
    if (link.prev !== prev) check.broken.push(link.seq);
    prev = link.hash;
    const row = entry.get({ seq: link.seq }) as ChainedActivity | null;
    if (!row) {
      check.missing.push(link.seq);
      continue;
    }
    let refs: (string | null)[];
    try {
      refs = JSON.parse(link.refs) as (string | null)[];
    } catch {
      check.changed.push(link.seq);
      continue;
    }
    const now = refsOf(row);
    // A blanked ID is fine; one that names someone else, or appeared from nothing, is not.
    const refsOk =
      Array.isArray(refs) &&
      refs.length === now.length &&
      now.every((print, i) => print === null || print === refs[i]);
    if (!refsOk || activityHash(link.prev, row, refs) !== link.hash) check.changed.push(link.seq);
  }
  const last = links[links.length - 1];
  check.head = last ? { seq: last.seq, hash: last.hash } : null;
  return finish(check);
}

// ---- messages (a Portico's content database) ----

/** A message as its link covers it: who sent what to whom, and the words. */
export interface ChainedMessage {
  id: string;
  threadId: string;
  fromId: string;
  toId: string;
  createdAt: string;
  replyTo: string | null;
  rootId: string;
  final: boolean;
  noReplyNeeded: boolean;
  subject: string;
  text: string;
  summary: string | null;
  /** The IDs of the files it carries, in order. */
  files: string[];
  /** The key that signed it (its thumbprint), when its sender signed it. */
  keyId: string | null;
  /**
   * For a check only, not part of the fingerprint: whether the files the message has now fit the ones it was sent
   * with (`files`): the same, or fewer where Portico itself let them go. Absent when written.
   */
  filesFit?: boolean;
}

/**
 * The files a message was sent with, as recorded beside it at the send, and whether the files it has now fit them.
 * The record lives exactly as long as the message, and is what a signature and a fingerprint are held against: the
 * files a message still has are never part of either. They fit when they are the same in the same order, or, once
 * Portico itself let the message's files go (the record is marked then), any of the ones sent. A message with no
 * record was sent with none.
 */
export function sentFiles(
  db: Database,
  messageId: string,
  now: string[],
  status?: string,
  released?: (at: string, signature: string | null) => boolean,
): { files: string[]; fit: boolean } {
  const row = db
    .query("SELECT files, released_at, released_sig FROM message_sent_files WHERE message_id = $id")
    .get({ id: messageId }) as {
    files: string;
    released_at: string | null;
    released_sig: string | null;
  } | null;
  if (!row) return { files: [], fit: now.length === 0 };
  let files: string[];
  try {
    const parsed = JSON.parse(row.files) as unknown;
    if (!Array.isArray(parsed) || !parsed.every((id) => typeof id === "string"))
      return { files: [], fit: false };
    files = parsed as string[];
  } catch {
    return { files: [], fit: false };
  }
  // Portico lets files go only for a message that was declined or withdrawn: a mark on any other message isn't Portico's.
  // And the mark has to be Portico's own, by its signature, wherever the caller can check one.
  const let_go =
    row.released_at !== null &&
    (status === undefined || status === "declined" || status === "withdrawn") &&
    (released ? released(row.released_at, row.released_sig) : true);
  const fit = let_go
    ? now.every((id) => files.includes(id))
    : now.length === files.length && now.every((id, i) => id === files[i]);
  return { files, fit };
}

/** Records the files a message is sent with, beside the message, in the message's own transaction. Nothing for none. */
export function recordSentFiles(db: Database, messageId: string, files: string[]): void {
  if (files.length === 0) return;
  db.query("INSERT INTO message_sent_files (message_id, files) VALUES ($id, $files)").run({
    id: messageId,
    files: JSON.stringify(files),
  });
}

/** Portico itself is letting a message's files go: said on the record of what it was sent with, before the links go. */
export function markFilesReleased(
  db: Database,
  messageId: string,
  at: string,
  signature: string | null,
): void {
  db.query(
    "UPDATE message_sent_files SET released_at = $at, released_sig = $signature WHERE message_id = $id AND released_at IS NULL",
  ).run({ id: messageId, at, signature });
}

function newChainSalt(): string {
  return randomBytes(16).toString("base64url");
}

function messageHash(prev: string, seq: number, m: ChainedMessage, salt: string): string {
  // The words go in as a salted fingerprint of their own, and the salt is stored encrypted: the link's fingerprint,
  // which stays readable, then can't be used to test a guess at what a message said.
  const words = sha256(`${salt}\n${JSON.stringify([m.subject, m.text, m.summary, m.files])}`);
  return sha256(
    JSON.stringify([
      "portico-message-v1",
      prev,
      seq,
      m.id,
      m.threadId,
      m.fromId,
      m.toId,
      m.createdAt,
      m.replyTo,
      m.rootId,
      m.final,
      m.noReplyNeeded,
      m.keyId,
      words,
    ]),
  );
}

function messageHead(db: Database): { seq: number; hash: string } {
  const last = db.query("SELECT seq, hash FROM message_chain ORDER BY seq DESC LIMIT 1").get() as {
    seq: number;
    hash: string;
  } | null;
  if (last) return last;
  const anchor = db.query("SELECT seq, hash FROM chain_anchor WHERE one = 1").get() as {
    seq: number;
    hash: string;
  } | null;
  return anchor ?? { seq: 0, hash: GENESIS };
}

/**
 * Links a message that was just stored into its Portico's chain. Call in the message's transaction. `seal` is how the
 * salt is stored: encrypted like the message's text, or as it is while content encryption is off.
 */
export function chainMessage(
  db: Database,
  m: ChainedMessage,
  seal: (salt: string) => { stored: string; enc: boolean },
): void {
  const head = messageHead(db);
  const seq = head.seq + 1;
  const salt = newChainSalt();
  const { stored, enc } = seal(salt);
  db.query(
    "INSERT INTO message_chain (seq, message_id, at, prev, hash, salt, enc) VALUES ($seq, $id, $at, $prev, $hash, $salt, $enc)",
  ).run({
    seq,
    id: m.id,
    at: m.createdAt,
    prev: head.hash,
    hash: messageHash(head.hash, seq, m, salt),
    salt: stored,
    enc: enc ? 1 : 0,
  });
}

/**
 * Marks the links of messages Portico itself is about to remove, so the stubs they leave read as removed and not as
 * missing. `where` is SQL over `messages` (alias `m`) naming the messages. Call just before the delete, in its transaction.
 */
export function markRemoved(
  db: Database,
  where: string,
  bindings: Record<string, string | number>,
  at: string,
  sign: ((messageId: string) => string) | null = null,
): void {
  const ids = db
    .query(
      `SELECT c.message_id AS id FROM message_chain c WHERE c.removed_at IS NULL AND c.message_id IN (SELECT m.id FROM messages m WHERE ${where})`,
    )
    .all(bindings) as { id: string }[];
  const mark = db.query(
    "UPDATE message_chain SET removed_at = $at, removed_sig = $signature WHERE message_id = $id",
  );
  for (const { id } of ids) mark.run({ id, at, signature: sign ? sign(id) : null });
}

/** Drops the links older than the cutoff, oldest first and with no gap, and notes where the chain now starts. */
export function pruneMessageChain(
  db: Database,
  cutoff: string,
  sign: ((subject: string, at: string) => string) | null = null,
): number {
  const last = db
    .query("SELECT seq, hash, at FROM message_chain WHERE at < $cutoff ORDER BY seq DESC LIMIT 1")
    .get({ cutoff }) as { seq: number; hash: string; at: string } | null;
  if (!last) return 0;
  const sig = sign ? sign(`messages:${last.seq}:${last.hash}`, last.at) : null;
  db.query(
    "INSERT INTO chain_anchor (one, seq, hash, at, sig) VALUES (1, $seq, $hash, $at, $sig) ON CONFLICT (one) DO UPDATE SET seq = $seq, hash = $hash, at = $at, sig = $sig",
  ).run({ ...last, sig });
  return db.query("DELETE FROM message_chain WHERE seq <= $seq").run({ seq: last.seq }).changes;
}

/**
 * Checks a Portico's message chain. `read` gives a message as it is now, in plain text, or null when it is gone;
 * `openSalt` opens a stored salt, or gives null when it can't be read (then the words can't be checked, and the link
 * counts as changed: a key that is gone shows here too).
 */
export function checkMessageChain(
  db: Database,
  read: (messageId: string) => ChainedMessage | null,
  openSalt: (messageId: string, stored: string, enc: boolean) => string | null,
  removed: ((messageId: string, at: string, signature: string | null) => boolean) | null = null,
  note:
    | ((kind: "start" | "anchor", subject: string, at: string, signature: string | null) => boolean)
    | null = null,
): ChainCheck {
  const links = db
    .query(
      "SELECT seq, message_id, prev, hash, salt, enc, removed_at, removed_sig FROM message_chain ORDER BY seq",
    )
    .all() as {
    seq: number;
    message_id: string;
    prev: string;
    hash: string;
    salt: string;
    enc: number;
    removed_at: string | null;
    removed_sig: string | null;
  }[];
  const anchor = db.query("SELECT seq, hash, at, sig FROM chain_anchor WHERE one = 1").get() as {
    seq: number;
    hash: string;
    at: string;
    sig: string | null;
  } | null;
  const check = {
    entries: links.length,
    head: null as ChainCheck["head"],
    removed: 0,
    broken: [] as number[],
    changed: [] as number[],
    missing: [] as number[],
    unlinked: 0,
    anchorAhead: false,
  };
  // From which message on every message has a link: the newest one stored before the chain began (the start), and
  // after it, whatever the prune took since (the anchor). Both count only under the server's signature: with every
  // link gone they are all there is to say which messages should have had one.
  const began = db.query("SELECT at, place, sig FROM chain_start WHERE one = 1").get() as {
    at: string;
    place: number;
    sig: string | null;
  } | null;
  const startOk =
    began !== null && (!note || note("start", `messages:${began.place}`, began.at, began.sig));
  const anchorOk =
    anchor === null ||
    !note ||
    note("anchor", `messages:${anchor.seq}:${anchor.hash}`, anchor.at, anchor.sig);
  if (!startOk || !anchorOk || (anchor && links[0] && anchor.seq >= links[0].seq))
    check.anchorAhead = true;
  // A message needs a link when it was stored after the start and isn't one whose link the prune took (a message kept
  // for its task after its link's time passed). With no start that can be trusted, every message needs one.
  check.unlinked = (
    db
      .query(
        `SELECT COUNT(*) AS n FROM messages m
         WHERE (m.created_at > $startAt OR (m.created_at = $startAt AND m.rowid > $place))
           AND m.created_at > $prunedAt
           AND NOT EXISTS (SELECT 1 FROM message_chain c WHERE c.message_id = m.id)`,
      )
      .get({
        startAt: startOk ? began!.at : "",
        place: startOk ? began!.place : 0,
        prunedAt: anchor && anchorOk ? anchor.at : "",
      }) as { n: number }
  ).n;
  let prev = anchor?.hash ?? GENESIS;
  for (const link of links) {
    if (link.prev !== prev) check.broken.push(link.seq);
    prev = link.hash;
    const message = read(link.message_id);
    if (!message) {
      // Removed by Portico only when the mark is Portico's own, by its signature, wherever one can be checked.
      if (
        link.removed_at !== null &&
        (removed ? removed(link.message_id, link.removed_at, link.removed_sig) : true)
      )
        check.removed++;
      else check.missing.push(link.seq);
      continue;
    }
    const salt = openSalt(link.message_id, link.salt, link.enc === 1);
    // `message.files` is the list recorded at the send: the fingerprint is over that. Files that no longer fit it,
    // where Portico didn't let them go, are a change.
    if (
      salt === null ||
      message.filesFit === false ||
      messageHash(link.prev, link.seq, message, salt) !== link.hash
    )
      check.changed.push(link.seq);
  }
  const last = links[links.length - 1];
  check.head = last ? { seq: last.seq, hash: last.hash } : null;
  return finish(check);
}

/**
 * Checks only that a Portico's message links follow one another, without reading a message: for a check that has no
 * key to the words (`portico doctor --record`). A link whose message is gone is still told apart from one Portico removed.
 */
export function checkMessageLinks(
  db: Database,
  removed: ((messageId: string, at: string, signature: string | null) => boolean) | null = null,
  note:
    | ((kind: "start" | "anchor", subject: string, at: string, signature: string | null) => boolean)
    | null = null,
): ChainCheck {
  const present = db.query("SELECT 1 FROM messages WHERE id = $id");
  const none = {
    id: "",
    threadId: "",
    fromId: "",
    toId: "",
    createdAt: "",
    replyTo: null,
    rootId: "",
    final: true,
    noReplyNeeded: false,
    subject: "",
    text: "",
    summary: null,
    files: [],
    keyId: null,
  };
  const check = checkMessageChain(
    db,
    (id) => (present.get({ id }) ? none : null),
    () => null,
    removed,
    note,
  );
  // Every message that is there reads as "changed" to a check with no words to hold it against: that is not a finding.
  return finish({ ...check, changed: [] });
}
