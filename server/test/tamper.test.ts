import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newKeyPair, signMessage } from "../../plugin-claude-code/src/signing";
import { workspacePageData } from "../src/api/workspaces";
import { doctorCommand } from "../src/commands/doctor";
import { captureLogs } from "../src/log";
import { homeState, renderHome } from "../src/web/client/render/home";
import type { HomeState } from "../src/web/client/render/types";
import {
  addAppAgent,
  addComputer,
  addMember,
  addOwner,
  addSession,
  callPerson,
  DAY,
  fakeWebhooks,
  flush,
  makePortico,
  PUBLIC_URL,
  signIn,
  TEST_SECRETS_KEY,
  type TestPortico,
  together,
} from "./helpers";

// The stored side of the same question the intake test asks: a signed message that was stored, chained and
// checkpointed, and then each stored thing its verification depends on edited, removed, or swapped for another's
// valid one. After each, the message must not read as verified with a clean record, unless what happened is something
// Portico itself did and recorded. What can't be caught from inside the data folder is named at the end.

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});

/**
 * Chris's computer with a key and two sessions on it (which share the key), Maya's agent, one Portico. Four signed
 * messages in a row: one before the target, the target with a file, one from the sibling session, one after. All
 * delivered, and the day's checkpoints made.
 */
async function world(
  opts: {
    dataDir?: string;
    checkpoints?: boolean;
    portico?: Parameters<typeof makePortico>[0];
  } = {},
) {
  const p = makePortico({ ...(opts.dataDir ? { dataDir: opts.dataDir } : {}), ...opts.portico });
  const chris = await addOwner(p);
  const maya = await addMember(p);
  const pair = newKeyPair();
  const studio = addComputer(p, chris, "studio");
  p.signingKeys.register(
    { computerId: studio.computer.id },
    { publicKey: pair.x, storage: "file", allowedBy: chris.id, name: "studio" },
  );
  const session = addSession(p, studio.computer, { repo: "api" });
  const sibling = addSession(p, studio.computer, { repo: "billing" });
  const dots = addAppAgent(p, maya, "dots", { kind: "dots" });
  const launch = together(p, session.agent, sibling.agent, dots.agent);
  const signed = async (from: typeof session, subject: string, withFile = false) => {
    const files = withFile
      ? [
          (await p.files.createUpload(from.agent, { name: `${subject}.txt`, text: subject })).file
            .id,
        ]
      : [];
    const fields = {
      server: PUBLIC_URL,
      from: p.agents.address(from.agent),
      to: "maya/dots",
      replyTo: null,
      subject,
      text: `The words of ${subject}.`,
      summary: null,
      done: true,
      noReplyNeeded: false,
      files,
      key: null,
    };
    const sent = p.messages.send(from.agent, {
      to: fields.to,
      subject,
      text: fields.text,
      attachments: files,
      signed: signMessage(pair, fields, p.clock.now().getTime()),
    }).message;
    await flush();
    return sent;
  };
  const first = await signed(session, "First");
  const target = await signed(session, "Target", true);
  const other = await signed(sibling, "Sibling", true);
  const last = await signed(session, "Last");
  p.messages.inbox(dots.agent);
  // One message nobody signed, from an agent with no key: only the chain stands for its words.
  const plain = p.messages.send(dots.agent, {
    to: p.agents.nameFor(session.agent, maya.id),
    subject: "Plain",
    text: "Words nobody signed.",
  }).message;
  // Without checkpoints: as a data folder from before any was made, not even the first ones made as a chain starts.
  if (opts.checkpoints !== false) p.sweepDaily();
  else p.db.run("DELETE FROM log_checkpoints");
  const content = () => p.content.find(launch.id)!.db;
  const seal = (table: string, column: string, row: string, value: string) =>
    p.keys.on ? p.keys.seal({ portico: launch.id, table, column, row }, value) : value;
  const open = (table: string, column: string, row: string, stored: string) =>
    p.keys.on ? p.keys.open({ portico: launch.id, table, column, row }, stored) : stored;
  /** What a reader is told now: the target's signature, and whether the Portico's record checks. Neither may throw. */
  const told = () => {
    const now = p.messages.get({ workspace: launch.id }, target.id);
    return {
      signature: now ? p.messages.signatureOf(now).state : "gone",
      record: p.checkpoints.check(launch.id).ok,
    };
  };
  return {
    p,
    chris,
    maya,
    pair,
    studio,
    session,
    sibling,
    dots,
    launch,
    first,
    target,
    other,
    last,
    plain,
    content,
    seal,
    open,
    told,
  };
}

type World = Awaited<ReturnType<typeof world>>;
const one = (db: Database, sql: string, bind: Record<string, string | number | null> = {}) =>
  db.query(sql).run(bind);

