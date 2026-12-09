import type { Database } from "bun:sqlite";
import { createHash, createHmac, randomBytes } from "node:crypto";
import type { Agents } from "../core/agents";
import type { Changes } from "../core/changes";
import { defang } from "../core/framing";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "../core/limits";
import { hashSecret, sameSecret } from "../core/tokens";
import type { Agent } from "../core/types";
import { endWakeUps } from "../core/wake-setup";
import { log } from "../log";

/** Access tokens last an hour; refresh tokens 90 days, and each refresh replaces both. */
const ACCESS_TOKEN_MS = HOUR_MS;
const REFRESH_TOKEN_MS = 90 * DAY_MS;
export const CODE_MS = 10 * MINUTE_MS;

/**
 * A refresh token that was swapped for a new one keeps its row until it would have expired, with this in front of its
 * client ID: handing it in again means two parties hold tokens of one line, so every token of the line is deleted.
 */
const ROTATED = "rotated:";

/**
 * A client that hands in a refresh token again within this of swapping it is retrying (an answer that got lost, or
 * several of its requests refreshing at once), not a second party: it gets the same tokens the swap gave, as long as
 * nothing has swapped those yet. Otherwise, and after this, handing it in again deletes the line as before.
 */
export const REFRESH_GRACE_MS = 60 * 1000;

/**
 * The tokens a swap gives, made from the refresh token handed in and a salt the swap kept: the same tokens each time,
 * though Portico stores only their hashes and never the tokens. Without the old refresh token, which only the client
 * held, the salt makes nothing. The salt goes once the grace minute is over (endRefreshGrace).
 */
function successor(refreshToken: string, salt: string): { access: string; refresh: string } {
  const part = (use: string) =>
    createHmac("sha256", refreshToken)
      .update(`portico-refresh-grace:${use}:${salt}`)
      .digest("base64url");
  return { access: `pt_${part("access")}`, refresh: `pr_${part("refresh")}` };
}

/** Minute sweep: swaps past the grace minute forget their salt, so nothing can make their tokens again. Returns how many. */
export function endRefreshGrace(db: Database, now: Date): number {
  return db
    .query(
      "UPDATE agent_tokens SET grace_salt = NULL WHERE grace_salt IS NOT NULL AND rotated_at < $cutoff",
    )
    .run({ cutoff: new Date(now.getTime() - REFRESH_GRACE_MS).toISOString() }).changes;
}

interface RefreshRow {
  agent_id: string;
  client_id: string | null;
  /** The signing key the token was issued for, when its client proved one. */
  key_thumbprint: string | null;
  expires_at: string | null;
  rotated_at: string | null;
  grace_salt: string | null;
}

const MAX_REDIRECT_URIS = 10;
const MAX_URI_CHARS = 2000;
/** The most bytes a client's redirect URIs take as stored: the UTF-8 JSON, where a control character escapes to 6 bytes. */
const MAX_REDIRECT_URI_BYTES = 4000;
const MAX_CLIENT_NAME = 60;
/** Schemes a redirect URI may never use. Private-use schemes of native apps (e.g. `cursor://`) are allowed. */
const FORBIDDEN_SCHEMES = new Set([
  "javascript:",
  "data:",
  "file:",
  "vbscript:",
  "about:",
  "blob:",
  "filesystem:",
]);
/** RFC 7636: 43 to 128 unreserved characters. */
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
/** An S256 challenge: a SHA-256 digest, base64url without padding. */
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

/** An OAuth error, answered as `{ error, error_description }` (RFC 6749 §5.2). */
export class OAuthProblem extends Error {
  constructor(
    readonly error: string,
    readonly description: string,
    readonly status: 400 | 401 | 429 | 503 = 400,
  ) {
    super(description);
    this.name = "OAuthProblem";
  }
}

