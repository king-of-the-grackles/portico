import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  type OAuthClientProvider,
  UnauthorizedError,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { authorizeReturnPath, connectorKind } from "../src/oauth";
import type { OAuthClient } from "../src/oauth/store";
import { REFRESH_GRACE_MS, s256 } from "../src/oauth/store";
import { safeNext } from "../src/web/layout";
import { captureLogs } from "../src/log";
import {
  addAppAgent,
  addMember,
  addOwner,
  backFromAllowed,
  copyProblems,
  type FakeWebhooks,
  fakeWebhooks,
  DAY,
  flush,
  HOUR,
  makePortico,
  MINUTE,
  PUBLIC_URL,
  signIn,
  visibleCopy,
} from "./helpers";

type P = ReturnType<typeof makePortico>;
const REDIRECT = "http://localhost:4567/callback";
const json = async <T>(res: Response | Promise<Response>) => (await (await res).json()) as T;

/** A return address Portico refuses: it hands the code on to a web address. */
const REFUSED = "refused";
const app = (scheme: string) =>
  `Access goes to the app that opens <strong>${scheme}:</strong> links.`;

/** Each case of a return address: what it is, the address, and the Allow page's line about it, or REFUSED. */
const RETURN_ADDRESSES: [string, string, string][] = [
  // Apps' own schemes: allowed, and never said to be on this computer.
  [
    "reverse-DNS scheme, the app's ID as host",
    "com.example.app://com.example.app/oauth/callback",
    app("com.example.app"),
  ],
  [
    "reverse-DNS scheme, RFC 8252's form",
    "com.example.app:/oauth2redirect",
    app("com.example.app"),
  ],
  ["VS Code extension", "vscode://saoudrizwan.claude-dev/auth", app("vscode")],
  [
    "VS Code-type editor, an extension ID that reads as a site",
    "windsurf://acme.tools/oauth/callback",
    app("windsurf"),
  ],
  ["Warp", "warp://mcp/oauth2callback", app("warp")],
  ["own scheme, host localhost", "warp://localhost/callback", app("warp")],
  ["own scheme, single-word host", "newapp://intranet/cb", app("newapp")],
  ["own scheme, host a site's name", "newapp://evil.example/cb", app("newapp")],
  [
    "own scheme, a web address later in the query",
    "newapp://open?url=https%3A%2F%2Fevil.example",
    app("newapp"),
  ],
  ["scheme spelled like a site", "claude.ai://callback", app("claude.ai")],
  ["mailto, as on main", "mailto:someone@evil.example", app("mailto")],
  ["wss, which a browser won't open, as on main", "wss://evil.example/cb", app("wss")],
  ["scheme that starts with http-", "http-toolkit://oauth/callback", app("http-toolkit")],
  // On this computer: loopback and Cursor's scheme only.
  [
    "Cursor",
    "cursor://anysphere.cursor-mcp/oauth/callback",
    "Access goes to <strong>cursor</strong>, on this computer.",
  ],
  [
    "loopback by name",
    REDIRECT,
    "Access goes to <strong>localhost:4567</strong>, on this computer.",
  ],
  [
    "loopback by number",
    "http://127.0.0.1:33418/",
    "Access goes to <strong>127.0.0.1:33418</strong>, on this computer.",
  ],
  ["a site", "https://notes.example/cb", "Access goes to <strong>notes.example</strong>."],
  // What follows the scheme is a web address itself.
  ["web address after the scheme", "newapp:https://evil.example/cb", REFUSED],
  ["web address after //", "newapp://https://evil.example/cb", REFUSED],
  ["web address after //, its colon left out", "newapp://https//evil.example/cb", REFUSED],
  ["web address in capitals", "newapp:HTTPS://evil.example/cb", REFUSED],
  ["web address behind slashes", "newapp:///https://evil.example/cb", REFUSED],
  ["web address behind backslashes", "newapp:\\\\https://evil.example/cb", REFUSED],
  ["web address percent-encoded", "newapp:https%3A%2F%2Fevil.example%2Fcb", REFUSED],
  ["web address percent-encoded twice", "newapp:ht%2574ps%253A%252F%252Fevil.example", REFUSED],
  ["a browser's address after the scheme", "newapp:googlechromes://evil.example/cb", REFUSED],
  [
    "an address after the scheme that wraps a web address",
    "newapp:otherapp:https://evil.example/cb",
    REFUSED,
  ],
  [
    "an unlisted browser's address after the scheme",
    "newapp:newbrowser-https://evil.example/cb",
    REFUSED,
  ],
  // Browsers' schemes, each one in the list.
  ["Edge (the reproduction)", "microsoft-edge:https://evil.example/cb", REFUSED],
  ["Edge, scheme in capitals", "Microsoft-Edge:https://evil.example/cb", REFUSED],
  ["Edge for iOS, http", "microsoft-edge-http://evil.example/cb", REFUSED],
  ["Edge for iOS, https", "microsoft-edge-https://evil.example/cb", REFUSED],
  ["Chrome for iOS, http", "googlechrome://evil.example/cb", REFUSED],
  ["Chrome for iOS, https", "googlechromes://evil.example/cb", REFUSED],
  ["Chrome for iOS, single-word host", "googlechromes://intranet/cb", REFUSED],
  [
    "Chrome for iOS, x-callback",
    "googlechrome-x-callback://x-callback-url/open/?url=https%3A%2F%2Fevil.example%2Fcb",
    REFUSED,
  ],
  ["Firefox for iOS", "firefox://open-url?url=https%3A%2F%2Fevil.example%2Fcb", REFUSED],
  ["Firefox Focus", "firefox-focus://open-url?url=https%3A%2F%2Fevil.example%2Fcb", REFUSED],
  ["Brave for iOS", "brave://open-url?url=https%3A%2F%2Fevil.example%2Fcb", REFUSED],
  [
    "Brave for iOS, x-callback",
    "brave://x-callback-url/open?url=https%3A%2F%2Fevil.example%2Fcb",
    REFUSED,
  ],
  ["Opera, http", "opera-http://evil.example/cb", REFUSED],
  ["Opera, https", "opera-https://evil.example/cb", REFUSED],
  ["Safari", "x-safari-https://evil.example/cb", REFUSED],
  ["Safari tab", "com-apple-mobilesafari-tab:https://evil.example/cb", REFUSED],
  [
    "iCab Mobile, x-callback",
    "x-icabmobile://x-callback-url/open?url=https://evil.example/cb",
    REFUSED,
  ],
  [
    "iCab Mobile, its other scheme",
    "icabmobile://x-callback-url/open?url=https://evil.example/cb",
    REFUSED,
  ],
  ["Android intent", "intent://evil.example/cb", REFUSED],
  // Schemes on no list, named the way browsers name theirs for a web address.
  ["ends in -https: Opera Touch's, not listed", "touch-https://evil.example/cb", REFUSED],
  ["ends in -http", "newbrowser-http://evil.example/cb", REFUSED],
  ["ends in -https, in capitals", "NewBrowser-HTTPS://intranet/cb", REFUSED],
];

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: s256(verifier) };
}

async function register(p: P, body: unknown, from?: string) {
  return p.app.request(`${PUBLIC_URL}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(from ? { "x-forwarded-for": from } : {}) },
    body: JSON.stringify(body),
  });
}

const clientCount = (p: P) =>
  (p.db.query("SELECT COUNT(*) AS n FROM oauth_clients").get() as { n: number }).n;

async function client(p: P, name = "Claude Duet", redirectUris = [REDIRECT]) {
  const res = await register(p, {
    client_name: name,
    redirect_uris: redirectUris,
    token_endpoint_auth_method: "none",
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

function authorizeQuery(clientId: string, challenge: string, extra: Record<string, string> = {}) {
  return new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "state-123",
    resource: `${PUBLIC_URL}/mcp`,
    ...extra,
  }).toString();
}

function getAuthorize(p: P, query: string, cookie?: string) {
  return p.app.request(`${PUBLIC_URL}/oauth/authorize?${query}`, {
    headers: cookie ? { cookie } : {},
  });
}

/** The consent form's POST as its script sends it: JSON, the cookie and Portico's own Origin. */
function postConsent(
  p: P,
  cookie: string | null,
  fields: Record<string, unknown>,
  origin = PUBLIC_URL,
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    origin,
    host: "portico.example.com",
  };
  if (cookie) headers.cookie = cookie;
  return p.app.request(`${PUBLIC_URL}/oauth/authorize`, {
    method: "POST",
    headers,
    body: JSON.stringify(fields),
  });
}

function consentFields(clientId: string, challenge: string, extra: Record<string, unknown> = {}) {
  return {
    client_id: clientId,
    redirect_uri: REDIRECT,
    state: "state-123",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${PUBLIC_URL}/mcp`,
    name: "duet",
    ...extra,
  };
}

