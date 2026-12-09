import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeProof, newKeyPair } from "../../plugin-claude-code/src/signing";
import type { SafeGet } from "../src/core/webhooks";
import { isDocumentClientId } from "../src/oauth/client-documents";
import { s256 } from "../src/oauth/store";
import {
  addOwner,
  backFromAllowed,
  copyProblems,
  HOUR,
  makePortico,
  PUBLIC_URL,
  signIn,
  visibleCopy,
} from "./helpers";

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
  return {
    privateKey,
    jwk: { ...(publicKey.export({ format: "jwk" }) as object), kid, use: "sig", alg: "RS256" },
  };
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
        grant_types: [
          "authorization_code",
          "refresh_token",
          "urn:ietf:params:oauth:grant-type:jwt-bearer",
        ],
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
        grant_types: [
          "authorization_code",
          "refresh_token",
          "urn:ietf:params:oauth:grant-type:jwt-bearer",
        ],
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
function assertion(
  p: P,
  clientId: string,
  key: { privateKey: KeyObject; jwk: { kid?: string } },
  over: Json = {},
  header: Json = {},
): string {
  const now = Math.floor(p.clock.now().getTime() / 1000);
  const enc = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${enc({ alg: "RS256", typ: "JWT", kid: key.jwk.kid, ...header })}.${enc({ iss: clientId, sub: clientId, aud: PUBLIC_URL, iat: now, exp: now + 60, jti: randomBytes(8).toString("hex"), ...over })}`;
  return `${body}.${sign("sha256", Buffer.from(body), key.privateKey).toString("base64url")}`;
}

const ASSERTION = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

function token(p: P, fields: Record<string, string>, headers: Record<string, string> = {}) {
  return p.app.request(`${PUBLIC_URL}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  });
}

/** A person allows the client on the consent page, as its own script posts the form: back at the app, a code. */
let allowed = 0;
async function allow(
  p: P,
  cookie: string,
  clientId: string,
  redirectUri: string,
  challenge: string,
): Promise<string> {
  const res = await p.app.request(`${PUBLIC_URL}/oauth/authorize`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: PUBLIC_URL,
      host: "portico.example.com",
      cookie,
    },
    body: JSON.stringify({
      client_id: clientId,
      redirect_uri: redirectUri,
      state: "s",
      code_challenge: challenge,
      code_challenge_method: "S256",
      name: `app-${++allowed}`,
    }),
  });
  expect(res.status).toBe(200);
  const back = await backFromAllowed(p, cookie, ((await res.json()) as { next: string }).next);
  return new URL(back).searchParams.get("code")!;
}

async function scene() {
  const web = fakeWeb();
  const p = makePortico({ documentGet: web.get });
  const cookie = signIn(p, await addOwner(p));
  return { p, cookie, web };
}

