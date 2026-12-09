// What a signing key does, for both sides: the plugin, the Codex bridge and an app agent make proofs and signed
// messages with it, and the Portico server (which imports this file) checks them. It imports only node:crypto, so it
// also runs before the plugin's dependencies are installed (the join command).
//
// Nothing here is end-to-end encryption: Portico reads every message. A signature says who wrote the words, and a
// proof says the caller holds the key. Neither hides anything from Portico.
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as signBytes,
  verify as verifyBytes,
  type KeyObject,
} from "node:crypto";

/** An Ed25519 key pair as it is kept: `x` is the public half, `d` the private one, each 32 bytes in base64url. */
export interface KeyPair {
  x: string;
  d: string;
}

const B64U = /^[A-Za-z0-9_-]+$/;
/** A public key as it travels: the 32 bytes of an Ed25519 public key, base64url (43 characters). */
export const PUBLIC_KEY = /^[A-Za-z0-9_-]{43}$/;

function b64u(bytes: Uint8Array | string): string {
  return Buffer.from(bytes).toString("base64url");
}

function sha256(...parts: (string | Uint8Array)[]): Buffer {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest();
}

export function newKeyPair(): KeyPair {
  const { privateKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" }) as { x?: string; d?: string };
  if (!jwk.x || !jwk.d) throw new Error("This runtime can't make an Ed25519 key.");
  return { x: jwk.x, d: jwk.d };
}

function privateKeyOf(pair: KeyPair): KeyObject {
  return createPrivateKey({
    key: { kty: "OKP", crv: "Ed25519", x: pair.x, d: pair.d },
    format: "jwk",
  });
}

/** The key object for a public key, or null when the text isn't one. */
export function publicKeyOf(x: string): KeyObject | null {
  if (!PUBLIC_KEY.test(x)) return null;
  try {
    return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" });
  } catch {
    return null;
  }
}

/** A key's short name everywhere (RFC 7638): the SHA-256 of its public JWK, base64url. Says which key, never the key. */
export function thumbprint(x: string): string {
  return b64u(sha256(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`));
}

/** Whether the pair's two halves belong together: a key read back from where it is kept is checked before use. */
export function validPair(pair: KeyPair): boolean {
  try {
    const made = createPublicKey(privateKeyOf(pair)).export({ format: "jwk" }) as { x?: string };
    return made.x === pair.x && PUBLIC_KEY.test(pair.x);
  } catch {
    return false;
  }
}

// ---- compact JWS ----

type Json = Record<string, unknown>;

function encode(value: Json): string {
  return b64u(JSON.stringify(value));
}

function decode(part: string): Json | null {
  if (!B64U.test(part)) return null;
  try {
    const value = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Json)
      : null;
  } catch {
    return null;
  }
}

/** `<header>.<payload>.<signature>`, signed with EdDSA. */
export function signJws(pair: KeyPair, header: Json, payload: Json): string {
  const body = `${encode({ alg: "EdDSA", ...header })}.${encode(payload)}`;
  return `${body}.${b64u(signBytes(null, Buffer.from(body), privateKeyOf(pair)))}`;
}

/** The two readable parts of a compact JWS, or null when it isn't one. Checks nothing: `verifyJws` does. */
export function readJws(
  jws: unknown,
): { header: Json; payload: Json; body: string; signature: Buffer } | null {
  if (typeof jws !== "string" || jws.length > 16_384) return null;
  const parts = jws.split(".");
  if (parts.length !== 3 || !B64U.test(parts[2]!)) return null;
  const header = decode(parts[0]!);
  const payload = decode(parts[1]!);
  if (!header || !payload) return null;
  return {
    header,
    payload,
    body: `${parts[0]}.${parts[1]}`,
    signature: Buffer.from(parts[2]!, "base64url"),
  };
}

/** The algorithms a signature may use. A key is only ever used with the one its kind allows. */
export type JwsAlg = "EdDSA" | "RS256" | "ES256";

/**
 * Whether the JWS was signed by the key, with the algorithm its header names. The algorithm must be one the caller
 * allows and one the key can do, so "none" and a key of another kind never pass.
 */
export function verifyJws(
  jws: unknown,
  key: KeyObject,
  allowed: readonly JwsAlg[] = ["EdDSA"],
): { header: Json; payload: Json } | null {
  const read = readJws(jws);
  if (!read) return null;
  const alg = read.header.alg;
  if (typeof alg !== "string" || !allowed.includes(alg as JwsAlg)) return null;
  const kind = key.asymmetricKeyType;
  try {
    let ok = false;
    if (alg === "EdDSA" && kind === "ed25519")
      ok = verifyBytes(null, Buffer.from(read.body), key, read.signature);
    else if (alg === "RS256" && kind === "rsa")
      ok = verifyBytes("sha256", Buffer.from(read.body), key, read.signature);
    else if (alg === "ES256" && kind === "ec")
      ok = verifyBytes(
        "sha256",
        Buffer.from(read.body),
        { key, dsaEncoding: "ieee-p1363" },
        read.signature,
      );
    return ok ? { header: read.header, payload: read.payload } : null;
  } catch {
    return null;
  }
}

// ---- proof of holding the key, on each request (DPoP, RFC 9449) ----

/** How far a proof's time may be from the checker's clock, either way. */
export const PROOF_WINDOW_SECONDS = 300;

/** A URL as a proof names it: no query and no fragment. */
function proofUrl(url: string): string {
  const parsed = new URL(url);
  return `${parsed.origin}${parsed.pathname}`;
}

/**
 * One request's proof: a short signed note naming the method, the address, the time, a one-time ID and (with `token`)
 * the hash of the token it goes with. It works for that one request only, so a copied one is useless a moment later.
 */
export function makeProof(
  pair: KeyPair,
  request: { method: string; url: string; token?: string; now?: number },
): string {
  const payload: Json = {
    jti: b64u(randomBytes(16)),
    htm: request.method.toUpperCase(),
    htu: proofUrl(request.url),
    iat: Math.floor((request.now ?? Date.now()) / 1000),
  };
  if (request.token) payload.ath = b64u(sha256(request.token));
  return signJws(
    pair,
    { typ: "dpop+jwt", jwk: { kty: "OKP", crv: "Ed25519", x: pair.x } },
    payload,
  );
}

export type ProofProblem =
  | "malformed"
  | "bad_signature"
  | "wrong_request"
  | "wrong_token"
  | "clock";

/**
 * Checks a proof against the request it came with. `urls` are the addresses the request may be known by (the public
 * one, and the one the server itself saw). Says which key signed it; whether that key is the right one, and whether
 * the proof's ID was seen before, are the caller's to check.
 */
export function checkProof(
  proof: unknown,
  request: { method: string; urls: string[]; token?: string; now: number },
):
  | { ok: true; x: string; thumbprint: string; jti: string; iat: number }
  | { ok: false; problem: ProofProblem } {
  const read = readJws(proof);
  if (read?.header.typ !== "dpop+jwt") return { ok: false, problem: "malformed" };
  const jwk = read.header.jwk as
    | { kty?: unknown; crv?: unknown; x?: unknown; d?: unknown }
    | undefined;
  if (
    jwk?.kty !== "OKP" ||
    jwk.crv !== "Ed25519" ||
    typeof jwk.x !== "string" ||
    jwk.d !== undefined
  )
    return { ok: false, problem: "malformed" };
  const key = publicKeyOf(jwk.x);
  if (!key) return { ok: false, problem: "malformed" };
  const verified = verifyJws(proof, key);
  if (!verified) return { ok: false, problem: "bad_signature" };
  const { jti, htm, htu, iat, ath } = verified.payload;
  if (
    typeof jti !== "string" ||
    jti.length < 8 ||
    jti.length > 200 ||
    typeof htm !== "string" ||
    typeof htu !== "string" ||
    typeof iat !== "number"
  ) {
    return { ok: false, problem: "malformed" };
  }
  let named: string;
  try {
    named = proofUrl(htu);
  } catch {
    return { ok: false, problem: "malformed" };
  }
  if (htm !== request.method.toUpperCase() || !request.urls.some((url) => proofUrl(url) === named))
    return { ok: false, problem: "wrong_request" };
  if (request.token !== undefined && ath !== b64u(sha256(request.token)))
    return { ok: false, problem: "wrong_token" };
  if (Math.abs(request.now / 1000 - iat) > PROOF_WINDOW_SECONDS)
    return { ok: false, problem: "clock" };
  return { ok: true, x: jwk.x, thumbprint: thumbprint(jwk.x), jti, iat };
}

// ---- a signed message ----

/** What a sender signs: the message as the sender wrote it, before Portico stores (and encrypts) anything. */
export interface SignedFields {
  /** The Portico server the message is for: its base URL. A signed message is no use at another server. */
  server: string;
  /**
   * The sender's own address, as Portico told the sender when it connected, or null when it wasn't told one. Signed so
   * a receiver can see who the signer says it is: one key signs for every session on its computer.
   */
  from: string | null;
  /** The address as the sender gave it, or null for a reply that names none. */
  to: string | null;
  replyTo: string | null;
  subject: string;
  text: string;
  summary: string | null;
  done: boolean;
  noReplyNeeded: boolean;
  /** The IDs of the files attached, in order. */
  files: string[];
  /** The sender's own key for the message, when it gave one. */
  key: string | null;
}

/** What the receiving side holds to check a signature against: the message as it was stored and is shown. */
export type ShownFields = Pick<
  SignedFields,
  "subject" | "text" | "summary" | "replyTo" | "done" | "noReplyNeeded" | "files"
>;

/** The type a signed message's header carries, so no other signed thing of the same key can pass for one. */
const MESSAGE_TYPE = "portico-message+jws";

function fingerprint(salt: string, field: string, value: string): string {
  return b64u(sha256(`${salt}\n${field}\n`, value));
}

/**
 * Signs a message. The signed note carries salted fingerprints of the subject, the text and the summary, not the
 * words: it is small, and with its salt stored encrypted beside the text, nothing kept in the clear can be used to
 * test a guess at what a message said.
 */
export function signMessage(pair: KeyPair, m: SignedFields, now: number = Date.now()): string {
  const salt = b64u(randomBytes(16));
  return signJws(
    pair,
    { typ: MESSAGE_TYPE, kid: thumbprint(pair.x) },
    {
      v: 1,
      aud: new URL(m.server).origin,
      iat: Math.floor(now / 1000),
      jti: b64u(randomBytes(12)),
      salt,
      from: m.from,
      to: m.to,
      reply_to: m.replyTo,
      subject: fingerprint(salt, "subject", m.subject),
      text: fingerprint(salt, "text", m.text),
      summary: m.summary === null ? null : fingerprint(salt, "summary", m.summary),
      done: m.done,
      no_reply_needed: m.noReplyNeeded,
      files: m.files,
      key: m.key,
    },
  );
}

/** Which key a signed message names, without checking anything. */
export function signedBy(envelope: unknown): string | null {
  const read = readJws(envelope);
  return read && read.header.typ === MESSAGE_TYPE && typeof read.header.kid === "string"
    ? read.header.kid
    : null;
}

export type SignatureProblem =
  | "malformed"
  | "wrong_key"
  | "bad_signature"
  | "wrong_server"
  | "changed";

/**
 * Checks a signed message against the key (`x`) and the message as shown: every signed field must be exactly the one
 * shown. `servers` are the addresses the server is known by (null: whoever took the message in checked that already).
 * One exception, only with `moved`: a reply whose conversation's Portico stopped joining the two agents is stored by
 * Portico as the start of a new conversation, with no reply_to, and Portico records that it did. Only then does a
 * signed reply_to with none shown pass. Taking a message in, nothing is moved yet, and there is no exception.
 */
export function checkMessage(
  envelope: unknown,
  x: string,
  shown: ShownFields,
  servers: string[] | null,
  opts: { moved?: boolean } = {},
):
  | {
      ok: true;
      iat: number;
      jti: string | null;
      from: string | null;
      to: string | null;
      key: string | null;
      replyTo: string | null;
    }
  | { ok: false; problem: SignatureProblem } {
  const read = readJws(envelope);
  if (!read || read.header.typ !== MESSAGE_TYPE) return { ok: false, problem: "malformed" };
  if (read.header.kid !== thumbprint(x)) return { ok: false, problem: "wrong_key" };
  const key = publicKeyOf(x);
  const verified = key ? verifyJws(envelope, key) : null;
  if (!verified) return { ok: false, problem: "bad_signature" };
  const p = verified.payload;
  if (
    p.v !== 1 ||
    typeof p.salt !== "string" ||
    typeof p.iat !== "number" ||
    typeof p.aud !== "string" ||
    !Array.isArray(p.files)
  )
    return { ok: false, problem: "malformed" };
  if (servers !== null) {
    const origins = servers.flatMap((server) => {
      try {
        return [new URL(server).origin];
      } catch {
        return [];
      }
    });
    if (!origins.includes(p.aud)) return { ok: false, problem: "wrong_server" };
  }
  const same =
    p.subject === fingerprint(p.salt, "subject", shown.subject) &&
    p.text === fingerprint(p.salt, "text", shown.text) &&
    p.summary === (shown.summary === null ? null : fingerprint(p.salt, "summary", shown.summary)) &&
    (p.reply_to === shown.replyTo ||
      (opts.moved === true && shown.replyTo === null && typeof p.reply_to === "string")) &&
    p.done === shown.done &&
    p.no_reply_needed === shown.noReplyNeeded &&
    p.files.length === shown.files.length &&
    p.files.every((id, i) => id === shown.files[i]);
  if (!same) return { ok: false, problem: "changed" };
  return {
    ok: true,
    iat: p.iat,
    jti: typeof p.jti === "string" && p.jti !== "" ? p.jti : null,
    replyTo: typeof p.reply_to === "string" ? p.reply_to : null,
    from: typeof p.from === "string" ? p.from : null,
    to: typeof p.to === "string" ? p.to : null,
    key: typeof p.key === "string" ? p.key : null,
  };
}
