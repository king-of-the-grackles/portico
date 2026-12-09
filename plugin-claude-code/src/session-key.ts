// The signing key as a session uses it: read once when the session starts, and what to tell the session when there is
// none to read.
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ComputerFile } from "./computer";
import { callPortico } from "./computer-api";
import { type KeyStoreDeps, keyState, storageWords, unreadableWords } from "./keystore";
import type { Logger } from "./log";
import type { KeyPair } from "./signing";

/** Written once the session was told that this computer has no key yet, so it is said once per computer and not in every session. */
function noticeMarker(configPath: string): string {
  return join(dirname(configPath), "key-notice");
}

/**
 * This computer's signing key, for a session's requests and messages. Undefined when the computer registered none
 * (it joined with a plugin from before keys), and when the key can't be read: the log says which, never the key.
 */
export function sessionSigner(
  configPath: string,
  file: ComputerFile,
  log: Logger,
  deps: KeyStoreDeps = {},
): KeyPair | undefined {
  if (!file.key) return undefined;
  const found = keyState(configPath, file.key, deps);
  if (found.state !== "held")
    log("error", "signing_key_unreadable", {
      storage: file.key.storage,
      state: found.state,
      ...(found.state === "unreadable" ? { why: found.why } : {}),
    });
  return found.state === "held" ? found.pair : undefined;
}

/**
 * Why this session has no key to prove, though the computer registered one, in words that fit the cause: the key
 * can't be read for now (and how to get it back), or it is provably gone (and how to register a new one). Null when
 * the computer registered no key, or holds it. Said at the start of the session, and again in place of Portico's own
 * refusal whenever a request is refused for the key.
 */
export function keyTrouble(
  configPath: string,
  file: ComputerFile,
  opts: { command?: string; deps?: KeyStoreDeps } = {},
): string | null {
  if (!file.key) return null;
  const join = `${opts.command ?? "/portico:join"} ${file.url}`;
  const found = keyState(configPath, file.key, opts.deps);
  if (found.state === "held") return null;
  const effect =
    "Portico takes this computer's token only together with its signing key, so nothing reaches Portico from this session until the key can be read: nothing is sent unsigned in its place. ";
  if (found.state === "none") {
    return `Portico: this computer's signing key is gone from ${storageWords(file.key.storage, configPath)}. ${effect}Register a new one: run ${join} and allow it on Portico's page. The computer keeps its name, its agents and its history.`;
  }
  return `Portico: this computer's signing key can't be read. ${effect}${unreadableWords(configPath, file.key.storage, found.why, join)} Then restart this session.`;
}

/**
 * What to tell the session about the key, if anything. A key that can't be read: every time, since Portico refuses
 * this computer's token without it. No key on a Portico that takes keys: once per computer, with how to register one.
 * A Portico from before keys, or one that can't be reached now: nothing.
 */
export async function keyNotice(
  configPath: string,
  file: ComputerFile,
  signer: KeyPair | undefined,
  opts: { fetch?: typeof fetch; command?: string; deps?: KeyStoreDeps } = {},
): Promise<string | null> {
  const join = `${opts.command ?? "/portico:join"} ${file.url}`;
  if (file.key && !signer)
    return keyTrouble(configPath, file, { command: opts.command, deps: opts.deps });
  if (file.key) return null;
  const marker = noticeMarker(configPath);
  if (existsSync(marker)) return null;
  try {
    const answer = await callPortico(file.url, "GET", "/api/computer", {
      token: file.token,
      fetch: opts.fetch,
    });
    if (!answer.ok || answer.body?.signing_key !== "none") return null;
    writeFileSync(marker, "", { mode: 0o600 });
  } catch {
    return null;
  }
  return (
    "Portico: this computer has no signing key yet. Everything works as before, but messages sent from here show to their receivers as relayed by Portico, not verified, and this computer's token would work for anyone who copied it. " +
    `To register a key, run ${join} and allow it on Portico's page: the computer keeps its name, its agents and its history. This is said once.`
  );
}
