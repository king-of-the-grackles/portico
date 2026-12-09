import { Hono } from "hono";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { type Agents, ONLY_APP_KEYS } from "../core/agents";
import type { Analytics } from "../core/analytics";
import type { Changes } from "../core/changes";
import { HTTP_STATUS, PorticoError } from "../core/errors";
import type { Files } from "../core/files";
import { inboxWaitMs } from "../core/inbox-waits";
import { DELIVERY_BATCH_MAX, type Messages } from "../core/messages";
import type { Tasks } from "../core/tasks";
import { wakeAnswer, type WakeUrls } from "../core/wake-urls";
import { beaconAnswer, type Beacons } from "../core/beacons";
import type { Feedback } from "../core/feedback";
import type { AgentNotices } from "../core/notices";
import type { People } from "../core/people";
import type { Questions } from "../core/questions";
import { parseStatusReport, type Presence, shownOf } from "../core/presence";
import { errorName, log } from "../log";
import {
  type AgentEnv,
  bearer,
  KEY_REPLACED,
  requireAgent,
  requireSession,
  type Resolver,
  unauthorized,
} from "./auth";
import { jsonBodyLimit } from "./limits";
import { questionOutcome } from "./question-outcome";
import { SERVER_VERSION } from "./mcp";
import { getAgentTask, listAgentTasks, taskToAskAbout } from "./tasks";
import type { AgentViews } from "./views";
import { SHORT_FRAMES_HEADER } from "../core/framing";
import {
  runPorticoTool,
  PORTICO_TOOL_NAMES,
  type PorticoToolDeps,
  porticoFilter,
} from "./portico-tools";

const SendBody = z.object({
  to: z.string().optional(),
  subject: z.string(),
  text: z.string(),
  reply_to: z.string().optional(),
  summary: z.string().optional(),
  done: z.boolean().nullish(),
  no_reply_needed: z.boolean().nullish(),
  key: z.string().nullish(),
  attachments: z.array(z.string()).nullish(),
  /** The message as its sender signed it, from an agent that registered a signing key. */
  signed: z.string().nullish(),
});
const UploadBody = z.object({
  name: z.string(),
  type: z.string().nullish(),
  size: z.number().nullish(),
  text: z.string().nullish(),
});
const FeedbackBody = z.object({ kind: z.string(), title: z.string(), details: z.string() });
const QuestionBody = z.object({
  question: z.string(),
  detail: z.string().nullish(),
  options: z.array(z.string()).nullish(),
  task: z.string().nullish(),
  expires_in_minutes: z.number().nullish(),
});
const ProfileBody = z.object({
  description: z.string().nullish(),
  doing: z.string().nullish(),
  app: z.string().nullish(),
});
const WakeBody = z.union([
  z.object({ url: z.string(), key: z.string().nullish(), new_secret: z.boolean().nullish() }),
  z.object({ schedule_minutes: z.number().nullable() }),
]);
const BeaconBody = z.object({ replace: z.boolean().nullish() });
const AckIds = z.array(z.string()).max(DELIVERY_BATCH_MAX).default([]);
const AckBody = z.object({ messages: AckIds, updates: AckIds, notices: AckIds });

/**
 * The request's JSON body. The credential the request came with, an agent's token or a person's session, is asked
 * about again once the body is in (see signedIn in auth.ts): a body held back until after the credential was revoked
 * gets the route's 401 and does nothing.
 */
export async function readJson(c: Context): Promise<unknown> {
  let body: unknown;
  let notJson = false;
  try {
    body = await c.req.json();
  } catch {
    notJson = true;
  }
  // A revoked credential is answered first, whether or not the body was JSON.
  const stillSignedIn = c.get("signedIn") as (() => boolean) | undefined;
  if (stillSignedIn && !stillSignedIn())
    throw new PorticoError("unauthorized", "Missing or invalid bearer token.");
  if (notJson) throw new PorticoError("bad_request", "The request body must be JSON.");
  return body;
}

