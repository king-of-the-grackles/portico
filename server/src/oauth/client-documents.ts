import type { Database } from "bun:sqlite";
import { createPublicKey, type KeyObject } from "node:crypto";
import { type JwsAlg, readJws, verifyJws } from "../../../plugin-claude-code/src/signing";
import { HOUR_MS, MINUTE_MS } from "../core/limits";
import type { SafeGet } from "../core/webhooks";
import { log } from "../log";
import { checkRedirectUri, clientName, OAuthProblem, type OAuthClient } from "./store";

// Connectors that say who they are with a document at their own address (OAuth Client ID Metadata Documents), and
// those among them that sign each token request (private_key_jwt, RFC 7523).
//
// A client's ID is then an https URL on the vendor's domain. Portico reads the JSON document there: its name, where it
// may be redirected to, and how it proves itself at the token endpoint. Nobody but the vendor can publish at that
// address, so a redirect address in the document is the vendor's own, and the consent page can say which domain the
// app was checked against. Where the document names keys, every token request must be signed with one of them: a
// refresh token copied from somewhere is then no use without the vendor's private key.
//
// Clients that register the old way (RFC 7591) and send only a bearer token keep working unchanged.

/** A document is read again after this long; until then the stored copy answers. */
const FRESH_MS = HOUR_MS;
/** How long stored keys go on being trusted while the client's own address can't be read. */
const MAX_UNCONFIRMED_MS = 7 * 24 * HOUR_MS;
/** A stored client whose document couldn't be read again is asked again no sooner than this. */
const RETRY_MS = 10 * MINUTE_MS;
/** A client's keys are read again at most this often when a token request names a key Portico doesn't have. */
const KEYS_RETRY_MS = MINUTE_MS;
/** How far a signed token request's times may be from Portico's clock, and the longest one may claim to last. */
const SKEW_SECONDS = 60;
const MAX_LIFETIME_SECONDS = 10 * 60;
const MAX_KEYS = 20;

const ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
export const ASSERTION_ALGS: readonly JwsAlg[] = ["RS256", "ES256", "EdDSA"];

/**
 * Whether a client ID is a document's address: https, a host, a path of its own, and nothing that could make two
 * spellings of one address (no fragment, no user name, no `.` or `..` segments). Anything else is an ID Portico
 * issued itself at registration.
 */
export function isDocumentClientId(clientId: unknown): clientId is string {
  if (typeof clientId !== "string" || clientId.length > 2000 || !clientId.startsWith("https://"))
    return false;
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return false;
  }
  if (
    url.href !== clientId ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname === "/" ||
    url.pathname === ""
  )
    return false;
  return !clientId
    .slice(url.origin.length)
    .split(/[/?]/)
    .some((segment) => segment === "." || segment === "..");
}

interface DocumentRow {
  id: string;
  client_id: string;
  name: string;
  redirect_uris: string;
  created_at: string;
  metadata_url: string | null;
  auth_method: string;
  jwks_uri: string | null;
  jwks: string | null;
  fetched_at: string | null;
}

type Jwk = Record<string, unknown>;

/** The usable signing keys of a JWK set: public RSA, EC P-256 and Ed25519 keys, never one with a private part. */
function publicKeys(value: unknown): Jwk[] | null {
  const keys = (value as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys)) return null;
  return keys
    .filter((key): key is Jwk => typeof key === "object" && key !== null && !Array.isArray(key))
    .filter(
      (key) =>
        key.d === undefined &&
        key.use !== "enc" &&
        (key.kty === "RSA" ||
          (key.kty === "EC" && key.crv === "P-256") ||
          (key.kty === "OKP" && key.crv === "Ed25519")),
    )
    .slice(0, MAX_KEYS);
}

function keyObject(jwk: Jwk): KeyObject | null {
  try {
    return createPublicKey({ key: jwk as never, format: "jwk" });
  } catch {
    return null;
  }
}

export interface ClientDocumentsDeps {
  db: Database;
  /** Reads a small JSON document from an address someone else chose, safely (core/webhooks.ts). */
  get: SafeGet;
  /** This server's own address and its token endpoint: what a signed token request must be made out to. */
  issuer: () => string;
  now: () => Date;
  newId: () => string;
}

/** Why a document wasn't taken, as the consent page and the token endpoint say it. */
class DocumentProblem extends Error {}

export class ClientDocuments {
  /** One-time IDs of signed token requests seen while they are still good: each works once. */
  private readonly seen = new Map<string, number>();
  private readonly keysTriedAt = new Map<string, number>();
  /** When each stored client's document was last asked for, whether or not it answered. */
  private readonly triedAt = new Map<string, number>();

  constructor(private readonly deps: ClientDocumentsDeps) {}