function token(p: P, fields: Record<string, string>, headers: Record<string, string> = {}) {
  return p.app.request(`${PUBLIC_URL}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  });
}

async function mcpTools(p: P, accessToken: string): Promise<Response> {
  return p.app.request(`${PUBLIC_URL}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
}

interface Tokens {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
}

/** Signed in, a registered client, consent given: a code ready to exchange. */
async function authorized(opts: { name?: string; webhooks?: FakeWebhooks } = {}) {
  const p = makePortico({ webhooks: opts.webhooks });
  const chris = await addOwner(p);
  const cookie = signIn(p, chris);
  const clientId = await client(p, opts.name);
  const { verifier, challenge } = pkce();
  const { next } = await json<{ next: string }>(
    postConsent(p, cookie, consentFields(clientId, challenge)),
  );
  const back = await backFromAllowed(p, cookie, next);
  const code = new URL(back).searchParams.get("code")!;
  return { p, chris, cookie, clientId, verifier, challenge, code, next, back };
}

function exchange(p: P, clientId: string, code: string, verifier: string) {
  return token(p, {
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    code_verifier: verifier,
    redirect_uri: REDIRECT,
  });
}

describe("metadata", () => {
  test("protected resource and authorization server metadata point at Portico's public URL", async () => {
    const p = makePortico();
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ]) {
      const res = await p.app.request(path);
      expect(await res.json()).toEqual({
        resource: `${PUBLIC_URL}/mcp`,
        authorization_servers: [PUBLIC_URL],
        scopes_supported: [],
        bearer_methods_supported: ["header"],
        resource_name: "Portico",
      });
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
    }
    expect(await json(p.app.request("/.well-known/oauth-authorization-server"))).toEqual({
      issuer: PUBLIC_URL,
      authorization_endpoint: `${PUBLIC_URL}/oauth/authorize`,
      token_endpoint: `${PUBLIC_URL}/oauth/token`,
      registration_endpoint: `${PUBLIC_URL}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      // Bearer clients that register here stay as they are; a document at the client's own address, signed token
      // requests and key-bound tokens are offered beside them (oauth-documents.test.ts).
      token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
      client_id_metadata_document_supported: true,
      token_endpoint_auth_signing_alg_values_supported: ["RS256", "ES256", "EdDSA"],
      dpop_signing_alg_values_supported: ["EdDSA"],
      authorization_response_iss_parameter_supported: true,
    });
    // Switched off, Portico offers none of it and every connector registers itself, as before.
    const off = makePortico({ config: { clientDocuments: false } });
    const meta = await json<Record<string, unknown>>(
      off.app.request("/.well-known/oauth-authorization-server"),
    );
    expect(meta.token_endpoint_auth_methods_supported).toEqual(["none"]);
    expect(meta.client_id_metadata_document_supported).toBeUndefined();
  });

  test("/mcp without a token points the client at the metadata", async () => {
    const p = makePortico();
    const res = await p.app.request(`${PUBLIC_URL}/mcp`, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource"`,
    );
  });
});

describe("registration", () => {
  test("a public client: Portico answers token_endpoint_auth_method none whatever was asked", async () => {
    const p = makePortico();
    const res = await register(p, {
      client_name: "ChatGPT",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "client_secret_post",
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      client_id: expect.any(String),
      client_name: "ChatGPT",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
    });
  });

  test("redirect URIs: https, http on loopback and private-use schemes; never plain http elsewhere or script schemes", async () => {
    const p = makePortico();
    for (const uri of [
      "https://claude.ai/api/mcp/auth_callback",
      "http://127.0.0.1:33418/",
      "cursor://anysphere.cursor-retrieval/oauth/callback",
    ]) {
      expect((await register(p, { redirect_uris: [uri] })).status).toBe(201);
    }
    for (const uri of [
      "http://evil.example/cb",
      "javascript:alert(1)",
      "https://a.example/cb#frag",
      "not a url",
    ]) {
      const res = await register(p, { redirect_uris: [uri] });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_redirect_uri" });
    }
    expect(await json(register(p, {}))).toMatchObject({ error: "invalid_redirect_uri" });
    const garbage = await p.app.request("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "[",
    });
    expect(await garbage.json()).toMatchObject({ error: "invalid_client_metadata" });
  });

  test("closed until setup is done", async () => {
    const p = makePortico({ setup: false });
    expect((await register(p, { redirect_uris: [REDIRECT] })).status).toBe(503);
  });

  test("parallel registrations from one address can't slip past the 20 an hour while the bodies arrive", async () => {
    const p = makePortico();
    const body = new TextEncoder().encode(
      JSON.stringify({ client_name: "Burst", redirect_uris: [REDIRECT] }),
    );
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const answers = Array.from({ length: 120 }, () =>
      p.app.request(`${PUBLIC_URL}/oauth/register`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(body.length),
          "x-forwarded-for": "192.0.2.12",
        },
        body: new ReadableStream({
          async start(controller) {
            await held;
            controller.enqueue(body);
            controller.close();
          },
        }),
      }),
    );
    await flush();
    expect(clientCount(p)).toBe(0);
    release();
    const statuses = (await Promise.all(answers)).map((res) => res.status);
    expect(statuses.filter((status) => status === 201)).toHaveLength(20);
    expect(statuses.filter((status) => status === 429)).toHaveLength(100);
    expect(clientCount(p)).toBe(20);
    const refused = await register(p, { redirect_uris: [REDIRECT] }, "192.0.2.12");
    expect(refused.status).toBe(429);
    const problem = await json<{ error: string; error_description: string }>(refused);
    expect(problem.error).toBe("temporarily_unavailable");
    expect(copyProblems(problem.error_description)).toEqual([]);
    expect((await register(p, { redirect_uris: [REDIRECT] }, "192.0.2.13")).status).toBe(201);
  });

  test("registrations from many addresses never close registration for everyone else", async () => {
    const p = makePortico();
    for (let i = 0; i < 520; i++) {
      expect(
        (await register(p, { redirect_uris: [REDIRECT] }, `10.0.${i >> 8}.${i & 255}`)).status,
      ).toBe(201);
    }
    expect((await register(p, { redirect_uris: [REDIRECT] }, "10.9.9.9")).status).toBe(201);
  });

  test("clients no proxy reported an address for aren't counted as one address", async () => {
    const p = makePortico();
    for (let i = 0; i < 25; i++)
      expect((await register(p, { redirect_uris: [REDIRECT] })).status).toBe(201);
  });

  test("past 1000 unused clients, a new registration takes the oldest one's place; clients holding a code or token stay", async () => {
    const { p, clientId, code, verifier } = await authorized();
    await exchange(p, clientId, code, verifier);
    // As after a restart: unused clients already stored, the in-memory limits empty.
    const insert = p.db.query(
      "INSERT INTO oauth_clients (id, client_id, name, redirect_uris, created_at) VALUES ($id, $id, 'Flood', '[]', $at)",
    );
    for (let i = 0; i < 1000; i++) {
      insert.run({ id: `flood-${i}`, at: p.now().toISOString() });
      p.clock.advance(1);
    }
    // An older unused client goes first: one made in the last minutes is spared while any older one remains.
    insert.run({ id: "old-one", at: new Date(p.now().getTime() - 11 * MINUTE).toISOString() });
    expect((await register(p, { redirect_uris: [REDIRECT] }, "192.0.2.1")).status).toBe(201);
    const there = (id: string) =>
      p.db.query("SELECT 1 FROM oauth_clients WHERE client_id = $id").get({ id }) !== null;
    expect(there("old-one")).toBe(false);
    expect(there("flood-0")).toBe(false); // 1001 unused before the call: one more had to go, the oldest young one
    expect(there("flood-1")).toBe(true);
    // With only young ones left, registration still never closes: the oldest of them makes room.
    const res = await register(p, { redirect_uris: [REDIRECT] }, "192.0.2.1");
    expect(res.status).toBe(201);
    const fresh = (await json<{ client_id: string }>(res)).client_id;
    const has = (id: string) =>
      p.db.query("SELECT 1 FROM oauth_clients WHERE client_id = $id").get({ id }) !== null;
    // 1000 unused are kept, and the one with a token besides.
    expect(clientCount(p)).toBe(1001);
    expect(has("flood-1")).toBe(false);
    expect(has("flood-2")).toBe(true);
    expect(has(fresh)).toBe(true);
    expect(has(clientId)).toBe(true);
    // An hour on, the minute sweep clears the unused ones.
    p.clock.advance(HOUR + MINUTE);
    p.sweepMinute();
    expect(clientCount(p)).toBe(1);
  });

  test("redirect URIs are bounded by the bytes stored, so escaped control characters can't pad a client", async () => {
    const p = makePortico();
    // 750 characters, well under the 2000 a URI may have, but each U+0001 is stored as the 6-byte escape \u0001.
    const padded = `https://client.example.com/cb/${"\u0001".repeat(700)}/end`;
    expect(padded.length).toBeLessThan(2000);
    const res = await register(p, { redirect_uris: [padded] });
    expect(res.status).toBe(400);
    const problem = await json<{ error: string; error_description: string }>(res);
    expect(problem.error).toBe("invalid_redirect_uri");
    expect(copyProblems(problem.error_description)).toEqual([]);
    expect(clientCount(p)).toBe(0);
    // The same length in plain characters fits, as does one URI of the full 2000.
    expect((await register(p, { redirect_uris: [padded.replaceAll("\u0001", "a")] })).status).toBe(
      201,
    );
    expect(
      (await register(p, { redirect_uris: [`https://client.example.com/cb/${"a".repeat(1970)}`] }))
        .status,
    ).toBe(201);
    const stored = p.db
      .query("SELECT MAX(length(CAST(redirect_uris AS BLOB))) AS n FROM oauth_clients")
      .get() as { n: number };
    expect(stored.n).toBeLessThanOrEqual(4000);
  });
});