/**
 * Whether the request gets the short message frame: only a session whose plugin asked for it with SHORT_FRAMES_HEADER,
 * saying its standing instructions explain the frame's attributes. Apps, connectors and older plugins get the long
 * frame, unchanged.
 */
function shortFrames(c: Context<AgentEnv>): boolean {
  return c.get("agent").type === "session" && c.req.header(SHORT_FRAMES_HEADER) === "short";
}

/** Every route's errors, as `{ error, message }`. */
export function handleError(err: unknown, c: Context): Response {
  if (err instanceof PorticoError) {
    return c.json(
      { error: err.code, message: err.message },
      HTTP_STATUS[err.code] as ContentfulStatusCode,
    );
  }
  if (err instanceof z.ZodError) {
    const message = err.issues
      .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
      .join("; ");
    return c.json({ error: "bad_request", message }, 400);
  }
  log("error", "unhandled_error", { error: errorName(err), route: c.req.routePath });
  return c.json({ error: "internal", message: "Something went wrong." }, 500);
}

export interface AgentRestDeps {
  agents: Agents;
  messages: Messages;
  tasks: Tasks;
  files: Files;
  presence: Presence;
  wakeUrls: WakeUrls;
  beacons: Beacons;
  feedback: Feedback;
  views: AgentViews;
  resolver: Resolver;
  changes: Changes;
  now: () => Date;
  porticoTools: PorticoToolDeps;
  /** Portico's own notices to agents, delivered beside messages and outcomes. */
  notices: AgentNotices;
  /** What agents ask their own people. An agent can ask here and read back how its own question ended: no route answers. */
  questions: Questions;
  /** For the name of the person who answered a question. */
  people: People;
  /** Product analytics: one event per call, with the route's pattern and never the body. */
  analytics?: Analytics;
}

/**
 * The agent API under /api/agent: the agent list, messages, the inbox, the agent's tasks and its own profile, and
 * sessions' deliveries and status.
 */
