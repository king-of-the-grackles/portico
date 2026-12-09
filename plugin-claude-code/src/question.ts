// Runs before the plugin's dependencies are installed (the question command), so it imports only node:* and the files
// beside it.
import { folderId, readComputerFile, realFolder } from "./computer";
import { callPortico, CommandError, KEY_REFUSED, refusal, refusedForKey } from "./computer-api";
import { notJoined, TOKEN_GONE } from "./folders";
import { proofHeaders } from "./keystore";

/** A question's ID as Portico makes one: nothing that could change the address it is asked at. */
export const QUESTION_ID = /^[A-Za-z0-9._:-]{6,80}$/;

/** The agents a folder can have: Claude Code's session there, or Codex's. */
export const QUESTION_CLIENTS = ["claude-code", "codex"];

export interface QuestionRead {
  configPath: string;
  id: string;
  /** The folder whose agent asked. */
  folder: string;
  client: string;
  fetch?: typeof fetch;
  /** The clock a request's proof is dated by, for tests. */
  now?: () => number;
}

/**
 * How a question asked by the agent of one folder on this computer stands, read from the Portico named in
 * computer.json with this computer's token (and its signing key, when it has one). Only a read: no session is
 * registered. Returns Portico's answer as it came, or null when Portico has no such question for that folder's agent
 * (the ID is wrong, or another agent asked). CommandError for everything else, never with the token in it.
 */
export async function readQuestion(
  opts: QuestionRead,
): Promise<{ url: string; folder: string; body: Record<string, unknown> | null }> {
  const file = readComputerFile(opts.configPath);
  if (!file) throw new CommandError(notJoined(opts.configPath));
  const folder = realFolder(opts.folder);
  const path = `/api/computer/questions/${encodeURIComponent(opts.id)}`;
  const answer = await callPortico(file.url, "GET", path, {
    token: file.token,
    fetch: opts.fetch,
    headers: {
      "x-portico-folder": folderId(file.token, folder),
      "x-portico-client": opts.client,
      ...proofHeaders(opts.configPath, file, "GET", path, { now: opts.now }),
    },
  });
  if (refusedForKey(answer))
    throw new CommandError(
      `${KEY_REFUSED} Nothing was read. Unlock the keychain and try again, or run the join again to register a new key.`,
    );
  if (answer.status === 401) throw new CommandError(TOKEN_GONE);
  if (answer.status === 404 && answer.body?.error === "not_found")
    return { url: file.url, folder, body: null };
  // A Portico from before this read answers 404 with no such error, and so reads as a refusal, never as "no question".
  if (!answer.ok || typeof answer.body?.question !== "object" || answer.body.question === null)
    throw new CommandError(`${refusal(file.url, answer)} Nothing was read.`);
  return { url: file.url, folder, body: answer.body };
}
