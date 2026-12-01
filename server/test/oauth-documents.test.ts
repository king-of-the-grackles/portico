import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeProof, newKeyPair } from "../../plugin-claude-code/src/signing";
import type { SafeGet } from "../src/core/webhooks";
import { isDocumentClientId } from "../src/oauth/client-documents";
import { s256 } from "../src/oauth/store";
import { addOwner, HOUR, makePortico, PUBLIC_URL, signIn } from "./helpers";

type P = ReturnType<typeof makePortico>;
type Json = Record<string, any>;

// The two documents as their vendors published them when this was written (30 November 2026): ChatGPT signs its token
// requests with a key at its own address, and Claude publishes a document and no keys, so it stays a public client.
const CHATGPT = "https://chatgpt.com/oauth/client.json";
const CHATGPT_KEYS = "https://chatgpt.com/oauth/jwks.json";
const CHATGPT_REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";
const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const CLAUDE_REDIRECT = "https://claude.ai/api/mcp/auth_callback";

function rsaKey(kid: string) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { privateKey, jwk: { ...(publicKey.export({ format: "jwk" }) as object), kid, use: "sig", alg: "RS256" } };
}

/** The vendors' addresses, served from memory: what each serves can be changed or taken away mid-test. */
function fakeWeb() {
  const key = rsaKey("cimd-1");
  const pages = new Map<string, unknown>([
    [
      CHATGPT,
      {
        client_id: CHATGPT,
        client_uri: "https://chatgpt.com/",
        redirect_uris: [CHATGPT_REDIRECT],
        token_endpoint_auth_method: "private_key_jwt",
        token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
        grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:jwt-bearer"],
        response_types: ["code"],
        client_name: "ChatGPT",
        logo_uri: "https://persistent.oaistatic.com/sonic/misc/openai-logo.png",
        token_endpoint_auth_signing_alg: "RS256",
        jwks_uri: CHATGPT_KEYS,
      },
    ],
    [CHATGPT_KEYS, { keys: [key.jwk] }],
    [
      CLAUDE,
      {
        client_id: CLAUDE,
        client_name: "Claude",
        client_uri: "https://claude.ai",
        redirect_uris: [CLAUDE_REDIRECT],
        grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:jwt-bearer"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
    ],
  ]);
  const fetched: string[] = [];
  const get: SafeGet = async (url) => {
    fetched.push(url);
    if (!pages.has(url)) return { status: 404, body: "" };
    const page = pages.get(url);
    return { status: 200, body: typeof page === "string" ? page : JSON.stringify(page) };
  };
  return { get, pages, fetched, key };
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: s256(verifier) };
}

/** A signed token request's note, as a client makes one (RFC 7523): about itself, to this server, good for a minute. */
function assertion(p: P, clientId: string, key: { privateKey: KeyObject; jwk: { kid?: string } }, over: Json = {}, header: Json = {}): string {
  const now = Math.floor(p.clock.now().getTime() / 1000);
  const enc = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${enc({ alg: "RS256", typ: "JWT", kid: key.jwk.kid, ...header })}.${enc({ iss: clientId, sub: clientId, aud: PUBLIC_URL, iat: now, exp: now + 60, jti: randomBytes(8).toString("hex"), ...over })}`;
  return `${body}.${sign("sha256", Buffer.from(body), key.privateKey).toString("base64url")}`;
}

const ASSERTION = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

function token(p: P, fields: Record<string, string>, headers: Record<string, string> = {}) {
  return p.app.request(`${PUBLIC_URL}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields).toString() });
}

/** A person allows the client on the consent page, as its own script posts the form: a code comes back. */
let allowed = 0;
async function allow(p: P, cookie: string, clientId: string, redirectUri: string, challenge: string, kind = "dots"): Promise<string> {
  const name = `${kind === "other" ? "app" : kind}-${++allowed}`;
  const res = await p.app.request(`${PUBLIC_URL}/oauth/authorize`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: PUBLIC_URL, host: "portico.example.com", cookie },
    body: JSON.stringify({ client_id: clientId, redirect_uri: redirectUri, state: "s", code_challenge: challenge, code_challenge_method: "S256", name, kind }),
  });
  expect(res.status).toBe(200);
  return new URL(((await res.json()) as { next: string }).next).searchParams.get("code")!;
}