/** Every change, by what it touches. Each gets a fresh world. */
const CHANGES: Record<string, (w: World) => void | Promise<void>> = {
  // ---- the message's own row ----
  "message: text edited": (w) =>
    void one(w.content(), "UPDATE messages SET text = $v WHERE id = $id", {
      id: w.target.id,
      v: w.seal("messages", "text", w.target.id, "Other words."),
    }),
  "message: subject edited": (w) =>
    void one(w.content(), "UPDATE messages SET subject = $v WHERE id = $id", {
      id: w.target.id,
      v: w.seal("messages", "subject", w.target.id, "Other subject"),
    }),
  "message: summary added": (w) =>
    void one(w.content(), "UPDATE messages SET summary = $v WHERE id = $id", {
      id: w.target.id,
      v: w.seal("messages", "summary", w.target.id, "A summary"),
    }),
  "message: text swapped for another message's stored text": (w) =>
    void one(
      w.content(),
      "UPDATE messages SET text = (SELECT text FROM messages WHERE id = $other) WHERE id = $id",
      { id: w.target.id, other: w.first.id },
    ),
  "message: text swapped for another message's words, stored properly": (w) =>
    void one(w.content(), "UPDATE messages SET text = $v WHERE id = $id", {
      id: w.target.id,
      v: w.seal("messages", "text", w.target.id, "The words of First."),
    }),
  "message: sender changed to the sibling session on the same key": (w) =>
    void one(w.content(), "UPDATE messages SET from_id = $v WHERE id = $id", {
      id: w.target.id,
      v: w.sibling.agent.id,
    }),
  "message: recipient changed": (w) =>
    void one(w.content(), "UPDATE messages SET to_id = $v WHERE id = $id", {
      id: w.target.id,
      v: w.sibling.agent.id,
    }),
  "message: made a reply to another message": (w) =>
    void one(w.content(), "UPDATE messages SET reply_to = $v, root_id = $v WHERE id = $id", {
      id: w.target.id,
      v: w.first.id,
    }),
  "message: moved to another task": (w) =>
    void one(w.content(), "UPDATE messages SET root_id = $v WHERE id = $id", {
      id: w.target.id,
      v: w.first.id,
    }),
  "message: marked as an update with more to come": (w) =>
    void one(w.content(), "UPDATE messages SET final = 0 WHERE id = $id", { id: w.target.id }),
  "message: the sender's own key for it added": (w) =>
    void one(w.content(), "UPDATE messages SET send_key = 'k-added' WHERE id = $id", {
      id: w.target.id,
    }),
  "message: time changed": (w) =>
    void one(w.content(), "UPDATE messages SET created_at = $v WHERE id = $id", {
      id: w.target.id,
      v: new Date(w.p.clock.now().getTime() - DAY).toISOString(),
    }),
  "message: said to be stored plain when it isn't": (w) =>
    void one(w.content(), "UPDATE messages SET enc = 0 WHERE id = $id", { id: w.target.id }),
  "message: removed, its link left": (w) =>
    void one(w.content(), "DELETE FROM messages WHERE id = $id", { id: w.target.id }),
  "message: removed with its link": (w) => {
    one(w.content(), "DELETE FROM messages WHERE id = $id", { id: w.target.id });
    one(w.content(), "DELETE FROM message_chain WHERE message_id = $id", { id: w.target.id });
  },
  "message: removed, its link marked by hand as removed by Portico": (w) => {
    one(w.content(), "DELETE FROM messages WHERE id = $id", { id: w.target.id });
    one(w.content(), "UPDATE message_chain SET removed_at = $at WHERE message_id = $id", {
      id: w.target.id,
      at: w.p.clock.now().toISOString(),
    });
  },
  "the newest message: removed with its link": (w) => {
    one(w.content(), "DELETE FROM messages WHERE id = $id", { id: w.last.id });
    one(w.content(), "DELETE FROM message_chain WHERE message_id = $id", { id: w.last.id });
  },

  // ---- its signature row ----
  "signature: key named changed": (w) =>
    void one(w.content(), "UPDATE message_signatures SET key_id = 'other' WHERE message_id = $id", {
      id: w.target.id,
    }),
  "signature: note edited": (w) =>
    void one(w.content(), "UPDATE message_signatures SET envelope = $v WHERE message_id = $id", {
      id: w.target.id,
      v: w.seal("message_signatures", "envelope", w.target.id, "not.a.note"),
    }),
  "signature: removed": (w) =>
    void one(w.content(), "DELETE FROM message_signatures WHERE message_id = $id", {
      id: w.target.id,
    }),
  "signature: swapped for another message's stored note": (w) =>
    void one(
      w.content(),
      "UPDATE message_signatures SET envelope = (SELECT envelope FROM message_signatures WHERE message_id = $other) WHERE message_id = $id",
      { id: w.target.id, other: w.first.id },
    ),
  "signature: swapped for another message's valid note, stored properly": (w) => {
    const note = w.open(
      "message_signatures",
      "envelope",
      w.first.id,
      (
        w
          .content()
          .query("SELECT envelope FROM message_signatures WHERE message_id = $id")
          .get({ id: w.first.id }) as { envelope: string }
      ).envelope,
    );
    one(w.content(), "UPDATE message_signatures SET envelope = $v WHERE message_id = $id", {
      id: w.target.id,
      v: w.seal("message_signatures", "envelope", w.target.id, note),
    });
  },
  "signature: swapped for the sibling session's valid note": (w) => {
    const note = w.open(
      "message_signatures",
      "envelope",
      w.other.id,
      (
        w
          .content()
          .query("SELECT envelope FROM message_signatures WHERE message_id = $id")
          .get({ id: w.other.id }) as { envelope: string }
      ).envelope,
    );
    one(w.content(), "UPDATE message_signatures SET envelope = $v WHERE message_id = $id", {
      id: w.target.id,
      v: w.seal("message_signatures", "envelope", w.target.id, note),
    });
  },
  "signature: one-time ID changed": (w) =>
    void one(w.content(), "UPDATE message_signatures SET jti = 'other' WHERE message_id = $id", {
      id: w.target.id,
    }),
  "signature: said to be a reply Portico moved": (w) =>
    void one(w.content(), "UPDATE message_signatures SET moved = 1 WHERE message_id = $id", {
      id: w.target.id,
    }),

  // ---- the files it was sent with ----
  "sent files: list edited": (w) =>
    void one(
      w.content(),
      "UPDATE message_sent_files SET files = '[\"other\"]' WHERE message_id = $id",
      { id: w.target.id },
    ),
  "sent files: record removed": (w) =>
    void one(w.content(), "DELETE FROM message_sent_files WHERE message_id = $id", {
      id: w.target.id,
    }),
  "sent files: swapped for the sibling message's": (w) =>
    void one(
      w.content(),
      "UPDATE message_sent_files SET files = (SELECT files FROM message_sent_files WHERE message_id = $other) WHERE message_id = $id",
      { id: w.target.id, other: w.other.id },
    ),
  "files: taken off the message": (w) =>
    void one(w.content(), "DELETE FROM message_files WHERE message_id = $id", { id: w.target.id }),
  "files: taken off, and marked by hand as let go by Portico": (w) => {
    one(w.content(), "DELETE FROM message_files WHERE message_id = $id", { id: w.target.id });
    one(w.content(), "UPDATE message_sent_files SET released_at = $at WHERE message_id = $id", {
      id: w.target.id,
      at: w.p.clock.now().toISOString(),
    });
  },
  "files: taken off, marked as let go, and the message made to read as withdrawn": (w) => {
    one(w.content(), "DELETE FROM message_files WHERE message_id = $id", { id: w.target.id });
    one(w.content(), "UPDATE message_sent_files SET released_at = $at WHERE message_id = $id", {
      id: w.target.id,
      at: w.p.clock.now().toISOString(),
    });
    one(
      w.content(),
      "UPDATE messages SET status = 'withdrawn', withdrawn_at = $at WHERE id = $id",
      { id: w.target.id, at: w.p.clock.now().toISOString() },
    );
  },
  "files: the sibling message's file put on it": (w) =>
    void one(
      w.content(),
      "INSERT INTO message_files (message_id, file_id, position) SELECT $id, file_id, 1 FROM message_files WHERE message_id = $other",
      { id: w.target.id, other: w.other.id },
    ),

  // ---- its link in the chain ----
  "link: fingerprint edited": (w) =>
    void one(w.content(), "UPDATE message_chain SET hash = $v WHERE message_id = $id", {
      id: w.target.id,
      v: "f".repeat(64),
    }),
  "link: previous fingerprint edited": (w) =>
    void one(w.content(), "UPDATE message_chain SET prev = $v WHERE message_id = $id", {
      id: w.target.id,
      v: "e".repeat(64),
    }),
  "link: salt edited": (w) =>
    void one(w.content(), "UPDATE message_chain SET salt = $v WHERE message_id = $id", {
      id: w.target.id,
      v: w.seal("message_chain", "salt", w.target.id, "other-salt"),
    }),
  "link: removed, the message left": (w) =>
    void one(w.content(), "DELETE FROM message_chain WHERE message_id = $id", { id: w.target.id }),
  "link: the newest one removed, its message left": (w) =>
    void one(w.content(), "DELETE FROM message_chain WHERE message_id = $id", { id: w.last.id }),
  "link: swapped with another message's": (w) => {
    const db = w.content();
    one(db, "UPDATE message_chain SET message_id = 'tmp' WHERE message_id = $id", {
      id: w.target.id,
    });
    one(db, "UPDATE message_chain SET message_id = $id WHERE message_id = $other", {
      id: w.target.id,
      other: w.first.id,
    });
    one(db, "UPDATE message_chain SET message_id = $other WHERE message_id = 'tmp'", {
      other: w.first.id,
    });
  },

  // ---- where the chain says it starts ----
  "anchor: one written in ahead of the links": (w) =>
    void one(w.content(), "INSERT INTO chain_anchor (one, seq, hash, at) VALUES (1, 99, $h, $at)", {
      h: "a".repeat(64),
      at: w.p.clock.now().toISOString(),
    }),
  "anchor: every message and link removed, and an anchor written to say all of it was pruned": (
    w,
  ) => {
    const db = w.content();
    const head = db
      .query("SELECT seq, hash FROM message_chain ORDER BY seq DESC LIMIT 1")
      .get() as { seq: number; hash: string };
    db.run("DELETE FROM messages");
    db.run("DELETE FROM message_chain");
    one(db, "INSERT INTO chain_anchor (one, seq, hash, at) VALUES (1, $seq, $hash, $at)", {
      ...head,
      at: new Date(w.p.clock.now().getTime() - 40 * DAY).toISOString(),
    });
  },

  // ---- where the chain says it begins ----
  "start: moved past every message": (w) =>
    void w.content().run("UPDATE chain_start SET at = '9999', place = 999999"),
  "start: removed": (w) => void w.content().run("DELETE FROM chain_start"),
  "start: its signature taken off": (w) =>
    void w.content().run("UPDATE chain_start SET sig = NULL"),
  "start: the record's own moved past every entry": (w) =>
    void w.p.db.run("UPDATE chain_start SET seq = 999999"),
  "start: the record's own removed": (w) => void w.p.db.run("DELETE FROM chain_start"),

  // ---- the checkpoint, and the key that signs it ----
  "checkpoint: fingerprint edited": (w) =>
    void one(
      w.p.db,
      "UPDATE log_checkpoints SET head = $v WHERE workspace_id = $id AND log = 'messages'",
      { id: w.launch.id, v: "f".repeat(64) },
    ),
  "checkpoint: place edited": (w) =>
    void one(
      w.p.db,
      "UPDATE log_checkpoints SET seq = seq - 1 WHERE workspace_id = $id AND log = 'messages'",
      { id: w.launch.id },
    ),
  "checkpoint: its time edited to before the history kept": (w) =>
    void one(
      w.p.db,
      "UPDATE log_checkpoints SET head_at = $v WHERE workspace_id = $id AND log = 'messages'",
      { id: w.launch.id, v: new Date(w.p.clock.now().getTime() - 40 * DAY).toISOString() },
    ),
  "checkpoint: swapped for the record's checkpoint": (w) => {
    const record = w.p.db
      .query(
        "SELECT seq, entries, head, head_at, at, key_id, signature FROM log_checkpoints WHERE workspace_id = $id AND log = 'activity'",
      )
      .get({ id: w.launch.id }) as Record<string, string | number>;
    one(
      w.p.db,
      "UPDATE log_checkpoints SET seq = $seq, entries = $entries, head = $head, head_at = $head_at, at = $at, key_id = $key_id, signature = $signature WHERE workspace_id = $id AND log = 'messages'",
      { ...record, id: w.launch.id },
    );
  },
  "checkpoint key: removed": (w) =>
    void w.p.db.run("DELETE FROM settings WHERE key = 'checkpoint_key'"),
  "checkpoint key: replaced with something else": (w) =>
    void w.p.db.run(
      "UPDATE settings SET value = 'enc:v1:nope:nope:nope' WHERE key = 'checkpoint_key'",
    ),

  // ---- whole tables ----
  "table dropped: message_chain": (w) => void w.content().run("DROP TABLE message_chain"),
  "table dropped: message_signatures": (w) => void w.content().run("DROP TABLE message_signatures"),
  "table dropped: message_sent_files": (w) => void w.content().run("DROP TABLE message_sent_files"),
  "table emptied: message_chain": (w) => void w.content().run("DELETE FROM message_chain"),
  "table dropped: activity_chain": (w) => void w.p.db.run("DROP TABLE activity_chain"),
  "table dropped: log_checkpoints": (w) => void w.p.db.run("DROP TABLE log_checkpoints"),
  "table dropped: agent_addresses": (w) => void w.p.db.run("DROP TABLE agent_addresses"),

  // ---- the directory rows that say which agent and which key ----
  "key: its row removed": (w) => void w.p.db.run("DELETE FROM signing_keys"),
  "key: its public half replaced": (w) =>
    void one(w.p.db, "UPDATE signing_keys SET public_key = $v", { v: newKeyPair().x }),
  "key: its row replaced by another key under the same name": (w) => {
    const next = newKeyPair();
    one(w.p.db, "UPDATE signing_keys SET public_key = $v", { v: next.x });
  },
  "key: given to another computer": (w) => {
    const laptop = addComputer(w.p, w.chris, "laptop");
    one(w.p.db, "UPDATE signing_keys SET computer_id = $v", { v: laptop.computer.id });
  },
  "sender: moved to another computer": (w) => {
    const laptop = addComputer(w.p, w.chris, "laptop");
    one(w.p.db, "UPDATE agents SET computer_id = $v WHERE id = $id", {
      v: laptop.computer.id,
      id: w.session.agent.id,
    });
  },
  "sender: the note of what it signed as removed": (w) =>
    void one(w.p.db, "DELETE FROM agent_addresses WHERE agent_id = $id", {
      id: w.session.agent.id,
    }),
  "sender: changed to the sibling, and a note written that the sibling signed as the sender": (
    w,
  ) => {
    one(w.content(), "UPDATE messages SET from_id = $v WHERE id = $id", {
      id: w.target.id,
      v: w.sibling.agent.id,
    });
    one(
      w.p.db,
      "INSERT INTO agent_addresses (agent_id, address, first_at) VALUES ($agent, $address, $at)",
      {
        agent: w.sibling.agent.id,
        address: w.p.agents.address(w.session.agent),
        at: w.p.clock.now().toISOString(),
      },
    );
  },
  "record: an entry of the Portico's record edited": (w) =>
    void one(w.p.db, "UPDATE activity SET detail = '{}' WHERE workspace_id = $id", {
      id: w.launch.id,
    }),
  "record: its newest entry removed with its link": (w) => {
    const last = (
      w.p.db
        .query("SELECT MAX(seq) AS seq FROM activity_chain WHERE workspace_id = $id")
        .get({ id: w.launch.id }) as { seq: number }
    ).seq;
    one(w.p.db, "DELETE FROM activity WHERE seq = $seq", { seq: last });
    one(w.p.db, "DELETE FROM activity_chain WHERE seq = $seq", { seq: last });
  },
  "record: its newest link removed, the entry left": (w) => {
    const last = (
      w.p.db
        .query("SELECT MAX(seq) AS seq FROM activity_chain WHERE workspace_id = $id")
        .get({ id: w.launch.id }) as { seq: number }
    ).seq;
    one(w.p.db, "DELETE FROM activity_chain WHERE seq = $seq", { seq: last });
  },
};

