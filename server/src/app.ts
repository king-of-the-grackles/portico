import { Hono } from "hono";
import { makeResolver } from "./agent-api/auth";
import { mcpRoutes } from "./agent-api/mcp";
import { openApiDocument } from "./agent-api/openapi";
import { agentRestRoutes, handleError } from "./agent-api/rest";
import { streamRoutes } from "./agent-api/stream";
import { agentViews } from "./agent-api/views";
import { wakeStateOf } from "./core/wake-setup";
import { personApi } from "./api";
import { beaconRoute } from "./beacon-api";
import { catalogRoutes } from "./catalog";
import { computerApi } from "./computer-api";
import { discoveryRoutes } from "./discovery";
import { feedbackReviewRoutes } from "./feedback-api";
import { fileRoutes } from "./file-api";
import type { Core } from "./core/core";
import { oauthRoutes } from "./oauth";
import { ClientDocuments } from "./oauth/client-documents";
import type { SafeGet } from "./core/webhooks";
import { joinApi } from "./join-api";
import { webRoutes } from "./web";
import { ANALYTICS_ON, narrowPage } from "./web/layout";
import { html } from "hono/html";
import { bodyLimit } from "hono/body-limit";
import { MAX_BODY_BYTES } from "./core/limits";
import { CONTENT_VERSION } from "./db";

/** One year, this host only: a self-hoster's other names under the same domain are theirs to decide. */
export const HSTS = "max-age=31536000";

/**
 * Whether a response goes out over HTTPS, so it carries Strict-Transport-Security: only when the public URL is https,
 * and the request came over HTTPS, as the proxy that ends TLS says in X-Forwarded-Proto (Fly, Render, Caddy, nginx
 * with the usual setting) or the request's own URL does. Never over plain HTTP (RFC 6797 §7.2), so a Portico on
 * localhost, or reached past its proxy, never sends it. A client can write X-Forwarded-Proto itself, as with the other
 * forwarded headers, but that only changes its own response, and a browser ignores the header over plain HTTP anyway.
 */
export function servedOverHttps(
  publicUrl: string | null,
  requestUrl: string,
  forwardedProto: string | undefined,
): boolean {
  if (!publicUrl?.startsWith("https:")) return false;
  const proto = forwardedProto?.split(",")[0]?.trim().toLowerCase();
  if (proto) return proto === "https";
  return requestUrl.startsWith("https:");
}

/**
 * Every surface over the core. Order matters: the agent, computer and join routes answer before the person
 * API's catch-all middleware under /api, and pages come last.
 */