const mcp = (p: P, accessToken: string, headers: Record<string, string> = {}) =>
  p.app.request(`${PUBLIC_URL}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });

describe("a client known by a document at its own address", () => {
  test("which client IDs are a document's address", () => {
    for (const yes of [CHATGPT, CLAUDE, "https://chatgpt.com/oauth/BpZIpxL-aggt/client.json"])
      expect([yes, isDocumentClientId(yes)]).toEqual([yes, true]);
    for (const no of [
      "abc123",
      "http://chatgpt.com/oauth/client.json",
      "https://chatgpt.com",
      "https://chatgpt.com/",
      "https://u:p@x.example/c.json",
      "https://x.example/a/../c.json",
      "https://x.example/c.json#f",
      7,
      null,
    ]) {
      expect([no, isDocumentClientId(no)]).toEqual([no, false]);
    }
  });

  test("the consent page says which site the app was verified from, and the document's redirect address is the only one taken", async () => {
    const { p, cookie, web } = await scene();
    const { challenge } = pkce();
    const query = (redirect: string) =>
      new URLSearchParams({
        response_type: "code",
        client_id: CHATGPT,
        redirect_uri: redirect,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "s",
      }).toString();
    const page = await p.app.request(`${PUBLIC_URL}/oauth/authorize?${query(CHATGPT_REDIRECT)}`, {
      headers: { cookie },
    });
    expect(page.status).toBe(200);
    const html = await page.text();
    // The heading names the app from the site Portico checked, beside that app's logo. Up front, only the ticked line
    // and the one caution; one line on the check, the agent's name and the help link wait under Details, closed.
    expect(html).toContain("<title>Let ChatGPT join?");
    expect(html).toContain("<h1>Let ChatGPT join?</h1>");
    expect(html).toContain('<img class="logo logo-lg" src="/assets/icons/dots.svg" alt="">');
    expect(html).toMatch(
      /<p class="consent-checked"><svg [^>]*aria-label="Checked">[\s\S]*?<\/svg><span>This request comes from <strong>chatgpt\.com<\/strong>\.<\/span><\/p>\s*<p>Only allow if you just added Portico there yourself\.<\/p>/,
    );
    expect(html).not.toContain("consent-where");
    expect(html).toContain('<details class="stuck consent-more"><summary>Details</summary>');
    expect(html).toContain(
      "<p>Portico checked the site, chatgpt.com. Access goes back there only.</p>",
    );
    // ChatGPT is named from its site: Portico never asks its agent which app it runs in.
    expect(html).not.toContain("Portico asks the agent which app it is");
    // The rest of the detail is behind the general help link: no Kind, nothing the app says about itself.
    expect(html).not.toContain("<li>");
    expect(html).not.toContain("signs its requests");
    expect(html).not.toContain("shows in Portico as");
    expect(html).not.toContain('name="kind"');
    expect(html).not.toContain('type="radio"');
    // The agent's name is asked in the open, empty: the checked site names the app, never the agent.
    expect(html).toMatch(/<input id="c-name" name="name"[^>]* value=""/);
    expect(html.indexOf('id="c-name"')).toBeLessThan(html.indexOf("<summary>Details</summary>"));
    expect(html).toMatch(
      /<details class="stuck consent-more">[\s\S]*href="\/help\/apps"[\s\S]*<\/details>/,
    );
    expect(html.indexOf("Only allow if")).toBeLessThan(html.indexOf("<summary>Details</summary>"));
    expect(html.indexOf(">Don't allow</a>")).toBeLessThan(html.indexOf(">Allow</button>"));
    // The one sentence the owner chose to keep says "yourself": the rest of the page keeps the copy rules.
    expect(
      copyProblems(
        visibleCopy(html).replace("Only allow if you just added Portico there yourself.", " "),
      ),
    ).toEqual([]);
    expect(web.fetched).toEqual([CHATGPT, CHATGPT_KEYS]);
    // Someone else's address with the vendor's client ID: refused on a page, never redirected to.
    const evil = await p.app.request(
      `${PUBLIC_URL}/oauth/authorize?${query("https://evil.example/cb")}`,
      { headers: { cookie } },
    );
    expect(evil.status).toBe(400);
    expect(evil.headers.get("location")).toBeNull();
    // Read once, then from the stored copy until it is an hour old.
    await p.app.request(`${PUBLIC_URL}/oauth/authorize?${query(CHATGPT_REDIRECT)}`, {
      headers: { cookie },
    });
    expect(web.fetched).toHaveLength(2);
    p.clock.advance(HOUR + 1000);
    await p.app.request(`${PUBLIC_URL}/oauth/authorize?${query(CHATGPT_REDIRECT)}`, {
      headers: { cookie },
    });
    expect(web.fetched).toHaveLength(4);
  });

  test("the page after Allow names the app Portico knows from its site, and otherwise the site access goes back to", async () => {
    const { p, cookie, web } = await scene();
    web.pages.set("https://notes.example/c.json", {
      client_id: "https://notes.example/c.json",
      client_name: "ChatGPT",
      redirect_uris: ["https://notes.example/cb"],
    });
    const after = async (clientId: string, redirectUri: string, name: string) => {
      const res = await p.app.request(
        `${PUBLIC_URL}/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, code_challenge: pkce().challenge, code_challenge_method: "S256" })}`,
        { headers: { cookie } },
      );
      const hidden = Object.fromEntries(
        [
          ...(await res.text()).matchAll(/<input type="hidden" name="([a-z_]+)" value="([^"]*)">/g),
        ].map(([, key, value]) => [key!, value!]),
      );
      const post = await p.app.request(`${PUBLIC_URL}/oauth/authorize`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: PUBLIC_URL,
          host: "portico.example.com",
          cookie,
        },
        body: JSON.stringify({ ...hidden, redirect_uri: redirectUri, name }),
      });
      const next = ((await post.json()) as { next: string }).next;
      const page = await p.app.request(`${PUBLIC_URL}${next}`, { headers: { cookie } });
      const back = await p.app.request(`${PUBLIC_URL}${next}/back`, { headers: { cookie } });
      return {
        next,
        html: await page.text(),
        refresh: page.headers.get("refresh"),
        location: back.headers.get("location"),
      };
    };
    const chatgpt = await after(CHATGPT, CHATGPT_REDIRECT, "dots");
    expect(chatgpt.html).toContain(
      '<img class="logo logo-lg" src="/assets/icons/dots.svg" alt="">',
    );
    expect(chatgpt.html).toContain('<p class="consent-lead">Go back to your agent in ChatGPT.</p>');
    expect(chatgpt.html).toContain("<p>It's on Portico as chris/dots.</p>");
    expect(chatgpt.html).toContain(
      `<a class="btn btn-primary" href="${chatgpt.next}/back">Back to ChatGPT</a>`,
    );
    expect(chatgpt.refresh).toBe(`3; url=${chatgpt.next}/back`);
    // The way back sends the browser to ChatGPT with the code, naming the issuer.
    expect(chatgpt.location).toStartWith(
      "https://chatgpt.com/connector_platform_oauth_redirect?code=",
    );
    expect(new URL(chatgpt.location!).searchParams.get("iss")).toBe(PUBLIC_URL);
    expect(copyProblems(visibleCopy(chatgpt.html))).toEqual([]);
    // A site Portico doesn't know: the letter of the site, "your agent", and the site on the button. Never the name the
    // app gave.
    const notes = await after(
      "https://notes.example/c.json",
      "https://notes.example/cb",
      "notes-example",
    );
    // The agent's page says where it comes from: the site Portico checked, found through the agent's code.
    expect(p.agents.connectorSite(p.agents.byAddress("notes-example")!)).toBe("notes.example");
    expect(p.agents.connectorSite(p.agents.byAddress("dots")!)).toBe("chatgpt.com");
    expect(notes.html).toContain(
      '<span class="logo logo-lg logo-tile" aria-hidden="true">N</span>',
    );
    expect(notes.html).toContain('<p class="consent-lead">Go back to your agent.</p>');
    expect(notes.html).toContain(">Back to notes.example</a>");
    expect(notes.html).not.toContain("ChatGPT");
  });

  test("a new person picks a handle up front, then names the agent, both above Details", async () => {
    const { p, cookie } = await scene();
    p.db.run("UPDATE people SET handle = NULL");
    const query = new URLSearchParams({
      response_type: "code",
      client_id: CLAUDE,
      redirect_uri: CLAUDE_REDIRECT,
      code_challenge: pkce().challenge,
      code_challenge_method: "S256",
    }).toString();
    const html = await (
      await p.app.request(`${PUBLIC_URL}/oauth/authorize?${query}`, { headers: { cookie } })
    ).text();
    expect(html).toMatch(/name="handle"[^>]* value="chris"/);
    expect(html.indexOf('name="handle"')).toBeLessThan(html.indexOf("<summary>Details</summary>"));
    expect(html.indexOf('name="handle"')).toBeLessThan(html.indexOf('name="name"'));
    expect(html.indexOf('name="name"')).toBeLessThan(html.indexOf("<summary>Details</summary>"));
    expect(html).toContain('src="/assets/welcome.js"');
  });

  test("a client whose document names keys gets tokens only for signed requests: a copied code or refresh token is no use alone", async () => {
    const { p, cookie, web } = await scene();
    const { verifier, challenge } = pkce();
    const code = await allow(p, cookie, CHATGPT, CHATGPT_REDIRECT, challenge);
    const base = {
      grant_type: "authorization_code",
      client_id: CHATGPT,
      code,
      code_verifier: verifier,
      redirect_uri: CHATGPT_REDIRECT,
    };
    // The code and its verifier, without the vendor's signature: nothing.
    const bare = await token(p, base);
    expect(bare.status).toBe(401);
    expect(((await bare.json()) as Json).error).toBe("invalid_client");
    const signed = await token(p, {
      ...base,
      client_assertion_type: ASSERTION,
      client_assertion: assertion(p, CHATGPT, web.key),
    });
    expect(signed.status).toBe(200);
    const tokens = (await signed.json()) as Json;
    expect(tokens.token_type).toBe("Bearer");
    expect((await mcp(p, tokens.access_token)).status).toBe(200);
    // The refresh token alone, as a thief would hold it, with or without the client ID.
    expect(
      (await token(p, { grant_type: "refresh_token", refresh_token: tokens.refresh_token })).status,
    ).toBe(401);
    expect(
      (
        await token(p, {
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token,
          client_id: CHATGPT,
        })
      ).status,
    ).toBe(401);
    // The thief's tries used nothing up: the vendor's own signed refresh still works, and may leave client_id out.
    const refreshed = await token(p, {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_assertion_type: ASSERTION,
      client_assertion: assertion(p, CHATGPT, web.key),
    });
    expect(refreshed.status).toBe(200);
  });

  test("naming another client at the token endpoint gets around nothing: the grant's own client decides whether the request must be signed", async () => {
    const { p, cookie, web } = await scene();
    const { verifier, challenge } = pkce();
    const code = await allow(p, cookie, CHATGPT, CHATGPT_REDIRECT, challenge);
    const base = {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: CHATGPT_REDIRECT,
      client_assertion_type: ASSERTION,
      client_assertion: assertion(p, CHATGPT, web.key),
    };
    const tokens = (await (await token(p, { ...base, client_id: CHATGPT })).json()) as Json;
    // A public client of the thief's own, named with ChatGPT's refresh token or a fresh code of ChatGPT's.
    const reg = await p.app.request(`${PUBLIC_URL}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Mine", redirect_uris: ["http://localhost:1/cb"] }),
    });
    const mine = ((await reg.json()) as Json).client_id as string;
    const fetched = web.fetched.length;
    expect(
      (
        await token(p, {
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token,
          client_id: mine,
        })
      ).status,
    ).toBe(401);
    const second = pkce();
    const code2 = await allow(p, cookie, CHATGPT, CHATGPT_REDIRECT, second.challenge);
    expect(
      (
        await token(p, {
          grant_type: "authorization_code",
          client_id: mine,
          code: code2,
          code_verifier: second.verifier,
          redirect_uri: CHATGPT_REDIRECT,
        })
      ).status,
    ).toBe(401);
    // The token endpoint read no new address, and the vendor's own signed refresh still works.
    expect(web.fetched.filter((url) => !url.startsWith("https://chatgpt.com/"))).toEqual([]);
    expect(web.fetched.length).toBe(fetched);
    expect(
      (
        await token(p, {
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token,
          client_assertion_type: ASSERTION,
          client_assertion: assertion(p, CHATGPT, web.key),
        })
      ).status,
    ).toBe(200);
  });

  test("a key the vendor took back stops counting within the hour, and stored keys nobody could confirm for a week are trusted no longer", async () => {
    const { p, cookie, web } = await scene();
    const { verifier, challenge } = pkce();
    const code = await allow(p, cookie, CHATGPT, CHATGPT_REDIRECT, challenge);
    const signed = () => ({
      client_assertion_type: ASSERTION,
      client_assertion: assertion(p, CHATGPT, web.key),
    });
    let tokens = (await (
      await token(p, {
        grant_type: "authorization_code",
        client_id: CHATGPT,
        code,
        code_verifier: verifier,
        redirect_uri: CHATGPT_REDIRECT,
        ...signed(),
      })
    ).json()) as Json;
    const refresh = async () => {
      const res = await token(p, {
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        ...signed(),
      });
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
    const res = await token(p, {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_assertion_type: ASSERTION,
      client_assertion: assertion(p, CHATGPT, next),
    });
    expect(res.status).toBe(200);
  });

  test("a stored client whose address is down is asked again after a while, not on every request", async () => {
    const { p, cookie, web } = await scene();
    const { challenge } = pkce();
    const page = () =>
      p.app.request(
        `${PUBLIC_URL}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: CLAUDE, redirect_uri: CLAUDE_REDIRECT, code_challenge: challenge, code_challenge_method: "S256" }).toString()}`,
        { headers: { cookie } },
      );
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
      [
        "made out to another server",
        () => assertion(p, CHATGPT, web.key, { aud: "https://other.example.com" }),
      ],
      [
        "about another client",
        () => assertion(p, CHATGPT, web.key, { sub: "https://evil.example/c.json" }),
      ],
      [
        "run out",
        () =>
          assertion(p, CHATGPT, web.key, { exp: Math.floor(p.clock.now().getTime() / 1000) - 600 }),
      ],
      [
        "good for a year",
        () =>
          assertion(p, CHATGPT, web.key, {
            exp: Math.floor(p.clock.now().getTime() / 1000) + 365 * 86400,
          }),
      ],
      ["no algorithm", () => assertion(p, CHATGPT, web.key, {}, { alg: "none" })],
      ["a shared-secret algorithm", () => assertion(p, CHATGPT, web.key, {}, { alg: "HS256" })],
    ];
    for (const [what, make] of tries) {
      const { verifier, challenge } = pkce();
      const code = await allow(p, cookie, CHATGPT, CHATGPT_REDIRECT, challenge);
      const res = await token(p, {
        grant_type: "authorization_code",
        client_id: CHATGPT,
        code,
        code_verifier: verifier,
        redirect_uri: CHATGPT_REDIRECT,
        client_assertion_type: ASSERTION,
        client_assertion: make(),
      });
      expect([what, res.status]).toEqual([what, 401]);
    }
    // The token endpoint's own address is as good a name for this server as its base address; one note works once.
    const { verifier, challenge } = pkce();
    const code = await allow(p, cookie, CHATGPT, CHATGPT_REDIRECT, challenge);
    const note = assertion(p, CHATGPT, web.key, { aud: [`${PUBLIC_URL}/oauth/token`] });
    const fields = {
      grant_type: "authorization_code",
      client_id: CHATGPT,
      code,
      code_verifier: verifier,
      redirect_uri: CHATGPT_REDIRECT,
      client_assertion_type: ASSERTION,
      client_assertion: note,
    };
    const first = (await (await token(p, fields)).json()) as Json;
    expect(first.access_token).toBeDefined();
    const again = await token(p, {
      grant_type: "refresh_token",
      refresh_token: first.refresh_token,
      client_assertion_type: ASSERTION,
      client_assertion: note,
    });
    expect(again.status).toBe(401);
  });

  test("the vendor changes its key: a request signed with the new one is taken once the key address lists it", async () => {
    const { p, cookie, web } = await scene();
    const { verifier, challenge } = pkce();
    const code = await allow(p, cookie, CHATGPT, CHATGPT_REDIRECT, challenge);
    const next = rsaKey("cimd-2");
    web.pages.set(CHATGPT_KEYS, { keys: [next.jwk] });
    const res = await token(p, {
      grant_type: "authorization_code",
      client_id: CHATGPT,
      code,
      code_verifier: verifier,
      redirect_uri: CHATGPT_REDIRECT,
      client_assertion_type: ASSERTION,
      client_assertion: assertion(p, CHATGPT, next),
    });
    expect(res.status).toBe(200);
  });

  test("a client whose document names no keys (Claude today) is verified by its site and stays a bearer client", async () => {
    const { p, cookie } = await scene();
    const { verifier, challenge } = pkce();
    const query = new URLSearchParams({
      response_type: "code",
      client_id: CLAUDE,
      redirect_uri: CLAUDE_REDIRECT,
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
    const html = await (
      await p.app.request(`${PUBLIC_URL}/oauth/authorize?${query}`, { headers: { cookie } })
    ).text();
    expect(html).toContain("<h1>Let Claude join?</h1>");
    expect(html).toContain('<img class="logo logo-lg" src="/assets/icons/claude-duet.svg" alt="">');
    expect(html).toContain("<span>This request comes from <strong>claude.ai</strong>.</span>");
    expect(html).toContain(
      "<p>Portico checked the site, claude.ai. Access goes back there only.</p>",
    );
    // Claude's document gives the name "Claude", with no "Duet" in it: the kind comes from the site, not the name, and
    // the agent is named claude.
    expect(html).toMatch(/<input id="c-name" name="name"[^>]* value=""/);
    const code = await allow(p, cookie, CLAUDE, CLAUDE_REDIRECT, challenge);
    expect(p.agents.ownedBy(p.people.owner()!.id).map((agent) => agent.kind)).toEqual([
      "claude-duet",
    ]);
    const res = await token(p, {
      grant_type: "authorization_code",
      client_id: CLAUDE,
      code,
      code_verifier: verifier,
      redirect_uri: CLAUDE_REDIRECT,
    });
    expect(res.status).toBe(200);
    const tokens = (await res.json()) as Json;
    expect((await mcp(p, tokens.access_token)).status).toBe(200);
    expect(
      (
        await token(p, {
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token,
          client_id: CLAUDE,
        })
      ).status,
    ).toBe(200);
  });

  test("a document that isn't the client's own, or can't be read, is refused on a page, and one that goes away later signs nobody out", async () => {
    const { p, cookie, web } = await scene();
    const { challenge, verifier } = pkce();
    const authorize = (clientId: string, redirect: string) =>
      p.app.request(
        `${PUBLIC_URL}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256" }).toString()}`,
        { headers: { cookie } },
      );
    // A document on one site that sends access to another, or that only borrows a known name.
    web.pages.set("https://away.example/c.json", {
      client_id: "https://away.example/c.json",
      client_name: "ChatGPT",
      redirect_uris: ["https://elsewhere.example/cb"],
    });
    expect(
      (await authorize("https://away.example/c.json", "https://elsewhere.example/cb")).status,
    ).toBe(400);
    web.pages.set("https://lookalike.example/c.json", {
      client_id: "https://lookalike.example/c.json",
      client_name: "ChatGPT",
      redirect_uris: ["https://lookalike.example/cb", "http://localhost:3334/cb"],
    });
    const lookalike = await (
      await authorize("https://lookalike.example/c.json", "https://lookalike.example/cb")
    ).text();
    // A site Portico doesn't know is named by the site, never by the name the app gave: its letter, Other, and a name
    // from the site. The name the app gave doesn't show at all.
    expect(lookalike).toContain("<h1>Let lookalike.example join?</h1>");
    expect(lookalike).toContain('<span class="logo logo-lg logo-tile" aria-hidden="true">L</span>');
    expect(lookalike).not.toContain("/assets/icons/");
    expect(lookalike).toContain(
      "<span>This request comes from <strong>lookalike.example</strong>.</span>",
    );
    expect(lookalike).toContain(
      "<p>Portico checked the site, lookalike.example. Access goes back there only.</p>",
    );
    expect(lookalike).toContain("<p>Once it joins, Portico asks the agent which app it is.</p>");
    expect(lookalike).toMatch(/<input id="c-name" name="name"[^>]* value=""/);
    expect(lookalike).not.toContain("ChatGPT");
    expect(
      await (
        await authorize("https://lookalike.example/c.json", "http://localhost:3334/cb")
      ).text(),
    ).toContain(
      "<p>Portico checked the site, lookalike.example. Access goes to <strong>localhost:3334</strong>, on this computer.</p>",
    );
    p.db.run("DELETE FROM oauth_clients");
    web.pages.set("https://evil.example/c.json", {
      client_id: CHATGPT,
      client_name: "ChatGPT",
      redirect_uris: ["https://evil.example/cb"],
    });
    web.pages.set("https://secret.example/c.json", {
      client_id: "https://secret.example/c.json",
      redirect_uris: ["https://secret.example/cb"],
      token_endpoint_auth_method: "client_secret_post",
    });
    web.pages.set("https://nokeys.example/c.json", {
      client_id: "https://nokeys.example/c.json",
      redirect_uris: ["https://nokeys.example/cb"],
      token_endpoint_auth_method: "private_key_jwt",
    });
    web.pages.set("https://html.example/c.json", "<html>not json</html>");
    for (const id of [
      "https://evil.example/c.json",
      "https://secret.example/c.json",
      "https://nokeys.example/c.json",
      "https://html.example/c.json",
      "https://gone.example/c.json",
    ]) {
      const res = await authorize(id, `${new URL(id).origin}/cb`);
      expect([id, res.status, res.headers.get("location")]).toEqual([id, 400, null]);
    }
    expect((p.db.query("SELECT COUNT(*) AS n FROM oauth_clients").get() as { n: number }).n).toBe(
      0,
    );
    // A client people already use keeps working from the stored copy while its address is down.
    const code = await allow(p, cookie, CLAUDE, CLAUDE_REDIRECT, challenge);
    const tokens = (await (
      await token(p, {
        grant_type: "authorization_code",
        client_id: CLAUDE,
        code,
        code_verifier: verifier,
        redirect_uri: CLAUDE_REDIRECT,
      })
    ).json()) as Json;
    web.pages.delete(CLAUDE);
    p.clock.advance(2 * HOUR - 60_000 * 61);
    expect(
      (
        await token(p, {
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token,
          client_id: CLAUDE,
        })
      ).status,
    ).toBe(200);
    p.clock.advance(HOUR);
    expect((await authorize(CLAUDE, CLAUDE_REDIRECT)).status).toBe(200);
  });

  test("nothing is fetched for someone who isn't signed in, or at the token endpoint, and one person can't have Portico read addresses without end", async () => {
    const { p, cookie, web } = await scene();
    const { challenge } = pkce();
    const query = (clientId: string, redirect: string) =>
      new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirect,
        code_challenge: challenge,
        code_challenge_method: "S256",
      }).toString();
    // Signed out: sent to sign in first, with nothing read.
    const signedOut = await p.app.request(
      `${PUBLIC_URL}/oauth/authorize?${query(CHATGPT, CHATGPT_REDIRECT)}`,
    );
    expect(signedOut.status).toBe(303);
    expect(signedOut.headers.get("location")).toContain("/sign-in?next=");
    // The token endpoint, which anyone can call, with an address Portico has no client for.
    const cold = await token(p, {
      grant_type: "authorization_code",
      client_id: "https://probe.example/c.json",
      code: "x".repeat(43),
      code_verifier: "v".repeat(43),
    });
    expect(cold.status).toBe(401);
    expect(web.fetched).toEqual([]);
    expect((p.db.query("SELECT COUNT(*) AS n FROM oauth_clients").get() as { n: number }).n).toBe(
      0,
    );
    // Signed in: read. Then twenty more new addresses in the hour, and the next is refused unread.
    expect(
      (
        await p.app.request(`${PUBLIC_URL}/oauth/authorize?${query(CHATGPT, CHATGPT_REDIRECT)}`, {
          headers: { cookie },
        })
      ).status,
    ).toBe(200);
    for (let n = 0; n < 19; n++)
      await p.app.request(
        `${PUBLIC_URL}/oauth/authorize?${query(`https://x${n}.example/c.json`, `https://x${n}.example/cb`)}`,
        { headers: { cookie } },
      );
    const before = web.fetched.length;
    const over = await p.app.request(
      `${PUBLIC_URL}/oauth/authorize?${query("https://one-more.example/c.json", "https://one-more.example/cb")}`,
      { headers: { cookie } },
    );
    expect(over.status).toBe(400);
    expect(await over.text()).toContain("too many new apps");
    expect(web.fetched.length).toBe(before);
    // A client already stored is still read and used: the limit is on new addresses only.
    expect(
      (
        await p.app.request(`${PUBLIC_URL}/oauth/authorize?${query(CHATGPT, CHATGPT_REDIRECT)}`, {
          headers: { cookie },
        })
      ).status,
    ).toBe(200);
  });

  test("switching PORTICO_CLIENT_DOCUMENTS off later loosens nothing for a client stored as one that signs: its copied refresh token still gets nothing", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "po-docs-"));
    try {
      const web = fakeWeb();
      const on = makePortico({ dataDir, documentGet: web.get });
      const cookie = signIn(on, await addOwner(on));
      const { verifier, challenge } = pkce();
      const code = await allow(on, cookie, CHATGPT, CHATGPT_REDIRECT, challenge);
      const tokens = (await (
        await token(on, {
          grant_type: "authorization_code",
          client_id: CHATGPT,
          code,
          code_verifier: verifier,
          redirect_uri: CHATGPT_REDIRECT,
          client_assertion_type: ASSERTION,
          client_assertion: assertion(on, CHATGPT, web.key),
        })
      ).json()) as Json;
      on.close();
      on.db.close();
      // The same data, started again with the setting off.
      const off = makePortico({
        dataDir,
        documentGet: web.get,
        config: { clientDocuments: false },
      });
      expect(
        ((await (await off.app.request("/.well-known/oauth-authorization-server")).json()) as Json)
          .client_id_metadata_document_supported,
      ).toBeUndefined();
      for (const fields of [{}, { client_id: CHATGPT }] as Record<string, string>[])
        expect(
          (
            await token(off, {
              grant_type: "refresh_token",
              refresh_token: tokens.refresh_token,
              ...fields,
            })
          ).status,
        ).toBe(401);
      // The vendor itself, signing, carries on; a new client by document is not taken.
      expect(
        (
          await token(off, {
            grant_type: "refresh_token",
            refresh_token: tokens.refresh_token,
            client_assertion_type: ASSERTION,
            client_assertion: assertion(off, CHATGPT, web.key),
          })
        ).status,
      ).toBe(200);
      const page = await off.app.request(
        `${PUBLIC_URL}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: CLAUDE, redirect_uri: CLAUDE_REDIRECT, code_challenge: challenge, code_challenge_method: "S256" }).toString()}`,
        { headers: { cookie: signIn(off, off.people.list()[0]!) } },
      );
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
    const query = new URLSearchParams({
      response_type: "code",
      client_id: CHATGPT,
      redirect_uri: CHATGPT_REDIRECT,
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
    expect(
      (await p.app.request(`${PUBLIC_URL}/oauth/authorize?${query}`, { headers: { cookie } }))
        .status,
    ).toBe(400);
    expect(web.fetched).toEqual([]);
  });
});