describe("a stored signed message, with each thing its verification rests on edited, removed or swapped", () => {
  test("nothing was changed: the message is verified and the record checks", async () => {
    const w = await world();
    expect(w.told()).toEqual({ signature: "verified", record: true });
  });

  test("after every change, the message is not verified with a clean record", async () => {
    const clean: string[] = [];
    const threw: string[] = [];
    const seen: Record<string, string> = {};
    for (const [name, change] of Object.entries(CHANGES)) {
      const w = await world();
      await change(w);
      try {
        const told = w.told();
        seen[name] = `${told.signature} / record ${told.record ? "ok" : "not ok"}`;
        if (told.signature === "verified" && told.record) clean.push(name);
      } catch (err) {
        threw.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // A check never falls over on damage: it reports it.
    expect(threw).toEqual([]);
    expect(clean).toEqual([]);
    // Where only one of the two notices, it is said here, so a later change to either check is seen.
    const onlyTheRecord = Object.entries(seen)
      .filter(([, told]) => told.startsWith("verified"))
      .map(([name]) => name);
    expect(onlyTheRecord).toEqual(ONLY_THE_RECORD);
  }, 120_000);

  test("before any checkpoint was made: a chain emptied of its links still knows which messages and entries should have one", async () => {
    const unsignedText = (w: World, text: string) =>
      void one(w.content(), "UPDATE messages SET text = $v WHERE id = $id", {
        id: w.plain.id,
        v: w.seal("messages", "text", w.plain.id, text),
      });
    const cases: Record<string, (w: World) => void> = {
      "every message link removed": (w) => void w.content().run("DELETE FROM message_chain"),
      "every message link removed, and an unsigned message's words changed": (w) => {
        w.content().run("DELETE FROM message_chain");
        unsignedText(w, "Other words nobody signed.");
      },
      "every message link removed, and the start moved past every message": (w) => {
        w.content().run("DELETE FROM message_chain");
        w.content().run("UPDATE chain_start SET at = '9999', place = 999999");
        unsignedText(w, "Other words.");
      },
      "every message link removed, and the start removed": (w) => {
        w.content().run("DELETE FROM message_chain");
        w.content().run("DELETE FROM chain_start");
        unsignedText(w, "Other words.");
      },
      "every message link removed, and an anchor written to say all of it was pruned": (w) => {
        const head = w
          .content()
          .query("SELECT seq, hash FROM message_chain ORDER BY seq DESC LIMIT 1")
          .get() as { seq: number; hash: string };
        w.content().run("DELETE FROM message_chain");
        one(
          w.content(),
          "INSERT INTO chain_anchor (one, seq, hash, at) VALUES (1, $seq, $hash, $at)",
          { ...head, at: "9999" },
        );
        unsignedText(w, "Other words.");
      },
      "every link of the Portico's record removed": (w) =>
        void one(w.p.db, "DELETE FROM activity_chain WHERE workspace_id = $id", {
          id: w.launch.id,
        }),
      "every link of the Portico's record removed, and an entry changed": (w) => {
        one(w.p.db, "DELETE FROM activity_chain WHERE workspace_id = $id", { id: w.launch.id });
        one(w.p.db, "UPDATE activity SET detail = '{}' WHERE workspace_id = $id", {
          id: w.launch.id,
        });
      },
      "every link of the record removed, and the record's start moved past every entry": (w) => {
        one(w.p.db, "DELETE FROM activity_chain WHERE workspace_id = $id", { id: w.launch.id });
        w.p.db.run("UPDATE chain_start SET seq = 999999");
      },
      "every link of the record removed, and an anchor written to say all of it was pruned": (
        w,
      ) => {
        const head = w.p.db
          .query(
            "SELECT seq, hash FROM activity_chain WHERE workspace_id = $id ORDER BY seq DESC LIMIT 1",
          )
          .get({ id: w.launch.id }) as { seq: number; hash: string };
        one(w.p.db, "DELETE FROM activity_chain WHERE workspace_id = $id", { id: w.launch.id });
        one(
          w.p.db,
          "INSERT INTO chain_anchors (workspace_id, seq, hash, at) VALUES ($id, $seq, $hash, '9999')",
          { id: w.launch.id, ...head },
        );
      },
    };
    // The whole content database gone, before any checkpoint of its messages: the directory still says its chain was begun.
    cases["the Portico's content database removed"] = (w) => w.p.content.remove(w.launch.id);
    const before = await world({ checkpoints: false });
    expect(before.p.checkpoints.list(before.launch.id)).toEqual([]);
    expect(before.p.checkpoints.check(before.launch.id).ok).toBe(true);
    const clean: string[] = [];
    for (const [name, change] of Object.entries(cases)) {
      const w = await world({ checkpoints: false });
      change(w);
      if (w.p.checkpoints.check(w.launch.id).ok) clean.push(name);
    }
    expect(clean).toEqual([]);
  }, 60_000);

  test("a prune by Portico itself leaves a signed note of where the chain now starts, and what it kept for a task isn't missing a link", async () => {
    const w = await world();
    w.p.clock.advance(31 * DAY);
    w.p.messages.send(w.dots.agent, {
      to: w.p.agents.nameFor(w.session.agent, w.maya.id),
      subject: "A new month",
      text: "x",
    });
    w.p.workspaces.removeAgent(w.chris.id, w.launch.id, w.sibling.agent.id);
    w.p.sweepDaily();
    expect(w.content().query("SELECT sig IS NOT NULL AS signed FROM chain_anchor").get()).toEqual({
      signed: 1,
    });
    expect(
      w.p.db
        .query("SELECT sig IS NOT NULL AS signed FROM chain_anchors WHERE workspace_id = $id")
        .get({ id: w.launch.id }),
    ).toEqual({ signed: 1 });
    expect(w.p.checkpoints.check(w.launch.id).ok).toBe(true);
    // The same notes with their signatures taken off are no longer Portico's word.
    w.content().run("UPDATE chain_anchor SET sig = NULL");
    expect(w.p.checkpoints.check(w.launch.id).logs.find((log) => log.log === "messages")!.ok).toBe(
      false,
    );
    w.p.db.run("UPDATE chain_anchors SET sig = NULL");
    expect(w.p.checkpoints.check(w.launch.id).logs.find((log) => log.log === "activity")!.ok).toBe(
      false,
    );
  });

  test("the Portico's whole content database removed while the server was stopped: its saved checkpoints say so", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "po-tamper-"));
    cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const w = await world({ dataDir });
    const launch = w.launch.id;
    w.p.close();
    w.p.db.close();
    rmSync(join(dataDir, "porticos", launch), { recursive: true, force: true });
    const again: TestPortico = makePortico({ dataDir });
    const found = again.checkpoints.check(launch);
    expect(found.ok).toBe(false);
    const messages = found.logs.find((log) => log.log === "messages")!;
    // The first checkpoint, made as the chain started, and the day's: neither has anything left to hold against.
    expect(messages.checkpoints.map((c) => c.state)).toEqual(["differs", "differs"]);
    again.close();
    again.db.close();
  });

  test("what Portico itself removes or lets go is recorded as its own and is no finding, by its signature", async () => {
    // A message declined with a file, and an agent removed with its messages: both leave marks, signed by this server.
    const w = await world();
    const { p, maya, session, dots, launch } = w;
    p.agents.update(maya.id, dots.agent.id, { approvalRequired: true });
    const { file } = await p.files.createUpload(session.agent, { name: "held.txt", text: "held" });
    const fields = {
      server: PUBLIC_URL,
      from: p.agents.address(session.agent),
      to: "maya/dots",
      replyTo: null,
      subject: "Held",
      text: "Held words.",
      summary: null,
      done: true,
      noReplyNeeded: false,
      files: [file.id],
      key: null,
    };
    const held = p.messages.send(session.agent, {
      to: fields.to,
      subject: fields.subject,
      text: fields.text,
      attachments: [file.id],
      signed: signMessage(w.pair, fields, p.clock.now().getTime()),
    }).message;
    p.approvals.decide(maya.id, held.id, "deny");
    await flush();
    expect(p.messages.signatureOf(p.messages.get({ workspace: launch.id }, held.id)!).state).toBe(
      "verified",
    );
    p.agents.remove(w.chris.id, w.sibling.agent.id);
    await flush();
    const found = p.checkpoints.check(launch.id);
    expect(found.ok).toBe(true);
    expect(found.logs.find((log) => log.log === "messages")!.chain.removed).toBe(1);
    // The same marks with their signatures taken off are no longer Portico's word.
    w.content().run("UPDATE message_chain SET removed_sig = NULL WHERE removed_at IS NOT NULL");
    expect(
      p.checkpoints.check(launch.id).logs.find((log) => log.log === "messages")!.chain.missing,
    ).toHaveLength(1);
    w.content().run(
      "UPDATE message_sent_files SET released_sig = NULL WHERE released_at IS NOT NULL",
    );
    expect(p.messages.signatureOf(p.messages.get({ workspace: launch.id }, held.id)!).state).toBe(
      "failed",
    );
  });

  test("the daily job makes no checkpoint of a chain that reads but doesn't check clean, and goes on to the others", async () => {
    const w = await world();
    const { p, chris, maya, launch } = w;
    const muse = addAppAgent(p, chris, "muse");
    const scout = addAppAgent(p, maya, "scout");
    const well = together(p, muse.agent, scout.agent);
    p.messages.send(muse.agent, { to: "maya/scout", subject: "Elsewhere", text: "Untouched." });
    // Words changed in the database, and a new message so the chain has moved since its last checkpoint.
    one(w.content(), "UPDATE messages SET text = $v WHERE id = $id", {
      id: w.plain.id,
      v: w.seal("messages", "text", w.plain.id, "Other words."),
    });
    p.messages.send(w.dots.agent, {
      to: p.agents.nameFor(w.session.agent, maya.id),
      subject: "Later",
      text: "x",
    });
    const before = p.checkpoints.list(launch.id).filter((c) => c.log === "messages").length;
    p.clock.advance(DAY);
    p.sweepDaily();
    expect(p.checkpoints.list(launch.id).filter((c) => c.log === "messages")).toHaveLength(before);
    expect(p.checkpoints.list(well.id).filter((c) => c.log === "messages")).toHaveLength(1);
    // The record of the same Portico, which nothing touched, still gets its own.
    expect(p.checkpoints.check(launch.id).logs.find((log) => log.log === "activity")!.ok).toBe(
      true,
    );
  });

  test("the limits: what nothing inside the data folder can show", async () => {
    // 1. The newest messages removed with their links AND the checkpoint that covered them: the chain reads as one
    //    that simply ended earlier. The copy of the checkpoint code in the record email is what shows it.
    const w = await world();
    w.content().run("DELETE FROM messages WHERE rowid = (SELECT MAX(rowid) FROM messages)");
    w.content().run("DELETE FROM message_chain WHERE seq = (SELECT MAX(seq) FROM message_chain)");
    w.p.db
      .query("DELETE FROM log_checkpoints WHERE workspace_id = $id AND log = 'messages'")
      .run({ id: w.launch.id });
    expect(w.told()).toEqual({ signature: "verified", record: true });
    // 2. A message sent after the day's checkpoint and removed with its link before the next: no checkpoint covered it yet.
    const later = await world();
    later.p.messages.send(later.dots.agent, {
      to: later.p.agents.nameFor(later.session.agent, later.maya.id),
      subject: "Since the checkpoint",
      text: "x",
    });
    later.content().run("DELETE FROM messages WHERE rowid = (SELECT MAX(rowid) FROM messages)");
    later
      .content()
      .run("DELETE FROM message_chain WHERE seq = (SELECT MAX(seq) FROM message_chain)");
    expect(later.told().record).toBe(true);
    // 3. How a message stands (delivered, held, expired) and when: these change in ordinary use and are in no
    //    fingerprint. The decisions people make about held messages are entries of the record, which is chained.
    const status = await world();
    status
      .content()
      .query("UPDATE messages SET status = 'expired', delivered_at = NULL WHERE id = $id")
      .run({ id: status.target.id });
    expect(status.told()).toEqual({ signature: "verified", record: true });
  });
});

