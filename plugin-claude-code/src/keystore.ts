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
export type Run = (
  command: string,
  args: string[],
  input?: string,
) => { status: number; stdout: string } | null;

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
    const done = spawnSync(command, args, {
      input,
      encoding: "utf8",
      timeout: KEYCHAIN_TIMEOUT_MS,
      stdio: ["pipe", "pipe", "ignore"],
    });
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

/** Why a key that should be there couldn't be read: the file's or keychain's own reason, in a word. Never the key. */
export class KeyUnreadableError extends Error {
  constructor(
    readonly storage: KeyStorage,
    /** `EACCES` and the like for a file that can't be opened, `damaged` for one that isn't a key file, `locked` for a keychain that didn't answer. */
    readonly why: string,
  ) {
    super(`The signing key can't be read (${why}).`);
    this.name = "KeyUnreadableError";
  }
}

/**
 * The keys in the key file. No file is no keys. A file that is there and can't be read, or isn't a key file, throws:
 * it may hold this computer's registered key, so it is never taken for empty and never written over.
 */
function readKeyFile(path: string): Record<string, KeyPair> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "error";
    if (code === "ENOENT") return {};
    throw new KeyUnreadableError("file", code);
  }
  let data: { keys?: unknown } | null = null;
  try {
    data = JSON.parse(text) as { keys?: unknown } | null;
  } catch {
    // Not JSON: handled below.
  }
  if (
    data === null ||
    typeof data !== "object" ||
    typeof data.keys !== "object" ||
    data.keys === null ||
    Array.isArray(data.keys)
  )
    throw new KeyUnreadableError("file", "damaged");
  return data.keys as Record<string, KeyPair>;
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

/** What a keychain says of one entry: its secret, that there is provably no such entry, or that it couldn't tell. */
type Found = { secret: string } | "none" | "unreadable";

/** The keychain's commands for this platform, or null where Portico knows none. The secret never goes on a command line. */
function keychain(deps: KeyStoreDeps): {
  store: (account: string, secret: string) => boolean;
  find: (account: string) => Found;
  remove: (account: string) => void;
} | null {
  const run = deps.run ?? systemRun;
  const platform = deps.platform ?? process.platform;
  if (platform === "darwin") {
    return {
      // `security -i` reads its commands from stdin, so the secret is never an argument another process can list.
      // The word kept (see `pack`) is letters, digits, dots, hyphens and underscores: nothing that needs quoting.
      store: (account, secret) =>
        run(
          "security",
          ["-i"],
          `add-generic-password -U -a ${account} -s ${SERVICE} -l "Portico signing key" -w ${secret}\n`,
        )?.status === 0,
      find: (account) => {
        const found = run("security", [
          "find-generic-password",
          "-a",
          account,
          "-s",
          SERVICE,
          "-w",
        ]);
        if (found?.status === 0 && found.stdout.trim() !== "")
          return { secret: found.stdout.trim() };
        // 44 is `security`'s own "The specified item could not be found in the keychain". Anything else (a locked
        // keychain, a prompt nobody answered, a command that didn't finish) says nothing about whether the key is there.
        return found?.status === SECURITY_NOT_FOUND ? "none" : "unreadable";
      },
      remove: (account) =>
        void run("security", ["delete-generic-password", "-a", account, "-s", SERVICE]),
    };
  }
  if (platform === "linux") {
    return {
      store: (account, secret) =>
        run(
          "secret-tool",
          ["store", "--label=Portico signing key", "service", SERVICE, "account", account],
          secret,
        )?.status === 0,
      find: (account) => {
        const found = run("secret-tool", ["lookup", "service", SERVICE, "account", account]);
        if (found?.status === 0 && found.stdout.trim() !== "")
          return { secret: found.stdout.trim() };
        // `lookup` answers the same for "no such entry" and for a keyring it couldn't open. A search that the keyring
        // answers and that lists nothing is the proof that there is no entry; its output is looked at and dropped.
        const listed = run("secret-tool", [
          "search",
          "--all",
          "service",
          SERVICE,
          "account",
          account,
        ]);
        return listed?.status === 0 && listed.stdout.trim() === "" ? "none" : "unreadable";
      },
      remove: (account) =>
        void run("secret-tool", ["clear", "service", SERVICE, "account", account]),
    };
  }
  return null;
}

/** `security`'s exit status for an item that isn't in the keychain (errSecItemNotFound). */
const SECURITY_NOT_FOUND = 44;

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
 * Nothing that is kept already is written over: a keychain entry is filed under its own key's thumbprint, and a key
 * file that can't be read throws KeyUnreadableError and stays as it is.
 */