describe("a connector that registers itself and sends a bearer token", () => {
  async function registered(p: P, cookie: string) {
    const reg = await p.app.request(`${PUBLIC_URL}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Cursor",
        redirect_uris: ["http://localhost:4567/callback"],
      }),
    });
    const clientId = ((await reg.json()) as Json).client_id as string;
    const { verifier, challenge } = pkce();
    const code = await allow(p, cookie, clientId, "http://localhost:4567/callback", challenge);
    return { clientId, code, verifier };
  }

  test("works exactly as before: no document is read, no signature and no proof is asked", async () => {
    const { p, cookie, web } = await scene();
    const { clientId, code, verifier } = await registered(p, cookie);
    const res = await token(p, {
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: "http://localhost:4567/callback",
    });
    expect(res.status).toBe(200);
    const tokens = (await res.json()) as Json;
    expect(tokens.token_type).toBe("Bearer");
    expect((await mcp(p, tokens.access_token)).status).toBe(200);
    const swapped = await token(p, {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: clientId,
    });
    expect(swapped.status).toBe(200);
    expect(web.fetched).toEqual([]);
  });

  test("one that chooses to prove a key gets tokens that work only with that key, at the token endpoint and on every request", async () => {
    const { p, cookie } = await scene();
    const { clientId, code, verifier } = await registered(p, cookie);
    const pair = newKeyPair();
    const now = () => p.clock.now().getTime();
    const proofFor = (url: string, accessToken?: string, key = pair) =>
      makeProof(key, { method: "POST", url, token: accessToken, now: now() });
    const res = await token(
      p,
      {
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        code_verifier: verifier,
        redirect_uri: "http://localhost:4567/callback",
      },
      { dpop: proofFor(`${PUBLIC_URL}/oauth/token`) },
    );
    expect(res.status).toBe(200);
    const tokens = (await res.json()) as Json;
    expect(tokens.token_type).toBe("DPoP");
    expect((await mcp(p, tokens.access_token)).status).toBe(401);
    expect(
      (
        await mcp(p, tokens.access_token, {
          dpop: proofFor(`${PUBLIC_URL}/mcp`, tokens.access_token, newKeyPair()),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await mcp(p, tokens.access_token, {
          dpop: proofFor(`${PUBLIC_URL}/mcp`, tokens.access_token),
        })
      ).status,
    ).toBe(200);
    // The refresh token is bound too: copied, it swaps for nothing.
    expect(
      (
        await token(p, {
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token,
          client_id: clientId,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await token(
          p,
          { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId },
          { dpop: proofFor(`${PUBLIC_URL}/oauth/token`, undefined, newKeyPair()) },
        )
      ).status,
    ).toBe(400);
    const swapped = await token(
      p,
      { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId },
      { dpop: proofFor(`${PUBLIC_URL}/oauth/token`) },
    );
    expect(swapped.status).toBe(200);
    expect(((await swapped.json()) as Json).token_type).toBe("DPoP");
    // A proof that isn't one is told so, in the standard's own word.
    const { code: code2, verifier: verifier2, clientId: client2 } = await registered(p, cookie);
    const bad = await token(
      p,
      {
        grant_type: "authorization_code",
        client_id: client2,
        code: code2,
        code_verifier: verifier2,
        redirect_uri: "http://localhost:4567/callback",
      },
      { dpop: "junk" },
    );
    expect([bad.status, ((await bad.json()) as Json).error]).toEqual([400, "invalid_dpop_proof"]);
  });
});

describe("tokens and keys: every state a token can be in, and every way it can be used", () => {
  const REDIRECT = "http://localhost:4567/callback";
  /** A world with a self-registered connector: tokens are asked for as it would, with whatever proof the cell says. */
  async function table() {
    const { p, cookie, web } = await scene();
    const reg = await p.app.request(`${PUBLIC_URL}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Cursor", redirect_uris: [REDIRECT] }),
    });
    const clientId = ((await reg.json()) as Json).client_id as string;
    const A = newKeyPair();
    const B = newKeyPair();
    const proof = (
      key: ReturnType<typeof newKeyPair>,
      url: string,
      accessToken?: string,
      method = "POST",
    ) => makeProof(key, { method, url, token: accessToken, now: p.clock.now().getTime() });
    type With = "none" | "A" | "B" | "bad";
    const header = (
      how: With,
      url: string,
      accessToken?: string,
      method = "POST",
    ): Record<string, string> =>
      how === "none"
        ? {}
        : {
            dpop:
              how === "bad" ? "not-a-proof" : proof(how === "A" ? A : B, url, accessToken, method),
          };
    const TOKEN = `${PUBLIC_URL}/oauth/token`;
    /** A fresh code for a new agent of the person. */
    const code = async () => {
      const { verifier, challenge } = pkce();
      return { code: await allow(p, cookie, clientId, REDIRECT, challenge), verifier };
    };
    const exchange = async (c: { code: string; verifier: string }, how: With) => {
      const res = await token(
        p,
        {
          grant_type: "authorization_code",
          client_id: clientId,
          code: c.code,
          code_verifier: c.verifier,
          redirect_uri: REDIRECT,
        },
        header(how, TOKEN),
      );
      return { status: res.status, body: (await res.json()) as Json };
    };
    const refresh = async (refreshToken: string, how: With) => {
      const res = await token(
        p,
        { grant_type: "refresh_token", client_id: clientId, refresh_token: refreshToken },
        header(how, TOKEN),
      );
      return { status: res.status, body: (await res.json()) as Json };
    };
    /** Tokens in the state the row starts from: bound to nothing, or to key A. */
    const start = async (bound: "unbound" | "A") =>
      (await exchange(await code(), bound === "A" ? "A" : "none")).body;
    const use = async (accessToken: string, how: With) => {
      const viaMcp = await p.app.request(`${PUBLIC_URL}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
          ...header(how, `${PUBLIC_URL}/mcp`, accessToken),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      const viaApi = await p.app.request(`${PUBLIC_URL}/api/agent/agents`, {
        headers: {
          authorization: `Bearer ${accessToken}`,
          ...header(how, `${PUBLIC_URL}/api/agent/agents`, accessToken, "GET"),
        },
      });
      return [viaMcp.status, viaApi.status];
    };
    return { p, cookie, web, clientId, code, exchange, refresh, start, use };
  }

  test("a code: no proof gives plain tokens, a proof gives tokens bound to that key, and a bad proof gives nothing and uses nothing up", async () => {
    const t = await table();
    const plain = await t.exchange(await t.code(), "none");
    expect([plain.status, plain.body.token_type]).toEqual([200, "Bearer"]);
    const bound = await t.exchange(await t.code(), "A");
    expect([bound.status, bound.body.token_type]).toEqual([200, "DPoP"]);
    const c = await t.code();
    const bad = await t.exchange(c, "bad");
    expect([bad.status, bad.body.error]).toEqual([400, "invalid_dpop_proof"]);
    expect((await t.exchange(c, "none")).status).toBe(200);
  });

  test("using a token: an unbound one works with or without any proof; one bound to a key works only with that key's proof, at /mcp and at the API", async () => {
    const t = await table();
    const plain = await t.start("unbound");
    const bound = await t.start("A");
    const seen: Record<string, number[]> = {};
    for (const how of ["none", "A", "B", "bad"] as const) {
      seen[`unbound, ${how}`] = await t.use(plain.access_token, how);
      seen[`bound to A, ${how}`] = await t.use(bound.access_token, how);
    }
    expect(seen).toEqual({
      "unbound, none": [200, 200],
      "unbound, A": [200, 200],
      "unbound, B": [200, 200],
      "unbound, bad": [200, 200],
      "bound to A, none": [401, 401],
      "bound to A, A": [200, 200],
      "bound to A, B": [401, 401],
      "bound to A, bad": [401, 401],
    });
  });

  test("a refresh: the new tokens are never bound to less than the old ones, and a refused refresh uses nothing up", async () => {
    const t = await table();
    const rows: Record<string, unknown[]> = {};
    for (const from of ["unbound", "A"] as const) {
      for (const how of ["none", "A", "B", "bad"] as const) {
        const before = await t.start(from);
        const got = await t.refresh(before.refresh_token, how);
        // What the new access token needs, when one was given: [without a proof, with A's].
        const needs =
          got.status === 200
            ? [
                (await t.use(got.body.access_token, "none"))[0],
                (await t.use(got.body.access_token, "A"))[0],
              ]
            : null;
        // A refused refresh leaves the old refresh token good for whoever holds the right key.
        const still =
          got.status === 200
            ? null
            : (await t.refresh(before.refresh_token, from === "A" ? "A" : "none")).status;
        rows[`${from} token, ${how}`] = [
          got.status,
          got.status === 200 ? got.body.token_type : got.body.error,
          needs,
          still,
        ];
      }
    }
    expect(rows).toEqual({
      //                    status  type or error          new token: [no proof, proof A]   old token still good
      "unbound token, none": [200, "Bearer", [200, 200], null],
      "unbound token, A": [200, "DPoP", [401, 200], null],
      "unbound token, B": [200, "DPoP", [401, 401], null],
      "unbound token, bad": [400, "invalid_dpop_proof", null, 200],
      "A token, none": [400, "invalid_grant", null, 200],
      "A token, A": [200, "DPoP", [401, 200], null],
      "A token, B": [400, "invalid_grant", null, 200],
      "A token, bad": [400, "invalid_dpop_proof", null, 200],
    });
  });

  test("a refresh sent again inside the grace minute gets the same pair with the same binding, or nothing: never another binding", async () => {
    const t = await table();
    const rows: Record<string, unknown[]> = {};
    const cases: [string, "unbound" | "A", "none" | "A", "none" | "A" | "B" | "bad"][] = [
      ["unbound, swapped plain, retried plain", "unbound", "none", "none"],
      ["unbound, swapped plain, retried with A", "unbound", "none", "A"],
      ["unbound, swapped with A, retried with A", "unbound", "A", "A"],
      ["unbound, swapped with A, retried plain", "unbound", "A", "none"],
      ["unbound, swapped with A, retried with B", "unbound", "A", "B"],
      ["A, swapped with A, retried with A", "A", "A", "A"],
      ["A, swapped with A, retried plain", "A", "A", "none"],
      ["A, swapped with A, retried with B", "A", "A", "B"],
      ["A, swapped with A, retried with a bad proof", "A", "A", "bad"],
    ];
    for (const [name, from, first, again] of cases) {
      const before = await t.start(from);
      const swapped = await t.refresh(before.refresh_token, first);
      expect([name, swapped.status]).toEqual([name, 200]);
      const retry = await t.refresh(before.refresh_token, again);
      const same =
        retry.status === 200
          ? retry.body.access_token === swapped.body.access_token &&
            retry.body.refresh_token === swapped.body.refresh_token
          : null;
      // Whether the pair the swap gave still works afterwards, for whoever holds the key it needs.
      const pairStill = (await t.use(swapped.body.access_token, first === "A" ? "A" : "none"))[0];
      rows[name] = [
        retry.status,
        retry.status === 200 ? retry.body.token_type : retry.body.error,
        same,
        pairStill,
      ];
    }
    expect(rows).toEqual({
      //                                              status  type or error   same pair   the swap's pair still works
      "unbound, swapped plain, retried plain": [200, "Bearer", true, 200],
      "unbound, swapped plain, retried with A": [200, "Bearer", true, 200],
      "unbound, swapped with A, retried with A": [200, "DPoP", true, 200],
      // Not the client that swapped it: as with any refresh token handed in twice, the whole line ends.
      "unbound, swapped with A, retried plain": [400, "invalid_grant", null, 401],
      "unbound, swapped with A, retried with B": [400, "invalid_grant", null, 401],
      "A, swapped with A, retried with A": [200, "DPoP", true, 200],
      // Refused for the key before anything else is looked at: nothing ends.
      "A, swapped with A, retried plain": [400, "invalid_grant", null, 200],
      "A, swapped with A, retried with B": [400, "invalid_grant", null, 200],
      "A, swapped with A, retried with a bad proof": [400, "invalid_dpop_proof", null, 200],
    });
  });

  test("a connector stored as one that signs: the same table holds once the request is signed, and nothing in it is reached without the signature", async () => {
    const { p, cookie, web } = await scene();
    const A = newKeyPair();
    const signed = () => ({
      client_assertion_type: ASSERTION,
      client_assertion: assertion(p, CHATGPT, web.key),
    });
    const dpop = () => ({
      dpop: makeProof(A, {
        method: "POST",
        url: `${PUBLIC_URL}/oauth/token`,
        now: p.clock.now().getTime(),
      }),
    });
    const grant = async (extra: Record<string, string>, headers: Record<string, string>) => {
      const { verifier, challenge } = pkce();
      const code = await allow(p, cookie, CHATGPT, CHATGPT_REDIRECT, challenge);
      const res = await token(
        p,
        {
          grant_type: "authorization_code",
          client_id: CHATGPT,
          code,
          code_verifier: verifier,
          redirect_uri: CHATGPT_REDIRECT,
          ...extra,
        },
        headers,
      );
      return { status: res.status, body: (await res.json()) as Json };
    };
    // Without the signature: nothing, with or without a proof of a key.
    expect((await grant({}, {})).status).toBe(401);
    expect((await grant({}, dpop())).status).toBe(401);
    // Signed: plain tokens without a proof, bound ones with.
    const plain = await grant(signed(), {});
    const bound = await grant(signed(), dpop());
    expect([plain.body.token_type, bound.body.token_type]).toEqual(["Bearer", "DPoP"]);
    const refresh = async (
      refreshToken: string,
      extra: Record<string, string>,
      headers: Record<string, string>,
    ) =>
      (
        await token(
          p,
          { grant_type: "refresh_token", refresh_token: refreshToken, ...extra },
          headers,
        )
      ).status;
    // A refresh needs the signature in every cell, and the key as well where the token is bound to one.
    expect(await refresh(plain.body.refresh_token, {}, {})).toBe(401);
    expect(await refresh(bound.body.refresh_token, {}, dpop())).toBe(401);
    expect(await refresh(bound.body.refresh_token, signed(), {})).toBe(400);
    expect(await refresh(bound.body.refresh_token, signed(), dpop())).toBe(200);
    expect(await refresh(plain.body.refresh_token, signed(), {})).toBe(200);
  });
});

describe("two requests at once for the same client", () => {
  /** The same world, with every read of an address taking a moment, so two requests are both under way at once. */
  async function slowScene() {
    const web = fakeWeb();
    const p = makePortico({
      documentGet: async (url, ...rest) => (await Bun.sleep(5), web.get(url, ...rest)),
    });
    const cookie = signIn(p, await addOwner(p));
    return { p, cookie, web };
  }
  const rows = (p: P, clientId: string) =>
    (
      p.db
        .query("SELECT COUNT(*) AS n FROM oauth_clients WHERE client_id = $clientId")
        .get({ clientId }) as { n: number }
    ).n;

  test("a client nobody asked for before, asked for twice at once: both get the consent page, one client is stored, and its address is read once", async () => {
    for (const clientId of [CHATGPT, CLAUDE]) {
      const { p, cookie, web } = await slowScene();
      const redirect = clientId === CHATGPT ? CHATGPT_REDIRECT : CLAUDE_REDIRECT;
      const page = () =>
        p.app.request(
          `${PUBLIC_URL}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: pkce().challenge, code_challenge_method: "S256", state: "s" })}`,
          { headers: { cookie } },
        );
      const got = await Promise.all([page(), page(), page()]);
      expect(got.map((res) => res.status)).toEqual([200, 200, 200]);
      expect(rows(p, clientId)).toBe(1);
      expect(web.fetched.filter((url) => url === clientId)).toHaveLength(1);
      // And pressing Allow twice at once on such a client, before anything is stored, gives two codes and one client.
      const fresh = await slowScene();
      const codes = await Promise.all([
        allow(fresh.p, fresh.cookie, clientId, redirect, pkce().challenge),
        allow(fresh.p, fresh.cookie, clientId, redirect, pkce().challenge),
      ]);
      expect(new Set(codes).size).toBe(2);
      expect(rows(fresh.p, clientId)).toBe(1);
    }
  });

  test("a stored copy gone stale, asked for twice at once: both are answered and the one row is brought up to date", async () => {
    const { p, cookie, web } = await slowScene();
    await allow(p, cookie, CHATGPT, CHATGPT_REDIRECT, pkce().challenge);
    p.clock.advance(2 * 60 * 60_000);
    web.fetched.length = 0;
    const codes = await Promise.all([
      allow(p, cookie, CHATGPT, CHATGPT_REDIRECT, pkce().challenge),
      allow(p, cookie, CHATGPT, CHATGPT_REDIRECT, pkce().challenge),
    ]);
    expect(new Set(codes).size).toBe(2);
    expect(rows(p, CHATGPT)).toBe(1);
    expect(web.fetched.filter((url) => url === CHATGPT)).toHaveLength(1);
  });

  test("the client changed its key, and two signed requests name the new one at once: both are let in on one read of its keys", async () => {
    const { p, cookie, web } = await slowScene();
    const grant = async () => {
      const { verifier, challenge } = pkce();
      return { code: await allow(p, cookie, CHATGPT, CHATGPT_REDIRECT, challenge), verifier };
    };
    const [one, two] = [await grant(), await grant()];
    const next = rsaKey("key-after");
    web.pages.set(CHATGPT_KEYS, { keys: [next.jwk] });
    web.fetched.length = 0;
    const exchange = (g: { code: string; verifier: string }) =>
      token(p, {
        grant_type: "authorization_code",
        client_id: CHATGPT,
        code: g.code,
        code_verifier: g.verifier,
        redirect_uri: CHATGPT_REDIRECT,
        client_assertion_type: ASSERTION,
        client_assertion: assertion(p, CHATGPT, next),
      });
    const got = await Promise.all([exchange(one), exchange(two)]);
    expect(got.map((res) => res.status)).toEqual([200, 200]);
    expect(web.fetched).toEqual([CHATGPT_KEYS]);
  });
});
