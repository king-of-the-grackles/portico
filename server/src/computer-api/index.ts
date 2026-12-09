import { Hono } from "hono";
import type { Context } from "hono";
import { bearer, proofInput } from "../agent-api/auth";
import { jsonBodyLimit } from "../agent-api/limits";
import { questionOutcome } from "../agent-api/question-outcome";
import { handleError, readJson } from "../agent-api/rest";
import { requireSetupDone } from "../api";
import type { Core } from "../core/core";
import { SESSION_CLIENTS, type SessionClient } from "../core/agents";
import { PorticoError } from "../core/errors";
import { defang } from "../core/framing";
import type { Computer } from "../core/types";

const FOLDER_ID = /^[a-f0-9]{64}$/;
const MAX_FOLDER_NAME = 100;

/** A folder's name as sent: cleaned like a session's repo, and only its last path segment. */
function folderName(raw: unknown): string {
  if (raw !== undefined && typeof raw !== "string")
    throw new PorticoError("bad_request", "name must be a string.");
  const cleaned = typeof raw === "string" ? defang(raw).replace(/\s+/g, " ").trim() : "";
  const segment = cleaned.split(/[\\/]/).filter(Boolean).pop()?.trim() ?? "";
  return (segment || "folder").slice(0, MAX_FOLDER_NAME);
}

/**
 * The computer behind the request's bearer token, or a 401. Sets the check readJson asks once a body is read: a body
 * held back until the computer's token stopped working (a recovery, `portico leave`) gets the 401 and does nothing.
 */
function currentComputer(core: Core, c: Context): Computer {
  const token = bearer(c.req.header("authorization"));
  const computer = token?.startsWith("pc_") ? core.computers.byToken(token) : null;
  if (!computer) throw new PorticoError("unauthorized", "Missing or invalid computer token.");
  // A computer that registered a signing key proves the key on every request: its token alone is no use.
  core.signingKeys.require(
    { computerId: computer.id },
    proofInput(c, core.settings.publicUrl(), token!),
  );
  c.set("signedIn", () => core.computers.byToken(token!)?.id === computer.id);
  return computer;
}

/**
 * /api/computer: what a computer does with its own token. GET / says which computer the token is, DELETE / leaves
 * Portico, PUT /folders/:folderId sets a
 * folder's switch, GET /questions/:id reads how a question asked from one of its folders ended. A computer gets its token by asking to join (/api/join). snake_case JSON, like the agent API.
 */
export function computerApi(core: Core): Hono {
  const route = new Hono();

  route.use("*", requireSetupDone(core));
  route.use("*", jsonBodyLimit());

  // Whether the token still works: `portico join` on a computer that joined already asks before saying so.
  route.get("/", (c) => {
    const computer = currentComputer(core, c);
    // `signing_key` also tells a plugin that this server takes signing keys at all: one from before answers without it.
    return c.json({
      computer: { id: computer.id, name: computer.name },
      signing_key: core.signingKeys.active({ computerId: computer.id }) ? "registered" : "none",
    });
  });

  // `portico leave`: the computer, its sessions and its folders go, and the sessions' streams close.
  route.delete("/", (c) => {
    const computer = currentComputer(core, c);
    core.agents.forget(core.computers.remove(computer.id));
    return c.body(null, 204);
  });

  // /portico:off and /portico:on: new sessions in the folder join, or stay off with `folder_off`.
  route.put("/folders/:folderId", async (c) => {
    const computer = currentComputer(core, c);
    const folderId = c.req.param("folderId");
    if (!FOLDER_ID.test(folderId))
      throw new PorticoError("bad_request", "The folder ID must be 64 lowercase hex characters.");
    const body = (await readJson(c)) as { joins?: unknown; name?: unknown } | null;
    if (typeof body?.joins !== "boolean")
      throw new PorticoError("bad_request", "joins must be true or false.");
    const name = folderName(body.name);
    core.computers.setFolder(computer.id, folderId, name, body.joins);
    return c.json({ folder: { folder_id: folderId, name, joins: body.joins } });
  });

  // `portico question <id>`: how a question asked by the session agent of one folder on this computer stands. The same
  // read as GET /api/agent/questions/:id, for a command that has the computer's token but no session's key. The folder
  // names an agent that is already there: nothing is registered, no run starts, and nothing is marked as seen. A folder
  // with no agent, another agent's question and an unknown ID are the same 404.
  route.get("/questions/:id", (c) => {
    c.header("Cache-Control", "no-store");
    const computer = currentComputer(core, c);
    const folderId = c.req.header("x-portico-folder") ?? "";
    if (!FOLDER_ID.test(folderId))
      throw new PorticoError(
        "bad_request",
        "X-Portico-Folder must be 64 lowercase hex characters.",
      );
    const client = c.req.header("x-portico-client") ?? "claude-code";
    if (!SESSION_CLIENTS.some((known) => known === client))
      throw new PorticoError(
        "bad_request",
        `X-Portico-Client must be one of: ${SESSION_CLIENTS.join(", ")}.`,
      );
    const agent = core.agents.sessionInFolder(computer.id, folderId, client as SessionClient);
    const deps = {
      agents: core.agents,
      questions: core.questions,
      people: core.people,
      publicUrl: () => core.settings.publicUrl(),
      now: core.now,
    };
    // No agent in the folder reads as an agent that asked nothing: the same refusal, from the same place.
    return c.json(questionOutcome(deps, agent ?? { id: "" }, c.req.param("id")));
  });

  route.onError(handleError);
  return route;
}