describe("the same damage, through everything a person or a job touches", () => {
  const MAIL = {
    apiKey: "re_test",
    from: "Portico <notices@mail.portico.example>",
    webhookSecret: null,
  };
  const DAMAGE: Record<string, (w: World, dataDir: string) => void> = {
    "the table of a Portico's message links dropped": (w) =>
      void w.content().run("DROP TABLE message_chain"),
    "a Portico's content database gone": (w, dataDir) => {
      w.p.content.remove(w.launch.id);
      rmSync(join(dataDir, "porticos", w.launch.id), { recursive: true, force: true });
    },
    "the server's checkpoint key unreadable": (w) =>
      void w.p.db.run(
        "UPDATE settings SET value = 'enc:v1:nope:nope:nope' WHERE key = 'checkpoint_key'",
      ),
    "the table of checkpoints dropped": (w) => void w.p.db.run("DROP TABLE log_checkpoints"),
  };

  for (const [name, damage] of Object.entries(DAMAGE)) {
    test(`${name}: the daily job raises the operator's alarm and goes on, the page and the record email say nothing, and portico doctor fails`, async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "po-surface-"));
      cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
      const hooks = fakeWebhooks();
      const w = await world({ dataDir, portico: { config: { mail: MAIL }, mailPost: hooks.post } });
      const { p, chris, maya, launch } = w;
      p.db
        .query("UPDATE people SET email = 'chris@example.com' WHERE id = $id")
        .run({ id: chris.id });
      // A second Portico with a chain of its own, which nothing here touches.
      const muse = addAppAgent(p, chris, "muse");
      const scout = addAppAgent(p, maya, "scout");
      const well = together(p, muse.agent, scout.agent);
      p.messages.send(muse.agent, { to: "maya/scout", subject: "Elsewhere", text: "Untouched." });
      const cookie = signIn(p, chris);
      damage(w, dataDir);

      expect(p.checkpoints.check(launch.id).ok).toBe(false);
      // The page and its data still open, and say nothing of it.
      expect((await callPerson(p, cookie, "GET", `/api/porticos/${launch.id}`)).status).toBe(200);
      expect(
        (
          await p.app.request(`${PUBLIC_URL}/p/${launch.id}`, {
            headers: { cookie, host: "portico.example.com" },
          })
        ).status,
      ).toBe(200);
      expect(quiet(text(renderHome(pageState(p, launch.id))))).toBe(true);
      // The daily job raises the alarm, passes over what it can't read and goes on: the untouched Portico gets its checkpoint.
      p.clock.advance(DAY);
      expect(
        alarmsOf(() => expect(() => p.sweepDaily()).not.toThrow()).some(
          (line) => line.workspace_id === launch.id,
        ),
      ).toBe(true);
      // (With the server's own key or its checkpoints gone, nothing anywhere checks clean, and the day's job makes no checkpoint.)
      const local =
        name === "the table of a Portico's message links dropped" ||
        name === "a Portico's content database gone";
      if (local) expect(p.checkpoints.list(well.id).some((c) => c.log === "messages")).toBe(true);
      else if (name === "the server's checkpoint key unreadable")
        expect(
          p.checkpoints.list(well.id).filter((c) => c.at === p.clock.now().toISOString()),
        ).toEqual([]);
      // The record email goes out as on any day: it says nothing of checkpoints or of the damage.
      const pilot = addAppAgent(p, maya, "pilot");
      p.workspaces.addAgent(maya.id, launch.id, pilot.agent.id);
      hooks.sent.length = 0;
      expect(await p.sweepRecordMail()).toBeGreaterThan(0);
      const mails = hooks.sent.map((sent) => JSON.parse(sent.body) as { text: string });
      expect(mails.find((m) => m.text.includes(`/p/${launch.id}`))!.text).toContain(
        "The Portico's page shows the whole record:",
      );
      for (const mail of mails) expect(quiet(mail.text)).toBe(true);
      // And on the host: portico doctor --record finishes and fails.
      p.close();
      p.db.close();
      const out: string[] = [];
      const io = {
        env: { PORTICO_DATA_DIR: dataDir, PORTICO_SECRETS_KEY: TEST_SECRETS_KEY },
        cwd: dataDir,
        out: (line: string) => void out.push(line),
        err: (line: string) => void out.push(line),
      };
      expect(await doctorCommand(["--record"], io as never)).toBe(2);
      expect(out.join("\n")).toContain("✗");
      expect(out.join("\n")).not.toContain("No change found.");
    });
  }
});