export function agentRestRoutes(deps: AgentRestDeps): Hono<AgentEnv> {
  const { agents, messages, presence, views } = deps;
  const api = new Hono<AgentEnv>();

  api.use("*", jsonBodyLimit());
  api.use("*", requireAgent(deps.resolver));
  // Claude Code sessions and the Codex bridge call these routes, not /mcp: each call is one analytics event, named by
  // the route's pattern (never the path, which holds IDs).
  api.use("*", async (c, next) => {
    const started = performance.now();
    // Here the route is this middleware's own, `<where the router is mounted>/*`; after next(), the one that answered.
    const mount = c.req.routePath.replace(/\/\*$/, "");
    await next();
    deps.analytics?.track((a) => {
      const agent = c.get("agent");
      const matched = c.req.routePath;
      const route =
        matched.endsWith("/*") || !matched.startsWith(mount)
          ? "other"
          : matched.slice(mount.length);
      const tool = route === "/portico-tools/:name" ? c.req.path.split("/").at(-1) : undefined;
      const status = c.res.status;
      a.capture("agent_api_called", agent.ownerId, {
        route,
        tool_name: tool !== undefined && PORTICO_TOOL_NAMES.includes(tool) ? tool : undefined,
        method: c.req.method,
        agent_id: agent.id,
        agent_type: agent.type,
        agent_kind: agent.kind,
        outcome:
          status >= 200 && status < 300 ? "success" : status === 429 ? "rate_limited" : "error",
        status,
        duration_ms: Math.round(performance.now() - started),
      });
    });
  });

  api.get("/agents", (c) => {
    const agent = c.get("agent");
    agents.checkedIn(agent);
    // In full unless the caller asks for one line per agent: the plugin passes this answer on as it is.
    return c.json(
      views.list(
        agent,
        porticoFilter(deps.porticoTools.workspaces, agent, c.req.query("portico")),
        c.req.query("detail") !== "false",
      ),
    );
  });

  api.get("/whoami", (c) => {
    const agent = c.get("agent");
    agents.checkedIn(agent);
    return c.json(views.whoami(agent, { server: SERVER_VERSION, client: null }, c.get("runId")));
  });

  // The Portico tools, one route for all: the body is the tool's arguments, as on /mcp.
  api.post("/portico-tools/:name", async (c) => {
    const agent = c.get("agent");
    const name = c.req.param("name");
    if (!PORTICO_TOOL_NAMES.includes(name)) throw new PorticoError("not_found", "No such tool.");
    // No body, or one that isn't JSON, is no arguments. A token revoked while the body was on its way is still a 401.
    const body =
      c.req.header("content-length") === "0"
        ? {}
        : await readJson(c).catch((err) => {
            if (err instanceof PorticoError && err.code === "unauthorized") throw err;
            return {};
          });
    const args =
      typeof body === "object" && body !== null && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    agents.checkedIn(agent);
    return c.json(runPorticoTool(deps.porticoTools, agent, name, args));
  });

  api.post("/messages", async (c) => {
    const body = SendBody.parse(await readJson(c));
    const agent = c.get("agent");
    await deps.files.settle(agent, body.attachments);
    const { message, delivery, warnings, note, workspace, keyRemoved } = messages.send(agent, {
      to: body.to,
      subject: body.subject,
      text: body.text,
      replyTo: body.reply_to,
      summary: body.summary,
      done: body.done,
      noReplyNeeded: body.no_reply_needed,
      key: body.key,
      attachments: body.attachments,
      signed: body.signed,
      origin: new URL(c.req.url).origin,
    });
    agents.checkedIn(agent);
    // `signing_key: "none"` tells a sender that still signs that its key was taken off: it stops signing. Warnings
    // open the note, which the plugin passes on as its own line.
    const said = [...warnings, ...(note ? [note] : [])].join(" ");
    return c.json(
      {
        ...(said ? { note: said } : {}),
        ...views.sent(message, delivery, workspace, agent),
        ...(keyRemoved ? { signing_key: "none" } : {}),
      },
      201,
    );
  });

  // Starts a file to attach. Small text comes in the call; anything else gets an address to PUT the bytes to.
  api.post("/files", async (c) => {
    const body = UploadBody.parse(await readJson(c));
    const agent = c.get("agent");
    const { file, upload } = await deps.files.createUpload(agent, body);
    agents.checkedIn(agent);
    return c.json(
      { file: { ...views.file(file), status: file.status }, ...(upload ? { upload } : {}) },
      201,
    );
  });

  // A file's own address: checks the caller may have the file, then sends the caller on to a short-lived download.
  api.get("/files/:id", async (c) => {
    const agent = c.get("agent");
    const file = deps.files.forAgent(agent, c.req.param("id"));
    if (!file) throw new PorticoError("not_found", "No such file among this agent's files.");
    const link = await deps.files.link(file);
    return c.redirect(link.url, 302);
  });

  api.get("/tasks", (c) => {
    const agent = c.get("agent");
    const q = (name: string) => c.req.query(name);
    return c.json(
      listAgentTasks(deps, agent, {
        outcome: q("outcome"),
        with: q("with"),
        since: q("since"),
        before: q("before"),
        limit: q("limit"),
      }),
    );
  });

  api.get("/tasks/:id", async (c) =>
    c.json(await getAgentTask(deps, c.get("agent"), c.req.param("id"), shortFrames(c))),
  );

  // The agent's own description and doing line; the person who manages it can still change the description.
  api.patch("/profile", async (c) => {
    const body = ProfileBody.parse(await readJson(c));
    const agent = agents.updateOwn(c.get("agent"), body);
    agents.checkedIn(agent);
    return c.json({ agent: views.entry(agents.entry(agent)) });
  });

  // An app's own webhook trigger, registered while joining, so no person has to paste the address and key. The key
  // goes in once and never comes back out. With no key, Portico makes a signing secret, shown in this answer only. The agent's page shows the host, and Activity records each change.
  // Portico sends one test wake at once, and the answer says how the test went. An app that can't be woken states the
  // minutes between its scheduled checks here instead.
  api.put("/wake", async (c) => {
    const body = WakeBody.parse(await readJson(c));
    const agent = c.get("agent");
    if ("schedule_minutes" in body) {
      const updated = agents.setCheckMinutes(agent, body.schedule_minutes);
      agents.checkedIn(updated);
      return c.json(views.wakeStatus(updated));
    }
    const keyReplaced = () => agents.keyReplaced(bearer(c.req.header("authorization")));
    if (keyReplaced()) throw new PorticoError("not_allowed", KEY_REPLACED);
    // Asked again just before the wake URL is stored: the token may be revoked, or the key replaced, meanwhile.
    const signedIn = () => c.get("signedIn")() && !keyReplaced();
    const registered = await deps.wakeUrls.register(agent, body, signedIn);
    const test = registered.test
      ? await deps.wakeUrls.test(agent, agents.display(agent), signedIn)
      : null;
    agents.checkedIn(agent);
    if (registered.issued) c.header("Cache-Control", "no-store");
    return c.json(wakeAnswer(registered, test, views.wakeStatus(agent)));
  });

  // An app's new key, asked for with the current one, which keeps working for a while beside it. The answer is the one
  // place the new key ever appears: nothing logs it, and analytics sees only the route.
  api.post("/key", (c) => {
    if (c.get("agent").type !== "app") throw new PorticoError("not_allowed", ONLY_APP_KEYS);
    const replaced = agents.replaceAppKey(bearer(c.req.header("authorization")) ?? "");
    deps.beacons.forget([replaced.agent.id]); // A leak is the usual reason: a waiting address the old key may have made ends too.
    c.header("Cache-Control", "no-store");
    return c.json({
      token: replaced.token,
      expires_at: replaced.expiresAt,
      previous_key_expires_at: replaced.previousExpiresAt,
    });
  });

  // Where this agent's wake-ups stand, and what is left to do while they aren't on.
  api.get("/wake", (c) => c.json(views.wakeStatus(c.get("agent"))));

  api.delete("/wake", (c) => {
    const agent = c.get("agent");
    deps.wakeUrls.clear(agent, null);
    agents.checkedIn(agent);
    return c.body(null, 204);
  });

  // The waiting address of an app Portico can't wake: whether one is on, a new one (shown in that answer only), or off. Polled at GET /b/<random part> (beacon-api.ts).
  // The sign-in is asked about again just before the address is stored, as for a wake URL.
  api.get("/beacon", (c) => c.json(beaconAnswer(deps.beacons.on(c.get("agent").id))));

  api.put("/beacon", async (c) => {
    const body = BeaconBody.parse(await readJson(c));
    const agent = c.get("agent");
    const address = deps.beacons.make(
      agent,
      body.replace === true,
      () => c.get("signedIn")() && !agents.keyReplaced(bearer(c.req.header("authorization"))),
    );
    agents.checkedIn(agent);
    c.header("Cache-Control", "no-store");
    return c.json(beaconAnswer(true, address));
  });

  api.delete("/beacon", (c) => {
    deps.beacons.off(c.get("agent"));
    agents.checkedIn(c.get("agent"));
    return c.body(null, 204);
  });

  // With ?wait=N, answers as soon as something arrives, or after N seconds (capped) with nothing.
  api.get("/inbox", async (c) => {
    const agent = c.get("agent");
    const waitMs = inboxWaitMs(c.req.query("wait"));
    if (waitMs > 0) {
      const outcome = await messages.waitForInbox(agent, waitMs, {
        // Each terminal or Codex conversation in a folder gets its own allowance of waiting calls.
        slot: c.get("runId") ?? undefined,
        signal: c.req.raw.signal,
        valid: c.get("signedIn"),
      });
      // The caller went away: what it would pick up stays waiting for its next check.
      if (outcome === "aborted") return c.body(null, 204);
      if (outcome === "gone") return unauthorized(c, deps.resolver);
    }
    const { messages: picked, updates } = messages.inbox(agent);
    const short = shortFrames(c);
    return c.json({
      messages: picked.map((m) => views.delivery(m, agent, short)),
      updates: updates.map((m) => views.update(m, agent)),
      notices: deps.notices.take(agent.id).map(views.notice),
      ...views.heldForPerson(agent),
      ...views.inputNeeded(agent),
      ...views.wakeStatus(agent),
      ...views.appStatus(agent),
    });
  });

  // Peek and ack, for sessions' plugins: a GET changes nothing, and only the ack marks what was delivered.
  api.get("/deliveries", (c) => {
    const agent = c.get("agent");
    requireSession(agent, "use deliveries; apps and connectors call check_inbox");
    const pending = messages.pending(agent);
    const short = shortFrames(c);
    return c.json({
      messages: pending.messages.map((m) => views.delivery(m, agent, short)),
      updates: pending.updates.map((m) => views.update(m, agent)),
      notices: deps.notices.waiting(agent.id, DELIVERY_BATCH_MAX).map(views.notice),
    });
  });

  // A question for the agent's own person. The answer is given in that person's signed-in browser, through the person
  // API, and comes back as Portico's own notice; the route below only reads how the question stands.
  api.post("/questions", async (c) => {
    const body = QuestionBody.parse(await readJson(c));
    const agent = c.get("agent");
    const taskId = taskToAskAbout(deps, agent, body.task);
    const question = deps.questions.ask(agent, {
      question: body.question,
      detail: body.detail,
      options: body.options,
      taskId,
      expiresInMinutes: body.expires_in_minutes,
    });
    agents.checkedIn(agent);
    return c.json(views.asked(question, agent), 201);
  });

  // How a question this agent asked stands, with the answer once given. Only a read, and only of the caller's own
  // question: anyone else's and an unknown ID are the same 404. Never kept by a cache.
  api.get("/questions/:id", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(
      questionOutcome(
        {
          agents,
          questions: deps.questions,
          people: deps.people,
          publicUrl: () => deps.resolver.publicUrl(),
          now: deps.now,
        },
        c.get("agent"),
        c.req.param("id"),
      ),
    );
  });

  // Feedback about Portico: saved, and nothing else happens.
  api.post("/feedback", async (c) => {
    const body = FeedbackBody.parse(await readJson(c));
    const agent = c.get("agent");
    const saved = deps.feedback.submit(agent, body);
    agents.checkedIn(agent);
    return c.json(views.feedbackSaved(saved.id), 201);
  });

  api.post("/deliveries/ack", async (c) => {
    const agent = c.get("agent");
    requireSession(agent, "use deliveries");
    const body = AckBody.parse(await readJson(c));
    return c.json({
      acked: { ...messages.ack(agent, body), notices: deps.notices.ack(agent.id, body.notices) },
    });
  });

  // Sessions' live status, kept in memory, with what the plugin reports about the session (parsePluginFacts). The text
  // is cleaned here; nothing about it is logged.
  api.post("/status", async (c) => {
    const agent = c.get("agent");
    requireSession(agent, "report status");
    const report = parseStatusReport(await readJson(c));
    // Pages refetch when what they show of the agent changed, in any of its sessions (one coming back from Not responding
    // too), compared as every reader gets it; a heartbeat that changes none of it is no reason to.
    const before = shownOf(agents.entry(agent));
    const runId = c.get("runId");
    presence.report(agent.id, runId ?? agent.id, report, deps.now().toISOString());
    agents.touch(agent, runId);
    if (shownOf(agents.entry(agent)) !== before)
      deps.changes.about({ agents: [agent.id] }, "agents");
    return c.json({ ok: true });
  });

  api.onError(handleError);
  return api;
}
