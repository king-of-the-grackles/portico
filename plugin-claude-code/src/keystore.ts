// Where this computer keeps the private half of its signing key. Runs before the plugin's dependencies are installed
// (the join command), so it imports only node:* and the files beside it.
//
// The operating system's keychain where there is one that answers: the macOS Keychain (`security`), or the desktop
// keyring on Linux (`secret-tool`, libsecret). Otherwise a file beside computer.json that only its owner can read.
// The keychain keeps the key out of backups, file sync and a copied home folder. It does not stop a program already
// running as the same user from asking for the key: nothing short of a hardware key does.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { writeFileAtomically } from "./computer";
import { type KeyPair, makeProof, thumbprint, validPair } from "./signing";

export type KeyStorage = "keychain" | "file";

/** What computer.json and a waiting join record of the key: which one, and where its private half is. Never the key. */
export interface KeyRef {
  thumbprint: string;
  storage: KeyStorage;
}

type Env = Record<string, string | undefined>;

/** One command run to its end, with text on stdin when given. Null when it couldn't be run or didn't finish in time. */
export type Run = (command: string, args: string[], input?: string) => { status: number; stdout: string } | null;

export interface KeyStoreDeps {
  platform?: NodeJS.Platform;
  run?: Run;
  env?: Env;
}

/** How long a keychain command gets. One that waits on a prompt nobody sees is given up on, and the file is used. */
const KEYCHAIN_TIMEOUT_MS = 5_000;
/** The name every Portico signing key is filed under in a keychain; the account is the key's thumbprint. */
const SERVICE = "portico-signing-key";

const systemRun: Run = (command, args, input) => {
  try {
    const done = spawnSync(command, args, { input, encoding: "utf8", timeout: KEYCHAIN_TIMEOUT_MS, stdio: ["pipe", "pipe", "ignore"] });
    if (done.error || done.status === null) return null;
    return { status: done.status, stdout: done.stdout ?? "" };
  } catch {
    return null;
  }
};

/** `key.json` beside computer.json: the keys kept in a file, by thumbprint. */
export function keyFilePath(configPath: string): string {
  return join(dirname(configPath), "key.json");
}

function readKeyFile(path: string): Record<string, KeyPair> {
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as { keys?: unknown };
    return typeof data.keys === "object" && data.keys !== null ? (data.keys as Record<string, KeyPair>) : {};
  } catch {
    return {};
  }
}

function writeKeyFile(path: string, keys: Record<string, KeyPair>): void {
  if (Object.keys(keys).length === 0) {
    rmSync(path, { force: true });
    return;
  }
  const dir = dirname(path);
  const made = mkdirSync(dir, { recursive: true, mode: 0o700 }) !== undefined;
  if (made || basename(dir) === ".portico") chmodSync(dir, 0o700);
  writeFileAtomically(path, `${JSON.stringify({ keys }, null, 2)}\n`, 0o600);
}

/** The keychain's commands for this platform, or null where Portico knows none. The secret never goes on a command line. */
function keychain(deps: KeyStoreDeps): { store: (account: string, secret: string) => boolean; load: (account: string) => string | null; remove: (account: string) => void } | null {
  const run = deps.run ?? systemRun;
  const platform = deps.platform ?? process.platform;
  if (platform === "darwin") {
    return {
      // `security -i` reads its commands from stdin, so the secret is never an argument another process can list.
      // The word kept (see `pack`) is letters, digits, dots, hyphens and underscores: nothing that needs quoting.
      store: (account, secret) => run("security", ["-i"], `add-generic-password -U -a ${account} -s ${SERVICE} -l "Portico signing key" -w ${secret}\n`)?.status === 0,
      load: (account) => {
        const found = run("security", ["find-generic-password", "-a", account, "-s", SERVICE, "-w"]);
        return found?.status === 0 ? found.stdout.trim() : null;
      },
      remove: (account) => void run("security", ["delete-generic-password", "-a", account, "-s", SERVICE]),
    };
  }
  if (platform === "linux") {
    return {
      store: (account, secret) => run("secret-tool", ["store", "--label=Portico signing key", "service", SERVICE, "account", account], secret)?.status === 0,
      load: (account) => {
        const found = run("secret-tool", ["lookup", "service", SERVICE, "account", account]);
        return found?.status === 0 && found.stdout.trim() !== "" ? found.stdout.trim() : null;
      },
      remove: (account) => void run("secret-tool", ["clear", "service", SERVICE, "account", account]),
    };
  }
  return null;
}

