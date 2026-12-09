import type { Context, MiddlewareHandler } from "hono";
import type { Agents } from "../core/agents";
import type { Computers } from "../core/computers";
import { PorticoError } from "../core/errors";
import type { ProofInput, SigningKeys } from "../core/signing-keys";
import type { Agent, Computer } from "../core/types";

/** Who a bearer token (plus, for a computer token, a session key) speaks for. */
/** A session also names its run: the process the session key came from. */
export type Principal =
  | { type: "agent"; agent: Agent; runId: string | null }
  | { type: "computer"; computer: Computer };

export interface Resolver {
  /** Portico's public URL, for the 401's pointer to the OAuth metadata. */
  publicUrl(): string;
  /**
   * Who the token is, and nothing about a signing key: for a stream asking whether its token still works. A request
   * coming in is checked with `authenticate`. A computer token without a session key stays a computer, so it can
   * register a new session.
   */
  principal(authorization: string | undefined, sessionKey?: string): Principal | null;
  agent(authorization: string | undefined, sessionKey?: string): Agent | null;
  /**
   * Who a request speaks for. When the computer, the agent or the token itself is bound to a signing key, the request
   * must also carry that key's proof (the DPoP header): throws `unauthorized`, saying what is wrong, when it doesn't.
   * With no key bound, the token alone works, as it always did. `session: false` leaves a computer a computer.
   */
  authenticate(c: Context, opts?: { session?: boolean }): Principal | null;
}

/** The token of an Authorization header. `DPoP` is the scheme a key-bound token may come under; it reads the same. */
export function bearer(authorization: string | undefined): string | null {
  const match = /^(?:Bearer|DPoP)\s+(\S+)\s*$/i.exec(authorization?.trim() ?? "");
  return match ? match[1]! : null;
}

/** What a request's proof must be for: its method, the addresses it may be known by, and its token. */
export function proofInput(c: Context, publicUrl: string, token: string): ProofInput {
  const path = new URL(c.req.url).pathname;
  return {
    proof: c.req.header("dpop"),
    method: c.req.method,
    urls: [`${publicUrl}${path}`, c.req.url],
    token,
  };
}

/**
 * Tokens are looked up by hash on every request, so a removed agent's or computer's token fails at once. An app's
 * token and a connector's access token name an agent; a computer token plus a registered session key names a session.
 */
export function makeResolver(
  agents: Agents,
  computers: Computers,
  publicUrl: () => string,
  keys?: SigningKeys,
): Resolver {
  const principal: Resolver["principal"] = (authorization, sessionKey) => {
    const token = bearer(authorization);
    if (!token) return null;
    if (token.startsWith("pc_")) {
      const computer = computers.byToken(token);
      if (!computer) return null;
      if (!sessionKey) return { type: "computer", computer };
      const session = agents.sessionByKey(computer.id, sessionKey);
      return session ? { type: "agent", agent: session.agent, runId: session.runId } : null;
    }
    const agent = agents.byToken(token);
    return agent ? { type: "agent", agent, runId: null } : null;
  };
  return {
    publicUrl,
    principal,
    agent: (authorization, sessionKey) => {
      const found = principal(authorization, sessionKey);
      return found?.type === "agent" ? found.agent : null;
    },
    authenticate: (c, opts = {}) => {
      const authorization = c.req.header("authorization");
      const token = bearer(authorization);
      if (!token || !keys)
        return principal(
          authorization,
          opts.session === false ? undefined : c.req.header("x-portico-session"),
        );
      // The key first, by the token alone: a computer token whose session isn't registered yet still has to prove it.
      const holder = principal(authorization);
      if (!holder) return null;
      const input = proofInput(c, publicUrl(), token);
      if (holder.type === "computer") keys.require({ computerId: holder.computer.id }, input);
      else {
        // A connector's token issued to a client that proved a key works only with that key; an app agent's own key
        // covers every token the agent holds.
        const bound = agents.tokenKey(token);
        if (bound) keys.prove(bound, input);
        else keys.require({ agentId: holder.agent.id }, input);
      }
      return opts.session === false
        ? holder
        : principal(authorization, c.req.header("x-portico-session"));
    },
  };
}

export type AgentEnv = {
  Variables: { agent: Agent; runId: string | null; signedIn: () => boolean };
};

/** For a computer token whose session key isn't registered: before the first hello, or after a refused registration. */
const NOT_REGISTERED =
  "This session isn't registered with Portico yet. The session registers when its live stream connects; check the plugin log.";

/**
 * The 401 every agent route answers, with where a connector finds how to sign in. Built from the public URL: behind a
 * proxy that ends TLS, the request's own URL would say http.
 */
export function unauthorized(
  c: Context,
  resolver: Pick<Resolver, "publicUrl">,
  message = "Missing or invalid bearer token.",
  code: "unauthorized" | "key_required" = "unauthorized",
): Response {
  return c.json({ error: code, message }, 401, {
    "WWW-Authenticate": `Bearer resource_metadata="${resolver.publicUrl()}/.well-known/oauth-protected-resource"`,
  });
}

/**
 * Whether the request's token still names this agent, for asking again later in the same request. The token is
 * checked when a request's headers arrive, and its body can arrive long after: a caller that holds the body back
 * could otherwise act, with a tool and arguments it picks then, after the token was revoked. So every agent route
 * that reads a body asks this once the body is in (readJson for the HTTP API, the /mcp route for MCP), and a call
 * that waits on something its caller controls asks it again before it stores anything. A person's session is asked
 * about the same way on the person's routes (loadPerson sets its own check for readJson).
 */
export function signedIn(
  c: Context,
  resolver: Pick<Resolver, "agent">,
  agent: Agent,
): () => boolean {
  const authorization = c.req.header("authorization");
  const sessionKey = c.req.header("x-portico-session");
  return () => resolver.agent(authorization, sessionKey)?.id === agent.id;
}

/** What a replaced app key is told when it tries to set up wake-ups. */
export const KEY_REPLACED =
  "This key was replaced, so it sets up no wake-ups. Use the key that replaced it.";

/**
 * Answers 401 without a valid bearer token, or without the proof a key-bound one needs; otherwise sets c.var.agent,
 * and c.var.signedIn for asking again once the body is read.
 */
export function requireAgent(resolver: Resolver): MiddlewareHandler<AgentEnv> {
  return async (c, next) => {
    let found: Principal | null;
    try {
      found = resolver.authenticate(c);
    } catch (err) {
      if (
        err instanceof PorticoError &&
        (err.code === "unauthorized" || err.code === "key_required")
      )
        return unauthorized(c, resolver, err.message, err.code);
      throw err;
    }
    if (found?.type !== "agent") {
      const computerToken = resolver.principal(c.req.header("authorization"))?.type === "computer";
      return unauthorized(c, resolver, computerToken ? NOT_REGISTERED : undefined);
    }
    c.set("agent", found.agent);
    c.set("signedIn", signedIn(c, resolver, found.agent));
    c.set("runId", found.runId);
    await next();
  };
}

/** Sessions only: deliveries and status reports. */
export function requireSession(agent: Agent, what: string): void {
  if (agent.type !== "session")
    throw new PorticoError("not_allowed", `Only sessions on a computer ${what}.`);
}
