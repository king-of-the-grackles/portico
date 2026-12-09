import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  BACKUP_KEEP_MS,
  backupDue,
  backupOf,
  backupPath,
  CONTENT,
  CONTENT_VERSION,
  DIRECTORY,
  openDb,
  prepare,
  pruneBackups,
  SCHEMA_VERSION,
} from "../src/db";
import { DIRECTORY_MIGRATIONS } from "../src/migrations";
import { captureLogs } from "../src/log";
import { startServer } from "../src/server";
import { addAppAgent, addOwner, DAY, makePortico, T0, testConfig } from "./helpers";

const tempDir = () => mkdtempSync(join(tmpdir(), "portico-backups-"));
const copies = (folder: string) =>
  readdirSync(folder)
    .filter((name) => name.endsWith(".bak"))
    .sort();
/** A copy beside the file, as an upgrade names it, holding nothing: the sweep goes by the name alone. */
const copyAt = (path: string, version: number, at: Date) => {
  const to = backupPath(path, version, at);
  writeFileSync(to, "");
  return basename(to);
};

describe("copies made before an upgrade", () => {
  test("the rule reads back the name an upgrade gives a copy, and no other name", () => {
    const at = new Date("2026-10-20T08:09:10.123Z");
    expect(backupOf(basename(backupPath("/data/portico.db", 204, at)), "portico.db")).toEqual({
      version: 204,
      at,
    });
    expect(
      backupOf(basename(backupPath("/data/porticos/w1/content.db", 1, at)), "content.db"),
    ).toEqual({ version: 1, at });
    for (const name of [
      "portico.db.bak",
      "portico.db.v204-garbage.bak",
      "portico.db.v204-2026-10-20T08-09-10-123Z.bak.part",
      "content.db.v1-2026-10-20T08-09-10-123Z.bak",
      "portico.db",
    ]) {
      expect(backupOf(name, "portico.db")).toBeNull();
    }
  });

  test("a copy is due once the database beside it is at the current version past the copy's, and the copy is 7 days old", () => {
    expect(BACKUP_KEEP_MS).toBe(7 * DAY);
    const now = new Date(T0.getTime() + 30 * DAY);
    const old = new Date(now.getTime() - BACKUP_KEEP_MS);
    expect(
      backupDue(
        { kind: DIRECTORY, version: SCHEMA_VERSION - 1, at: old },
        { version: SCHEMA_VERSION },
        now,
      ),
    ).toBe(true);
    expect(
      backupDue(
        { kind: DIRECTORY, version: SCHEMA_VERSION - 1, at: new Date(old.getTime() + 1) },
        { version: SCHEMA_VERSION },
        now,
      ),
    ).toBe(false);
    // The upgrade didn't go through, or hasn't run: every copy stays.
    expect(
      backupDue(
        { kind: DIRECTORY, version: SCHEMA_VERSION - 2, at: old },
        { version: SCHEMA_VERSION - 1 },
        now,
      ),
    ).toBe(false);
    expect(
      backupDue(
        { kind: DIRECTORY, version: SCHEMA_VERSION, at: old },
        { version: SCHEMA_VERSION },
        now,
      ),
    ).toBe(false);
    // Each kind by its own current version: a content database's copies, including the one #42's upgrade left.
    expect(
      backupDue({ kind: CONTENT, version: 1, at: old }, { version: CONTENT_VERSION }, now),
    ).toBe(true);
    expect(
      backupDue({ kind: CONTENT, version: 1, at: old }, { version: SCHEMA_VERSION }, now),
    ).toBe(false);
  });

  test("pruneBackups deletes the due copies of its own file and nothing else in the folder", () => {
    const folder = tempDir();
    const path = join(folder, "portico.db");
    const db = openDb(path);
    const now = new Date();
    const due = copyAt(path, SCHEMA_VERSION - 1, new Date(now.getTime() - 8 * DAY));
    const dueToo = copyAt(path, SCHEMA_VERSION - 3, new Date(now.getTime() - 90 * DAY));
    const recent = copyAt(path, SCHEMA_VERSION - 1, new Date(now.getTime() - 6 * DAY));
    const otherFile = copyAt(join(folder, "content.db"), 1, new Date(now.getTime() - 30 * DAY));
    for (const name of ["portico.db.bak", "portico.db.v1-notes.bak", "notes.txt"])
      writeFileSync(join(folder, name), "");
    expect(pruneBackups(db, path, DIRECTORY, now)).toBe(2);
    expect(copies(folder)).toEqual(
      [otherFile, "portico.db.bak", "portico.db.v1-notes.bak", recent].sort(),
    );
    expect(existsSync(join(folder, "notes.txt"))).toBe(true);
    expect([due, dueToo].some((name) => existsSync(join(folder, name)))).toBe(false);
    db.close();

    // A database that didn't reach the current version keeps every copy.
    const behindFolder = tempDir();
    const behindPath = join(behindFolder, "portico.db");
    const behind = new Database(behindPath, { strict: true });
    prepare(behind, { migrations: DIRECTORY_MIGRATIONS.slice(0, 4) });
    const kept = copyAt(behindPath, 203, new Date(now.getTime() - 30 * DAY));
    expect(pruneBackups(behind, behindPath, DIRECTORY, now)).toBe(0);
    expect(copies(behindFolder)).toEqual([kept]);
    behind.close();
  });

  test("a Portico's sweep covers the directory and each Portico's content database, by the Portico's clock", async () => {
    const dataDir = tempDir();
    const p = makePortico({ dataDir });
    const chris = await addOwner(p);
    const muse = addAppAgent(p, chris, "muse");
    addAppAgent(p, chris, "grok");
    p.messages.send(muse.agent, { to: "grok", subject: "Hello", text: "x" });
    // The one Portico the message went through has a content database now.
    const [workspaceId] = readdirSync(join(dataDir, "porticos"));
    const contentPath = join(dataDir, "porticos", workspaceId!, "content.db");
    expect(existsSync(contentPath)).toBe(true);
    const day = (n: number) => new Date(T0.getTime() - n * DAY);
    copyAt(join(dataDir, "portico.db"), SCHEMA_VERSION - 1, day(8));
    const directoryRecent = copyAt(join(dataDir, "portico.db"), SCHEMA_VERSION - 1, day(6));
    copyAt(contentPath, 1, day(8));
    const contentRecent = copyAt(contentPath, 1, day(1));
    const lines: string[] = [];
    captureLogs((line) => lines.push(line));
    try {
      expect(p.sweepBackups()).toBe(2);
    } finally {
      captureLogs(null);
    }
    expect(copies(dataDir)).toEqual([directoryRecent]);
    expect(copies(join(dataDir, "porticos", workspaceId!))).toEqual([contentRecent]);
    expect(
      lines.some((line) => line.includes('"msg":"db_backups_swept"') && line.includes('"count":2')),
    ).toBe(true);
    p.clock.advance(7 * DAY);
    expect(p.sweepBackups()).toBe(2);
    expect(copies(dataDir)).toEqual([]);
    expect(copies(join(dataDir, "porticos", workspaceId!))).toEqual([]);
    p.close();
    p.db.close();
  });

  test("a server leaves every copy alone as it starts: the sweep waits until it has served for an hour", () => {
    const dataDir = tempDir();
    const dbPath = join(dataDir, "portico.db");
    openDb(dbPath).close();
    const old = copyAt(dbPath, SCHEMA_VERSION - 1, new Date(Date.now() - 30 * DAY));
    const running = startServer(testConfig({ dbPath, dataDir }), { port: 0 });
    try {
      expect(copies(dataDir)).toEqual([old]);
      // The sweep it runs later deletes the copy.
      expect(running.portico.sweepBackups()).toBe(1);
      expect(copies(dataDir)).toEqual([]);
    } finally {
      running.stop();
    }
  });
});