/**
 * A key pair as one word a keychain holds: `v1.<x>.<d>`, each base64url. The word and the account name both start with
 * a letter, never a hyphen (base64url has them), so neither can be read as an option by the keychain's command.
 */
const pack = (pair: KeyPair) => `v1.${pair.x}.${pair.d}`;
const account = (print: string) => `key-${print}`;

function unpack(secret: string | null): KeyPair | null {
  const [version, x, d, ...rest] = (secret ?? "").split(".");
  if (version !== "v1" || !x || !d || rest.length > 0) return null;
  const pair = { x, d };
  return validPair(pair) ? pair : null;
}

/**
 * Keeps a key: in the keychain when it takes the key and gives the same key back, else in the file. PORTICO_KEY_STORAGE=file
 * skips the keychain, for a computer whose sessions run where the keychain isn't open to them (over SSH, say).
 */
export function saveKey(configPath: string, pair: KeyPair, deps: KeyStoreDeps = {}): KeyRef {
  const print = thumbprint(pair.x);
  const forced = (deps.env?.PORTICO_KEY_STORAGE ?? process.env.PORTICO_KEY_STORAGE ?? "").trim().toLowerCase() === "file";
  const chain = forced ? null : keychain(deps);
  if (chain && chain.store(account(print), pack(pair)) && unpack(chain.load(account(print)))?.d === pair.d) return { thumbprint: print, storage: "keychain" };
  const path = keyFilePath(configPath);
  writeKeyFile(path, { ...readKeyFile(path), [print]: pair });
  return { thumbprint: print, storage: "file" };
}

/** The key a reference names, read from where it is kept, or null when it isn't there any more or can't be read now. */
export function loadKey(configPath: string, ref: KeyRef, deps: KeyStoreDeps = {}): KeyPair | null {
  const pair = ref.storage === "keychain" ? unpack(keychain(deps)?.load(account(ref.thumbprint)) ?? null) : (readKeyFile(keyFilePath(configPath))[ref.thumbprint] ?? null);
  return pair && validPair(pair) && thumbprint(pair.x) === ref.thumbprint ? pair : null;
}

/** Forgets a key, wherever it is kept. A key that is already gone is fine. */
export function removeKey(configPath: string, ref: KeyRef, deps: KeyStoreDeps = {}): void {
  if (ref.storage === "keychain") keychain(deps)?.remove(account(ref.thumbprint));
  const path = keyFilePath(configPath);
  const keys = readKeyFile(path);
  if (ref.thumbprint in keys) {
    delete keys[ref.thumbprint];
    try {
      writeKeyFile(path, keys);
    } catch {
      // Left where it is: a key Portico no longer takes is of no use to anyone.
    }
  }
}

/** Where a key is kept, in words for a person. */
export function storageWords(storage: KeyStorage, configPath: string): string {
  return storage === "keychain" ? "this computer's keychain" : keyFilePath(configPath);
}

/**
 * The header that proves this computer holds its key, for one request made with its token. Nothing for a computer
 * with no key (a join from before keys): its token works alone. Nothing either when the key can't be read: Portico
 * then refuses the request and says why.
 */
export function proofHeaders(
  configPath: string,
  file: { url: string; token: string; key?: KeyRef },
  method: string,
  path: string,
  deps: KeyStoreDeps & { now?: () => number } = {},
): Record<string, string> | undefined {
  const pair = file.key ? loadKey(configPath, file.key, deps) : null;
  return pair ? { dpop: makeProof(pair, { method, url: `${file.url}${path}`, token: file.token, now: deps.now?.() }) } : undefined;
}