async function scene() {
  const web = fakeWeb();
  const p = makePortico({ documentGet: web.get });
  const cookie = signIn(p, await addOwner(p));
  return { p, cookie, web };
}

const mcp = (p: P, accessToken: string, headers: Record<string, string> = {}) =>
  p.app.request(`${PUBLIC_URL}/mcp`, { method: "POST", headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });

describe("a client known by a document at its own address", () => {
  test("which client IDs are a document's address", () => {
    for (const yes of [CHATGPT, CLAUDE, "https://chatgpt.com/oauth/BpZIpxL-aggt/client.json"]) expect([yes, isDocumentClientId(yes)]).toEqual([yes, true]);
    for (const no of ["abc123", "http://chatgpt.com/oauth/client.json", "https://chatgpt.com", "https://chatgpt.com/", "https://u:p@x.example/c.json", "https://x.example/a/../c.json", "https://x.example/c.json#f", 7, null]) {
      expect([no, isDocumentClientId(no)]).toEqual([no, false]);
    }
  });

  test("the consent page says which site the app was verified from, and the document's redirect address is the only one taken", async () => {
    const { p, cookie, web } = await scene();
    const { challenge } = pkce();
    const query = (redirect: string) => new URLSearchParams({ response_type: "code", client_id: CHATGPT, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state: "s" }).toString();
    const page = await p.app.request(`${PUBLIC_URL}/oauth/authorize?${query(CHATGPT_REDIRECT)}`, { headers: { cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Verified from <strong>“chatgpt.com”</strong>");
    expect(html).toContain("The app signs each of its requests for access with its own key.");
    expect(web.fetched).toEqual([CHATGPT, CHATGPT_KEYS]);
    // Someone else's address with the vendor's client ID: refused on a page, never redirected to.
    const evil = await p.app.request(`${PUBLIC_URL}/oauth/authorize?${query("https://evil.example/cb")}`, { headers: { cookie } });
    expect(evil.status).toBe(400);
    expect(evil.headers.get("location")).toBeNull();
    // Read once, then from the stored copy until it is an hour old.
    await p.app.request(`${PUBLIC_URL}/oauth/authorize?${query(CHATGPT_REDIRECT)}`, { headers: { cookie } });
    expect(web.fetched).toHaveLength(2);
    p.clock.advance(HOUR + 1000);
    await p.app.request(`${PUBLIC_URL}/oauth/authorize?${query(CHATGPT_REDIRECT)}`, { headers: { cookie } });
    expect(web.fetched).toHaveLength(4);
  });

  test("a client whose document names keys gets tokens only for signed requests: a copied code or refresh token is no use alone", async () => {
    const { p, cookie, web } = await scene();
    const { verifier, challenge } = pkce();
    const code = await allow(p, cookie, CHATGPT, CHATGPT_REDIRECT, challenge);
    const base = { grant_type: "authorization_code", client_id: CHATGPT, code, code_verifier: verifier, redirect_uri: CHATGPT_REDIRECT };
    // The code and its verifier, without the vendor's signature: nothing.
    const bare = await token(p, base);
    expect(bare.status).toBe(401);
    expect(((await bare.json()) as Json).error).toBe("invalid_client");
    const signed = await token(p, { ...base, client_assertion_type: ASSERTION, client_assertion: assertion(p, CHATGPT, web.key) });
    expect(signed.status).toBe(200);
    const tokens = (await signed.json()) as Json;
    expect(tokens.token_type).toBe("Bearer");
    expect((await mcp(p, tokens.access_token)).status).toBe(200);
    // The refresh token alone, as a thief would hold it, with or without the client ID.
    expect((await token(p, { grant_type: "refresh_token", refresh_token: tokens.refresh_token })).status).toBe(401);
    expect((await token(p, { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: CHATGPT })).status).toBe(401);
    // The thief's tries used nothing up: the vendor's own signed refresh still works, and may leave client_id out.
    const refreshed = await token(p, { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_assertion_type: ASSERTION, client_assertion: assertion(p, CHATGPT, web.key) });
    expect(refreshed.status).toBe(200);
  });

  test("naming another client at the token endpoint gets around nothing: the grant's own client decides whether the request must be signed", async () => {
    const { p, cookie, web } = await scene();
    const { verifier, challenge } = pkce();
    const code = await allow(p, cookie, CHATGPT, CHATGPT_REDIRECT, challenge);
    const base = { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: CHATGPT_REDIRECT, client_assertion_type: ASSERTION, client_assertion: assertion(p, CHATGPT, web.key) };
    const tokens = (await (await token(p, { ...base, client_id: CHATGPT })).json()) as Json;
    // A public client of the thief's own, named with ChatGPT's refresh token or a fresh code of ChatGPT's.
    const reg = await p.app.request(`${PUBLIC_URL}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Mine", redirect_uris: ["http://localhost:1/cb"] }) });
    const mine = ((await reg.json()) as Json).client_id as string;
    const fetched = web.fetched.length;
    expect((await token(p, { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: mine })).status).toBe(401);
    const second = pkce();
    const code2 = await allow(p, cookie, CHATGPT, CHATGPT_REDIRECT, second.challenge);
    expect((await token(p, { grant_type: "authorization_code", client_id: mine, code: code2, code_verifier: second.verifier, redirect_uri: CHATGPT_REDIRECT })).status).toBe(401);
    // The token endpoint read no new address, and the vendor's own signed refresh still works.
    expect(web.fetched.filter((url) => !url.startsWith("https://chatgpt.com/"))).toEqual([]);
    expect(web.fetched.length).toBe(fetched);
    expect((await token(p, { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_assertion_type: ASSERTION, client_assertion: assertion(p, CHATGPT, web.key) })).status).toBe(200);
  });

  test("a key the vendor took back stops counting within the hour, and stored keys nobody could confirm for a week are trusted no longer", async () => {
    const { p, cookie, web } = await scene();
    const { verifier, challenge } = pkce();
    const code = await allow(p, cookie, CHATGPT, CHATGPT_REDIRECT, challenge);
    const signed = () => ({ client_assertion_type: ASSERTION, client_assertion: assertion(p, CHATGPT, web.key) });
    let tokens = (await (await token(p, { grant_type: "authorization_code", client_id: CHATGPT, code, code_verifier: verifier, redirect_uri: CHATGPT_REDIRECT, ...signed() })).json()) as Json;
    const refresh = async () => {
      const res = await token(p, { grant_type: "refresh_token", refresh_token: tokens.refresh_token, ...signed() });
      if (res.status === 200) tokens = (await res.json()) as Json;
      return res.status;
    };
    // The vendor's address is down: the stored keys carry on for days, and each try is spaced out.
    const keys = web.pages.get(CHATGPT_KEYS);
    const doc = web.pages.get(CHATGPT);
    web.pages.delete(CHATGPT);
    web.pages.delete(CHATGPT_KEYS);
    p.clock.advance(3 * 24 * HOUR);
    const before = web.fetched.length;
    expect(await refresh()).toBe(200);
    expect(await refresh()).toBe(200);
    expect(web.fetched.length).toBe(before + 1);
    // A week with no word from the vendor's address: the stored keys are trusted no longer.
    p.clock.advance(5 * 24 * HOUR);
    expect(await refresh()).toBe(401);
    // Back up, with the old key taken away and a new one published: the old key signs nothing from the next read on.
    const next = rsaKey("cimd-2");
    web.pages.set(CHATGPT, doc);
    web.pages.set(CHATGPT_KEYS, { keys: [next.jwk] });
    p.clock.advance(11 * 60_000);
    expect(await refresh()).toBe(401);
    void keys;
    const res = await token(p, { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_assertion_type: ASSERTION, client_assertion: assertion(p, CHATGPT, next) });
    expect(res.status).toBe(200);
  });

  test("a stored client whose address is down is asked again after a while, not on every request", async () => {
    const { p, cookie, web } = await scene();
    const { challenge } = pkce();
    const page = () => p.app.request(`${PUBLIC_URL}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: CLAUDE, redirect_uri: CLAUDE_REDIRECT, code_challenge: challenge, code_challenge_method: "S256" }).toString()}`, { headers: { cookie } });
    expect((await page()).status).toBe(200);
    web.pages.delete(CLAUDE);
    p.clock.advance(HOUR + 1000);
    const before = web.fetched.length;
    for (let n = 0; n < 5; n++) expect((await page()).status).toBe(200);
    expect(web.fetched.length).toBe(before + 1);
    p.clock.advance(11 * 60_000);
    await page();
    expect(web.fetched.length).toBe(before + 2);
  });

  test("a signed token request must be the client's own, for this server, in date, and new each time", async () => {
    const { p, cookie, web } = await scene();
    const other = rsaKey("cimd-1");
    const tries: [string, () => string][] = [
      ["another key under the same key ID", () => assertion(p, CHATGPT, other)],
      ["made out to another server", () => assertion(p, CHATGPT, web.key, { aud: "https://other.example.com" })],
      ["about another client", () => assertion(p, CHATGPT, web.key, { sub: "https://evil.example/c.json" })],
      ["run out", () => assertion(p, CHATGPT, web.key, { exp: Math.floor(p.clock.now().getTime() / 1000) - 600 })],
      ["good for a year", () => assertion(p, CHATGPT, web.key, { exp: Math.floor(p.clock.now().getTime() / 1000) + 365 * 86400 })],
      ["no algorithm", () => assertion(p, CHATGPT, web.key, {}, { alg: "none" })],
      ["a shared-secret algorithm", () => assertion(p, CHATGPT, web.key, {}, { alg: "HS256" })],
    ];
    for (const [what, make] of tries) {
      const { verifier, challenge } = pkce();
      const code = await allow(p, cookie, CHATGPT, CHATGPT_REDIRECT, challenge);
      const res = await token(p, { grant_type: "authorization_code", client_id: CHATGPT, code, code_verifier: verifier, redirect_uri: CHATGPT_REDIRECT, client_assertion_type: ASSERTION, client_assertion: make() });
      expect([what, res.status]).toEqual([what, 401]);
    }
    // The token endpoint's own address is as good a name for this server as its base address; one note works once.
    const { verifier, challenge } = pkce();
    const code = await allow(p, cookie, CHATGPT, CHATGPT_REDIRECT, challenge);
    const note = assertion(p, CHATGPT, web.key, { aud: [`${PUBLIC_URL}/oauth/token`] });
    const fields = { grant_type: "authorization_code", client_id: CHATGPT, code, code_verifier: verifier, redirect_uri: CHATGPT_REDIRECT, client_assertion_type: ASSERTION, client_assertion: note };
    const first = (await (await token(p, fields)).json()) as Json;
    expect(first.access_token).toBeDefined();
    const again = await token(p, { grant_type: "refresh_token", refresh_token: first.refresh_token, client_assertion_type: ASSERTION, client_assertion: note });
    expect(again.status).toBe(401);
  });

  test("the vendor changes its key: a request signed with the new one is taken once the key address lists it", async () => {
    const { p, cookie, web } = await scene();
    const { verifier, challenge } = pkce();
    const code = await allow(p, cookie, CHATGPT, CHATGPT_REDIRECT, challenge);
    const next = rsaKey("cimd-2");
    web.pages.set(CHATGPT_KEYS, { keys: [next.jwk] });
    const res = await token(p, { grant_type: "authorization_code", client_id: CHATGPT, code, code_verifier: verifier, redirect_uri: CHATGPT_REDIRECT, client_assertion_type: ASSERTION, client_assertion: assertion(p, CHATGPT, next) });
    expect(res.status).toBe(200);
  });

  test("a client whose document names no keys (Claude today) is verified by its site and stays a bearer client", async () => {
    const { p, cookie } = await scene();
    const { verifier, challenge } = pkce();
    const query = new URLSearchParams({ response_type: "code", client_id: CLAUDE, redirect_uri: CLAUDE_REDIRECT, code_challenge: challenge, code_challenge_method: "S256" }).toString();
    const html = await (await p.app.request(`${PUBLIC_URL}/oauth/authorize?${query}`, { headers: { cookie } })).text();
    expect(html).toContain("Verified from <strong>“claude.ai”</strong>");
    expect(html).not.toContain("signs each of its requests");
    const code = await allow(p, cookie, CLAUDE, CLAUDE_REDIRECT, challenge, "claude-duet");
    const res = await token(p, { grant_type: "authorization_code", client_id: CLAUDE, code, code_verifier: verifier, redirect_uri: CLAUDE_REDIRECT });
    expect(res.status).toBe(200);
    const tokens = (await res.json()) as Json;
    expect((await mcp(p, tokens.access_token)).status).toBe(200);
    expect((await token(p, { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: CLAUDE })).status).toBe(200);
  });

  test("a document that isn't the client's own, or can't be read, is refused on a page, and one that goes away later signs nobody out", async () => {
    const { p, cookie, web } = await scene();
    const { challenge, verifier } = pkce();
    const authorize = (clientId: string, redirect: string) =>
      p.app.request(`${PUBLIC_URL}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256" }).toString()}`, { headers: { cookie } });
    // A document on one site that sends access to another, or that only borrows a known name.
    web.pages.set("https://away.example/c.json", { client_id: "https://away.example/c.json", client_name: "ChatGPT", redirect_uris: ["https://elsewhere.example/cb"] });
    expect((await authorize("https://away.example/c.json", "https://elsewhere.example/cb")).status).toBe(400);
    web.pages.set("https://lookalike.example/c.json", { client_id: "https://lookalike.example/c.json", client_name: "ChatGPT", redirect_uris: ["https://lookalike.example/cb", "http://localhost:3334/cb"] });
    const lookalike = await (await authorize("https://lookalike.example/c.json", "https://lookalike.example/cb")).text();
    expect(lookalike).toContain("Verified from <strong>“lookalike.example”</strong>");
    expect(lookalike).toContain("“https://lookalike.example/c.json”");
    expect(lookalike).toContain("What was checked is the site, not the name: any site can call its app by any name.");
    expect(await (await authorize("https://lookalike.example/c.json", "http://localhost:3334/cb")).text()).toContain("on your own computer");
    p.db.run("DELETE FROM oauth_clients");
    web.pages.set("https://evil.example/c.json", { client_id: CHATGPT, client_name: "ChatGPT", redirect_uris: ["https://evil.example/cb"] });
    web.pages.set("https://secret.example/c.json", { client_id: "https://secret.example/c.json", redirect_uris: ["https://secret.example/cb"], token_endpoint_auth_method: "client_secret_post" });
    web.pages.set("https://nokeys.example/c.json", { client_id: "https://nokeys.example/c.json", redirect_uris: ["https://nokeys.example/cb"], token_endpoint_auth_method: "private_key_jwt" });
    web.pages.set("https://html.example/c.json", "<html>not json</html>");
    for (const id of ["https://evil.example/c.json", "https://secret.example/c.json", "https://nokeys.example/c.json", "https://html.example/c.json", "https://gone.example/c.json"]) {
      const res = await authorize(id, new URL(id).origin + "/cb");
      expect([id, res.status, res.headers.get("location")]).toEqual([id, 400, null]);
    }
    expect((p.db.query("SELECT COUNT(*) AS n FROM oauth_clients").get() as { n: number }).n).toBe(0);
    // A client people already use keeps working from the stored copy while its address is down.
    const code = await allow(p, cookie, CLAUDE, CLAUDE_REDIRECT, challenge, "claude-duet");
    const tokens = (await (await token(p, { grant_type: "authorization_code", client_id: CLAUDE, code, code_verifier: verifier, redirect_uri: CLAUDE_REDIRECT })).json()) as Json;
    web.pages.delete(CLAUDE);
    p.clock.advance(2 * HOUR - 60_000 * 61);
    expect((await token(p, { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: CLAUDE })).status).toBe(200);
    p.clock.advance(HOUR);
    expect((await authorize(CLAUDE, CLAUDE_REDIRECT)).status).toBe(200);
  });

  test("nothing is fetched for someone who isn't signed in, or at the token endpoint, and one person can't have Portico read addresses without end", async () => {
    const { p, cookie, web } = await scene();
    const { challenge } = pkce();
    const query = (clientId: string, redirect: string) => new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256" }).toString();
    // Signed out: sent to sign in first, with nothing read.
    const signedOut = await p.app.request(`${PUBLIC_URL}/oauth/authorize?${query(CHATGPT, CHATGPT_REDIRECT)}`);
    expect(signedOut.status).toBe(303);
    expect(signedOut.headers.get("location")).toContain("/sign-in?next=");
    // The token endpoint, which anyone can call, with an address Portico has no client for.
    const cold = await token(p, { grant_type: "authorization_code", client_id: "https://probe.example/c.json", code: "x".repeat(43), code_verifier: "v".repeat(43) });
    expect(cold.status).toBe(401);
    expect(web.fetched).toEqual([]);
    expect((p.db.query("SELECT COUNT(*) AS n FROM oauth_clients").get() as { n: number }).n).toBe(0);
    // Signed in: read. Then twenty more new addresses in the hour, and the next is refused unread.
    expect((await p.app.request(`${PUBLIC_URL}/oauth/authorize?${query(CHATGPT, CHATGPT_REDIRECT)}`, { headers: { cookie } })).status).toBe(200);
    for (let n = 0; n < 19; n++) await p.app.request(`${PUBLIC_URL}/oauth/authorize?${query(`https://x${n}.example/c.json`, `https://x${n}.example/cb`)}`, { headers: { cookie } });
    const before = web.fetched.length;
    const over = await p.app.request(`${PUBLIC_URL}/oauth/authorize?${query("https://one-more.example/c.json", "https://one-more.example/cb")}`, { headers: { cookie } });
    expect(over.status).toBe(400);
    expect(await over.text()).toContain("too many new apps");
    expect(web.fetched.length).toBe(before);
    // A client already stored is still read and used: the limit is on new addresses only.
    expect((await p.app.request(`${PUBLIC_URL}/oauth/authorize?${query(CHATGPT, CHATGPT_REDIRECT)}`, { headers: { cookie } })).status).toBe(200);
  });

  test("switching PORTICO_CLIENT_DOCUMENTS off later loosens nothing for a client stored as one that signs: its copied refresh token still gets nothing", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "po-docs-"));
    try {
      const web = fakeWeb();
      const on = makePortico({ dataDir, documentGet: web.get });
      const cookie = signIn(on, await addOwner(on));
      const { verifier, challenge } = pkce();
      const code = await allow(on, cookie, CHATGPT, CHATGPT_REDIRECT, challenge);
      const tokens = (await (await token(on, { grant_type: "authorization_code", client_id: CHATGPT, code, code_verifier: verifier, redirect_uri: CHATGPT_REDIRECT, client_assertion_type: ASSERTION, client_assertion: assertion(on, CHATGPT, web.key) })).json()) as Json;
      on.close();
      on.db.close();
      // The same data, started again with the setting off.
      const off = makePortico({ dataDir, documentGet: web.get, config: { clientDocuments: false } });
      expect(((await (await off.app.request("/.well-known/oauth-authorization-server")).json()) as Json).client_id_metadata_document_supported).toBeUndefined();
      for (const fields of [{}, { client_id: CHATGPT }] as Record<string, string>[]) expect((await token(off, { grant_type: "refresh_token", refresh_token: tokens.refresh_token, ...fields })).status).toBe(401);
      // The vendor itself, signing, carries on; a new client by document is not taken.
      expect((await token(off, { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_assertion_type: ASSERTION, client_assertion: assertion(off, CHATGPT, web.key) })).status).toBe(200);
      const page = await off.app.request(`${PUBLIC_URL}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: CLAUDE, redirect_uri: CLAUDE_REDIRECT, code_challenge: challenge, code_challenge_method: "S256" }).toString()}`, { headers: { cookie: signIn(off, off.people.list()[0]!) } });
      expect(page.status).toBe(400);
      off.close();
      off.db.close();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("with PORTICO_CLIENT_DOCUMENTS off, a document's address is just an unknown client, and nothing is fetched", async () => {
    const web = fakeWeb();
    const p = makePortico({ documentGet: web.get, config: { clientDocuments: false } });
    const cookie = signIn(p, await addOwner(p));
    const { challenge } = pkce();
    const query = new URLSearchParams({ response_type: "code", client_id: CHATGPT, redirect_uri: CHATGPT_REDIRECT, code_challenge: challenge, code_challenge_method: "S256" }).toString();
    expect((await p.app.request(`${PUBLIC_URL}/oauth/authorize?${query}`, { headers: { cookie } })).status).toBe(400);
    expect(web.fetched).toEqual([]);
  });
});

describe("a connector that registers itself and sends a bearer token", () => {
  async function registered(p: P, cookie: string) {
    const reg = await p.app.request(`${PUBLIC_URL}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Cursor", redirect_uris: ["http://localhost:4567/callback"] }) });
    const clientId = ((await reg.json()) as Json).client_id as string;
    const { verifier, challenge } = pkce();
    const code = await allow(p, cookie, clientId, "http://localhost:4567/callback", challenge, "other");
    return { clientId, code, verifier };
  }

  test("works exactly as before: no document is read, no signature and no proof is asked", async () => {
    const { p, cookie, web } = await scene();
    const { clientId, code, verifier } = await registered(p, cookie);
    const res = await token(p, { grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: "http://localhost:4567/callback" });
    expect(res.status).toBe(200);
    const tokens = (await res.json()) as Json;
    expect(tokens.token_type).toBe("Bearer");
    expect((await mcp(p, tokens.access_token)).status).toBe(200);
    const swapped = await token(p, { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId });
    expect(swapped.status).toBe(200);
    expect(web.fetched).toEqual([]);
  });

  test("one that chooses to prove a key gets tokens that work only with that key, at the token endpoint and on every request", async () => {
    const { p, cookie } = await scene();
    const { clientId, code, verifier } = await registered(p, cookie);
    const pair = newKeyPair();
    const now = () => p.clock.now().getTime();
    const proofFor = (url: string, accessToken?: string, key = pair) => makeProof(key, { method: "POST", url, token: accessToken, now: now() });
    const res = await token(p, { grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: "http://localhost:4567/callback" }, { dpop: proofFor(`${PUBLIC_URL}/oauth/token`) });
    expect(res.status).toBe(200);
    const tokens = (await res.json()) as Json;
    expect(tokens.token_type).toBe("DPoP");
    expect((await mcp(p, tokens.access_token)).status).toBe(401);
    expect((await mcp(p, tokens.access_token, { dpop: proofFor(`${PUBLIC_URL}/mcp`, tokens.access_token, newKeyPair()) })).status).toBe(401);
    expect((await mcp(p, tokens.access_token, { dpop: proofFor(`${PUBLIC_URL}/mcp`, tokens.access_token) })).status).toBe(200);
    // The refresh token is bound too: copied, it swaps for nothing.
    expect((await token(p, { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId })).status).toBe(400);
    expect((await token(p, { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId }, { dpop: proofFor(`${PUBLIC_URL}/oauth/token`, undefined, newKeyPair()) })).status).toBe(400);
    const swapped = await token(p, { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId }, { dpop: proofFor(`${PUBLIC_URL}/oauth/token`) });
    expect(swapped.status).toBe(200);
    expect(((await swapped.json()) as Json).token_type).toBe("DPoP");
    // A proof that isn't one is told so, in the standard's own word.
    const { code: code2, verifier: verifier2, clientId: client2 } = await registered(p, cookie);
    const bad = await token(p, { grant_type: "authorization_code", client_id: client2, code: code2, code_verifier: verifier2, redirect_uri: "http://localhost:4567/callback" }, { dpop: "junk" });
    expect([bad.status, ((await bad.json()) as Json).error]).toEqual([400, "invalid_dpop_proof"]);
  });
});