export interface OAuthClient {
  clientId: string;
  name: string;
  redirectUris: string[];
  createdAt: string;
  /**
   * For a client known by an identity document at its own address (oauth/client-documents.ts): the host the document
   * was read from, which only the app's maker can publish at. Null for a client that registered itself here.
   */
  documentHost: string | null;
  /** The document's whole address, shown to the person beside the host. */
  documentUrl?: string | null;
  /** `private_key_jwt`: the client's document names keys, and every token request must be signed with one. */
  authMethod: "none" | "private_key_jwt";
}

interface ClientRow {
  client_id: string;
  name: string;
  redirect_uris: string;
  created_at: string;
  metadata_url: string | null;
  auth_method: string;
}

export interface TokenSet {
  access_token: string;
  /** `DPoP` for tokens issued to a client that proved a key: they work only with that key's proof on each request. */
  token_type: "Bearer" | "DPoP";
  expires_in: number;
  refresh_token: string;
}

/** An http or https address on the person's own computer. */
export function isLoopbackUrl(url: URL): boolean {
  return (
    (url.protocol === "http:" || url.protocol === "https:") &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]")
  );
}

/**
 * Schemes a browser registers so that other apps can hand it a web address to open: a code sent to one goes to that
 * address. In an x-callback-url (`…://x-callback-url/open?url=…`) the code arrives as a parameter of its own, and what
 * becomes of it is up to the browser, so those are refused as well. Each is documented by the browser's maker or seen
 * published:
 * - microsoft-edge: https://learn.microsoft.com/en-us/windows/apps/develop/launch/launch-default-app
 * - microsoft-edge-http(s): https://learn.microsoft.com/en-us/intune/app-management/configuration/configure-edge-ios-android
 * - googlechrome(s): https://chromium.googlesource.com/chromium/src/+/lkgr/docs/ios/opening_links.md
 * - googlechrome-x-callback (`x-callback-url/open?url=`): https://cocoapods.org/pods/OpenInChrome
 * - firefox, brave (`?url=`): https://github.com/brave/ios-open-thirdparty-browser
 * - brave's `x-callback-url/open?url=` too: https://community.brave.app/t/brave-browser-x-callback-urls-no-longer-working-on-ios/40146
 * - firefox-focus (`?url=`): https://github.com/mozilla-mobile/focus-ios/issues/32
 * - opera-http(s), which Opera doesn't document: https://gist.github.com/felquis/a08ee196747f71689dcb
 * - x-safari-https, in Safari's own Info.plist: https://christiantietze.de/posts/2023/05/safari-for-mac-url-scheme/
 * - com-apple-mobilesafari-tab: https://www.reddit.com/r/iOSProgramming/comments/tpuowz/figured_out_safari_url_scheme/
 * - x-icabmobile and icabmobile (`x-callback-url/open?url=`): http://www.icab.de/blog-archive/2012/07/01/icab-mobile-6-0-supports-x-callback-url/
 * - intent, with S.browser_fallback_url: https://developer.chrome.com/docs/android/intents
 */
const BROWSER_SCHEMES = new Set([
  "microsoft-edge:",
  "microsoft-edge-http:",
  "microsoft-edge-https:",
  "googlechrome:",
  "googlechromes:",
  "googlechrome-x-callback:",
  "firefox:",
  "firefox-focus:",
  "brave:",
  "opera-http:",
  "opera-https:",
  "x-safari-https:",
  "com-apple-mobilesafari-tab:",
  "x-icabmobile:",
  "icabmobile:",
  "intent:",
]);

/** A browser's scheme: one on the list, or one named the way browsers name theirs for a web address (`touch-https:`). */
const isBrowserScheme = (protocol: string) =>
  BROWSER_SCHEMES.has(protocol) || /-https?:$/.test(protocol);

/**
 * Whether a return address in a scheme of its own hands the code on to a web address. Two things say so: the scheme is
 * a browser's (`isBrowserScheme`), or what follows the scheme is itself a web address, as in `newapp:https://…` and
 * `newapp://https//…`, also percent-encoded, or an address that does the same (`newapp:googlechromes://…`). Nothing
 * else does: a host like `com.example.app://com.example.app/…` or `vscode://acme.tools/…` is the app's own and says
 * nothing about where the code goes.
 */
