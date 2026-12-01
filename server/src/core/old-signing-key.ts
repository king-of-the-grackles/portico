import { readFileSync } from "node:fs";

/**
 * The data folder's signing.key, while it is still there beside a PORTICO_SIGNING_KEY that holds another key: the key
 * the file held at start, and where the file is.
 */
export interface OldSigningKey {
  key: string;
  path: string;
}

/**
 * The old key, but only while its file still holds it. The file is read again at each check, so deleting it (the
 * documented last step) ends the old key at once, with no restart; a file that can't be read, or now holds something
 * else, ends it too. Callers check the current key first and ask here only when that fails.
 */
export function oldKeyStillHeld(old: OldSigningKey | null | undefined): string | null {
  if (!old) return null;
  try {
    return readFileSync(old.path, "utf8").trim() === old.key ? old.key : null;
  } catch {
    return null;
  }
}
