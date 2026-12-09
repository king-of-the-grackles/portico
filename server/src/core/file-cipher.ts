import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { placeBytes, type SecretPlace } from "./secrets";

/**
 * A file's bytes, encrypted as they stream: nothing is held whole in memory.
 *
 * The stored form is a 32-byte header (the 8 bytes `PRTCOF1\n`, the data key's 8-character ID, a 16-byte salt), then
 * the bytes in pieces of 64 KiB, each sealed with AES-256-GCM. The key for one file comes from the Portico's data key,
 * the salt and the file's place (HKDF-SHA-256), so no two files share a key and a nonce never repeats. Each piece's
 * nonce is its number and whether it is the last, and the file's place is authenticated with every piece: pieces can't
 * be reordered, dropped from the end, or moved to another file, row or Portico without the read failing.
 */
const FILE_MAGIC = "PRTCOF1\n";
const HEADER_BYTES = 32;
const SALT_BYTES = 16;
const PIECE_BYTES = 64 * 1024;
const TAG_BYTES = 16;

/** The key under which stored bytes are the encrypted form: beside the plain key, so the two forms never share a name. */
export const ENCRYPTED_SUFFIX = ".e1";

/** How many bytes the encrypted form of a file of `size` bytes takes. */
export function encryptedSize(size: number): number {
  return HEADER_BYTES + size + Math.max(1, Math.ceil(size / PIECE_BYTES)) * TAG_BYTES;
}

export class FileCipherError extends Error {
  constructor(readonly reason: "not_encrypted" | "unknown_key" | "damaged") {
    super(`file_${reason}`);
    this.name = "FileCipherError";
  }
}

function pieceKey(key: Uint8Array, salt: Uint8Array, place: SecretPlace): Buffer {
  return Buffer.from(hkdfSync("sha256", key, salt, placeBytes(place), 32));
}

function nonce(counter: number, last: boolean): Buffer {
  const bytes = Buffer.alloc(12);
  bytes.writeUInt32BE(counter, 7);
  bytes[11] = last ? 1 : 0;
  return bytes;
}

/** Gathers what a stream gives into pieces of a fixed size; the last piece is whatever is left (possibly nothing). */
async function* pieces(
  source: AsyncIterable<Uint8Array>,
  size: number,
): AsyncGenerator<{ bytes: Buffer; last: boolean }> {
  let held: Buffer[] = [];
  let length = 0;
  for await (const chunk of source) {
    if (chunk.length === 0) continue;
    held.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    length += chunk.length;
    // A full piece goes out only once more is known to follow it, so the last piece is always marked as the last.
    while (length > size) {
      const all = held.length === 1 ? held[0]! : Buffer.concat(held);
      yield { bytes: all.subarray(0, size), last: false };
      const rest = all.subarray(size);
      held = [rest];
      length = rest.length;
    }
  }
  yield { bytes: held.length === 1 ? held[0]! : Buffer.concat(held), last: true };
}

/** The encrypted form of the bytes `source` gives, for the file at `place`, under the data key. */
export async function* encryptStream(
  key: { bytes: Uint8Array; id: string },
  place: SecretPlace,
  source: AsyncIterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  const salt = randomBytes(SALT_BYTES);
  const fileKey = pieceKey(key.bytes, salt, place);
  const aad = Buffer.from(placeBytes(place));
  yield Buffer.concat([Buffer.from(FILE_MAGIC, "latin1"), Buffer.from(key.id, "latin1"), salt]);
  let counter = 0;
  for await (const piece of pieces(source, PIECE_BYTES)) {
    const cipher = createCipheriv("aes-256-gcm", fileKey, nonce(counter++, piece.last));
    cipher.setAAD(aad);
    yield Buffer.concat([cipher.update(piece.bytes), cipher.final(), cipher.getAuthTag()]);
  }
}

/**
 * The file's bytes again, from the encrypted form. Throws FileCipherError as soon as a piece doesn't check out: bytes
 * that aren't the encrypted form at all, another key's, or changed, cut short or moved from another place.
 */
export async function* decryptStream(
  key: { bytes: Uint8Array; id: string },
  place: SecretPlace,
  source: AsyncIterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  const aad = Buffer.from(placeBytes(place));
  let fileKey: Buffer | null = null;
  let counter = 0;
  // The header is the first "piece" of its own size; what follows is cut into sealed pieces.
  const rest = (async function* (): AsyncGenerator<Uint8Array> {
    let header: Buffer[] = [];
    let have = 0;
    for await (const chunk of source) {
      if (fileKey) {
        yield chunk;
        continue;
      }
      header.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      have += chunk.length;
      if (have < HEADER_BYTES) continue;
      const all = Buffer.concat(header);
      header = [];
      if (all.subarray(0, 8).toString("latin1") !== FILE_MAGIC)
        throw new FileCipherError("not_encrypted");
      if (all.subarray(8, 16).toString("latin1") !== key.id)
        throw new FileCipherError("unknown_key");
      fileKey = pieceKey(key.bytes, all.subarray(16, HEADER_BYTES), place);
      if (all.length > HEADER_BYTES) yield all.subarray(HEADER_BYTES);
    }
    if (!fileKey) throw new FileCipherError(have === 0 ? "damaged" : "not_encrypted");
  })();
  for await (const piece of pieces(rest, PIECE_BYTES + TAG_BYTES)) {
    if (!fileKey || piece.bytes.length < TAG_BYTES) throw new FileCipherError("damaged");
    try {
      const decipher = createDecipheriv("aes-256-gcm", fileKey, nonce(counter++, piece.last));
      decipher.setAAD(aad);
      decipher.setAuthTag(piece.bytes.subarray(piece.bytes.length - TAG_BYTES));
      yield Buffer.concat([
        decipher.update(piece.bytes.subarray(0, piece.bytes.length - TAG_BYTES)),
        decipher.final(),
      ]);
    } catch {
      throw new FileCipherError("damaged");
    }
  }
}

/** A stream of what the generator gives: for a response's body. An error in the generator ends the stream with it. */
export function streamOf(source: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
  const iterator = source[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (err) {
        controller.error(err);
      }
    },
    async cancel() {
      await iterator.return?.();
    },
  });
}