export function saveKey(configPath: string, pair: KeyPair, deps: KeyStoreDeps = {}): KeyRef {
  const print = thumbprint(pair.x);
  const forced =
    (deps.env?.PORTICO_KEY_STORAGE ?? process.env.PORTICO_KEY_STORAGE ?? "")
      .trim()
      .toLowerCase() === "file";
  const chain = forced ? null : keychain(deps);
  if (chain?.store(account(print), pack(pair))) {
    const back = chain.find(account(print));
    if (typeof back === "object" && unpack(back.secret)?.d === pair.d)
      return { thumbprint: print, storage: "keychain" };
  }
  const path = keyFilePath(configPath);
  writeKeyFile(path, { ...readKeyFile(path), [print]: pair });
  return { thumbprint: print, storage: "file" };
}

/**
 * Where a key stands: held (and here it is), provably not there any more, or unreadable for now. The three are kept
 * apart because only "none" may be answered with a new key: an unreadable key is very likely still the registered one.
 */
export type KeyState =
  | { state: "held"; pair: KeyPair }
  | { state: "none" }
  | { state: "unreadable"; why: string };

export function keyState(configPath: string, ref: KeyRef, deps: KeyStoreDeps = {}): KeyState {
  let pair: KeyPair | null;
  if (ref.storage === "keychain") {
    const found = keychain(deps)?.find(account(ref.thumbprint)) ?? "unreadable";
    if (found === "none") return { state: "none" };
    if (found === "unreadable") return { state: "unreadable", why: "locked" };
    pair = unpack(found.secret);
  } else {
    let keys: Record<string, KeyPair>;
    try {
      keys = readKeyFile(keyFilePath(configPath));
    } catch (err) {
      return { state: "unreadable", why: err instanceof KeyUnreadableError ? err.why : "error" };
    }
    if (!(ref.thumbprint in keys)) return { state: "none" };
    pair = keys[ref.thumbprint] ?? null;
  }
  return pair && validPair(pair) && thumbprint(pair.x) === ref.thumbprint
    ? { state: "held", pair }
    : { state: "unreadable", why: "damaged" };
}

/** The key a reference names, read from where it is kept, or null when it isn't there any more or can't be read now. */
export function loadKey(configPath: string, ref: KeyRef, deps: KeyStoreDeps = {}): KeyPair | null {
  const found = keyState(configPath, ref, deps);
  return found.state === "held" ? found.pair : null;
}

/**
 * What to do about a key that can't be read, in words for a person or an agent. Says how to get the same key back
 * first, since that is all it takes; a new key is for a key that is truly gone, and only once the old one is out of
 * the way by the person's own hand.
 */
export function unreadableWords(
  configPath: string,
  storage: KeyStorage,
  why: string,
  join: string,
): string {
  if (storage === "keychain") {
    return (
      `This computer's signing key is in this computer's keychain, and the keychain didn't give it out (it is locked, or this session can't reach it). ` +
      `Unlock the keychain (sign in to the desktop, or unlock the login keyring) and try again: nothing else is needed. Nothing was changed, and no new key was made. ` +
      `Only if the key is gone for good: delete the keychain entry named "${SERVICE}" yourself, then run ${join} to register a new key.`
    );
  }
  const path = keyFilePath(configPath);
  const fix =
    why === "damaged"
      ? `The file is there but isn't a key file any more. Put back a copy of it if there is one.`
      : `The file is there but can't be opened (${why}). Give its owner back the right to read it: chmod 600 ${path}`;
  return (
    `This computer's signing key is kept in ${path}. ${fix} Then try again: nothing else is needed. Nothing was changed, and no new key was made. ` +
    `Only if the key is gone for good: move that file away yourself, then run ${join} to register a new key.`
  );
}

/** Forgets a key, wherever it is kept. A key that is already gone is fine. */
export function removeKey(configPath: string, ref: KeyRef, deps: KeyStoreDeps = {}): void {
  if (ref.storage === "keychain") keychain(deps)?.remove(account(ref.thumbprint));
  const path = keyFilePath(configPath);
  try {
    const keys = readKeyFile(path);
    if (ref.thumbprint in keys) {
      delete keys[ref.thumbprint];
      writeKeyFile(path, keys);
    }
  } catch {
    // Left where it is: a file that can't be read is never written over, and a key Portico no longer takes is of no
    // use to anyone.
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
  return pair
    ? {
        dpop: makeProof(pair, {
          method,
          url: `${file.url}${path}`,
          token: file.token,
          now: deps.now?.(),
        }),
      }
    : undefined;
}
