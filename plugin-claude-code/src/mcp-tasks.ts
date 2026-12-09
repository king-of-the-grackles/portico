// MCP's Tasks extension (io.modelcontextprotocol/tasks, SEP-2663) in a session, passed on to Portico. A send_message
// that starts a conversation and expects a reply can answer with a task handle, and Claude Code polls tasks/get until
// the other agent's final answer arrives. A message held for a person keeps the usual answer, which says who decides.
// Portico's /mcp holds the tasks: this server sends the message as before, then asks Portico for the task, and passes
// tasks/get, tasks/update and tasks/cancel on to Portico unchanged. One implementation, on the server, so the plugin
// and every other client see the same task; and a Portico server without the extension answers as before, so the send
// keeps its usual answer there. Only a request that declares the extension in its own _meta gets a handle or may call
// tasks/*: every other request is answered exactly as before. A message pushed into the session still arrives as
// before, whether or not a handle waits for it.
import type { JSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";
import type { DeliveryTier, MessageView, PorticoClient } from "./portico-client";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
export const CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const TASK_METHODS = ["tasks/get", "tasks/update", "tasks/cancel"];
/** Portico's own flag in a tasks/get's _meta: look at the task without picking its answer up. */
export const PEEK_META = "chat.portico/peek";

/** Whether the request declares the extension in its own _meta, as Portico's /mcp checks it. */
export function declaresTasks(params: unknown): boolean {
  const meta = record(record(params)?._meta);
  const extensions = record(record(meta?.[CLIENT_CAPABILITIES])?.extensions);
  return (
    extensions !== null &&
    Object.hasOwn(extensions, TASKS_EXTENSION) &&
    record(extensions[TASKS_EXTENSION]) !== null
  );
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** A JSON-RPC error the SDK sends as is: its message isn't prefixed, as McpError's would be. */
function rpcError(code: number, message: string, data?: unknown): Error {
  return Object.assign(new Error(message), { code, ...(data === undefined ? {} : { data }) });
}

/**
 * After a send: the handle for the conversation the message started, or null when the send keeps its usual answer (a
 * held message, a reply, a message that needs no reply, a task that ended already, or a Portico server without the
 * extension). A held message keeps the usual answer, as on Portico's /mcp: Portico's note there says who decides, with
 * the page when this session's own person does, and Claude Code shows a handle's status message to the person only,
 * never to Claude. Portico's note about any other send, such as a subject trimmed to fit, goes in the handle's status
 * message. The look at the task is a peek: when the other agent answered already, the answer stays for the inbox,
 * since no handle carries it.
 */
export async function taskHandle(
  client: Pick<PorticoClient, "mcpTask">,
  sent: { message: MessageView; delivery: DeliveryTier; note: string | null },
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  if (
    sent.delivery === "held" ||
    sent.message.reply_to !== null ||
    sent.message.no_reply_needed === true
  )
    return null;
  const answer = await client.mcpTask(
    "tasks/get",
    { taskId: sent.message.id, _meta: { [PEEK_META]: true } },
    signal,
  );
  if (!("result" in answer)) return null;
  const { resultType: _type, _meta: _info, ...task } = answer.result;
  if (task.status !== "working" || task.taskId !== sent.message.id) return null;
  const statusMessage = [task.statusMessage, sent.note]
    .filter((text): text is string => typeof text === "string" && text !== "")
    .join(" ");
  return { resultType: "task", ...task, statusMessage };
}

/**
 * The server's answer to any method it has no handler for: tasks/* go to Portico, and anything else is the SDK's own
 * "Method not found". `quiet` is the note a tool call gets while the session offers no tools: then there are no tasks.
 */
export function taskRequests(client: Pick<PorticoClient, "mcpTask">, quiet: () => string | null) {
  return async (
    request: JSONRPCRequest,
    extra: { signal: AbortSignal },
  ): Promise<Record<string, unknown>> => {
    if (!TASK_METHODS.includes(request.method)) throw rpcError(-32601, "Method not found");
    if (!declaresTasks(request.params)) {
      throw rpcError(-32021, "Missing required client capability", {
        requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } },
      });
    }
    if (quiet() !== null) throw rpcError(-32602, "Failed to retrieve task: Task not found");
    const params = record(request.params) ?? {};
    const answer = await client.mcpTask(
      request.method,
      {
        taskId: params.taskId,
        ...(params.inputResponses === undefined ? {} : { inputResponses: params.inputResponses }),
      },
      extra.signal,
    );
    if ("error" in answer)
      throw rpcError(answer.error.code, answer.error.message, answer.error.data);
    // Who answered on /mcp is Portico, not this server.
    const { _meta: _info, ...result } = answer.result;
    return result;
  };
}