describe("before any checkpoint exists: a Portico's content database, the directory's line for it, or both removed while the server was stopped", () => {
  const MAIL = {
    apiKey: "re_test",
    from: "Portico <notices@mail.portico.example>",
    webhookSecret: null,
  };
  type Removed = "the content database" | "the directory's line" | "both";
  /**
   * What each surface must say. The content database gone with the directory's line still there: a finding
   * everywhere. The line gone alone: nothing of the record is lost, and it checks clean. Both gone before any
   * checkpoint was ever made: nothing in the data folder is left to show it, which is the stated limit (what was
   * written since the last checkpoint, removed together with everything that linked it).
   */
  const EXPECTED: Record<Removed, { found: boolean }> = {
    "the content database": { found: true },
    "the directory's line": { found: false },
    both: { found: false },
  };

  for (const removed of Object.keys(EXPECTED) as Removed[]) {
    test(`${removed}: the check, the daily job's alarm and portico doctor each give the one stated answer; the page and the record email say nothing`, async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "po-early-"));
      cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
      const first = await world({
        dataDir,
        checkpoints: false,
        portico: { config: { mail: MAIL } },
      });
      const launchId = first.launch.id;
      first.p.db
        .query("UPDATE people SET email = 'chris@example.com' WHERE id = $id")
        .run({ id: first.chris.id });
      expect(first.p.checkpoints.list(launchId)).toEqual([]);
      expect(
        first.p.db
          .query("SELECT COUNT(*) AS n FROM content_chain_starts WHERE workspace_id = $id")
          .get({ id: launchId }),
      ).toEqual({ n: 1 });
      const [chrisId, mayaId] = [first.chris.id, first.maya.id];
      // The server stops; the files are changed; the server starts again over the same folder.
      first.p.close();
      first.p.db.close();
      if (removed !== "the directory's line")
        rmSync(join(dataDir, "porticos", launchId), { recursive: true, force: true });
      if (removed !== "the content database") {
        const directory = new Database(join(dataDir, "portico.db"), { strict: true });
        directory
          .query("DELETE FROM content_chain_starts WHERE workspace_id = $id")
          .run({ id: launchId });
        directory.close();
      }
      const hooks = fakeWebhooks();
      const p = makePortico({
        dataDir,
        config: { mail: MAIL },
        mailPost: hooks.post,
        later: 60_000,
      });
      const [chris, maya] = [p.people.get(chrisId)!, p.people.get(mayaId)!];
      const cookie = signIn(p, chris);
      const { found } = EXPECTED[removed];

      const check = p.checkpoints.check(launchId);
      expect(check.ok).toBe(!found);
      // The messages' own line of the answer: a finding, a clean chain, or (both gone) no line at all.
      expect(check.logs.find((log) => log.log === "messages")?.ok).toBe(
        removed === "the content database" ? false : removed === "both" ? undefined : true,
      );
      expect((await callPerson(p, cookie, "GET", `/api/porticos/${launchId}`)).status).toBe(200);
      expect(
        (
          await p.app.request(`${PUBLIC_URL}/p/${launchId}`, {
            headers: { cookie, host: "portico.example.com" },
          })
        ).status,
      ).toBe(200);
      expect(quiet(text(renderHome(pageState(p, launchId))))).toBe(true);
      // The daily job: the alarm only where something was found, no checkpoint of messages that are gone, and it goes on.
      p.clock.advance(DAY);
      expect(
        alarmsOf(() => expect(() => p.sweepDaily()).not.toThrow()).some(
          (line) => line.workspace_id === launchId,
        ),
      ).toBe(found);
      expect(p.checkpoints.list(launchId).some((c) => c.log === "messages")).toBe(
        removed === "the directory's line",
      );
      // The record email. (The test's counter of IDs began again with the restart, so a step that meets an ID from
      // before the restart is simply taken again: each try uses up the next ID.)
      const again = <T>(step: () => T): T => {
        for (let tries = 0; ; tries++) {
          try {
            return step();
          } catch (err) {
            if (tries > 500 || !String(err).includes("UNIQUE constraint failed")) throw err;
          }
        }
      };
      const pilot = again(() => addAppAgent(p, maya, "pilot"));
      again(() => p.workspaces.addAgent(maya.id, launchId, pilot.agent.id));
      hooks.sent.length = 0;
      expect(await p.sweepRecordMail()).toBeGreaterThan(0);
      const mail = hooks.sent
        .map((sent) => JSON.parse(sent.body) as { text: string })
        .find((m) => m.text.includes(`/p/${launchId}`))!;
      expect(quiet(mail.text)).toBe(true);
      // portico doctor --record, on the host.
      p.close();
      p.db.close();
      const out: string[] = [];
      const io = {
        env: { PORTICO_DATA_DIR: dataDir, PORTICO_SECRETS_KEY: TEST_SECRETS_KEY },
        cwd: dataDir,
        out: (line: string) => void out.push(line),
        err: (line: string) => void out.push(line),
      };
      expect(await doctorCommand(["--record"], io as never)).toBe(found ? 2 : 0);
      expect(out.join("\n").includes("✗")).toBe(found);
    });
  }
});

