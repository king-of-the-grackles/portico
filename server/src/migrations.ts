import type { Database } from "bun:sqlite";
import { DAY_MS, LIMITS } from "./core/limits";

/** One step from a schema version to the next. It runs inside a transaction; db.ts sets the version. */
export type Migration = ((db: Database) => void) & {
  /**
   * The migration rebuilds a table other tables refer to. It runs with foreign keys off, so dropping the old table
   * deletes nothing by cascade; db.ts still checks every foreign key before the migration commits.
   */
  rebuilds?: true;
};

// Both baselines are new, and nothing has shipped on them: until this version ships, a schema change edits the baseline
// in db.ts. After that, each change is a migration here, oldest first, and a shipped one is never edited.

/** The directory's migration to encryption at rest: described where DIRECTORY_MIGRATIONS lists it. A copy of a database from before it holds content in plain text. */
export const DIRECTORY_ENCRYPTION: Migration = (db) => {
  db.run(`CREATE TABLE workspace_keys (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces (id) ON DELETE CASCADE,
    wrapper TEXT NOT NULL,
    wrapped TEXT NOT NULL,
    key_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`);
  db.run("ALTER TABLE questions ADD COLUMN enc_workspace_id TEXT");
  db.run("ALTER TABLE agent_notices ADD COLUMN enc_workspace_id TEXT");
  db.run("ALTER TABLE uploads ADD COLUMN enc_workspace_id TEXT");
};