export function forwardsToWeb(uri: string): boolean {
  const url = new URL(uri);
  if (url.protocol === "https:" || url.protocol === "http:") return false;
  if (isBrowserScheme(url.protocol)) return true;
  // Read as it is, then each time percent-encoding is taken off, as whatever opens it might.
  for (let rest = url.href.slice(url.protocol.length); ; ) {
    if (wrapsWebAddress(rest)) return true;
    const plain = rest.replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    );
    if (plain === rest) return false;
    rest = plain;
  }
}

/** Whether what follows a scheme starts with a web address, or with an address that `forwardsToWeb` would refuse. */
function wrapsWebAddress(rest: string): boolean {
  const inner = rest.replace(/[\u0000-\u0020]/g, "").replace(/^[\\/]+/, "");
  if (/^https?(:|[\\/]{2})/i.test(inner)) return true;
  const [, scheme, after] = /^([a-z][a-z0-9+.-]*):(.*)$/is.exec(inner) ?? [];
  return (
    scheme !== undefined &&
    (isBrowserScheme(`${scheme.toLowerCase()}:`) || wrapsWebAddress(after ?? ""))
  );
}

/**
 * A redirect URI a client may register: absolute, no fragment, https (http only on loopback) or a private-use scheme
 * that doesn't forward to a web address.
 */
export function checkRedirectUri(value: unknown): string {
  if (typeof value !== "string" || value.length > MAX_URI_CHARS) {
    throw new OAuthProblem(
      "invalid_redirect_uri",
      "Each redirect URI must be a string of at most 2000 characters.",
    );
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new OAuthProblem("invalid_redirect_uri", "Each redirect URI must be an absolute URL.");
  }
  if (url.hash || value.includes("#"))
    throw new OAuthProblem("invalid_redirect_uri", "A redirect URI can't have a fragment.");
  if (FORBIDDEN_SCHEMES.has(url.protocol)) {
    throw new OAuthProblem(
      "invalid_redirect_uri",
      `A redirect URI can't use the ${url.protocol} scheme.`,
    );
  }
  if (url.protocol === "http:" && !isLoopbackUrl(url)) {
    throw new OAuthProblem(
      "invalid_redirect_uri",
      "A redirect URI must use https, or http on localhost.",
    );
  }
  if (forwardsToWeb(value)) {
    throw new OAuthProblem(
      "invalid_redirect_uri",
      "A redirect URI's scheme can't forward to a web address. Use the https address itself.",
    );
  }
  return value;
}

/** A client's name for the consent page: one line, at most 60 characters. */
export function clientName(value: unknown): string {
  const cleaned = typeof value === "string" ? defang(value).replace(/\s+/g, " ").trim() : "";
  const chars = Array.from(cleaned);
  return (
    (chars.length > MAX_CLIENT_NAME
      ? `${chars.slice(0, MAX_CLIENT_NAME - 1).join("")}…`
      : cleaned) || "An MCP client"
  );
}

/** The S256 challenge for a verifier. */
export function s256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export function validChallenge(value: unknown): value is string {
  return typeof value === "string" && CHALLENGE.test(value);
}

export interface OAuthStoreDeps {
  db: Database;
  agents: Agents;
  /** Told when a reuse ends an agent's wake-ups, so its person's open pages show that without a reload. */
  changes?: Pick<Changes, "about">;
  now: () => Date;
  newId: () => string;
}

/**
 * Connector sign-in with OAuth: registered clients (RFC 7591), one-time authorization codes bound to a client, a
 * redirect URI and a PKCE challenge, and the access and refresh tokens the agents module stores. Clients are public:
 * PKCE, not a client secret, proves the code's owner.
 */
export class OAuthStore {
  constructor(private readonly deps: OAuthStoreDeps) {}

