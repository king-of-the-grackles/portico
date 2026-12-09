import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { ConfigError, hostUrl, parseEnv } from "../config";
import { checkMessageLinks } from "../core/chain";
import { Checkpoints, type LogCheck, type RecordCheck } from "../core/checkpoints";
import { Content } from "../core/content";
import { SECRETS_KEY_MISSING, Secrets } from "../core/secrets";
import type { PorticoConfig } from "../core/types";
import { DIRECTORY, openReadOnly } from "../db";
import { errorName } from "../log";
import type { CliIo } from "./io";
import { startupProblem } from "./serve";

export interface DoctorDeps {
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  timeoutMs?: number;
}

/** The public URL confirmed at setup, when this computer has Portico's database. Null when it can't be read. */
function savedPublicUrl(path: string): string | null {
  if (!existsSync(path)) return null;
  try {
    const db = new Database(path, { readonly: true });
    try {
      const row = db.query("SELECT value FROM settings WHERE key = 'public_url'").get() as {
        value: string;
      } | null;
      return row?.value ?? null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/** Why a request got no answer: the HTTP status, or the error's code or class name (never its message). */
function reason(err: unknown): string {
  if (err instanceof Response) return `HTTP ${err.status}`;
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Za-z_]+$/.test(code) ? code : errorName(err);
}

/** The versions at which the directory and a Portico's content began to be chained (migrations.ts). */
const CHAINED_DIRECTORY_VERSION = 208;
const CHAINED_CONTENT_VERSION = 4;

/** One chain's result in a line. Numbers only. */
function chainLine(name: string, log: LogCheck): string {
  const { chain } = log;
  const differ = log.checkpoints.filter(
    (c) => c.state === "differs" || c.state === "unsigned",
  ).length;
  const found = [
    chain.broken.length > 0
      ? `${chain.broken.length} out of order (first at entry ${chain.broken[0]})`
      : "",
    chain.unlinked > 0 ? `${chain.unlinked} written since the chain began with no link in it` : "",
    chain.anchorAhead
      ? "the note of where the chain starts is ahead of links the chain still has"
      : "",
    chain.changed.length > 0
      ? `${chain.changed.length} changed after being written (first at entry ${chain.changed[0]})`
      : "",
    chain.missing.length > 0
      ? `${chain.missing.length} gone that Portico did not remove (first at entry ${chain.missing[0]})`
      : "",
    differ > 0 ? `${differ} of ${log.checkpoints.length} checkpoints no longer match` : "",
  ].filter(Boolean);
  return found.length === 0
    ? `✓ ${name}: ${chain.entries} ${chain.entries === 1 ? "entry" : "entries"} in order, ${log.checkpoints.length} ${log.checkpoints.length === 1 ? "checkpoint matches" : "checkpoints match"}.`
    : `✗ ${name}: ${found.join("; ")}.`;
}

/**
 * `portico doctor --record`, run on the host with the same settings as `portico serve`: checks the chained record
 * (core/chain.ts) in the data folder. The server's own record and each Portico's record are read whole and held
 * against their fingerprints and checkpoints. A Portico's messages are checked link by link; their words are checked
 * against their fingerprints by the running server's daily check, which holds the Portico's key and logs
 * record_check_failed at error level. Changes nothing. Prints counts and places only: never a name or a word of content.
 */
function recordCheck(io: CliIo): number {
  let config: PorticoConfig;
  try {
    config = parseEnv(io.env, "");
    if (config.secretsKey === null) throw new ConfigError([SECRETS_KEY_MISSING]);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    io.err(err.message);
    return 1;
  }
  const dbPath = resolve(io.cwd, config.dbPath);
  if (!existsSync(dbPath)) {
    io.err(
      `No Portico database at ${config.dbPath}. Set PORTICO_DATA_DIR to the data folder Portico uses.`,
    );
    return 1;
  }
  let db: ReturnType<typeof openReadOnly>;
  try {
    // To look only: the folder isn't upgraded, so the version before this one still opens it afterwards.
    db = openReadOnly(DIRECTORY, dbPath);
  } catch (err) {
    const problem = startupProblem(err, config);
    if (!problem) throw err;
    io.err(problem);
    return 1;
  }
  const has = (target: typeof db, table: string) =>
    target
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = $table")
      .get({ table }) !== null;
  const versionOf = (target: typeof db) =>
    (target.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  // From before the chain by its version, never by a table being absent: a chain that was taken out is a finding.
  const chainTables = ["activity_chain", "log_checkpoints", "chain_anchors"];
  // A version from before the chain with the chain's tables in the folder: the version was set back.
  if (versionOf(db) < CHAINED_DIRECTORY_VERSION && chainTables.some((table) => has(db, table))) {
    db.close();
    io.out(
      "✗ This data folder says it is from before the chained record, and holds the chained record's tables: its version was set back.",
    );
    io.out(
      "  Next: keep the data folder as it is, and compare it with a copy of the folder from before.",
    );
    return 2;
  }
  // With no trace of a chain at all, a folder from before is just that. (A folder put back to before the chain whole,
  // tables and all, is beyond what anything in the folder can show.)
  if (versionOf(db) < CHAINED_DIRECTORY_VERSION) {
    db.close();
    io.out(
      "This data folder is from before the chained record, so there is nothing to check yet. The record is chained from the first start of a Portico with this version.",
    );
    return 0;
  }
  if (!chainTables.every((table) => has(db, table))) {
    db.close();
    io.out(
      "✗ The chained record's own tables are gone from this data folder, which no Portico does.",
    );
    io.out(
      "  Next: keep the data folder as it is, and compare it with a copy of the folder from before.",
    );
    return 2;
  }
  const content = new Content({
    directory: db,
    dataDir: resolve(io.cwd, config.dataDir),
    readOnly: true,
  });
  try {
    // A Portico whose content nothing has opened since the upgrade has no chain of messages yet: told by its version.
    const links = (workspaceId: string) => {
      const found = content.find(workspaceId)?.db ?? null;
      return found && has(found, "message_chain") && has(found, "chain_anchor") ? found : null;
    };
    /** A chain of messages that should be there and isn't: the content is at a chained version, checkpoints of the chain exist, or the directory says it was begun. */
    const chainGone = (workspaceId: string): boolean => {
      const found = content.find(workspaceId)?.db ?? null;
      const checkpointed =
        db
          .query(
            "SELECT 1 FROM log_checkpoints WHERE workspace_id = $workspaceId AND log = 'messages'",
          )
          .get({ workspaceId }) !== null;
      // No content database at all: gone if checkpoints of its chain exist, or the directory's line says the chain was begun.
      if (!found)
        return (
          checkpointed ||
          (has(db, "content_chain_starts") &&
            db
              .query("SELECT 1 FROM content_chain_starts WHERE workspace_id = $workspaceId")
              .get({ workspaceId }) !== null)
        );
      return (
        links(workspaceId) === null && (versionOf(found) >= CHAINED_CONTENT_VERSION || checkpointed)
      );
    };
    const checkpoints = new Checkpoints({
      db,
      secrets: Secrets.from(config.secretsKey!, config.secretsKeyOld),
      publicUrl: () => config.publicUrl ?? "",
      messages: {
        chainHead: () => null,
        chainAt: (workspaceId, seq) =>
          (
            links(workspaceId)
              ?.query("SELECT hash FROM message_chain WHERE seq = $seq")
              .get({ seq }) as { hash: string } | null
          )?.hash ?? null,
        chainAnchor: (workspaceId) =>
          (
            links(workspaceId)?.query("SELECT seq FROM chain_anchor WHERE one = 1").get() as {
              seq: number;
            } | null
          )?.seq ?? 0,
        checkChain: (workspaceId) => {
          const found = links(workspaceId);
          return found
            ? checkMessageLinks(
                found,
                (id, at, signature) =>
                  checkpoints.marks.verify("removed", workspaceId, id, at, signature),
                (kind, subject, at, signature) =>
                  checkpoints.marks.verify(kind, workspaceId, subject, at, signature),
              )
            : null;
        },
      },
    });
    let ok = true;
    const say = (name: string, check: RecordCheck) => {
      for (const log of check.logs) {
        io.out(chainLine(`${name}, ${log.log === "activity" ? "record" : "message links"}`, log));
        ok &&= log.ok;
      }
    };
    say("The server's own record", checkpoints.check(null));
    const porticos = db.query("SELECT id FROM workspaces ORDER BY created_at, id").all() as {
      id: string;
    }[];
    porticos.forEach(({ id }, i) => {
      say(`Portico ${i + 1} of ${porticos.length}`, checkpoints.check(id));
      if (chainGone(id)) {
        io.out(
          `✗ Portico ${i + 1} of ${porticos.length}, message links: the chain of its messages is gone, which no Portico does.`,
        );
        ok = false;
      }
    });
    io.out(
      ok
        ? "No change found. A message's words are checked against its fingerprint by the running server once a day; a change shows in its log as record_check_failed."
        : "Something does not match. Next: keep the data folder as it is until you know why, and compare it with a copy of the folder from before.",
    );
    return ok ? 0 : 2;
  } finally {
    content.close();
    db.close();
  }
}

/**
 * What /healthz says beyond ok and commit: the schema numbers, then the names of the start's warnings. A Portico from
 * before these fields gives no lines.
 */
function healthLines(body: unknown): string[] {
  const { schema, content_schema, warnings } = (body ?? {}) as {
    schema?: unknown;
    content_schema?: unknown;
    warnings?: unknown;
  };
  const lines: string[] = [];
  if (typeof schema === "number" && typeof content_schema === "number")
    lines.push(`Schema ${schema}, content schema ${content_schema}.`);
  // Only names as Portico writes them reach the terminal, whatever server answered.
  const names = Array.isArray(warnings)
    ? warnings.filter((w): w is string => typeof w === "string" && /^[a-z0-9_]{1,64}$/.test(w))
    : [];
  if (names.length > 0)
    lines.push(
      `Warnings at start: ${names.join(", ")}. The server's log says what to do about each.`,
    );
  return lines;
}

/**
 * `portico doctor`: checks that Portico answers at its public URL (/healthz) and that setup is done (before setup, a
 * signed-out GET /api/me answers 503 setup_required; after, 401). Each failure ends with the next step.
 */
export async function doctorCommand(
  args: string[],
  io: CliIo,
  deps: DoctorDeps = {},
): Promise<number> {
  if (args.length === 1 && args[0] === "--record") return recordCheck(io);
  if (args.length > 0) {
    io.err(`Unknown option: ${args[0]}. Usage: portico doctor [--record]`);
    return 1;
  }
  let config: PorticoConfig;
  try {
    config = parseEnv(io.env, "");
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    for (const problem of err.problems) io.out(`✗ ${problem}`);
    return 1;
  }
  const base = hostUrl(config, io.env, savedPublicUrl(resolve(io.cwd, config.dbPath)));
  const doFetch = deps.fetch ?? ((url: string, init?: RequestInit) => fetch(url, init));
  const get = (path: string) =>
    doFetch(`${base}${path}`, {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(deps.timeoutMs ?? 10_000),
    });
  io.out(`Checking Portico at ${base}.`);

  try {
    const res = await get("/healthz");
    if (res.status !== 200) throw res;
    io.out(`✓ Portico answers at ${base}.`);
    for (const line of healthLines(await res.json().catch(() => null))) io.out(`  ${line}`);
  } catch (err) {
    io.out(`✗ Portico didn't answer at ${base}/healthz (${reason(err)}).`);
    io.out(
      `  Next: check that portico serve is running and that ${base} leads to Portico. If Portico runs at another address, set PORTICO_PUBLIC_URL.`,
    );
    return 1;
  }

  let status = 0;
  let code: unknown = null;
  try {
    const res = await get("/api/me");
    status = res.status;
    code = ((await res.json().catch(() => null)) as { error?: unknown } | null)?.error;
  } catch (err) {
    io.out(`✗ ${base}/api/me didn't answer (${reason(err)}).`);
    io.out(`  Next: check that portico serve is running, then run portico doctor again.`);
    return 1;
  }
  if (status === 401 && code === "unauthorized") {
    io.out("✓ Setup is done.");
    return 0;
  }
  if (status === 503 && code === "setup_required") {
    io.out("✗ Setup isn't done.");
    io.out("  Next: run portico setup on the host and open the printed link.");
    return 1;
  }
  io.out(`✗ ${base}/api/me gave an unexpected answer (HTTP ${status}).`);
  io.out(`  Next: check that ${base} leads to Portico and not to another server.`);
  return 1;
}