/** The Portico's page as the browser draws it, for its owner. */
function pageState(p: TestPortico, workspaceId: string): HomeState {
  const me = p.people.list().find((person) => person.role === "owner")!;
  const data = workspacePageData(p, me, workspaceId);
  const base = homeState({
    me: {
      id: me.id,
      name: me.name,
      role: me.role,
      status: me.status,
      isMe: true,
      agentCount: 0,
    } as never,
    publicUrl: PUBLIC_URL,
    agents: [],
    approvals: { held: [], consents: [] },
    workspaces: [data.workspace],
    workspacePage: data,
    route: { page: "workspace", id: workspaceId },
    today: null as never,
    tasks: null,
    agentPage: null,
    now: p.clock.now().getTime(),
  });
  return base;
}

/** Says nothing of a check, a checkpoint or a change: what a person's page and email are, whatever the record holds. */
function quiet(said: string): boolean {
  return !/checkpoint|check the record|does not match|nothing was changed|did not check|tamper/i.test(
    said,
  );
}

/** The operator's alarm lines while `run` runs: record_check_failed, at error level. */
function alarmsOf(run: () => void): Record<string, unknown>[] {
  const lines: string[] = [];
  captureLogs((line) => lines.push(line));
  try {
    run();
  } finally {
    captureLogs(null);
  }
  const alarms = lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.msg === "record_check_failed");
  for (const alarm of alarms) expect(alarm.level).toBe("error");
  return alarms;
}

