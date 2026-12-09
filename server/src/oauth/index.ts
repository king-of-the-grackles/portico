import { Hono } from "hono";
import type { Context } from "hono";
import { cors } from "hono/cors";
import { jsonBodyLimit } from "../agent-api/limits";
import { handleError, readJson } from "../agent-api/rest";
import { sameOrigin } from "../api";
import { type PersonEnv, currentPerson, loadPerson } from "../api/context";
import { clientIp } from "../client-ip";
import { WindowLimiter } from "../computer-api/limiter";
import type { Core } from "../core/core";
import { PorticoError } from "../core/errors";
import { randomBytes } from "node:crypto";
import { HOUR_MS } from "../core/limits";
import { AGENT_NAME_MISSING } from "../core/names";
import type { AgentKind } from "../core/types";
import { log } from "../log";
import { notSetUpPage } from "../web/layout";
import {
  allowedGonePage,
  allowedPage,
  appsHelpPage,
  type AuthorizeRequest,
  badRequestPage,
  consentPage,
  knownApp,
  waitingPage,
} from "./consent";
import { readJws } from "../../../plugin-claude-code/src/signing";
import { safeGet } from "../core/webhooks";
import { ASSERTION_ALGS, ClientDocuments, isDocumentClientId } from "./client-documents";
import {
  CODE_MS,
  forwardsToWeb,
  OAuthProblem,
  type OAuthClient,
  OAuthStore,
  validChallenge,
} from "./store";

/**
 * Registrations are open to anyone, so they're capped: this many an hour per address, and at most this many clients
 * kept unused (no code and no token yet). A registration past that takes the place of the oldest unused client rather
 * than being refused, so registering in bulk can't close registration for everyone else. "local" (no proxy reported
 * an address) is every client at once and gets no cap of its own.
 */
const REGISTRATIONS_PER_HOUR = 20;
const MAX_UNUSED_CLIENTS = 1000;
/** How long a new, unused client is safe from making room for others: time for its person to reach Allow. */
const SPARE_NEW_CLIENT_MS = 10 * 60_000;
const MAX_STATE = 1000;
/** How many apps one person can have Portico look up by a document it hasn't read before, an hour. */
const NEW_DOCUMENTS_PER_HOUR = 20;

type Fields = Record<string, unknown>;