  private row(clientId: string): DocumentRow | null {
    return this.deps.db
      .query("SELECT * FROM oauth_clients WHERE client_id = $clientId")
      .get({ clientId }) as DocumentRow | null;
  }

  private toClient(row: DocumentRow): OAuthClient {
    return {
      clientId: row.client_id,
      name: row.name,
      redirectUris: JSON.parse(row.redirect_uris) as string[],
      createdAt: row.created_at,
      documentHost: row.metadata_url ? new URL(row.metadata_url).host : null,
      documentUrl: row.metadata_url,
      authMethod: row.auth_method === "private_key_jwt" ? "private_key_jwt" : "none",
    };
  }

  private async json(url: string): Promise<unknown> {
    const answer = await this.deps.get(url);
    if (answer.status === null)
      throw new DocumentProblem(
        answer.error === "blocked_address"
          ? "its address isn't a public one"
          : "its address didn't answer",
      );
    if (answer.status !== 200) throw new DocumentProblem(`its address answered ${answer.status}`);
    try {
      return JSON.parse(answer.body) as unknown;
    } catch {
      throw new DocumentProblem("what its address serves isn't JSON, or is too large");
    }
  }

  /** Reads and checks the document at a client ID's address. Throws DocumentProblem with what is wrong. */
  private async fetch(clientId: string): Promise<Omit<DocumentRow, "id" | "created_at">> {
    const doc = (await this.json(clientId)) as Record<string, unknown> | null;
    if (typeof doc !== "object" || doc === null || Array.isArray(doc))
      throw new DocumentProblem("the document isn't a JSON object");
    if (doc.client_id !== clientId)
      throw new DocumentProblem("the document names another client ID than its own address");
    const uris = doc.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10)
      throw new DocumentProblem("the document must list 1 to 10 redirect addresses");
    let redirectUris: string[];
    try {
      redirectUris = [...new Set(uris.map(checkRedirectUri))];
    } catch (err) {
      throw new DocumentProblem(
        err instanceof Error ? err.message : "a redirect address isn't valid",
      );
    }
    // Access goes back to the site the document is on, or to the person's own computer: a document on one site can't
    // send it to another. (An app that needs anything else registers the other way, as before.)
    const host = new URL(clientId).host;
    for (const uri of redirectUris) {
      const to = new URL(uri);
      const loopback =
        to.protocol === "http:" &&
        (to.hostname === "localhost" || to.hostname === "127.0.0.1" || to.hostname === "[::1]");
      if (!(to.protocol === "https:" && to.host === host) && !loopback)
        throw new DocumentProblem(
          "the document sends access to another site than the one the document is on",
        );
    }
    const method = doc.token_endpoint_auth_method ?? "none";
    if (method !== "none" && method !== "private_key_jwt")
      throw new DocumentProblem(
        "the document asks for a way of proving itself that needs a shared secret, which a document can't hold",
      );
    let jwksUri: string | null = null;
    let jwks: string | null = null;
    if (method === "private_key_jwt") {
      if (typeof doc.jwks_uri === "string") {
        if (!isDocumentClientId(doc.jwks_uri))
          throw new DocumentProblem("the document's key address must be a plain https address");
        jwksUri = doc.jwks_uri;
        jwks = JSON.stringify({ keys: await this.fetchKeys(jwksUri) });
      } else {
        const inline = publicKeys(doc.jwks);
        if (!inline || inline.length === 0)
          throw new DocumentProblem(
            "the document says it signs its token requests and gives no keys",
          );
        jwks = JSON.stringify({ keys: inline });
      }
    }
    return {
      client_id: clientId,
      name: clientName(doc.client_name),
      redirect_uris: JSON.stringify(redirectUris),
      metadata_url: clientId,
      auth_method: method,
      jwks_uri: jwksUri,
      jwks,
      fetched_at: this.deps.now().toISOString(),
    };
  }

  private async fetchKeys(jwksUri: string): Promise<Jwk[]> {
    const keys = publicKeys(await this.json(jwksUri));
    if (!keys || keys.length === 0)
      throw new DocumentProblem("the client's key address lists no usable keys");
    return keys;
  }

  /**
   * The client a document's address names: read now, or from the copy stored within the last hour. When the address
   * can't be read and a copy is stored, the copy answers, so a vendor's outage signs nobody out. Null for an address
   * that never gave a valid document; `why` then says what was wrong, for the consent page.
   */
  async resolve(
    clientId: string,
    opts: { storedOnly?: boolean } = {},
  ): Promise<{ client: OAuthClient } | { client: null; why: string }> {
    const stored = this.row(clientId);
    // The token endpoint is open to anyone, so it reads no document at all and answers from what is stored: only a
    // signed-in person's own request to allow an app makes Portico read one.
    if (opts.storedOnly)
      return stored ? { client: this.toClient(stored) } : { client: null, why: "no such client" };
    if (stored && stored.metadata_url === null)
      return { client: null, why: "that client ID is taken by a client registered another way" };
    const now = this.deps.now().getTime();
    if (stored?.fetched_at && now - Date.parse(stored.fetched_at) < FRESH_MS)
      return { client: this.toClient(stored) };
    // A read that failed counts as a try: an address that is down is asked again after a while, not on every request.
    if (stored && now - (this.triedAt.get(clientId) ?? 0) < RETRY_MS)
      return { client: this.toClient(stored) };
    // One read of an address at a time: a second request for the same client that arrives while the first still
    // reads waits for that read and gets its answer, and makes no row of its own.
    const reading = this.reading.get(clientId);
    if (reading) return reading;
    const read = this.read(clientId, stored, now).finally(() => this.reading.delete(clientId));
    this.reading.set(clientId, read);
    return read;
  }

  private readonly reading = new Map<
    string,
    Promise<{ client: OAuthClient } | { client: null; why: string }>
  >();

  private async read(
    clientId: string,
    stored: DocumentRow | null,
    now: number,
  ): Promise<{ client: OAuthClient } | { client: null; why: string }> {
    this.triedAt.set(clientId, now);
    try {
      const fresh = await this.fetch(clientId);
      const { db } = this.deps;
      // The row as it stands now, after the wait: what was stored before the read may have changed meanwhile.
      const current = this.row(clientId);
      if (current && current.metadata_url === null)
        return { client: null, why: "that client ID is taken by a client registered another way" };
      if (current) {
        db.query(
          "UPDATE oauth_clients SET name = $name, redirect_uris = $redirect_uris, auth_method = $auth_method, jwks_uri = $jwks_uri, jwks = $jwks, fetched_at = $fetched_at WHERE client_id = $client_id",
        ).run({
          client_id: fresh.client_id,
          name: fresh.name,
          redirect_uris: fresh.redirect_uris,
          auth_method: fresh.auth_method,
          jwks_uri: fresh.jwks_uri,
          jwks: fresh.jwks,
          fetched_at: fresh.fetched_at,
        });
      } else {
        // Checked and written with nothing awaited between, so two can't both insert; and should a row for this
        // client be there all the same, it stays and nothing fails.
        db.query(
          `INSERT INTO oauth_clients (id, client_id, name, redirect_uris, created_at, metadata_url, auth_method, jwks_uri, jwks, fetched_at)
           VALUES ($id, $client_id, $name, $redirect_uris, $created_at, $metadata_url, $auth_method, $jwks_uri, $jwks, $fetched_at)
           ON CONFLICT (client_id) DO NOTHING`,
        ).run({ id: this.deps.newId(), created_at: fresh.fetched_at, ...fresh });
        log("info", "oauth_client_document_read", {
          host: new URL(clientId).host,
          auth_method: fresh.auth_method,
        });
      }
      return { client: this.toClient(this.row(clientId)!) };
    } catch (err) {
      if (!(err instanceof DocumentProblem)) throw err;
      if (stored) {
        log("warn", "oauth_client_document_stale", { host: new URL(clientId).host });
        return { client: this.toClient(stored) };
      }
      log("warn", "oauth_client_document_refused", { host: new URL(clientId).host });
      return { client: null, why: err.message };
    }
  }

  /** Whether a client for this address is stored already: reading it again makes nothing new. */
  known(clientId: string): boolean {
    return this.row(clientId)?.metadata_url != null;
  }

  /** The stored key a signed request names, reading the client's keys again (at most once a minute) when it names one Portico doesn't have. */
  private async keyFor(row: DocumentRow, kid: unknown, alg: string): Promise<KeyObject | null> {
    const find = (text: string | null): KeyObject | null => {
      let keys: Jwk[] = [];
      try {
        keys = publicKeys(JSON.parse(text ?? "{}")) ?? [];
      } catch {
        // No keys stored.
      }
      const fits = (key: Jwk) =>
        (alg === "RS256"
          ? key.kty === "RSA"
          : alg === "ES256"
            ? key.kty === "EC"
            : key.kty === "OKP") &&
        (key.alg === undefined || key.alg === alg);
      const named =
        typeof kid === "string"
          ? keys.filter((key) => key.kid === kid && fits(key))
          : keys.filter(fits);
      // Without a key ID, only a client with exactly one fitting key is unambiguous.
      const chosen = typeof kid === "string" ? named[0] : named.length === 1 ? named[0] : undefined;
      return chosen ? keyObject(chosen) : null;
    };
    const have = find(row.jwks);
    if (have || !row.jwks_uri) return have;
    // A second request that names the same new key while the first still reads the keys waits for that read: it
    // isn't turned away for coming a moment early.
    const reading = this.keysReading.get(row.client_id);
    if (reading) return find(await reading);
    const now = this.deps.now().getTime();
    if (now - (this.keysTriedAt.get(row.client_id) ?? 0) < KEYS_RETRY_MS) return null;
    this.keysTriedAt.set(row.client_id, now);
    const read = this.readKeys(row.client_id, row.jwks_uri).finally(() =>
      this.keysReading.delete(row.client_id),
    );
    this.keysReading.set(row.client_id, read);
    return find(await read);
  }

  private readonly keysReading = new Map<string, Promise<string | null>>();

  /** The client's keys read again and stored: the stored text, or null when they couldn't be read. */
  private async readKeys(clientId: string, jwksUri: string): Promise<string | null> {
    try {
      const jwks = JSON.stringify({ keys: await this.fetchKeys(jwksUri) });
      this.deps.db
        .query("UPDATE oauth_clients SET jwks = $jwks WHERE client_id = $clientId")
        .run({ jwks, clientId });
      return jwks;
    } catch (err) {
      if (!(err instanceof DocumentProblem)) throw err;
      return null;
    }
  }

  /**
   * A token request from a client whose document says it signs them: the request must carry a note signed with one
   * of the client's keys, made out by the client, about itself, to this server, good for a few minutes, and not seen
   * before. A client whose document names no keys is asked for nothing. Throws invalid_client.
   */
  async authenticate(clientId: string, fields: Record<string, unknown>): Promise<void> {
    // A stored client's document and keys are read again here once the copy is an hour old, so a key the vendor took
    // back stops counting. Only for a client already stored, and no more often than the copy's age and the wait after
    // a failed read allow: a caller can't make Portico fetch at will.
    if (this.known(clientId)) await this.resolve(clientId);
    const row = this.row(clientId);
    if (row?.auth_method !== "private_key_jwt") return;
    const refuse = (why: string) =>
      new OAuthProblem("invalid_client", `This client signs its token requests, and ${why}.`, 401);
    // While the vendor's address is down the stored keys go on working, but not for ever: keys nobody could confirm
    // for a week are trusted no longer.
    if (
      !row.fetched_at ||
      this.deps.now().getTime() - Date.parse(row.fetched_at) > MAX_UNCONFIRMED_MS
    ) {
      throw refuse(
        "its keys couldn't be read from its own address for too long to go on trusting the stored ones",
      );
    }
    if (
      fields.client_assertion_type !== ASSERTION_TYPE ||
      typeof fields.client_assertion !== "string"
    )
      throw refuse("this request carries no client_assertion");
    const read = readJws(fields.client_assertion);
    const alg = read?.header.alg;
    if (!read || typeof alg !== "string" || !ASSERTION_ALGS.includes(alg as JwsAlg))
      throw refuse("the client_assertion can't be read");
    const key = await this.keyFor(row, read.header.kid, alg);
    const verified = key ? verifyJws(fields.client_assertion, key, [alg as JwsAlg]) : null;
    if (!verified)
      throw refuse("the client_assertion isn't signed with one of the client's published keys");
    const { iss, sub, aud, exp, iat, nbf, jti } = verified.payload;
    if (iss !== clientId || sub !== clientId)
      throw refuse("the client_assertion's iss and sub must both be the client ID");
    const issuer = this.deps.issuer();
    const audiences = (Array.isArray(aud) ? aud : [aud]).filter(
      (item): item is string => typeof item === "string",
    );
    if (
      !audiences.some(
        (item) => item === issuer || item === `${issuer}/` || item === `${issuer}/oauth/token`,
      )
    )
      throw refuse("the client_assertion is made out to another server");
    const now = this.deps.now().getTime() / 1000;
    if (typeof exp !== "number" || exp <= now - SKEW_SECONDS)
      throw refuse("the client_assertion has run out");
    if (exp > now + MAX_LIFETIME_SECONDS + SKEW_SECONDS)
      throw refuse("the client_assertion lasts too long");
    if (
      (typeof iat === "number" && iat > now + SKEW_SECONDS) ||
      (typeof nbf === "number" && nbf > now + SKEW_SECONDS)
    )
      throw refuse("the client_assertion isn't valid yet");
    // A note with a one-time ID works once. One without (the standard leaves the ID optional, and Portico can't ask
    // vendors for it) is held to a short life instead, above. What a replayed note could carry is used up either way:
    // a code works once, and a refresh token handed in a second time ends its whole line (oauth/store.ts).
    if (typeof jti === "string" && jti !== "") {
      if (this.seen.size > 10_000)
        for (const [id, until] of this.seen) if (until < now) this.seen.delete(id);
      const id = `${clientId}\n${jti}`;
      if ((this.seen.get(id) ?? 0) >= now) throw refuse("the client_assertion was used already");
      this.seen.set(id, exp + SKEW_SECONDS);
    }
  }
}
