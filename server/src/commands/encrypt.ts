import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { ConfigError, parseEnv } from "../config";
import { signDirectoryStart } from "../core/chain";
import { Checkpoints } from "../core/checkpoints";
import { Content, CONTENT_FOLDER } from "../core/content";
import { passWords, runContentEncryptionPass } from "../core/content-encryption";
import { ContentKeys, LocalKeyWrapper } from "../core/content-keys";
import { fileStoreFor } from "../core/file-store";
import { SECRETS_KEY_MISSING, Secrets } from "../core/secrets";
import type { PorticoConfig } from "../core/types";
import { backupOf, DIRECTORY, openDb, openReadOnly, openedFrom } from "../db";
import { log } from "../log";
import type { CliIo } from "./io";
import { startupProblem } from "./serve";

const USAGE = "Usage: portico encrypt [--dry-run]";

/**
 * `portico encrypt [--dry-run]`, run on the host with the same settings as `portico serve`: brings what is stored into
 * the form the settings ask for, now, as a start of the server does in the background. With PORTICO_CONTENT_ENCRYPTION
 * on (the default) that is encrypted under each Portico's key; with it off, plain text again. `--dry-run` changes
 * nothing and says how much there is to do: it opens the databases to look only, so a data folder this version hasn't
 * upgraded yet stays one the previous version opens. Without `--dry-run` the folder is upgraded first, as a start does. Safe beside a running server and safe to run again: each row and file is
 * changed in one step, only while it is still in the old form.
 *
 * Ends with 0 only when nothing it knows of is left in the other form. 2: something could not be changed or cleaned
 * up, and a second run may do it. 3: another pass is under way. 4: the pass did all it can, and plain text is still
 * stored that goes on its own schedule (copies saved before an upgrade, uploads no message carries, rows and folders
 * the daily sweep deletes). A dry run ends with 0 unless it could not look.
 *
 * Prints numbers only: never an ID, a name, a key or a word of content.
 */
/** Copies of the directory and of each Portico's content database saved before an upgrade (backupPath in db.ts). */
function plainCopies(dbPath: string, dataDir: string): number {
  const count = (dir: string, file: string) =>
    existsSync(dir) ? readdirSync(dir).filter((name) => backupOf(name, file) !== null).length : 0;
  const root = join(dataDir, CONTENT_FOLDER);
  const folders = existsSync(root)
    ? readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    : [];
  return (
    count(dirname(dbPath), basename(dbPath)) +
    folders.reduce((sum, entry) => sum + count(join(root, entry.name), "content.db"), 0)
  );
}

export async function encryptCommand(args: string[], io: CliIo): Promise<number> {
  const unknown = args.find((arg) => arg !== "--dry-run");
  if (unknown !== undefined) {
    io.err(`Unknown option: ${unknown}. ${USAGE}`);
    return 1;
  }
  const dryRun = args.includes("--dry-run");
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
  let db: ReturnType<typeof openDb>;
  try {
    // A dry run looks and changes nothing: the folder isn't upgraded, so the version before this one still opens it.
    db = dryRun ? openReadOnly(DIRECTORY, dbPath) : openDb(dbPath);
  } catch (err) {
    const problem = startupProblem(err, config);
    if (!problem) throw err;
    io.err(problem);
    return 1;
  }
  const dataDir = resolve(io.cwd, config.dataDir);
  const logInfo = (msg: string, fields: Record<string, unknown>) => log("info", msg, fields);
  const content = new Content({ directory: db, dataDir, readOnly: dryRun, log: logInfo });
  // This command may be what upgrades the data folder, before any start of the server does: then it signs where the
  // chained record begins (core/chain.ts), as the server would, with the server's own key.
  if (!dryRun) {
    const marks = new Checkpoints({
      db,
      secrets: Secrets.from(config.secretsKey!, config.secretsKeyOld),
      publicUrl: () => config.publicUrl ?? "",
    }).marks;
    if (openedFrom(db) !== undefined) signDirectoryStart(db, marks);
    content.marks = marks;
  }
  try {
    const keys = new ContentKeys({
      db,
      wrapper: new LocalKeyWrapper(Secrets.from(config.secretsKey!, config.secretsKeyOld)),
      on: config.contentEncryption,
      log: logInfo,
    });
    if (!dryRun) keys.rewrap();
    const result = await runContentEncryptionPass({
      db,
      content,
      keys,
      store: fileStoreFor({ dataDir, files: config.files }),
      encryptFiles: config.fileEncryption,
      dryRun,
      log: logInfo,
    });
    for (const line of passWords(result)) io.out(line);
    if (config.contentEncryption !== config.fileEncryption)
      io.out(
        `Files follow PORTICO_FILE_ENCRYPTION, which is ${config.fileEncryption ? "on" : "off"}.`,
      );
    // What the pass doesn't change and that still holds plain text: said, and it decides how the command ends.
    const copies = result.direction === "encrypt" ? plainCopies(dbPath, dataDir) : 0;
    const orphans = result.direction === "encrypt" ? content.orphans().length : 0;
    if (copies > 0) {
      io.out(
        `${copies} copies of the databases saved before an upgrade are beside them (.bak) and may hold plain text. Portico deletes each a week after its upgrade; delete them by hand to be rid of them sooner.`,
      );
    }
    if (orphans > 0)
      io.out(
        `${orphans} folders of Porticos that no longer exist are still in the data folder, with whatever they held. The server's daily sweep deletes them.`,
      );
    if (result.busy) return 3;
    if (result.failed > 0) return 2;
    if (dryRun) return 0;
    if (result.unreadable > 0 || result.pending > 0 || result.left > result.skipped) return 2;
    if (result.skipped + result.uploadsLeft + copies + orphans === 0) return 0;
    io.out(
      "Ending with 4: everything this command can change is done. What the lines above name is still stored; Portico deletes each by itself, by the time its line says.",
    );
    return 4;
  } finally {
    content.close();
    db.close();
  }
}
