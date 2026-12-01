import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { ConfigError, parseEnv } from "../config";
import { Content } from "../core/content";
import { passWords, runContentEncryptionPass } from "../core/content-encryption";
import { ContentKeys, LocalKeyWrapper } from "../core/content-keys";
import { fileStoreFor } from "../core/file-store";
import { SECRETS_KEY_MISSING, Secrets } from "../core/secrets";
import type { PorticoConfig } from "../core/types";
import { DIRECTORY, openDb, openReadOnly } from "../db";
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
 * Prints numbers only: never an ID, a name, a key or a word of content.
 */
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
    io.err(`No Portico database at ${config.dbPath}. Set PORTICO_DATA_DIR to the data folder Portico uses.`);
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
  try {
    const keys = new ContentKeys({ db, wrapper: new LocalKeyWrapper(Secrets.from(config.secretsKey!, config.secretsKeyOld)), on: config.contentEncryption, log: logInfo });
    if (!dryRun) keys.rewrap();
    const result = await runContentEncryptionPass({ db, content, keys, store: fileStoreFor({ dataDir, files: config.files }), encryptFiles: config.fileEncryption, dryRun, log: logInfo });
    for (const line of passWords(result)) io.out(line);
    if (config.contentEncryption !== config.fileEncryption) io.out(`Files follow PORTICO_FILE_ENCRYPTION, which is ${config.fileEncryption ? "on" : "off"}.`);
    if (result.busy) return 3;
    return (result.unreadable > 0 && !dryRun) || result.failed > 0 ? 2 : 0;
  } finally {
    content.close();
    db.close();
  }
}