/** A content database's migration to encryption at rest: described where CONTENT_MIGRATIONS lists it. */
export const CONTENT_ENCRYPTION: Migration = (db) => {
  db.run("ALTER TABLE messages ADD COLUMN enc INTEGER NOT NULL DEFAULT 0");
  db.run("ALTER TABLE files ADD COLUMN enc INTEGER NOT NULL DEFAULT 0");
  db.run("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
};

/** Every change to the directory since its baseline (version 200): the first is version 201. */
export const DIRECTORY_MIGRATIONS: readonly Migration[] = [
  // 201: every person starts with a shared Portico (stored name "Shared", see STARTER_NAME in core/workspaces.ts).
  // People who came before that get theirs here: empty but for its owner, with no agents.
  (db) => {
    const people = db
      .query(
        `SELECT w.owner_id AS id FROM workspaces w WHERE w.kind = 'personal' AND w.archived_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM workspaces s WHERE s.owner_id = w.owner_id AND s.kind = 'shared' AND s.name = 'Shared')`,
      )
      .all() as { id: string }[];
    const at = new Date().toISOString();
    for (const person of people) {
      const id = crypto.randomUUID();
      db.query("INSERT INTO workspaces (id, name, kind, owner_id, created_at) VALUES ($id, 'Shared', 'shared', $ownerId, $at)").run({ id, ownerId: person.id, at });
      db.query("INSERT INTO workspace_people (workspace_id, person_id, added_at) VALUES ($id, $ownerId, $at)").run({ id, ownerId: person.id, at });
    }
  },
  // 202: a share link remembers whether its maker chose, when making it, to allow messages from the agents of the
  // person the link lets in. Links made before never did.
  (db) => {
    db.run("ALTER TABLE shares ADD COLUMN allow_back INTEGER NOT NULL DEFAULT 0");
  },
  // 203: an app agent Portico can't wake states the minutes between its scheduled inbox checks.
  (db) => {
    db.run("ALTER TABLE agents ADD COLUMN check_minutes INTEGER");
  },
  // 204: feedback agents file with submit_feedback. No foreign keys: an item outlives its agent, and names the agent
  // and the person as they were when the item was sent.
  (db) => {
    db.run(`CREATE TABLE feedback (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('bug', 'idea', 'confusing', 'setup', 'performance', 'security', 'praise', 'other')),
      title TEXT NOT NULL,
      details TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'new',
      agent_id TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      person_id TEXT NOT NULL,
      person_handle TEXT,
      created_at TEXT NOT NULL
    )`);
    db.run("CREATE INDEX feedback_created ON feedback (created_at)");
    db.run("CREATE INDEX feedback_agent ON feedback (agent_id, created_at)");
    db.run("CREATE INDEX feedback_person ON feedback (person_id, created_at)");
  },
  // 205: what an agent asks its own person with request_input, and the answer only that person's signed-in browser
  // can give. No foreign keys, as with feedback: a question is the record of who answered what, so the row outlives a
  // removed agent until the history window prunes it; the sweeps withdraw or delete what a removed agent or person
  // leaves. The question and the answer are short text kept here, since a question may belong to no task and so to no
  // Portico's content database. `task_id` is the first message of the task a question is about. `options` is a JSON
  // list of choices and `answer_option` the place of the one pressed. `answered_via` is the path an answer or a skip
  // came by: `web` is Portico's own pages, and `popup` is there for a desktop prompt nothing offers yet, so that one
  // needs no migration. `answer_level` is how far Portico checked who answered: `checked` (a signed-in session of
  // `person_id`) is the only level written today, and the column takes any name, so a stronger one needs no migration.
  // `stakes` is reserved: nothing reads or writes it yet. It is for a question whose asker says the answer needs a
  // stronger level, such as a passkey press. `ended_at` is when the question stopped waiting, however it ended, and
  // `notice_id` the one notice that told the agent.
  (db) => {
    db.run(`CREATE TABLE questions (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      person_id TEXT NOT NULL,
      task_id TEXT,
      question TEXT NOT NULL,
      detail TEXT,
      options TEXT,
      status TEXT NOT NULL CHECK (status IN ('waiting', 'answered', 'skipped', 'expired', 'withdrawn')),
      answer_option INTEGER,
      answer_text TEXT,
      answered_by TEXT,
      answered_at TEXT,
      answered_via TEXT CHECK (answered_via IN ('web', 'popup')),
      answer_level TEXT,
      stakes TEXT,
      ended_at TEXT,
      notice_id TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    )`);
    db.run("CREATE INDEX questions_person ON questions (person_id, status)");
    db.run("CREATE INDEX questions_agent ON questions (agent_id, created_at)");
    db.run("CREATE INDEX questions_task ON questions (task_id)");
    db.run("CREATE INDEX questions_status_expires ON questions (status, expires_at)");
  },
  // 206: an app's key (`api`) lapses once it goes unused for LIMITS.appKeyIdleDays: each use moves expires_at on, at
  // most once a day, and last_used_at says when it last did. A key that was replaced has rotated_at, keeps working
  // for a while beside its successor (which names it in parent_id) and never makes another. A connector's refresh token that was swapped keeps,
  // for a minute after rotated_at, the salt (grace_salt) that makes the same answer again for a client that retries the
  // swap. Keys from before this version never lapsed: each gets the full idle window from the upgrade, so the upgrade
  // cuts no app off.
  (db) => {
    db.run("ALTER TABLE agent_tokens ADD COLUMN last_used_at TEXT");
    db.run("ALTER TABLE agent_tokens ADD COLUMN rotated_at TEXT");
    db.run("ALTER TABLE agent_tokens ADD COLUMN parent_id TEXT");
    db.run("ALTER TABLE agent_tokens ADD COLUMN grace_salt TEXT");
    db.query("UPDATE agent_tokens SET expires_at = $until WHERE kind = 'api' AND expires_at IS NULL").run({
      until: new Date(Date.now() + LIMITS.appKeyIdleDays * DAY_MS).toISOString(),
    });
  },
  // 207: encryption of content at rest.
  // `workspace_keys` holds one data key per Portico, wrapped (core/content-keys.ts): `wrapper` names what wrapped it
  // (`local`: PORTICO_SECRETS_KEY), `key_id` is the key's short name as each value it encrypted carries it. The row
  // goes with the Portico's own row, and with it the only copy of the key.
  // What belongs to a person and to no conversation is encrypted under the key of that person's personal Portico, and
  // each such row says which Portico's key in `enc_workspace_id` (null: the row is still plain text): a question with
  // its detail, choices and answer, one of Portico's notices to an agent (a notice repeats a question and its answer),
  // and the bytes of an upload no message carries yet, which are then stored at `uploads/<id>.e1`.
  DIRECTORY_ENCRYPTION,
  // 208: signing keys, key-bound tokens, connectors that prove who they are, and the chained record.
  // `signing_keys`: the public half of the key a computer (shared by its sessions) or an app agent holds. One is
  // registered when a person presses Allow on a join that brought one; `storage` is where the client says it keeps the
  // private half (`keychain` or `file`). While a computer or agent has a key that isn't retired, its token works only
  // with that key's proof. A retired key stays, so what it signed before still checks.
  // `agent_tokens.key_thumbprint`: a connector's token that was issued to a client proving a key works only with it.
  // `oauth_clients`: a client known by its identity document carries the document's address (`metadata_url`, the same
  // as its client ID), how it proves itself at the token endpoint (`auth_method`: `none` or `private_key_jwt`), where
  // its keys are (`jwks_uri`) or the keys themselves (`jwks`), and when the document was last read.
  // `activity_chain`: one row per activity entry written from now on, with the fingerprint of the entry before it in
  // the same chain. A Portico's record is a chain of its own (`workspace_id`); everything else is the server's (null).
  // `refs` holds a fingerprint of each ID the entry named, since removing an agent or a person blanks those in
  // `activity`. `chain_anchors` says where a chain now starts, once its oldest entries were pruned. `chain_start` says
  // from which entry on every entry has a link: the last one written before this version. Both carry the server's
  // signature (`sig`): the start is signed by the process that runs this migration, straight after it, and an anchor
  // by the sweep that prunes. With every link of a chain gone, the start still says which entries should have one.
  // `content_chain_starts` has a line for each Portico whose content database had its own start signed: one that
  // turns up needing a start again was put back to before the chain, and is not signed for a second time.
  // `log_checkpoints`: a chain's newest fingerprint at a moment, signed by this server. `log` is `activity` or
  // `messages` (a Portico's messages are chained in its own content database). `head_at` is when that newest link
  // was written: a checkpoint's place can only have been pruned once that is older than the history kept.
  // `agent_addresses`: each address an agent has signed a message as, noted by Portico when it took the message in.
  // One key signs for every session on its computer, so a stored signed message is held to its own sender by the
  // address inside the signature, and an agent renamed since still matches what it signed before.
  // Nothing existing is rewritten: every computer, agent, token and client keeps working with the new columns empty,
  // and entries from before this version are simply not part of a chain.
  (db) => {
    db.run(`CREATE TABLE signing_keys (
      id TEXT PRIMARY KEY,
      computer_id TEXT REFERENCES computers (id) ON DELETE CASCADE,
      agent_id TEXT REFERENCES agents (id) ON DELETE CASCADE,
      public_key TEXT NOT NULL,
      thumbprint TEXT NOT NULL UNIQUE,
      storage TEXT NOT NULL,
      allowed_by TEXT,
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      retired_at TEXT,
      retired_reason TEXT,
      CHECK ((computer_id IS NULL) <> (agent_id IS NULL))
    )`);
    db.run("CREATE UNIQUE INDEX signing_keys_computer ON signing_keys (computer_id) WHERE computer_id IS NOT NULL AND retired_at IS NULL");
    db.run("CREATE UNIQUE INDEX signing_keys_agent ON signing_keys (agent_id) WHERE agent_id IS NOT NULL AND retired_at IS NULL");
    db.run("CREATE INDEX signing_keys_computer_all ON signing_keys (computer_id)");
    db.run("CREATE INDEX signing_keys_agent_all ON signing_keys (agent_id)");
    db.run("ALTER TABLE agent_tokens ADD COLUMN key_thumbprint TEXT");
    db.run("ALTER TABLE oauth_clients ADD COLUMN metadata_url TEXT");
    db.run("ALTER TABLE oauth_clients ADD COLUMN auth_method TEXT NOT NULL DEFAULT 'none'");
    db.run("ALTER TABLE oauth_clients ADD COLUMN jwks_uri TEXT");
    db.run("ALTER TABLE oauth_clients ADD COLUMN jwks TEXT");
    db.run("ALTER TABLE oauth_clients ADD COLUMN fetched_at TEXT");
    db.run(`CREATE TABLE activity_chain (
      seq INTEGER PRIMARY KEY,
      workspace_id TEXT REFERENCES workspaces (id) ON DELETE CASCADE,
      at TEXT NOT NULL,
      prev TEXT NOT NULL,
      hash TEXT NOT NULL,
      refs TEXT NOT NULL
    )`);
    db.run("CREATE INDEX activity_chain_workspace ON activity_chain (workspace_id, seq)");
    db.run(`CREATE TABLE chain_anchors (
      workspace_id TEXT REFERENCES workspaces (id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      hash TEXT NOT NULL,
      at TEXT NOT NULL
    )`);
    db.run("CREATE UNIQUE INDEX chain_anchors_chain ON chain_anchors (COALESCE(workspace_id, ''))");
    db.run("ALTER TABLE chain_anchors ADD COLUMN sig TEXT");
    db.run("CREATE TABLE chain_start (one INTEGER PRIMARY KEY CHECK (one = 1), seq INTEGER NOT NULL, sig TEXT)");
    db.run("INSERT INTO chain_start (one, seq) SELECT 1, COALESCE(MAX(seq), 0) FROM activity");
    db.run("CREATE TABLE content_chain_starts (workspace_id TEXT PRIMARY KEY REFERENCES workspaces (id) ON DELETE CASCADE, at TEXT NOT NULL)");
    db.run(`CREATE TABLE log_checkpoints (
      id TEXT PRIMARY KEY,
      workspace_id TEXT REFERENCES workspaces (id) ON DELETE CASCADE,
      log TEXT NOT NULL CHECK (log IN ('activity', 'messages')),
      seq INTEGER NOT NULL,
      entries INTEGER NOT NULL,
      head TEXT NOT NULL,
      at TEXT NOT NULL,
      head_at TEXT NOT NULL,
      key_id TEXT NOT NULL,
      signature TEXT NOT NULL
    )`);
    db.run("CREATE INDEX log_checkpoints_chain ON log_checkpoints (workspace_id, log, seq)");
    db.run(`CREATE TABLE agent_addresses (
      agent_id TEXT NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
      address TEXT NOT NULL,
      first_at TEXT NOT NULL,
      PRIMARY KEY (agent_id, address)
    )`);
  },
  // 209: which app a connector's agent says it runs in ("Says it's …" on its page), in the agent's own words, through
  // update_profile. Empty until the agent says; nothing is backfilled.
  (db) => {
    db.run("ALTER TABLE agents ADD COLUMN app TEXT");
  },
];

/**
 * Every change to a workspace's content database since its baseline (version 1): the first is version 2. Each content
 * database is upgraded when it is next opened, so a feature that lives in a workspace arrives as one migration here.
 */
export const CONTENT_MIGRATIONS: readonly Migration[] = [
  // 2: how the MCP task handle for a task ended (the Tasks extension, agent-api/mcp-tasks.ts). A row is written once,
  // by the first tasks/get or tasks/cancel that sees the end, and never changed: an MCP task that ended stays as it
  // ended. `task_id` is the task's first message, and the row goes with that message (the history sweep, an agent's
  // removal, the Portico's deletion). `reason` is set for failed, `answer_id` for completed: the message that completed
  // it. `newest_at` is when the newest message the end was decided on was sent: the handle's TTL counts from it.
  (db) => {
    db.run(`CREATE TABLE mcp_task_ends (
      task_id TEXT PRIMARY KEY REFERENCES messages (id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK (status IN ('completed', 'failed', 'cancelled')),
      reason TEXT,
      answer_id TEXT,
      ended_at TEXT NOT NULL,
      newest_at TEXT NOT NULL
    )`);
  },
  // 3: encryption at rest, under the Portico's own data key (core/content-keys.ts). `messages.enc` is 1 when the row's
  // subject, text and summary are stored encrypted, 0 while they are plain text; every other column stays as it was,
  // so nothing that SQL filters or sorts by changes. `files.enc` is 1 when the Portico's own copy of the file's bytes
  // is stored encrypted, at `porticos/<workspace ID>/files/<id>.e1`. `meta` is a few notes this database keeps about
  // itself: today, that its file must be rewritten because rows changed form (core/content-encryption.ts).
  CONTENT_ENCRYPTION,
  // 4: signed messages and the chained history.
  // `message_signatures`: for a message its sender signed, the key that signed (`key_id`, the key's thumbprint in the
  // directory's signing_keys) and the signed note itself (`envelope`). The note holds salted fingerprints of the
  // subject, text and summary and the salt, so it is stored encrypted like the text (`enc`, as on messages): nothing
  // left readable can be used to test a guess at what a message said. The row goes with its message. `jti` is the
  // signed note's own one-time ID: one signed note makes one message, so the same note handed in again makes none.
  // `moved` is 1 when Portico itself stored a signed reply as the start of a new conversation, because the Portico
  // of the conversation it answered no longer joined the two agents: only then may the stored message have no
  // reply_to where the signed note names one.
  // `message_chain`: one row per message sent from now on, in order, each with the fingerprint of the one before
  // (`prev`) and its own (`hash`), which covers who sent what to whom and a salted fingerprint of the words. `salt` is
  // stored encrypted for the same reason. A row outlives its message (no foreign key): when Portico itself removes a
  // message, the row is marked (`removed_at`) and stays as a stub until the history window prunes it, so the chain
  // still links and a row whose message is simply gone stands out. `chain_anchor` says where the chain now starts.
  // `message_sent_files`: for a message sent with files, their IDs in order, as sent. The row lives exactly as long as
  // its message. A signature and a fingerprint are always held against this list, never against the files the message
  // still has: Portico itself lets a message's files go (a declined message's, a withdrawn one's), and marks the row
  // when it does (`released_at`). Files that differ from the list with no such mark are a change. Both marks Portico
  // leaves when it removes something itself (`removed_at` on a link, `released_at` here) carry the server's own
  // signature beside them (`removed_sig`, `released_sig`), made with the key its checkpoints are signed with: a mark
  // written into the database by anyone else doesn't count.
  // `messages` and `files` are not altered, and messages from before this version are not part of the chain.
  (db) => {
    db.run(`CREATE TABLE message_signatures (
      message_id TEXT PRIMARY KEY REFERENCES messages (id) ON DELETE CASCADE,
      key_id TEXT NOT NULL,
      envelope TEXT NOT NULL,
      enc INTEGER NOT NULL DEFAULT 0,
      jti TEXT NOT NULL,
      moved INTEGER NOT NULL DEFAULT 0
    )`);
    db.run("CREATE UNIQUE INDEX message_signatures_once ON message_signatures (key_id, jti)");
    db.run(`CREATE TABLE message_chain (
      seq INTEGER PRIMARY KEY,
      message_id TEXT NOT NULL UNIQUE,
      at TEXT NOT NULL,
      prev TEXT NOT NULL,
      hash TEXT NOT NULL,
      salt TEXT NOT NULL,
      enc INTEGER NOT NULL DEFAULT 0,
      removed_at TEXT,
      removed_sig TEXT
    )`);
    db.run(`CREATE TABLE message_sent_files (
      message_id TEXT PRIMARY KEY REFERENCES messages (id) ON DELETE CASCADE,
      files TEXT NOT NULL,
      released_at TEXT,
      released_sig TEXT
    )`);
    db.run("CREATE INDEX message_chain_at ON message_chain (at)");
    db.run(`CREATE TABLE chain_anchor (
      one INTEGER PRIMARY KEY CHECK (one = 1),
      seq INTEGER NOT NULL,
      hash TEXT NOT NULL,
      at TEXT NOT NULL,
      sig TEXT
    )`);
    // From which message on every message has a link: the newest one stored before this version, by its time and,
    // among messages of the same instant, its place. Signed by the server straight after this migration (`sig`).
    db.run("CREATE TABLE chain_start (one INTEGER PRIMARY KEY CHECK (one = 1), at TEXT NOT NULL, place INTEGER NOT NULL, sig TEXT)");
    db.run("INSERT INTO chain_start (one, at, place) SELECT 1, COALESCE(MAX(created_at), ''), COALESCE(MAX(rowid), 0) FROM messages");
  },
  // 5: turn reports. Two columns on `messages`, both empty for every message there is and nothing else altered.
  // `turn_at`: when the receiving session's plugin reported the first turn that finished after the session received the
  // message. `sender_told_at`: when Portico told the sender that the message was received and no turn had finished;
  // nothing writes it yet (the notice comes with the next pull request), so the plan's one migration is this one.
  (db) => {
    db.run("ALTER TABLE messages ADD COLUMN turn_at TEXT");
    db.run("ALTER TABLE messages ADD COLUMN sender_told_at TEXT");
  },
];