export function buildApp(
  core: Core,
  opts: {
    heartbeatMs?: number;
    retiredHosts?: string[];
    commit?: string;
    documentGet?: SafeGet;
  } = {},
): Hono {
  const app = new Hono();

  // First, so every answer gets it, the retired hosts' and the errors' too.
  app.use("*", async (c, next) => {
    await next();
    if (
      !servedOverHttps(core.settings.knownPublicUrl(), c.req.url, c.req.header("x-forwarded-proto"))
    )
      return;
    try {
      c.res.headers.set("Strict-Transport-Security", HSTS);
    } catch {
      // A response whose headers can't change (one passed through as it came) goes out as it is.
    }
  });

  // An address this server no longer answers on: every path there says Gone and names the address to use, before
  // anything else looks at the request. A client still set up for the old address then fails with a plain reason.
  const retired = new Set(opts.retiredHosts ?? []);
  if (retired.size > 0) {
    app.use("*", async (c, next) => {
      const host = (c.req.header("host") ?? "").toLowerCase().replace(/:\d+$/, "");
      if (!retired.has(host)) return next();
      const now = core.settings.publicUrl();
      const message = `Portico no longer answers at ${host}. Portico is at ${now}. An agent or connector set up for ${host} joins again there: ${now}/join`;
      c.header("Cache-Control", "no-store");
      return /\btext\/html\b/.test(c.req.header("accept") ?? "") && c.req.method === "GET"
        ? narrowPage(c, {
            title: "This address is retired",
            status: 410,
            main: html`<div><h1>This address is retired</h1><p class="lead">Portico no longer answers at ${host}. Portico is at <a href="${now}">${now}</a>.</p></div>
<p class="help">An agent or connector set up for ${host} joins again at <a href="${now}/join">${now}/join</a>.</p>`,
          })
        : c.json({ error: "gone", message }, 410);
    });
  }
  // Pages reach analytics only where analytics is on (see sendPage).
  if (core.analytics.on) {
    app.use("*", (c, next) => {
      c.set(ANALYTICS_ON as never, core.analytics as never);
      return next();
    });
  }
  const resolver = makeResolver(
    core.agents,
    core.computers,
    () => core.settings.publicUrl(),
    core.signingKeys,
  );
  const views = agentViews(
    core.agents,
    core.people,
    core.files,
    core.workspaces,
    () => core.settings.publicUrl(),
    (personId) => core.approvals.heldFor(personId).length,
    (agent) => wakeStateOf(core, agent),
    core.questions,
    (message) => core.messages.signatureOf(message),
  );
  const { agents, messages, files } = core;
  const toolDeps = {
    agents,
    people: core.people,
    workspaces: core.workspaces,
    shares: core.shares,
    consents: core.consents,
    publicUrl: () => core.settings.publicUrl(),
  };
  const notices = core.agentNotices;

  // The server's own backstop rises to the file limit when uploads come through Portico. Everything but the upload
  // route keeps the backstop there was before.
  const backstop = bodyLimit({
    maxSize: MAX_BODY_BYTES * 2,
    onError: (c) => c.json({ error: "too_large", message: "The request body is too large." }, 413),
  });
  app.use("*", (c, next) => (c.req.path.startsWith("/files/") ? next() : backstop(c, next)));

  // No sign-in: the commit says which build answers, so a deploy can be checked from outside. The schema numbers say
  // whether its migrations ran, and the warnings name what the start warned about, by the log line's name only.
  const schema = (core.db.query("PRAGMA user_version").get() as { user_version: number })
    .user_version;
  app.get("/healthz", (c) =>
    c.json({
      ok: true,
      commit: opts.commit ?? "unknown",
      schema,
      content_schema: CONTENT_VERSION,
      warnings: core.config.startWarnings,
    }),
  );
  app.all("/b/*", beaconRoute(core));
  app.get("/api/agent/openapi.json", (c) => c.json(openApiDocument(core.settings.publicUrl())));
  app.route(
    "/api/agent/stream",
    streamRoutes({
      agents,
      messages,
      streams: core.agentStreams,
      resolver,
      heartbeatMs: opts.heartbeatMs,
    }),
  );
  app.route(
    "/api/agent",
    agentRestRoutes({
      agents,
      messages,
      tasks: core.tasks,
      files,
      presence: core.presence,
      wakeUrls: core.wakeUrls,
      beacons: core.beacons,
      feedback: core.feedback,
      views,
      resolver,
      changes: core.changes,
      now: core.now,
      porticoTools: toolDeps,
      notices,
      questions: core.questions,
      people: core.people,
      analytics: core.analytics,
    }),
  );
  app.route("/api/feedback", feedbackReviewRoutes(core.feedback));
  app.route("/files", fileRoutes(core));
  app.route("/api/computer", computerApi(core));
  app.route("/api/join", joinApi(core));
  // Before /mcp: the server's card is at /mcp/server-card.
  app.route("/", catalogRoutes(core));
  app.route(
    "/mcp",
    mcpRoutes({
      agents,
      messages,
      tasks: core.tasks,
      files,
      events: core.events,
      wakeUrls: core.wakeUrls,
      beacons: core.beacons,
      feedback: core.feedback,
      views,
      resolver,
      porticoTools: toolDeps,
      notices,
      questions: core.questions,
      now: core.now,
      analytics: core.analytics,
      pluginSource: () => core.config.pluginSource,
    }),
  );
  // Resend reports bounces and complaints here. The signature is the only credential; the body is read as sent.
  app.post("/api/mail/resend", async (c) => {
    const ok = core.mail.webhook(
      {
        id: c.req.header("svix-id"),
        timestamp: c.req.header("svix-timestamp"),
        signature: c.req.header("svix-signature"),
      },
      await c.req.text(),
    );
    return ok
      ? c.json({ ok: true })
      : c.json({ error: "unauthorized", message: "The signature doesn't check out." }, 401);
  });
  app.route("/", discoveryRoutes(core));
  app.route(
    "/",
    oauthRoutes(
      core,
      opts.documentGet
        ? {
            documents: new ClientDocuments({
              db: core.db,
              get: opts.documentGet,
              issuer: () => core.settings.publicUrl(),
              now: core.now,
              newId: core.newId,
            }),
          }
        : {},
    ),
  );
  app.route("/api", personApi(core, opts));
  app.route("/", webRoutes(core));

  app.notFound((c) => {
    if (/^\/(api|mcp|oauth|\.well-known)(\/|$)/.test(c.req.path)) {
      return c.json({ error: "not_found", message: "No such endpoint." }, 404);
    }
    return narrowPage(c, {
      title: "Not found",
      status: 404,
      main: html`<h1>Nothing here</h1><p class="lead"><a href="/">Go to Today</a></p>`,
    });
  });
  app.onError(handleError);
  return app;
}