  register(input: { redirect_uris?: unknown; client_name?: unknown }): OAuthClient {
    const uris = input.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS) {
      throw new OAuthProblem(
        "invalid_redirect_uri",
        "redirect_uris must list 1 to 10 redirect URIs.",
      );
    }
    const client: OAuthClient = {
      clientId: randomBytes(16).toString("base64url"),
      name: clientName(input.client_name),
      redirectUris: [...new Set(uris.map(checkRedirectUri))],
      createdAt: this.iso(),
      documentHost: null,
      authMethod: "none",
    };
    const stored = JSON.stringify(client.redirectUris);
    if (Buffer.byteLength(stored, "utf8") > MAX_REDIRECT_URI_BYTES) {
      throw new OAuthProblem(
        "invalid_redirect_uri",
        `The redirect URIs must take at most ${MAX_REDIRECT_URI_BYTES} bytes in all.`,
      );
    }
    this.deps.db
      .query(
        `INSERT INTO oauth_clients (id, client_id, name, redirect_uris, created_at)
         VALUES ($id, $clientId, $name, $uris, $createdAt)`,
      )
      .run({
        id: this.deps.newId(),
        clientId: client.clientId,
        name: client.name,
        uris: stored,
        createdAt: client.createdAt,
      });
    log("info", "oauth_client_registered", { client_id: client.clientId });
    return client;
  }

  /** Registered clients with no code and no token yet. */
  unusedClients(): number {
    const row = this.deps.db
      .query(
        `SELECT COUNT(*) AS n FROM oauth_clients
         WHERE client_id NOT IN (SELECT client_id FROM agent_tokens WHERE client_id IS NOT NULL)
           AND client_id NOT IN (SELECT client_id FROM oauth_codes)`,
      )
      .get() as { n: number };
    return row.n;
  }

  /**
   * Keeps at most `keep` unused clients, the newest: the oldest beyond that are deleted, but never one made in the last
   * `spareMs`, which a person may be about to allow. Returns how many went.
   */
  evictUnused(keep: number, spareMs: number): number {
    const over = this.unusedClients() - keep;
    if (over <= 0) return 0;
    const before = new Date(this.deps.now().getTime() - spareMs).toISOString();
    return this.deps.db
      .query(
        `DELETE FROM oauth_clients WHERE id IN (
           SELECT id FROM oauth_clients
           WHERE client_id NOT IN (SELECT client_id FROM agent_tokens WHERE client_id IS NOT NULL)
             AND client_id NOT IN (SELECT client_id FROM oauth_codes)
             AND created_at < $before
           ORDER BY created_at, rowid LIMIT $over)`,
      )
      .run({ over, before }).changes;
  }

  client(clientId: unknown): OAuthClient | null {
    if (typeof clientId !== "string" || clientId === "") return null;
    const row = this.deps.db
      .query("SELECT * FROM oauth_clients WHERE client_id = $clientId")
      .get({ clientId }) as ClientRow | null;
    if (!row) return null;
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

  /** A one-time code for the agent, returned only here. Exchanged within 10 minutes, with the matching verifier. */
  issueCode(input: {
    clientId: string;
    agentId: string;
    redirectUri: string;
    challenge: string;
  }): string {
    const code = randomBytes(32).toString("base64url");
    const at = this.deps.now();
    this.deps.db
      .query(
        `INSERT INTO oauth_codes (id, code_hash, client_id, agent_id, redirect_uri, challenge, created_at, expires_at)
         VALUES ($id, $hash, $clientId, $agentId, $redirectUri, $challenge, $createdAt, $expiresAt)`,
      )
      .run({
        id: this.deps.newId(),
        hash: hashSecret(code),
        clientId: input.clientId,
        agentId: input.agentId,
        redirectUri: input.redirectUri,
        challenge: input.challenge,
        createdAt: at.toISOString(),
        expiresAt: new Date(at.getTime() + CODE_MS).toISOString(),
      });
    return code;
  }

  /**
   * Exchanges a code for tokens. The code works once, for its client, its redirect URI and the verifier of its
   * challenge. A second use revokes the tokens the first one got (RFC 6749 §4.1.2).
   */
  exchangeCode(input: {
    code: unknown;
    clientId: unknown;
    redirectUri: unknown;
    verifier: unknown;
    keyThumbprint?: string | null;
  }): TokenSet {
    const { db } = this.deps;
    if (typeof input.code !== "string" || input.code === "")
      throw new OAuthProblem("invalid_request", "code is required.");
    if (typeof input.clientId !== "string" || input.clientId === "") {
      throw new OAuthProblem("invalid_client", "client_id is required.", 401);
    }
    if (typeof input.verifier !== "string" || !VERIFIER.test(input.verifier)) {
      throw new OAuthProblem(
        "invalid_request",
        "code_verifier must be 43 to 128 unreserved characters.",
      );
    }
    if (!this.client(input.clientId))
      throw new OAuthProblem("invalid_client", "Unknown client_id.", 401);
    const verifier = input.verifier;
    const outcome = db.transaction((): TokenSet | OAuthProblem => {
      const row = db
        .query("SELECT * FROM oauth_codes WHERE code_hash = $hash")
        .get({ hash: hashSecret(input.code as string) }) as {
        id: string;
        client_id: string;
        agent_id: string;
        redirect_uri: string;
        challenge: string;
        expires_at: string;
        used_at: string | null;
      } | null;
      if (!row || row.client_id !== input.clientId)
        throw new OAuthProblem("invalid_grant", "The code isn't valid for this client.");
      if (row.used_at) {
        // Returned, not thrown, so the revocation commits.
        this.revokeClientTokens(row.agent_id, row.client_id);
        log("warn", "oauth_code_reused", { agent_id: row.agent_id, client_id: row.client_id });
        return new OAuthProblem("invalid_grant", "The code was already used.");
      }
      if (Date.parse(row.expires_at) <= this.deps.now().getTime())
        throw new OAuthProblem("invalid_grant", "The code expired.");
      if (input.redirectUri !== undefined && input.redirectUri !== row.redirect_uri) {
        throw new OAuthProblem(
          "invalid_grant",
          "redirect_uri doesn't match the authorization request.",
        );
      }
      if (!sameSecret(s256(verifier), row.challenge))
        throw new OAuthProblem("invalid_grant", "code_verifier doesn't match.");
      db.query("UPDATE oauth_codes SET used_at = $at WHERE id = $id").run({
        id: row.id,
        at: this.iso(),
      });
      const agent = this.deps.agents.get(row.agent_id);
      if (!agent) throw new OAuthProblem("invalid_grant", "The agent was removed.");
      log("info", "oauth_tokens_issued", {
        agent_id: agent.id,
        client_id: row.client_id,
        grant: "authorization_code",
      });
      return this.tokensFor(agent, row.client_id, null, input.keyThumbprint ?? null);
    })();
    if (outcome instanceof OAuthProblem) throw outcome;
    return outcome;
  }

  /**
   * Swaps a refresh token for a new access token and a new refresh token. The old refresh token stops working, and so
   * do the access tokens the client held. A client that hands the old refresh token in again within REFRESH_GRACE_MS,
   * while the tokens that swap gave are still the newest of the line, gets those same tokens: a retry signs nobody out.
   * Handed in later, or after those tokens were swapped in turn, the refresh token was copied by someone: the agent's
   * tokens for that client are all deleted (RFC 9700 §4.14.2), and the app signs in again.
   */
  refresh(input: {
    refreshToken: unknown;
    clientId: unknown;
    keyThumbprint?: string | null;
  }): TokenSet {
    const { db } = this.deps;
    if (typeof input.refreshToken !== "string" || input.refreshToken === "") {
      throw new OAuthProblem("invalid_request", "refresh_token is required.");
    }
    const refreshToken = input.refreshToken;
    const hash = hashSecret(refreshToken);
    const outcome = db.transaction((): TokenSet | OAuthProblem => {
      const row = this.refreshRow(hash);
      if (
        !row ||
        (row.expires_at !== null && Date.parse(row.expires_at) <= this.deps.now().getTime())
      ) {
        throw new OAuthProblem("invalid_grant", "The refresh token isn't valid.");
      }
      // A refresh token issued to a client that proved a key is swapped only by whoever proves that key again.
      if (row.key_thumbprint !== null && row.key_thumbprint !== (input.keyThumbprint ?? null)) {
        throw new OAuthProblem(
          "invalid_grant",
          "The refresh token is bound to a key, and this request doesn't prove that key (a DPoP header).",
        );
      }
      if (row.client_id?.startsWith(ROTATED)) {
        const clientId = row.client_id.slice(ROTATED.length);
        const again =
          input.clientId === undefined || input.clientId === clientId
            ? this.sameAgain(refreshToken, row, clientId, input.keyThumbprint ?? null)
            : null;
        if (again) {
          // A warning, though a retry is expected: a refresh token handed in twice is worth seeing in the log.
          log("warn", "oauth_refresh_retried", { agent_id: row.agent_id, client_id: clientId });
          return again;
        }
        // Returned, not thrown, so the revocation commits.
        this.revokeClientTokens(row.agent_id, clientId);
        log("warn", "oauth_refresh_reused", { agent_id: row.agent_id, client_id: clientId });
        return new OAuthProblem("invalid_grant", "The refresh token isn't valid.");
      }
      if (input.clientId !== undefined && input.clientId !== row.client_id) {
        throw new OAuthProblem("invalid_grant", "The refresh token belongs to another client.");
      }
      const agent = this.deps.agents.get(row.agent_id);
      if (!agent || agent.revokedAt !== null || !row.client_id)
        throw new OAuthProblem("invalid_grant", "The refresh token isn't valid.");
      const salt = randomBytes(32).toString("base64url");
      db.query(
        "UPDATE agent_tokens SET client_id = $rotated, rotated_at = $at, grace_salt = $salt WHERE token_hash = $hash",
      ).run({
        hash,
        rotated: ROTATED + row.client_id,
        at: this.iso(),
        salt,
      });
      db.query(
        "DELETE FROM agent_tokens WHERE agent_id = $agentId AND client_id = $clientId AND kind = 'access'",
      ).run({ agentId: agent.id, clientId: row.client_id });
      log("info", "oauth_tokens_issued", {
        agent_id: agent.id,
        client_id: row.client_id,
        grant: "refresh_token",
      });
      // The tokens stay bound to the key the old one was bound to. One that was bound to none takes the key this
      // request proved, when it proved one: a client that starts proving a key gets tokens that need it from then on.
      return this.tokensFor(
        agent,
        row.client_id,
        successor(refreshToken, salt),
        row.key_thumbprint ?? input.keyThumbprint ?? null,
      );
    })();
    if (outcome instanceof OAuthProblem) throw outcome;
    return outcome;
  }

  /** The client a code was issued to, for the token endpoint to hold the request against: null for a code that isn't one. */
  /**
   * Whether a code can still be exchanged: issued, not used and not expired. The page after Allow asks before it sends
   * the browser back with the code, since a code sent in twice ends the connection it made.
   */
  codeUnused(code: string): boolean {
    const row = this.deps.db
      .query("SELECT expires_at, used_at FROM oauth_codes WHERE code_hash = $hash")
      .get({ hash: hashSecret(code) }) as {
      expires_at: string;
      used_at: string | null;
    } | null;
    return (
      row !== null && row.used_at === null && Date.parse(row.expires_at) > this.deps.now().getTime()
    );
  }

  codeClientId(code: unknown): string | null {
    if (typeof code !== "string" || code === "") return null;
    return (
      (
        this.deps.db
          .query("SELECT client_id FROM oauth_codes WHERE code_hash = $hash")
          .get({ hash: hashSecret(code) }) as { client_id: string } | null
      )?.client_id ?? null
    );
  }

  /** The client a refresh token was issued to, for a request that doesn't say: null for a token that isn't one. */
  refreshClientId(refreshToken: unknown): string | null {
    if (typeof refreshToken !== "string" || refreshToken === "") return null;
    const clientId = this.refreshRow(hashSecret(refreshToken))?.client_id ?? null;
    return clientId?.startsWith(ROTATED) ? clientId.slice(ROTATED.length) : clientId;
  }

  private refreshRow(hash: string): RefreshRow | null {
    return this.deps.db
      .query(
        "SELECT agent_id, client_id, key_thumbprint, expires_at, rotated_at, grace_salt FROM agent_tokens WHERE token_hash = $hash AND kind = 'refresh'",
      )
      .get({ hash }) as RefreshRow | null;
  }

  /**
   * For a refresh token handed in again within the grace minute of its swap: exactly the tokens that swap gave, made
   * again, while they are still the newest of the line (the refresh token not swapped in turn, the access token not
   * ended). Null when it is no retry: the minute is over, those tokens moved on or are gone, or the agent is.
   */
  private sameAgain(
    refreshToken: string,
    row: RefreshRow,
    clientId: string,
    proved: string | null,
  ): TokenSet | null {
    const now = this.deps.now().getTime();
    if (
      row.rotated_at === null ||
      row.grace_salt === null ||
      now - Date.parse(row.rotated_at) > REFRESH_GRACE_MS
    )
      return null;
    const next = successor(refreshToken, row.grace_salt);
    const head = this.refreshRow(hashSecret(next.refresh));
    if (!head || head.agent_id !== row.agent_id || head.client_id !== clientId) return null;
    // The swap bound its tokens to a key: only a request that proves that same key is that client retrying. (Tokens
    // the swap left unbound come back as they are, whatever the retry proves: the same pair, never another binding.)
    if (head.key_thumbprint !== null && head.key_thumbprint !== proved) return null;
    const access = this.deps.db
      .query(
        "SELECT expires_at FROM agent_tokens WHERE token_hash = $hash AND kind = 'access' AND client_id = $clientId",
      )
      .get({ hash: hashSecret(next.access), clientId }) as { expires_at: string } | null;
    const agent = this.deps.agents.get(row.agent_id);
    if (!access || Date.parse(access.expires_at) <= now || !agent || agent.revokedAt !== null)
      return null;
    const left = Math.max(1, Math.floor((Date.parse(access.expires_at) - now) / 1000));
    return {
      access_token: next.access,
      token_type: head.key_thumbprint ? "DPoP" : "Bearer",
      expires_in: left,
      refresh_token: next.refresh,
    };
  }

  /** A new access token and refresh token for the client: random, or the ones a swap makes from the old refresh token. */
  private tokensFor(
    agent: Agent,
    clientId: string,
    values: { access: string; refresh: string } | null = null,
    keyThumbprint: string | null = null,
  ): TokenSet {
    const at = this.deps.now().getTime();
    const access = this.deps.agents.issueToken(agent.id, "access", {
      clientId,
      expiresAt: new Date(at + ACCESS_TOKEN_MS).toISOString(),
      value: values?.access,
      keyThumbprint,
    });
    const refresh = this.deps.agents.issueToken(agent.id, "refresh", {
      clientId,
      expiresAt: new Date(at + REFRESH_TOKEN_MS).toISOString(),
      value: values?.refresh,
      keyThumbprint,
    });
    return {
      access_token: access,
      token_type: keyThumbprint ? "DPoP" : "Bearer",
      expires_in: ACCESS_TOKEN_MS / 1000,
      refresh_token: refresh,
    };
  }

  /**
   * A code or refresh token came back a second time, so someone else may hold the client's tokens: every token of the
   * agent and client goes, and so do the agent's event subscriptions and the wake URL the agent set, which that
   * someone may have made. Neither names its client, so all of the agent's end; a client still signed in sets wake-ups
   * up again. A wake URL the person set on the agent's page stays.
   */
  private revokeClientTokens(agentId: string, clientId: string): void {
    this.deps.db
      .query(
        "DELETE FROM agent_tokens WHERE agent_id = $agentId AND client_id IN ($clientId, $rotated)",
      )
      .run({ agentId, clientId, rotated: ROTATED + clientId });
    endWakeUps(this.deps.db, [agentId], { wakeUrls: "agent_set" });
    this.deps.changes?.about({ agents: [agentId] }, "agents");
  }

  private iso(): string {
    return this.deps.now().toISOString();
  }
}
