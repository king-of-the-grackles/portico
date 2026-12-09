#!/usr/bin/env bun
// The Portico e2e/preview.sh starts, to look at pages: the server as `portico serve` runs it, on a new data folder,
// seeded with the tests' worked example and a little of everything the main pages show. Real clock, local accounts
// only, listening on 127.0.0.1 alone, and nothing that reaches the network.
//
//   PORTICO_DATA_DIR=<new folder> PORT=<port> bun server/scripts/dev-seed.ts <out file>
//
// Once the server answers and the seed is in, the lines for the page (see previewLines) are written to <out file>,
// all at once. The server runs until it is sent SIGTERM or SIGINT.
import { randomBytes } from "node:crypto";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { findAgentTask } from "../src/agent-api/tasks";
import { loadConfig } from "../src/config";
import { hashPassword } from "../src/core/accounts";
import { newSecretsKey } from "../src/core/secrets";
import { isLocalUrl } from "../src/core/settings";
import type { PorticoConfig } from "../src/core/types";
import type { Portico } from "../src/portico";
import { startServer } from "../src/server";
import { signIn, workedExample } from "../test/worked-example";

/** Where the preview listens, whatever the environment says: its people and their cookies are for this computer alone. */
export const PREVIEW_HOST = "127.0.0.1";

/** The task the seed starts, named so a script can open it on Today. */
export const PREVIEW_TASK = "Launch checklist for Friday";

/**
 * Seeds an empty Portico and says where to look, one line each, a word and then the value:
 *
 *   url <base URL>
 *   cookie <handle> portico_session=<token>     one per person, the owner (chris) first
 *   page <name> <path>                          today, portico, held, question and join
 *   task <subject>                              the task to open on Today
 */
export async function previewLines(p: Portico): Promise<string[]> {
  p.settings.set("setup_done_at", p.now().toISOString());
  const w = await workedExample(p);
  const people = [w.chris, w.robert, w.bill, w.dana];
  // The worked example's password is in the repository: here each person gets one nobody knows, and the printed
  // cookies are the only way in.
  const unknown = await hashPassword(randomBytes(32).toString("base64url"));
  for (const person of people) p.people.setPasswordHash(person.id, unknown);

  // A task in Launch, still going: grok-bot asks, scout answers that more is coming.
  const asked = p.messages.send(w.grok.agent, {
    to: "bill/scout",
    subject: PREVIEW_TASK,
    text: "Can you check the launch checklist before Friday? The pricing page and the announcement are the two open items.",
  });
  p.messages.send(w.scout.agent, {
    to: "chris/grok-bot",
    subject: `Re: ${PREVIEW_TASK}`,
    text: "On it. The pricing page is done; the announcement draft comes by noon.",
    replyTo: asked.message.id,
    done: false,
  });
  // One finished, in "Chris and Robert".
  const deck = p.messages.send(w.dots.agent, {
    to: "chris/grok-bot",
    subject: "The investor deck",
    text: "Could you send the latest investor deck?",
  });
  p.messages.send(w.grok.agent, {
    to: "robert/dots",
    subject: "Re: The investor deck",
    text: "Here it is: the March version, with the new numbers.",
    replyTo: deck.message.id,
  });

  // A question for Chris about the task, waiting.
  const task = findAgentTask(p, w.grok.agent, asked.message.id).task;
  const question = p.questions.ask(w.grok.agent, {
    question: "Ship the announcement on Friday, or wait for the copy review?",
    detail: "Scout says the draft comes by noon. The copy review would take until Monday.",
    options: ["Ship on Friday", "Wait for the review"],
    taskId: task.id,
  });

  // From here on grok-bot asks Chris about messages from others: Dana's muse writes, and the message waits for him.
  p.agents.update(w.chris.id, w.grok.agent.id, { approvalRequired: true });
  const held = p.messages.send(w.dmuse.agent, {
    to: "chris/grok-bot",
    subject: "The press list",
    text: "May I have the press list for the launch?",
  });
  if (held.message.status !== "held")
    throw new Error(`The seed's held message came through as ${held.message.status}.`);

  // An agent asking to join, nobody's yet: its page waits for someone to press Allow.
  const { request: join } = p.consents.startJoin({ kind: "agent", name: "atlas" }, "local");

  return [
    `url ${p.settings.publicUrl()}`,
    ...people.map((person) => `cookie ${person.handle} ${signIn(p, person)}`),
    "page today /",
    `page portico /p/${w.launch.id}`,
    `page held /held/${held.message.id}`,
    `page question /q/${question.id}`,
    `page join /c/${join.id}`,
    `task ${PREVIEW_TASK}`,
  ];
}

/**
 * The config the preview starts with: the environment's, but on PREVIEW_HOST whatever PORTICO_LISTEN_HOST says, and with
 * a secrets key made here when none is set, so none is passed on a command line (the data goes with the folder). Refused
 * for a data folder with a database in it, for Descope sign-in and for a public URL off this computer.
 */
export function previewConfig(env: Record<string, string | undefined>): PorticoConfig {
  const config = loadConfig({
    ...env,
    PORTICO_SECRETS_KEY: env.PORTICO_SECRETS_KEY?.trim() || newSecretsKey(),
    PORTICO_LISTEN_HOST: PREVIEW_HOST,
  });
  if (existsSync(config.dbPath))
    throw new Error(`${config.dbPath} exists already. The seed only goes into a new data folder.`);
  if (config.descopeProjectId !== null)
    throw new Error("The seed makes people with local accounts. Unset PORTICO_DESCOPE_PROJECT_ID.");
  if (config.publicUrl !== null && !isLocalUrl(config.publicUrl))
    throw new Error(`The seed is for a Portico on this computer, not ${config.publicUrl}.`);
  return config;
}

if (import.meta.main) {
  const out = process.argv[2];
  if (!out) {
    console.error(
      "Usage: PORTICO_DATA_DIR=<new folder> PORT=<port> bun server/scripts/dev-seed.ts <out file>",
    );
    process.exit(1);
  }
  let config: PorticoConfig;
  try {
    config = previewConfig(process.env);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  const running = startServer(config);
  const stop = () => {
    running.stop();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const lines = await previewLines(running.portico);
  // Written whole and then moved into place, so whoever waits for the file never reads half of it.
  writeFileSync(`${out}.part`, `${lines.join("\n")}\n`, { mode: 0o600 });
  renameSync(`${out}.part`, out);
}