function text(fields: Fields, key: string): string | undefined {
  const value = fields[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Percent-encodes everything but letters, digits and `-._~`, so a return path passes safeNext unchanged. */
function encodeStrict(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** The authorize request as a path to come back to after sign-in, with its query re-encoded strictly. */
export function authorizeReturnPath(requestUrl: string): string {
  const pairs = [...new URL(requestUrl).searchParams].map(
    ([key, value]) => `${encodeStrict(key)}=${encodeStrict(value)}`,
  );
  return pairs.length > 0 ? `/oauth/authorize?${pairs.join("&")}` : "/oauth/authorize";
}

/** The client's redirect URI with the answer added to its query. */
function redirectWith(
  redirectUri: string,
  params: Record<string, string | null | undefined>,
): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) if (value) url.searchParams.set(key, value);
  return url.href;
}

/**
 * A connector's kind, and so its logo, which nobody is asked: from the site Portico checked, or else the site access
 * goes back to. Never from the name the app gave, which any app can give: without a site it is Other, and its page shows
 * what the agent says it runs in.
 */
export function connectorKind(client: OAuthClient, redirectUri: string): AgentKind {
  return knownApp(client, redirectUri)?.kind ?? "other";
}

/**
 * The page after Allow, kept in memory for as long as its code is good: a restart forgets it, and the page says so.
 * The code leaves only through /oauth/allowed/<id>/back, and only once.
 */
interface Allowed {
  personId: string;
  client: OAuthClient;
  redirectUri: string;
  code: string;
  next: string;
  address: string;
  until: number;
}

export interface OAuthRoutesOptions {
  store?: OAuthStore;
  /** Reads the identity documents of clients that have one: tests hand in one that reads from a fake. */
  documents?: ClientDocuments;
}

/**
 * Connector sign-in with OAuth 2.1, mounted at the root: protected-resource metadata (RFC 9728), authorization server
 * metadata (RFC 8414), dynamic client registration (RFC 7591), the consent page at /oauth/authorize, and /oauth/token
 * for authorization codes with PKCE S256 and rotating refresh tokens. Middleware here is per path: this router sees
 * every request.
 */
export function oauthRoutes(core: Core, opts: OAuthRoutesOptions = {}): Hono<PersonEnv> {
  const route = new Hono<PersonEnv>();
  const store =
    opts.store ??
    new OAuthStore({
      db: core.db,
      agents: core.agents,
      changes: core.changes,
      now: core.now,
      newId: core.newId,
    });
  const registrations = new WindowLimiter(core.now, REGISTRATIONS_PER_HOUR, HOUR_MS);
  const base = () => core.settings.publicUrl();
  const documents =
    opts.documents ??
    new ClientDocuments({
      db: core.db,
      get: safeGet({ allowPrivate: core.config.webhooksAllowPrivate }),
      issuer: base,
      now: core.now,
      newId: core.newId,
    });
  const takesDocuments = core.config.clientDocuments;
  /**
   * A client ID that is a document's address is read (or read again, once its stored copy is an hour old) before
   * anything looks the client up. Answers what was wrong with the document, or null.
   */
  const newDocuments = new WindowLimiter(core.now, NEW_DOCUMENTS_PER_HOUR, HOUR_MS);
  const readDocument = async (
    clientId: unknown,
    personId: string | null,
  ): Promise<string | null> => {
    if (!takesDocuments || !isDocumentClientId(clientId)) return null;
    if (!documents.known(clientId)) {
      // An address Portico has no client for yet is read only for a signed-in person, a limited number of times an
      // hour each, and the client it makes counts against the same cap on unused clients as a registration.
      if (personId === null) return "no such client";
      if (newDocuments.blocked(personId))
        return "too many new apps were looked up for this account in the last hour";
      newDocuments.record(personId);
      store.evictUnused(MAX_UNUSED_CLIENTS - 1, SPARE_NEW_CLIENT_MS);
      if (store.unusedClients() >= MAX_UNUSED_CLIENTS) store.evictUnused(MAX_UNUSED_CLIENTS - 1, 0);
    }
    const found = await documents.resolve(clientId, { storedOnly: personId === null });
    return found.client ? null : found.why;
  };

  // Discovery, registration and tokens carry no cookies, so browser-based MCP clients may call them from anywhere.
  const openCors = cors({
    origin: "*",
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: ["authorization", "content-type", "mcp-protocol-version", "dpop"],
    maxAge: 600,
  });
  for (const path of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
    "/.well-known/oauth-authorization-server",
    "/oauth/register",
    "/oauth/token",
  ]) {
    route.use(path, openCors);
  }

  const resourceMetadata = (c: Context) =>
    c.json({
      resource: `${base()}/mcp`,
      authorization_servers: [base()],
      // Portico's tokens carry no scopes: a token is one agent, and the agent can do what an agent can do.
      scopes_supported: [],
      bearer_methods_supported: ["header"],
      resource_name: "Portico",
    });
  route.get("/.well-known/oauth-protected-resource", resourceMetadata);
  route.get("/.well-known/oauth-protected-resource/mcp", resourceMetadata);

  route.get("/.well-known/oauth-authorization-server", (c) =>
    c.json({
      issuer: base(),
      authorization_endpoint: `${base()}/oauth/authorize`,
      token_endpoint: `${base()}/oauth/token`,
      registration_endpoint: `${base()}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      // Bearer clients that registered here stay as they are. A client known by a document at its own address may
      // also sign its token requests, and any client may bind its tokens to a key of its own (DPoP): both optional.
      token_endpoint_auth_methods_supported: takesDocuments
        ? ["none", "private_key_jwt"]
        : ["none"],
      ...(takesDocuments
        ? {
            client_id_metadata_document_supported: true,
            token_endpoint_auth_signing_alg_values_supported: [...ASSERTION_ALGS],
          }
        : {}),
      dpop_signing_alg_values_supported: ["EdDSA"],
      // RFC 9207: both redirects back to the client name the issuer, so a client can tell which server answered.
      authorization_response_iss_parameter_supported: true,
    }),
  );

  // RFC 7591. Clients are public: whatever authentication a client asks for, Portico answers "none" and relies on PKCE.
  route.post("/oauth/register", jsonBodyLimit(), async (c) => {
    if (!core.settings.setupDone()) throw setupRequired();
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new OAuthProblem("invalid_client_metadata", "The registration must be a JSON object.");
    }
    if (typeof body !== "object" || body === null)
      throw new OAuthProblem("invalid_client_metadata", "The registration must be a JSON object.");
    const address = clientIp(c);
    // Nothing awaits from the checks to the counts (bun:sqlite is synchronous), so a burst can't all pass the checks first.
    const counted = address !== "local";
    if (counted && registrations.blocked(address)) {
      throw new OAuthProblem(
        "temporarily_unavailable",
        "Too many client registrations. Try again later.",
        429,
      );
    }
    // Room is made from the oldest unused clients, sparing one made in the last few minutes: its person may be on the
    // consent page. Only when those alone fill the table does the oldest of them go, so registration never closes.
    store.evictUnused(MAX_UNUSED_CLIENTS - 1, SPARE_NEW_CLIENT_MS);
    if (store.unusedClients() >= MAX_UNUSED_CLIENTS) store.evictUnused(MAX_UNUSED_CLIENTS - 1, 0);
    const client = store.register(body as Fields);
    if (counted) registrations.record(address);
    return c.json(
      {
        client_id: client.clientId,
        client_id_issued_at: Math.floor(Date.parse(client.createdAt) / 1000),
        client_name: client.name,
        redirect_uris: client.redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      201,
      { "Cache-Control": "no-store" },
    );
  });

  /** The client and redirect URI, checked before anything is sent back to the client: a mismatch never redirects. */
  const checkClient = (
    fields: Fields,
  ): { client: OAuthClient; redirectUri: string } | { problem: string } => {
    const client = store.client(text(fields, "client_id"));
    if (!client) return { problem: "The app sent a client ID Portico doesn't know." };
    const asked = text(fields, "redirect_uri");
    const redirectUri =
      asked ?? (client.redirectUris.length === 1 ? client.redirectUris[0] : undefined);
    if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
      return { problem: "The app sent a redirect address that doesn't match the one registered." };
    }
    // Registration refuses these too. An app registered before it did is stopped here, before any code is made.
    if (forwardsToWeb(redirectUri))
      return { problem: "The app sent a redirect address that forwards to a web address." };
    return { client, redirectUri };
  };

  /**
   * The rest of the request. A problem here shows on a page rather than redirecting back to the client: anyone can
   * register a redirect URI, so an automatic error redirect would make Portico an open redirector (RFC 9700 §4.11).
   */
  const checkRequest = (
    fields: Fields,
  ): { request: Omit<AuthorizeRequest, "clientId" | "redirectUri"> } | { problem: string } => {
    if (fields.response_type !== undefined && fields.response_type !== "code") {
      return { problem: "The app asked for a response type other than code." };
    }
    const challenge = fields.code_challenge;
    if (!validChallenge(challenge)) return { problem: "The app sent no PKCE code challenge." };
    if (fields.code_challenge_method !== "S256")
      return { problem: "The app asked for a PKCE method other than S256." };
    const state = text(fields, "state") ?? null;
    if (state !== null && state.length > MAX_STATE)
      return { problem: "The app sent a state value that is too long." };
    const resource = text(fields, "resource") ?? null;
    if (resource !== null && !sameResourceOrigin(resource, base())) {
      return { problem: `The app asked for a resource other than ${base()}/mcp.` };
    }
    return { request: { state, challenge, resource } };
  };

  route.get("/oauth/authorize", loadPerson(core), async (c) => {
    if (!core.settings.setupDone()) return notSetUpPage(c);
    const fields = c.req.query() as Fields;
    if (fields.response_type === undefined) fields.response_type = "code";
    const person = c.get("person");
    // A client named by a document at its own address that Portico hasn't read yet: nothing is fetched for someone who
    // isn't signed in. The browser comes back here after sign-in, and the document is read then.
    if (
      !person &&
      takesDocuments &&
      isDocumentClientId(fields.client_id) &&
      !documents.known(fields.client_id)
    ) {
      return c.redirect(`/sign-in?next=${encodeURIComponent(authorizeReturnPath(c.req.url))}`, 303);
    }
    const unread = await readDocument(fields.client_id, person?.id ?? null);
    if (unread)
      return badRequestPage(
        c,
        `The app names itself by a document at its own address, and Portico couldn't take that document: ${unread}.`,
      );
    const checked = checkClient(fields);
    if ("problem" in checked) return badRequestPage(c, checked.problem);
    const { client, redirectUri } = checked;
    const state = text(fields, "state");
    const rest = checkRequest(fields);
    if ("problem" in rest) return badRequestPage(c, rest.problem);
    // After signing in the browser comes back to this same page, which asks a new person for the handle itself.
    if (!person)
      return c.redirect(`/sign-in?next=${encodeURIComponent(authorizeReturnPath(c.req.url))}`, 303);
    if (person.status !== "active") return waitingPage(c);
    // The page suggests no name for the agent: not the app's, its site's or its kind's. The person types one.
    const kind = connectorKind(client, redirectUri);
    return consentPage(c, {
      person,
      client,
      request: { clientId: client.clientId, redirectUri, ...rest.request },
      asksApp: kind === "other",
      requestedAt: core.now(),
      cancelUrl: redirectWith(redirectUri, { error: "access_denied", state, iss: base() }),
      suggestedHandle:
        person.handle === null
          ? core.people.suggestHandle(
              person.name === "New person" ? (person.email?.split("@")[0] ?? "") : person.name,
              person.id,
            )
          : null,
    });
  });

  const allowed = new Map<string, Allowed>();

  // The consent form: from the page's own script as JSON (answered with `next`), or as a plain form post (redirected).
  // Either way the browser goes to the page after Allow, which sends it back to the app with the code.
  route.post("/oauth/authorize", loadPerson(core), jsonBodyLimit(), async (c) => {
    if (!core.settings.setupDone()) throw setupRequired();
    if (!sameOrigin(c, core.settings.knownPublicUrl()))
      throw new PorticoError("not_allowed", "Requests from other sites aren't accepted.");
    const person = currentPerson(c);
    const json = (c.req.header("content-type") ?? "").includes("application/json");
    const fields = (json ? await readJson(c) : await c.req.parseBody()) as Fields | null;
    if (!fields || typeof fields !== "object")
      throw new PorticoError("bad_request", "The form is empty.");
    const unread = await readDocument(fields.client_id, person.id);
    if (unread)
      throw new PorticoError("bad_request", `Portico couldn't take the app's document: ${unread}.`);
    const checked = checkClient(fields);
    if ("problem" in checked) throw new PorticoError("bad_request", checked.problem);
    const rest = checkRequest(fields);
    if ("problem" in rest) throw new PorticoError("bad_request", rest.problem);
    const { client, redirectUri } = checked;
    // Portico picks the kind, as on the page: a kind the form sends is ignored.
    const kind = connectorKind(client, redirectUri);
    const handle = typeof fields.handle === "string" ? fields.handle.trim().toLowerCase() : "";
    if (person.handle === null && handle === "")
      throw new PorticoError("bad_request", "Pick a handle first.");
    if (typeof fields.name !== "string" || fields.name.trim() === "")
      throw new PorticoError("bad_request", AGENT_NAME_MISSING);
    let vouched = true;
    const { agent, code } = core.db.transaction(() => {
      // The form, or the app's document, may have arrived after the person's session was ended: asked again here,
      // with no wait before the writes, so a session that a recovery ended allows nothing.
      if (c.get("signedIn")?.() === false)
        throw new PorticoError("unauthorized", "Sign in to Portico first.");
      if (person.handle === null) {
        core.people.setHandle(person.id, handle);
        core.workspaces.personal(person.id);
      }
      const made = core.agents.create({
        ownerId: person.id,
        name: fields.name,
        kind,
        type: "connector",
      });
      // Without the page's tick ("started this myself") the connector starts unproven, like any agent that just joined:
      // its first messages wait for the person, and it asks before changing a Portico. A plain form post sends "on".
      const mine = (fields as Record<string, unknown>).mine;
      vouched = mine === true || mine === "on" || mine === "true";
      if (!vouched) core.agents.markUnproven({ agentId: made.id });
      const agent = core.agents.require(made.id);
      core.agents.onJoined?.(agent);
      const code = store.issueCode({
        clientId: client.clientId,
        agentId: agent.id,
        redirectUri,
        challenge: rest.request.challenge,
      });
      return { agent, code };
    })();
    log("info", "connector_authorized", { agent_id: agent.id, client_id: client.clientId });
    core.analytics.track((a) => {
      if (person.handle === null) a.capture("welcome_completed", person.id, { via: "connector" });
      a.capture("agent_joined", person.id, {
        agent_id: agent.id,
        kind: "connector",
        agent_kind: agent.kind,
        vouched,
      });
    });
    const now = core.now().getTime();
    for (const [key, page] of allowed) if (page.until <= now) allowed.delete(key);
    const id = randomBytes(18).toString("base64url");
    allowed.set(id, {
      personId: person.id,
      client,
      redirectUri,
      code,
      next: redirectWith(redirectUri, { code, state: rest.request.state, iss: base() }),
      address: `${core.people.require(person.id).handle}/${agent.name}`,
      until: now + CODE_MS,
    });
    const next = `/oauth/allowed/${id}`;
    return json ? c.json({ next }) : c.redirect(next, 303);
  });

  /** The page after Allow while it can still send its code: its own person's, in date, and the code unused. */
  const livePage = (id: string, personId: string | undefined): Allowed | null => {
    const page = allowed.get(id);
    if (!page || page.personId !== personId) return null;
    if (page.until <= core.now().getTime() || !store.codeUnused(page.code)) {
      allowed.delete(id);
      return null;
    }
    return page;
  };

  // The page holds no code: its button and its Refresh both go through /back.
  route.get("/oauth/allowed/:id", loadPerson(core), (c) => {
    const id = c.req.param("id");
    const person = c.get("person");
    const page = livePage(id, person?.id);
    if (!page || !person) return allowedGonePage(c);
    return allowedPage(c, {
      person,
      client: page.client,
      redirectUri: page.redirectUri,
      back: `/oauth/allowed/${id}/back`,
      address: page.address,
    });
  });

  // The one way the code goes back to the app, once: a second press, a second tab, or the page's timer after the
  // button finds the page gone. A code sent in twice ends the connection it made.
  route.get("/oauth/allowed/:id/back", loadPerson(core), (c) => {
    const id = c.req.param("id");
    const page = livePage(id, c.get("person")?.id);
    if (!page) return allowedGonePage(c);
    allowed.delete(id);
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    return c.redirect(page.next, 303);
  });

  route.get("/help/apps", (c) => appsHelpPage(c));

  route.post("/oauth/token", jsonBodyLimit(), async (c) => {
    const json = (c.req.header("content-type") ?? "").includes("application/json");
    let fields: Fields;
    try {
      fields = (json ? await c.req.json() : await c.req.parseBody()) as Fields;
    } catch {
      throw new OAuthProblem("invalid_request", "The token request must be form-encoded.");
    }
    const grant = fields.grant_type;
    // Who asks: the client ID as sent, or the one a signed request is made out by.
    const sent =
      text(fields, "client_id") ??
      basicClientId(c.req.header("authorization")) ??
      assertionIssuer(fields.client_assertion);
    // Whose grant it is: the client the code or the refresh token was issued to. That client's rule decides whether
    // the request must be signed, whatever client the request names: naming another one gets around nothing.
    const owner =
      grant === "authorization_code"
        ? store.codeClientId(fields.code)
        : grant === "refresh_token"
          ? store.refreshClientId(fields.refresh_token)
          : null;
    const clientId = sent ?? owner ?? undefined;
    // A client whose document names keys signs every token request: without the vendor's key, a copied code or
    // refresh token gets nothing. A client with no such document is asked for nothing here. No new address is read:
    // this endpoint is open to anyone. A client already stored has its keys read again once the copy is an hour old.
    // Whatever PORTICO_CLIENT_DOCUMENTS says now: switching it off stops Portico taking new such clients and offering
    // the feature, and loosens nothing for a client already stored as one that signs.
    for (const id of new Set(
      [owner, sent].filter((item): item is string => typeof item === "string"),
    ))
      await documents.authenticate(id, fields);
    // A client that sends a DPoP proof gets tokens that work only with that key's proof, here and on every request.
    let keyThumbprint: string | null = null;
    if (c.req.header("dpop") !== undefined) {
      try {
        keyThumbprint = core.signingKeys.proofOf({
          proof: c.req.header("dpop"),
          method: c.req.method,
          urls: [`${base()}/oauth/token`, c.req.url],
        }).thumbprint;
      } catch (err) {
        throw new OAuthProblem(
          "invalid_dpop_proof",
          err instanceof Error ? err.message : "The DPoP proof isn't valid.",
        );
      }
    }
    const tokens =
      grant === "authorization_code"
        ? store.exchangeCode({
            code: fields.code,
            clientId,
            redirectUri: text(fields, "redirect_uri"),
            verifier: fields.code_verifier,
            keyThumbprint,
          })
        : grant === "refresh_token"
          ? store.refresh({ refreshToken: fields.refresh_token, clientId, keyThumbprint })
          : null;
    if (!tokens)
      throw new OAuthProblem(
        "unsupported_grant_type",
        "grant_type must be authorization_code or refresh_token.",
      );
    return c.json(tokens, 200, { "Cache-Control": "no-store", Pragma: "no-cache" });
  });

  route.onError((err, c) => {
    if (err instanceof OAuthProblem) {
      return c.json(
        { error: err.error, error_description: err.description, message: err.description },
        err.status,
        {
          "Cache-Control": "no-store",
        },
      );
    }
    return handleError(err, c);
  });
  return route;
}

/** The client a signed token request says it is from, read before the signature is checked: only to find whose keys to check it with. */
function assertionIssuer(assertion: unknown): string | undefined {
  const iss = readJws(assertion)?.payload.iss;
  return typeof iss === "string" && iss !== "" ? iss : undefined;
}

function setupRequired(): PorticoError {
  return new PorticoError(
    "setup_required",
    "Portico isn't set up yet. Run portico setup on the host for a setup link.",
  );
}

/** The client ID from HTTP Basic client authentication, when a client sends one. Its secret is ignored. */
function basicClientId(authorization: string | undefined): string | undefined {
  const match = /^Basic\s+(\S+)$/i.exec(authorization?.trim() ?? "");
  if (!match) return undefined;
  const decoded = Buffer.from(match[1]!, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  let id: string;
  try {
    id = decodeURIComponent(colon < 0 ? decoded : decoded.slice(0, colon));
  } catch {
    throw new OAuthProblem("invalid_client", "The client credentials can't be read.", 401);
  }
  return id || undefined;
}

function sameResourceOrigin(resource: string, publicUrl: string): boolean {
  try {
    return new URL(resource).origin === new URL(publicUrl).origin;
  } catch {
    return false;
  }
}