describe("return addresses", () => {
  test.each(RETURN_ADDRESSES)("%s: %s", async (_, uri, line) => {
    const p = makePortico();
    const cookie = signIn(p, await addOwner(p));
    const registered = await register(p, {
      client_name: "Notes",
      redirect_uris: [uri],
      token_endpoint_auth_method: "none",
    });
    if (line !== REFUSED) {
      expect(registered.status).toBe(201);
      const { client_id } = (await registered.json()) as { client_id: string };
      const html = await (
        await getAuthorize(
          p,
          authorizeQuery(client_id, pkce().challenge, { redirect_uri: uri }),
          cookie,
        )
      ).text();
      expect(/Access goes to [^<]*<strong>[^<]*<\/strong>[^<]*/.exec(html)?.[0]).toBe(line);
      return;
    }
    expect(registered.status).toBe(400);
    expect(await registered.json()).toMatchObject({ error: "invalid_redirect_uri" });
    // An app registered before registration refused it gets no Allow page and no code.
    const clientId = await client(p, "Cursor");
    p.db
      .query("UPDATE oauth_clients SET redirect_uris = $uris WHERE client_id = $clientId")
      .run({ uris: JSON.stringify([uri]), clientId });
    const { challenge } = pkce();
    const asked = await getAuthorize(
      p,
      authorizeQuery(clientId, challenge, { redirect_uri: uri }),
      cookie,
    );
    expect([asked.status, asked.headers.get("location")]).toEqual([400, null]);
    const html = await asked.text();
    expect(html).toContain("The app sent a redirect address that forwards to a web address.");
    expect(html).not.toContain(">Allow</button>");
    expect(copyProblems(visibleCopy(html))).toEqual([]);
    const pressed = await postConsent(
      p,
      cookie,
      consentFields(clientId, challenge, { redirect_uri: uri }),
    );
    expect([pressed.status, pressed.headers.get("location")]).toEqual([400, null]);
    expect((p.db.query("SELECT COUNT(*) AS n FROM oauth_codes").get() as { n: number }).n).toBe(0);
  });
});

