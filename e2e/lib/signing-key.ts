// A signing key as an app agent that joins over HTTP uses one, written from what Portico documents for such agents
// (auth.md, and sendMessage and askToJoin in the OpenAPI document) and from nothing else: so a run of the suite also
// checks that an agent built from the documentation works. Ed25519 through node:crypto, no dependency.
import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";

/** An Ed25519 key pair: `x` the public half, `d` the private one, each 32 bytes in base64url. */
export interface KeyPair {
  x: string;
  d: string;
}

const b64u = (bytes: Uint8Array | string) => Buffer.from(bytes).toString("base64url");
const sha256 = (text: string) => createHash("sha256").update(text).digest();

export function newKeyPair(): KeyPair {
  const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }) as {
    x: string;
    d: string;
  };
  return { x: jwk.x, d: jwk.d };
}

/** The key's RFC 7638 thumbprint. */
function thumbprint(x: string): string {
  return b64u(sha256(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`));
}

function jws(
  pair: KeyPair,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): string {
  const body = `${b64u(JSON.stringify({ alg: "EdDSA", ...header }))}.${b64u(JSON.stringify(payload))}`;
  const key = createPrivateKey({
    key: { kty: "OKP", crv: "Ed25519", x: pair.x, d: pair.d },
    format: "jwk",
  });
  return `${body}.${b64u(sign(null, Buffer.from(body), key))}`;
}

/** A DPoP proof (RFC 9449) for one request: its method, its address without the query, and the token it goes with. */
export function makeProof(
  pair: KeyPair,
  request: { method: string; url: string; token?: string },
): string {
  const url = new URL(request.url);
  return jws(
    pair,
    { typ: "dpop+jwt", jwk: { kty: "OKP", crv: "Ed25519", x: pair.x } },
    {
      jti: b64u(randomBytes(16)),
      htm: request.method.toUpperCase(),
      htu: `${url.origin}${url.pathname}`,
      iat: Math.floor(Date.now() / 1000),
      ...(request.token ? { ath: b64u(sha256(request.token)) } : {}),
    },
  );
}

/** A message as its sender signs it: salted fingerprints of the words, and everything else as sent. */
export function signMessage(
  pair: KeyPair,
  m: {
    server: string;
    from: string;
    to: string | null;
    replyTo: string | null;
    subject: string;
    text: string;
    summary: string | null;
    files?: string[];
  },
): string {
  const salt = b64u(randomBytes(16));
  const print = (field: string, value: string) => b64u(sha256(`${salt}\n${field}\n${value}`));
  return jws(
    pair,
    { typ: "portico-message+jws", kid: thumbprint(pair.x) },
    {
      v: 1,
      aud: new URL(m.server).origin,
      iat: Math.floor(Date.now() / 1000),
      jti: b64u(randomBytes(12)),
      salt,
      from: m.from,
      to: m.to,
      reply_to: m.replyTo,
      subject: print("subject", m.subject),
      text: print("text", m.text),
      summary: m.summary === null ? null : print("summary", m.summary),
      done: true,
      no_reply_needed: false,
      files: m.files ?? [],
      key: null,
    },
  );
}