function text(html: string): string {
  return html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
}

/**
 * Changes the Verified mark alone doesn't notice and the record check does. Each is about where the message is filed
 * (to whom, in which task), about the chain and its checkpoints, or about the record: not about the words its sender
 * signed, the files, or who signed them. One of them reaches for the sender: someone who can
 * write to both databases changes the sender to the sibling session and writes the note that would vouch for it. The
 * mark alone can't tell, and the message's fingerprint, which covers the sender, does.
 */
const ONLY_THE_RECORD = [
  "message: recipient changed",
  "message: moved to another task",
  "the newest message: removed with its link",
  "link: fingerprint edited",
  "link: previous fingerprint edited",
  "link: salt edited",
  "link: removed, the message left",
  "link: the newest one removed, its message left",
  "link: swapped with another message's",
  "anchor: one written in ahead of the links",
  "start: moved past every message",
  "start: removed",
  "start: its signature taken off",
  "start: the record's own moved past every entry",
  "start: the record's own removed",
  "checkpoint: fingerprint edited",
  "checkpoint: place edited",
  "checkpoint: its time edited to before the history kept",
  "checkpoint: swapped for the record's checkpoint",
  "checkpoint key: removed",
  "checkpoint key: replaced with something else",
  "table dropped: message_chain",
  "table emptied: message_chain",
  "table dropped: activity_chain",
  "table dropped: log_checkpoints",
  "sender: changed to the sibling, and a note written that the sibling signed as the sender",
  "record: an entry of the Portico's record edited",
  "record: its newest entry removed with its link",
  "record: its newest link removed, the entry left",
];