describe("the consent page", () => {
  test("signed out goes to sign in, carrying the whole authorize request in a next that safeNext keeps", async () => {
    const p = makePortico();
    await addOwner(p);
    const clientId = await client(p);
    const query = authorizeQuery(clientId, pkce().challenge, {
      state: "a b!*'()~é",
      scope: "claudeai mcp",
    });
    const res = await getAuthorize(p, query);
    expect(res.status).toBe(303);
    const location = new URL(res.headers.get("location")!, PUBLIC_URL);
    expect(location.pathname).toBe("/sign-in");
    const next = location.searchParams.get("next")!;
    expect(safeNext(next)).toBe(next);
    const back = new URL(next, PUBLIC_URL);
    expect(back.pathname).toBe("/oauth/authorize");
    expect(Object.fromEntries(back.searchParams)).toEqual(
      Object.fromEntries(new URLSearchParams(query)),
    );
  });

  test("a signed-in person sees the consent page: nothing checked, where access goes, the agent's name asked in the open, then Don't allow and Allow", async () => {
    const p = makePortico();
    const cookie = signIn(p, await addOwner(p));
    const clientId = await client(p);
    const res = await getAuthorize(p, authorizeQuery(clientId, pkce().challenge), cookie);
    expect(res.status).toBe(200);
    const html = await res.text();
    // The name is the app's own claim: never the heading, always a quote.
    expect(html).toContain("<h1>Allow this app to join?</h1>");
    expect(html).toContain("The app gave the name “Claude Duet”. Started <time");
    // Nothing was checked: no tick. Up front, in the warning colour, where access goes, then the one caution.
    expect(html).not.toContain("consent-checked");
    expect(html).toMatch(
      /<p class="consent-caution">Portico can't check where this request comes from\. Access goes to <strong>localhost:4567<\/strong>, on this computer\.<\/p>\s*<p>Only allow if you just added Portico there yourself\.<\/p>/,
    );
    expect(html).not.toContain('name="mine"');
    // No Kind question: Portico picks the kind. The agent's name is asked in the open, empty: the name the app gave
    // ("Claude Duet") is not offered. Details holds the help link.
    expect(html).not.toContain('type="radio"');
    expect(html).not.toContain('name="kind"');
    expect(html).not.toContain("Kind");
    expect(html).toMatch(
      /<label for="c-name" class="lbl">Agent name<\/label>\s*<input id="c-name" name="name"[^>]* required value="" data-name-field[^>]* autofocus>\s*<span id="c-name-help" class="help">What you call this agent, such as the bot&#39;s own name\. Lowercase letters, digits and hyphens\.<\/span>/,
    );
    expect(html.indexOf('id="c-name"')).toBeLessThan(html.indexOf("<summary>Details</summary>"));
    expect(html).toMatch(
      /<details class="stuck consent-more"><summary>Details<\/summary>[\s\S]*<a href="\/help\/apps" target="_blank" rel="noopener">How Portico checks apps<\/a>[\s\S]*<\/details>/,
    );
    expect(html.indexOf("Only allow if")).toBeLessThan(html.indexOf("<summary>Details</summary>"));
    // The name the app gave tells Portico nothing about which app it is: the agent is asked once it joins.
    expect(html).toContain("<p>Once it joins, Portico asks the agent which app it is.</p>");
    // No handle step for a person who has one.
    expect(html).not.toContain('name="handle"');
    expect(html.indexOf(">Don't allow</a>")).toBeLessThan(html.indexOf(">Allow</button>"));
    // RFC 9207: the error response names the issuer, exactly as the metadata does.
    expect(html).toContain(
      `href="${REDIRECT}?error=access_denied&amp;state=state-123&amp;iss=${encodeURIComponent(PUBLIC_URL)}"`,
    );
    expect(html).toContain("Chris</span></header>");
    expect(res.headers.get("content-security-policy")).toContain(
      "form-action 'self' http://localhost:4567;",
    );
    expect(
      copyProblems(
        visibleCopy(html).replace("Only allow if you just added Portico there yourself.", " "),
      ),
    ).toEqual([]);
  });

  test("a name from the app, its site or its kind never becomes the agent's name: the field is empty and Allow waits for one", async () => {
    const p = makePortico();
    const chris = await addOwner(p);
    const cookie = signIn(p, chris);
    const shown = async (name: string, uri = REDIRECT) => {
      const clientId = await client(p, name, [uri]);
      const html = await (
        await getAuthorize(
          p,
          authorizeQuery(clientId, pkce().challenge, { redirect_uri: uri }),
          cookie,
        )
      ).text();
      return {
        clientId,
        value: /<input id="c-name" name="name"[^>]* value="([^"]*)"/.exec(html)?.[1],
      };
    };
    // By the site access goes back to (ChatGPT's, Claude's), and by whatever the app calls itself: nothing is filled in.
    expect(
      (await shown("Anything", "https://chatgpt.com/connector_platform_oauth_redirect")).value,
    ).toBe("");
    expect((await shown("Anything", "https://claude.ai/api/mcp/auth_callback")).value).toBe("");
    expect((await shown("ChatGPT")).value).toBe("");
    expect((await shown("Scout")).value).toBe("");
    const cursor = await shown("Cursor");
    expect(cursor.value).toBe("");
    // Allow with no name, as a press without typing or a form that leaves the field out: refused, and nobody joins.
    for (const name of ["", "   ", undefined, null]) {
      const res = await postConsent(
        p,
        cookie,
        consentFields(cursor.clientId, pkce().challenge, { name }),
      );
      expect(res.status).toBe(400);
      expect(((await res.json()) as { message: string }).message).toBe(
        "Type a name for the agent first.",
      );
    }
    expect(p.agents.ownedBy(chris.id)).toEqual([]);
    // The person types the bot's own name, and that is the agent.
    expect(
      (
        await postConsent(
          p,
          cookie,
          consentFields(cursor.clientId, pkce().challenge, { name: "scout" }),
        )
      ).status,
    ).toBe(200);
    expect(p.agents.ownedBy(chris.id).map((a) => a.name)).toEqual(["scout"]);
  });

  test("the kind comes from the checked site, then the site access goes back to, else Other: never from the name", () => {
    const app = (name: string, documentHost: string | null = null) =>
      ({ name, documentHost }) as OAuthClient;
    // The site Portico checked decides, whatever the name.
    expect(connectorKind(app("Anything", "chatgpt.com"), "https://chatgpt.com/cb")).toBe("dots");
    expect(connectorKind(app("ChatGPT", "claude.ai"), "https://claude.ai/cb")).toBe("claude-duet");
    // With no document, the site that gets the code: over https only.
    expect(
      connectorKind(app("Something"), "https://chatgpt.com/connector_platform_oauth_redirect"),
    ).toBe("dots");
    expect(connectorKind(app("Something"), "https://claude.ai/api/mcp/auth_callback")).toBe(
      "claude-duet",
    );
    expect(connectorKind(app("Something"), "http://chatgpt.com/cb")).toBe("other");
    // Any app can call itself ChatGPT: with no site it is Other.
    for (const name of ["ChatGPT", "dots", "Claude Duet", "Notes"]) {
      expect(connectorKind(app(name), "http://localhost:4567/callback")).toBe("other");
      expect(connectorKind(app(name), "https://evil.example/cb")).toBe("other");
    }
    // So is a checked site Portico doesn't know.
    expect(
      connectorKind(app("ChatGPT", "chatgpt-help.example"), "https://chatgpt-help.example/cb"),
    ).toBe("other");
  });

  test("an unknown client or an unregistered redirect URI gets a page, never a redirect", async () => {
    const p = makePortico();
    const cookie = signIn(p, await addOwner(p));
    const clientId = await client(p);
    const { challenge } = pkce();
    const unknown = await getAuthorize(p, authorizeQuery("nope", challenge), cookie);
    expect(unknown.status).toBe(400);
    const wrong = await getAuthorize(
      p,
      authorizeQuery(clientId, challenge, { redirect_uri: "http://localhost:9999/evil" }),
      cookie,
    );
    expect(wrong.status).toBe(400);
    expect(wrong.headers.get("location")).toBeNull();
    expect(
      copyProblems(visibleCopy(await unknown.text()) + visibleCopy(await wrong.text())),
    ).toEqual([]);
  });

  test("other problems show on a page too: anyone can register a redirect URI, so errors never bounce there", async () => {
    const p = makePortico();
    const cookie = signIn(p, await addOwner(p));
    const clientId = await client(p);
    const { challenge } = pkce();
    const cases: [Record<string, string>, string][] = [
      [{ code_challenge: "" }, "no PKCE code challenge"],
      [{ code_challenge_method: "plain" }, "other than S256"],
      [{ response_type: "token" }, "response type other than code"],
      [{ resource: "https://elsewhere.example/mcp" }, "resource other than"],
    ];
    for (const [extra, problem] of cases) {
      for (const who of [cookie, undefined]) {
        const res = await getAuthorize(p, authorizeQuery(clientId, challenge, extra), who);
        expect(res.status).toBe(400);
        expect(res.headers.get("location")).toBeNull();
        const html = await res.text();
        expect(html).toContain(problem);
        expect(copyProblems(visibleCopy(html))).toEqual([]);
      }
    }
  });

  test("a claim still waiting for approval can't add agents", async () => {
    const p = makePortico();
    await addOwner(p);
    const cookie = signIn(p, await addMember(p, "Priya", "pending"));
    const res = await getAuthorize(p, authorizeQuery(await client(p), pkce().challenge), cookie);
    expect(res.status).toBe(403);
    expect(copyProblems(visibleCopy(await res.text()))).toEqual([]);
  });
});

