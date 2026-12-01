import { Hono } from "hono";
import type { Context } from "hono";
import { bearer, proofInput } from "../agent-api/auth";
import { jsonBodyLimit } from "../agent-api/limits";
import { handleError, readJson } from "../agent-api/rest";
import { requireSetupDone } from "../api";
import type { Core } from "../core/core";
import { PorticoError } from "../core/errors";
import { defang } from "../core/framing";
import type { Computer } from "../core/types";

const FOLDER_ID = /^[a-f0-9]{64}$/;
const MAX_FOLDER_NAME = 100;

/** A folder's name as sent: cleaned like a session's repo, and only its last path segment. */
function folderName(raw: unknown): string {
  if (raw !== undefined && typeof raw !== "string") throw new PorticoError("bad_request", "name must be a string.");
  const cleaned = typeof raw === "string" ? defang(raw).replace(/\s+/g, " ").trim() : "";
  const segment = cleaned.split(/[\\/]/).filter(Boolean).pop()?.trim() ?? "";
  return (segment || "folder").slice(0, MAX_FOLDER_NAME);
}

/** The computer behind the request's bearer token, or a 401. */
function currentComputer(core: Core, c: Context): Computer {
  const token = bearer(c.req.header("authorization"));
  const computer = token?.startsWith("pc_") ? core.computers.byToken(token) : null;
  if (!computer) throw new PorticoError("unauthorized", "Missing or invalid computer token.");
  // A computer that registered a signing key proves the key on every request: its token alone is no use.
  core.signingKeys.require({ computerId: computer.id }, proofInput(c, core.settings.publicUrl(), token!));
  return computer;
}

/**
 * /api/computer: what a computer does with its own token. GET / says which computer the token is, DELETE / leaves
 * Portico, PUT /folders/:folderId sets a
 * folder's switch. A computer gets its token by asking to join (/api/join). snake_case JSON, like the agent API.
 */
export function computerApi(core: Core): Hono {
  const route = new Hono();

  route.use("*", requireSetupDone(core));
  route.use("*", jsonBodyLimit());

  // Whether the token still works: `portico join` on a computer that joined already asks before saying so.
  route.get("/", (c) => {
    const computer = currentComputer(core, c);
    // `signing_key` also tells a plugin that this server takes signing keys at all: one from before answers without it.
    return c.json({ computer: { id: computer.id, name: computer.name }, signing_key: core.signingKeys.active({ computerId: computer.id }) ? "registered" : "none" });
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
    if (!FOLDER_ID.test(folderId)) throw new PorticoError("bad_request", "The folder ID must be 64 lowercase hex characters.");
    const body = (await readJson(c)) as { joins?: unknown; name?: unknown } | null;
    if (typeof body?.joins !== "boolean") throw new PorticoError("bad_request", "joins must be true or false.");
    const name = folderName(body.name);
    core.computers.setFolder(computer.id, folderId, name, body.joins);
    return c.json({ folder: { folder_id: folderId, name, joins: body.joins } });
  });

  route.onError(handleError);
  return route;
}