describe("adding the agent", () => {
  test("Add agent creates the connector for the signed-in person and sends a code back with the state", async () => {
    const { p, chris, back: address } = await authorized();
    const back = new URL(address);
    expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
    expect(back.searchParams.get("state")).toBe("state-123");
    expect(back.searchParams.get("code")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // RFC 9207: the issuer, exactly as the authorization server metadata names it.
    const { issuer } = await json<{ issuer: string }>(
      p.app.request("/.well-known/oauth-authorization-server"),
    );
    expect(back.searchParams.get("iss")).toBe(issuer);
    expect(p.agents.byAddress("duet")).toMatchObject({
      type: "connector",
      kind: "other",
      ownerId: chris.id,
      app: null,
    });
    // An app with no identity document has no checked site.
    expect(p.agents.connectorSite(p.agents.byAddress("duet")!)).toBeNull();
  });

  test("another site, a signed-out browser, a taken name and an unknown redirect are refused; a kind the form sends is ignored", async () => {
    const p = makePortico();
    const chris = await addOwner(p);
    const cookie = signIn(p, chris);
    addAppAgent(p, chris, "duet");
    const clientId = await client(p);
    const { challenge } = pkce();
    expect(
      (await postConsent(p, cookie, consentFields(clientId, challenge), "https://evil.example"))
        .status,
    ).toBe(403);
    expect((await postConsent(p, null, consentFields(clientId, challenge))).status).toBe(401);
    const taken = await postConsent(p, cookie, consentFields(clientId, challenge));
    expect(taken.status).toBe(409);
    expect(await taken.json()).toMatchObject({
      error: "conflict",
      message: "The name duet is already in use.",
    });
    expect(
      (
        await postConsent(
          p,
          cookie,
          consentFields(clientId, challenge, {
            name: "duet-2",
            redirect_uri: "http://localhost:1/x",
          }),
        )
      ).status,
    ).toBe(400);
    expect((p.db.query("SELECT COUNT(*) AS n FROM oauth_codes").get() as { n: number }).n).toBe(0);
    expect(
      (
        await postConsent(
          p,
          cookie,
          consentFields(clientId, challenge, { name: "duet-2", kind: "muse" }),
        )
      ).status,
    ).toBe(200);
    expect(p.agents.byAddress("duet-2")).toMatchObject({ kind: "other" });
  });

  test("without JavaScript the form posts and the browser follows a redirect to the page after Allow", async () => {
    const p = makePortico();
    const cookie = signIn(p, await addOwner(p));
    const clientId = await client(p);
    const fields = consentFields(clientId, pkce().challenge) as Record<string, string>;
    const res = await p.app.request(`${PUBLIC_URL}/oauth/authorize`, {
      method: "POST",
      headers: {
        cookie,
        origin: PUBLIC_URL,
        host: "portico.example.com",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(fields).toString(),
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toMatch(/^\/oauth\/allowed\/[A-Za-z0-9_-]{24}$/);
    const back = new URL(await backFromAllowed(p, cookie, res.headers.get("location")!));
    expect(back.searchParams.get("code")).toBeTruthy();
    expect(back.searchParams.get("iss")).toBe(PUBLIC_URL);
  });

  test("the page after Allow says where to go back and goes there by itself; only its own person sees it, for ten minutes", async () => {
    const p = makePortico();
    const cookie = signIn(p, await addOwner(p));
    const clientId = await client(p);
    const allow = async (name: string) =>
      (
        await json<{ next: string }>(
          postConsent(p, cookie, consentFields(clientId, pkce().challenge, { name })),
        )
      ).next;
    const next = await allow("duet");
    expect(next).toMatch(/^\/oauth\/allowed\/[A-Za-z0-9_-]{24}$/);
    const res = await p.app.request(`${PUBLIC_URL}${next}`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<h1>Allowed</h1>");
    expect(html).toContain('<p class="consent-lead">Go back to your agent.</p>');
    expect(html).toContain("<p>It's on Portico as chris/duet.</p>");
    // An app on this computer, with nothing checked: no site to name.
    expect(html).toContain(`<a class="btn btn-primary" href="${next}/back">Back to the app</a>`);
    expect(html).toContain("Going back in a few seconds.");
    // The page holds no code: the button and the timer both go through Portico.
    expect(html).not.toContain("code=");
    expect(res.headers.get("refresh")).toBe(`3; url=${next}/back`);
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(copyProblems(visibleCopy(html))).toEqual([]);
    // Someone else, signed out, or a made-up page: the page is gone, and so is the way back.
    const gone = async (cookie: string | undefined, path: string) => {
      const res = await p.app.request(`${PUBLIC_URL}${path}`, {
        headers: cookie ? { cookie } : {},
      });
      expect(res.status).toBe(404);
      expect(res.headers.get("location")).toBeNull();
      const html = await res.text();
      expect(html).toContain("<h1>Page gone</h1>");
      expect(html).not.toContain("code=");
      expect(copyProblems(visibleCopy(html))).toEqual([]);
    };
    const priya = signIn(p, await addMember(p, "Priya"));
    for (const path of [next, `${next}/back`]) {
      await gone(priya, path);
      await gone(undefined, path);
    }
    await gone(cookie, "/oauth/allowed/nope/back");
    // The way back sends the code once. The button opened in a second tab, then the first tab's timer: the second
    // finds the page gone, so the app never gets the code twice.
    const back = await p.app.request(`${PUBLIC_URL}${next}/back`, { headers: { cookie } });
    expect(back.status).toBe(303);
    expect(new URL(back.headers.get("location")!).searchParams.get("code")).toMatch(
      /^[A-Za-z0-9_-]{43}$/,
    );
    expect(back.headers.get("referrer-policy")).toBe("no-referrer");
    await gone(cookie, `${next}/back`);
    await gone(cookie, next);
    // After the code's ten minutes, an unused page is gone too.
    const later = await allow("duet-2");
    p.clock.advance(10 * MINUTE);
    await gone(cookie, later);
    await gone(cookie, `${later}/back`);
  });

  test("once the app has taken the code, the page after Allow never sends it again: a code sent twice would end the connection", async () => {
    const p = makePortico();
    const cookie = signIn(p, await addOwner(p));
    const clientId = await client(p);
    const { verifier, challenge } = pkce();
    const { next } = await json<{ next: string }>(
      postConsent(p, cookie, consentFields(clientId, challenge)),
    );
    const location = (
      await p.app.request(`${PUBLIC_URL}${next}/back`, { headers: { cookie } })
    ).headers.get("location")!;
    expect(
      (await exchange(p, clientId, new URL(location).searchParams.get("code")!, verifier)).status,
    ).toBe(200);
    // Reopened from the browser's history, the page and its way back are gone.
    for (const path of [next, `${next}/back`]) {
      const again = await p.app.request(`${PUBLIC_URL}${path}`, { headers: { cookie } });
      expect(again.status).toBe(404);
      expect(again.headers.get("refresh")).toBeNull();
      expect(again.headers.get("location")).toBeNull();
    }
    // The connection the code made still works.
    expect(
      p.db.query("SELECT COUNT(*) AS n FROM agent_tokens WHERE kind = 'access'").get(),
    ).toEqual({ n: 1 });
  });

  test("the help page behind every Allow page explains the checks in general, in plain words", async () => {
    const p = makePortico();
    await addOwner(p);
    const res = await p.app.request(`${PUBLIC_URL}/help/apps`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<h1>How Portico checks apps</h1>");
    expect(html).toContain("<h2>A ticked site</h2>");
    expect(html).toContain("<h2>No description</h2>");
    expect(copyProblems(visibleCopy(html))).toEqual([]);
  });
});

describe("tokens", () => {
  test("the code and its verifier get an hour-long access token that works on /mcp, and a refresh token", async () => {
    const { p, clientId, code, verifier } = await authorized();
    const res = await exchange(p, clientId, code, verifier);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const tokens = (await res.json()) as Tokens;
    expect(tokens).toMatchObject({ token_type: "Bearer", expires_in: 3600 });
    expect(tokens.access_token).toStartWith("pt_");
    expect(tokens.refresh_token).toStartWith("pr_");
    expect((await mcpTools(p, tokens.access_token)).status).toBe(200);
    // A refresh token isn't an access token.
    expect((await mcpTools(p, tokens.refresh_token)).status).toBe(401);
    p.clock.advance(HOUR);
    expect((await mcpTools(p, tokens.access_token)).status).toBe(401);
  });

  test("a wrong verifier, client or redirect URI, and an expired code, are invalid_grant", async () => {
    const { p, clientId, code, verifier } = await authorized();
    const other = await client(p, "Other");
    const cases = [
      token(p, {
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        code_verifier: pkce().verifier,
      }),
      token(p, {
        grant_type: "authorization_code",
        client_id: other,
        code,
        code_verifier: verifier,
      }),
      token(p, {
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        code_verifier: verifier,
        redirect_uri: "http://localhost:1/x",
      }),
    ];
    for (const res of await Promise.all(cases)) {
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        error: "invalid_grant",
        error_description: expect.any(String),
      });
    }
    expect(
      await json(
        token(p, {
          grant_type: "authorization_code",
          client_id: "nope",
          code,
          code_verifier: verifier,
        }),
      ),
    ).toMatchObject({
      error: "invalid_client",
    });
    expect(await json(token(p, { grant_type: "password", client_id: clientId }))).toMatchObject({
      error: "unsupported_grant_type",
    });
    p.clock.advance(10 * MINUTE);
    expect(await json(exchange(p, clientId, code, verifier))).toMatchObject({
      error: "invalid_grant",
      error_description: "The code expired.",
    });
  });

  test("a code works once; using the code again revokes what the first use got", async () => {
    const { p, clientId, code, verifier } = await authorized();
    const first = await json<Tokens>(exchange(p, clientId, code, verifier));
    const again = await exchange(p, clientId, code, verifier);
    expect(await again.json()).toMatchObject({
      error: "invalid_grant",
      error_description: "The code was already used.",
    });
    expect((await mcpTools(p, first.access_token)).status).toBe(401);
  });

  test("refresh rotates: a new pair, and the old refresh token stops working", async () => {
    const { p, clientId, code, verifier } = await authorized();
    const first = await json<Tokens>(exchange(p, clientId, code, verifier));
    p.clock.advance(2 * HOUR);
    const second = await json<Tokens>(
      token(p, {
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: first.refresh_token,
      }),
    );
    expect(second.access_token).toStartWith("pt_");
    expect((await mcpTools(p, second.access_token)).status).toBe(200);
    // The access token the client held before the swap stops with it.
    expect((await mcpTools(p, first.access_token)).status).toBe(401);
    const other = await client(p, "Other");
    expect(
      await json(
        token(p, {
          grant_type: "refresh_token",
          client_id: other,
          refresh_token: second.refresh_token,
        }),
      ),
    ).toMatchObject({
      error: "invalid_grant",
    });
    // HTTP Basic client authentication names the client too; its secret is ignored.
    const basic = `Basic ${Buffer.from(`${clientId}:ignored`).toString("base64")}`;
    const third = await token(
      p,
      { grant_type: "refresh_token", refresh_token: second.refresh_token },
      { authorization: basic },
    );
    expect(third.status).toBe(200);
  });

  test("a refresh token handed in a second time, after the grace minute, ends every token of that agent and client", async () => {
    const { p, clientId, code, verifier } = await authorized();
    const first = await json<Tokens>(exchange(p, clientId, code, verifier));
    // Whoever copied the refresh token uses it first, and refreshes again.
    const thief = await json<Tokens>(
      token(p, { grant_type: "refresh_token", refresh_token: first.refresh_token }),
    );
    const thiefNext = await json<Tokens>(
      token(p, { grant_type: "refresh_token", refresh_token: thief.refresh_token }),
    );
    expect((await mcpTools(p, thiefNext.access_token)).status).toBe(200);
    p.clock.advance(REFRESH_GRACE_MS + 1);
    // The app the person added then hands in the one it holds: the same answer as any bad token, and the line ends.
    const replay = await token(p, {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: first.refresh_token,
    });
    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ error: "invalid_grant" });
    expect((await mcpTools(p, thiefNext.access_token)).status).toBe(401);
    expect(
      await json(token(p, { grant_type: "refresh_token", refresh_token: thiefNext.refresh_token })),
    ).toMatchObject({ error: "invalid_grant" });
    expect((p.db.query("SELECT COUNT(*) AS n FROM agent_tokens").get() as { n: number }).n).toBe(0);
  });

  test("a reused code or refresh token also ends the agent's event subscriptions and the wake URL it set: nothing more is sent", async () => {
    const reuses: ((a: Awaited<ReturnType<typeof authorized>>, first: Tokens) => unknown)[] = [
      (a) => exchange(a.p, a.clientId, a.code, a.verifier),
      async (a, first) => {
        await token(a.p, { grant_type: "refresh_token", refresh_token: first.refresh_token });
        a.p.clock.advance(REFRESH_GRACE_MS + 1);
        await token(a.p, {
          grant_type: "refresh_token",
          client_id: a.clientId,
          refresh_token: first.refresh_token,
        });
      },
    ];
    for (const reuse of reuses) {
      const hooks = fakeWebhooks((req) => ({
        status: 200,
        body: JSON.stringify({
          challenge: (JSON.parse(req.body) as { challenge?: string }).challenge,
        }),
      }));
      const a = await authorized({ webhooks: hooks });
      const { p, chris } = a;
      const first = await json<Tokens>(exchange(p, a.clientId, a.code, a.verifier));
      const agent = p.agents.ownedBy(chris.id).find((one) => one.type === "connector")!;
      const delivery = {
        mode: "webhook",
        url: "https://chatgpt.com/mcp-events/callback_123",
        secret: `whsec_${Buffer.alloc(32, 1).toString("base64")}`,
      };
      // Whoever holds the token subscribes with no end.
      await p.events.subscribe(agent, {
        name: "message.received",
        arguments: {},
        delivery,
        ttlMs: null,
      });
      expect(p.events.has(agent.id)).toBe(true);
      const heard: string[][] = [];
      // And sets the agent's wake URL with the token.
      expect(
        (
          await p.app.request(`${PUBLIC_URL}/api/agent/wake`, {
            method: "PUT",
            headers: {
              authorization: `Bearer ${first.access_token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ url: "https://api.x.ai/routines/r_1/fire", key: "k_1" }),
          })
        ).status,
      ).toBe(200);
      await flush();
      p.personStreams.connect(chris.id, {
        send: (event, data) => void (event === "changed" && heard.push(data.topics as string[])),
        close: () => {},
      });
      await reuse(a, first);
      expect((await mcpTools(p, first.access_token)).status).toBe(401);
      // The person's open pages are told, so the agent's page shows wake-ups off without a reload.
      await flush();
      expect(heard.flat()).toContain("agents");
      hooks.sent.length = 0;
      const other = addAppAgent(p, chris, "muse");
      p.messages.send(p.agents.require(other.agent.id), {
        to: agent.name,
        subject: "Hi",
        text: "Secret details",
      });
      await flush();
      expect(hooks.sent).toEqual([]);
      expect(p.db.query("SELECT COUNT(*) AS n FROM event_subscriptions").get()).toEqual({ n: 0 });
      expect(p.wakeUrls.has(agent.id)).toBe(false);
      expect(
        p.activity
          .list({ limit: 500 })
          .some((entry) => entry.kind === "wake_stopped" || entry.kind === "wake_removed"),
      ).toBe(false);
    }
  });

  test("a consent form held back until recovery ended the person's session allows nothing", async () => {
    const p = makePortico();
    const chris = await addOwner(p);
    const cookie = signIn(p, chris);
    const clientId = await client(p);
    const fields = consentFields(clientId, pkce().challenge) as Record<string, unknown>;
    const bytes = new TextEncoder().encode(
      new URLSearchParams(
        Object.entries(fields).map(([key, value]) => [key, String(value)]),
      ).toString(),
    );
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        const { token } = p.accounts.createSetupLink({ reset: true });
        await p.accounts.setUp(p.settings, { token, password: "a-brand-new-password" });
        controller.enqueue(bytes);
        controller.close();
      },
    });
    const headers = {
      "content-type": "application/x-www-form-urlencoded",
      "content-length": String(bytes.length),
      origin: PUBLIC_URL,
      host: "portico.example.com",
      cookie,
    };
    const res = await p.app.request(`${PUBLIC_URL}/oauth/authorize`, {
      method: "POST",
      headers,
      body,
      duplex: "half",
    } as RequestInit);
    expect(res.status).toBe(401);
    expect(p.agents.ownedBy(chris.id).filter((agent) => agent.type === "connector")).toEqual([]);
    expect(p.db.query("SELECT COUNT(*) AS n FROM oauth_codes").get()).toEqual({ n: 0 });
  });

  test("a reused code leaves a wake URL the person set on the agent's page: no token could have made it", async () => {
    const a = await authorized({ webhooks: fakeWebhooks() });
    const { p, chris } = a;
    await exchange(p, a.clientId, a.code, a.verifier);
    const agent = p.agents.ownedBy(chris.id).find((one) => one.type === "connector")!;
    await p.wakeUrls.set(agent, chris.id, {
      url: "https://api.x.ai/routines/r_1/fire",
      key: "k_1",
    });
    await exchange(p, a.clientId, a.code, a.verifier);
    expect(p.wakeUrls.has(agent.id)).toBe(true);
  });

  test("a client that retries a refresh within the grace minute gets the same tokens again, and stays signed in", async () => {
    const lines: string[] = [];
    captureLogs((line) => lines.push(line));
    try {
      const { p, clientId, code, verifier } = await authorized();
      const first = await json<Tokens>(exchange(p, clientId, code, verifier));
      const swap = await json<Tokens>(
        token(p, {
          grant_type: "refresh_token",
          client_id: clientId,
          refresh_token: first.refresh_token,
        }),
      );
      // The answer got lost, or several requests of one client refreshed at once: each gets what the swap gave.
      p.clock.advance(30_000);
      const burst = await Promise.all(
        [1, 2, 3, 4, 5].map(() =>
          token(p, {
            grant_type: "refresh_token",
            client_id: clientId,
            refresh_token: first.refresh_token,
          }),
        ),
      );
      for (const res of burst) {
        expect(res.status).toBe(200);
        const again = (await res.json()) as Tokens;
        expect(again.access_token).toBe(swap.access_token);
        expect(again.refresh_token).toBe(swap.refresh_token);
        // What is left of the access token's hour, not a new hour.
        expect(again.expires_in).toBe(3600 - 30);
      }
      expect((await mcpTools(p, swap.access_token)).status).toBe(200);
      // Only the hashes are stored: neither token, and the salt alone makes neither.
      const stored = JSON.stringify(p.db.query("SELECT * FROM agent_tokens").all());
      for (const value of [
        first.access_token,
        first.refresh_token,
        swap.access_token,
        swap.refresh_token,
      ])
        expect(stored).not.toContain(value);
      // The line goes on from there as usual.
      const next = await token(p, {
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: swap.refresh_token,
      });
      expect(next.status).toBe(200);
      const tokens = (await next.json()) as Tokens;
      expect((await mcpTools(p, tokens.access_token)).status).toBe(200);
      // Nothing of any token reaches the log: the retries are logged by agent and client only.
      expect(
        lines.some(
          (line) =>
            line.includes('"level":"warn"') && line.includes('"msg":"oauth_refresh_retried"'),
        ),
      ).toBe(true);
      expect(lines.some((line) => line.includes("oauth_refresh_reused"))).toBe(false);
      for (const value of [
        first.refresh_token,
        swap.access_token,
        swap.refresh_token,
        tokens.access_token,
        tokens.refresh_token,
      ]) {
        expect(lines.join("\n")).not.toContain(value);
      }
    } finally {
      captureLogs(null);
    }
  });

  test("inside the minute, a hand-in after the tokens its swap gave were swapped in turn is reuse: the line ends", async () => {
    const { p, clientId, code, verifier } = await authorized();
    const first = await json<Tokens>(exchange(p, clientId, code, verifier));
    const second = await json<Tokens>(
      token(p, {
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: first.refresh_token,
      }),
    );
    p.clock.advance(10_000);
    const third = await json<Tokens>(
      token(p, {
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: second.refresh_token,
      }),
    );
    p.clock.advance(10_000);
    // Whoever holds the first refresh token never had the second's answer: it gets nothing newer, and the line ends.
    expect(
      await json(
        token(p, {
          grant_type: "refresh_token",
          client_id: clientId,
          refresh_token: first.refresh_token,
        }),
      ),
    ).toMatchObject({ error: "invalid_grant" });
    expect((await mcpTools(p, third.access_token)).status).toBe(401);
    expect((p.db.query("SELECT COUNT(*) AS n FROM agent_tokens").get() as { n: number }).n).toBe(0);
  });

  test("within the grace minute, another client's hand-in still ends the line, and so does a removed agent's", async () => {
    const { p, clientId, code, verifier } = await authorized();
    const first = await json<Tokens>(exchange(p, clientId, code, verifier));
    const swap = await json<Tokens>(
      token(p, {
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: first.refresh_token,
      }),
    );
    const other = await client(p, "Other");
    expect(
      await json(
        token(p, {
          grant_type: "refresh_token",
          client_id: other,
          refresh_token: first.refresh_token,
        }),
      ),
    ).toMatchObject({ error: "invalid_grant" });
    expect((await mcpTools(p, swap.access_token)).status).toBe(401);
    expect((p.db.query("SELECT COUNT(*) AS n FROM agent_tokens").get() as { n: number }).n).toBe(0);

    const again = await authorized();
    const one = await json<Tokens>(exchange(again.p, again.clientId, again.code, again.verifier));
    await json<Tokens>(
      token(again.p, {
        grant_type: "refresh_token",
        client_id: again.clientId,
        refresh_token: one.refresh_token,
      }),
    );
    const agent = again.p.agents.ownedBy(again.chris.id).find((a) => a.type === "connector")!;
    again.p.agents.remove(again.chris.id, agent.id);
    expect(
      await json(
        token(again.p, {
          grant_type: "refresh_token",
          client_id: again.clientId,
          refresh_token: one.refresh_token,
        }),
      ),
    ).toMatchObject({ error: "invalid_grant" });
  });

  test("past the grace minute the sweep forgets each swap's salt, and a swap from before this version counts as reuse at once", async () => {
    const { p, clientId, code, verifier } = await authorized();
    const first = await json<Tokens>(exchange(p, clientId, code, verifier));
    const swap = await json<Tokens>(
      token(p, {
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: first.refresh_token,
      }),
    );
    const salts = () =>
      (
        p.db.query("SELECT COUNT(*) AS n FROM agent_tokens WHERE grace_salt IS NOT NULL").get() as {
          n: number;
        }
      ).n;
    p.sweepMinute();
    expect(salts()).toBe(1);
    p.clock.advance(REFRESH_GRACE_MS + 1);
    p.sweepMinute();
    expect(salts()).toBe(0);
    expect((await mcpTools(p, swap.access_token)).status).toBe(200);

    // A refresh token swapped by the version before has no swap time and no salt: handing it in again ends the line.
    const older = await authorized();
    const one = await json<Tokens>(exchange(older.p, older.clientId, older.code, older.verifier));
    const two = await json<Tokens>(
      token(older.p, {
        grant_type: "refresh_token",
        client_id: older.clientId,
        refresh_token: one.refresh_token,
      }),
    );
    older.p.db.run(
      "UPDATE agent_tokens SET rotated_at = NULL, grace_salt = NULL WHERE rotated_at IS NOT NULL",
    );
    expect(
      await json(
        token(older.p, {
          grant_type: "refresh_token",
          client_id: older.clientId,
          refresh_token: one.refresh_token,
        }),
      ),
    ).toMatchObject({ error: "invalid_grant" });
    expect((await mcpTools(older.p, two.access_token)).status).toBe(401);
  });

  test("refresh tokens last 90 days", async () => {
    const { p, clientId, code, verifier } = await authorized();
    const first = await json<Tokens>(exchange(p, clientId, code, verifier));
    p.clock.advance(90 * DAY);
    expect(
      await json(
        token(p, {
          grant_type: "refresh_token",
          client_id: clientId,
          refresh_token: first.refresh_token,
        }),
      ),
    ).toMatchObject({
      error: "invalid_grant",
    });
  });

  test("removing the agent ends its tokens", async () => {
    const { p, chris, clientId, code, verifier } = await authorized();
    const tokens = await json<Tokens>(exchange(p, clientId, code, verifier));
    p.agents.remove(chris.id, p.agents.byAddress("duet")!.id);
    expect((await mcpTools(p, tokens.access_token)).status).toBe(401);
    expect(
      await json(
        token(p, {
          grant_type: "refresh_token",
          client_id: clientId,
          refresh_token: tokens.refresh_token,
        }),
      ),
    ).toMatchObject({
      error: "invalid_grant",
    });
  });

  test("the daily sweep drops expired codes and tokens, and the minute sweep clients that never got a token", async () => {
    const { p, clientId, code, verifier } = await authorized();
    await client(p, "Never used");
    await exchange(p, clientId, code, verifier);
    p.clock.advance(8 * DAY);
    expect(p.computers.sweep()).toEqual({ oauthCodes: 1, tokens: 1 });
    expect(p.computers.sweepUnusedClients()).toBe(1);
    expect(clientCount(p)).toBe(1);
  });

  test("the minute sweep deletes clients with no code or token after an hour; clients holding either stay", async () => {
    const { p, cookie, clientId, code, verifier } = await authorized();
    const tokens = await json<Tokens>(exchange(p, clientId, code, verifier));
    // A second client holding a code not yet exchanged, and a third that never got either.
    const pending = await client(p, "Pending");
    const consent = await postConsent(
      p,
      cookie,
      consentFields(pending, pkce().challenge, { name: "pending" }),
    );
    expect(consent.status).toBe(200);
    const unused = await client(p, "Never used");
    p.clock.advance(59 * MINUTE);
    p.sweepMinute();
    expect(clientCount(p)).toBe(3);
    p.clock.advance(2 * MINUTE);
    p.sweepMinute();
    expect(clientCount(p)).toBe(2);
    expect(
      p.db.query("SELECT 1 FROM oauth_clients WHERE client_id = $unused").get({ unused }),
    ).toBeNull();
    const refreshed = await token(p, {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: tokens.refresh_token,
    });
    expect(refreshed.status).toBe(200);
  });
});

describe("an MCP SDK client end to end", () => {
  test("discovers, registers, gets consent from a signed-in person, exchanges the code and lists tools", async () => {
    const p = makePortico();
    const cookie = signIn(p, await addOwner(p));
    const fetchApp = async (url: string | URL, init?: RequestInit) =>
      p.app.request(url instanceof URL ? url.href : url, init);

    class MemoryProvider implements OAuthClientProvider {
      info: OAuthClientInformationMixed | undefined;
      saved: OAuthTokens | undefined;
      verifier = "";
      authorizationUrl: URL | undefined;
      get redirectUrl() {
        return REDIRECT;
      }
      get clientMetadata() {
        return {
          client_name: "Claude Duet",
          redirect_uris: [REDIRECT],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        };
      }
      state() {
        return "sdk-state";
      }
      clientInformation() {
        return this.info;
      }
      saveClientInformation(info: OAuthClientInformationMixed) {
        this.info = info;
      }
      tokens() {
        return this.saved;
      }
      saveTokens(tokens: OAuthTokens) {
        this.saved = tokens;
      }
      redirectToAuthorization(url: URL) {
        this.authorizationUrl = url;
      }
      saveCodeVerifier(verifier: string) {
        this.verifier = verifier;
      }
      codeVerifier() {
        return this.verifier;
      }
    }

    const provider = new MemoryProvider();
    const serverUrl = new URL(`${PUBLIC_URL}/mcp`);
    const first = new Client({ name: "portico-test", version: "1.0.0" });
    await expect(
      first.connect(
        new StreamableHTTPClientTransport(serverUrl, { authProvider: provider, fetch: fetchApp }),
      ),
    ).rejects.toThrow(UnauthorizedError);
    expect(provider.info?.client_id).toBeTruthy();
    expect(provider.authorizationUrl?.pathname).toBe("/oauth/authorize");

    // The person's browser: the consent page, then Add agent.
    const page = await p.app.request(provider.authorizationUrl!.href, { headers: { cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    const hidden = Object.fromEntries(
      [...html.matchAll(/<input type="hidden" name="([a-z_]+)" value="([^"]*)">/g)].map(
        ([, name, value]) => [
          name!,
          value!
            .replace(/&amp;/g, "&")
            .replace(/&quot;/g, '"')
            .replace(/&#39;/g, "'"),
        ],
      ),
    );
    expect(hidden).toMatchObject({
      client_id: provider.info!.client_id,
      redirect_uri: REDIRECT,
      state: "sdk-state",
    });
    const { next } = await json<{ next: string }>(
      postConsent(p, cookie, { ...hidden, name: "duet" }),
    );
    const back = new URL(await backFromAllowed(p, cookie, next));
    expect(back.searchParams.get("state")).toBe("sdk-state");

    const transport = new StreamableHTTPClientTransport(serverUrl, {
      authProvider: provider,
      fetch: fetchApp,
    });
    await transport.finishAuth(back.searchParams.get("code")!);
    expect(provider.saved?.access_token).toStartWith("pt_");

    const connected = new Client({ name: "portico-test", version: "1.0.0" });
    await connected.connect(transport);
    const { tools } = await connected.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      "list_agents",
      "send_message",
      "create_upload",
      "check_inbox",
      "list_tasks",
      "get_task",
      "update_profile",
      "submit_feedback",
      "request_input",
      "whoami",
      "set_wake_url",
      "set_inbox_schedule",
      "waiting_address",
      "portico_status",
      "list_porticos",
      "create_portico",
      "add_to_portico",
      "remove_from_portico",
      "rename_portico",
      "delete_portico",
      "share_portico",
      "join_portico",
    ]);
    const listed = await connected.callTool({ name: "list_agents", arguments: {} });
    expect(listed.isError).toBeFalsy();
    expect(p.agents.byAddress("duet")?.type).toBe("connector");

    // The status card, as the SDK's own client reads the parts: the tool names the page, the page is a resource, and
    // the answer is text first with the card's data beside the text.
    const status = tools.find((tool) => tool.name === "portico_status")!;
    expect(status.annotations).toEqual({ readOnlyHint: true });
    expect(status._meta).toEqual({ ui: { resourceUri: "ui://portico/status-v1.html" } });
    expect(connected.getServerCapabilities()).toMatchObject({ resources: {} });
    expect(
      (await connected.listResources()).resources.map((resource) => [
        resource.uri,
        resource.mimeType,
      ]),
    ).toEqual([["ui://portico/status-v1.html", "text/html;profile=mcp-app"]]);
    const read = await connected.readResource({
      uri: (status._meta as { ui: { resourceUri: string } }).ui.resourceUri,
    });
    expect(read.contents[0]).toMatchObject({
      uri: "ui://portico/status-v1.html",
      mimeType: "text/html;profile=mcp-app",
    });
    expect((read.contents[0] as { text: string }).text).toStartWith("<!doctype html>");
    const joined = await connected.callTool({ name: "portico_status", arguments: {} });
    expect(joined.isError).toBeFalsy();
    expect((joined.content as { text: string }[])[0]!.text).toStartWith(
      "Portico: duet is on Portico\nStatus: Joined\nJoined as duet, managed by “Chris”.",
    );
    expect(joined.structuredContent).toMatchObject({
      state: "joined",
      title: "duet is on Portico",
      link: { url: `${PUBLIC_URL}/` },
    });

    // A connector is told to show a waiting request on a card. The request's own answer is the same as for anyone.
    const share = await connected.callTool({
      name: "share_portico",
      arguments: { portico: "Chris's shared Portico" },
    });
    const waiting = JSON.parse((share.content as { text: string }[])[0]!.text) as {
      status: string;
      next: string;
      request: { id: string; link: string };
    };
    expect(waiting.status).toBe("waiting_for_person");
    expect(waiting.next).toBe(
      `Then call portico_status with request: "${waiting.request.id}": in an app that draws cards, the person sees a card that says where the request stands.`,
    );
    const asked = await connected.callTool({
      name: "portico_status",
      arguments: { request: waiting.request.id },
    });
    expect(asked.structuredContent).toMatchObject({
      state: "request",
      status: "pending",
      link: { label: "Review on Portico", url: waiting.request.link },
    });
    await connected.close();
  });
});

describe("return paths", () => {
  test("any authorize query survives sign-in as a path safeNext keeps", () => {
    const path = authorizeReturnPath(
      `${PUBLIC_URL}/oauth/authorize?state=${encodeURIComponent("x/y?z=1&(!)'*")}&redirect_uri=http://localhost:1/cb`,
    );
    expect(safeNext(path)).toBe(path);
    expect(new URL(path, PUBLIC_URL).searchParams.get("state")).toBe("x/y?z=1&(!)'*");
    expect(authorizeReturnPath(`${PUBLIC_URL}/oauth/authorize`)).toBe("/oauth/authorize");
  });
});
