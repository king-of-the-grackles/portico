#!/usr/bin/env bun
// The Portico e2e/preview.sh starts, to look at pages: the server as `portico serve` runs it, on a new data folder,
// seeded with the tests' worked example and a little of everything the main pages show. Real clock, local accounts
// only, and nothing that reaches the network.
//
//   PORTICO_DATA_DIR=<new folder> PORTICO_SECRETS_KEY=<key> PORT=<port> bun server/scripts/dev-seed.ts <out file>
//
// Once the server answers and the seed is in, the lines for the page (see previewLines) are written to <out file>,
// all at once. The server runs until it is sent SIGTERM or SIGINT.
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { findAgentTask } from "../src/agent-api/tasks";
import { ConfigError, loadConfig } from "../src/config";
import { isLocalUrl } from "../src/core/settings";
import type { Portico } from "../src/portico";
import { startServer } from "../src/server";
import { signIn, workedExample } from "../test/worked-example";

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
  const deck = p.messages.send(w.dots.agent, { to: "chris/grok-bot", subject: "The investor deck", text: "Could you send the latest investor deck?" });
  p.messages.send(w.grok.agent, { to: "robert/dots", subject: "Re: The investor deck", text: "Here it is: the March version, with the new numbers.", replyTo: deck.message.id });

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
  const held = p.messages.send(w.dmuse.agent, { to: "chris/grok-bot", subject: "The press list", text: "May I have the press list for the launch?" });
  if (held.message.status !== "held") throw new Error(`The seed's held message came through as ${held.message.status}.`);

  // An agent asking to join, nobody's yet: its page waits for someone to press Allow.
  const { request: join } = p.consents.startJoin({ kind: "agent", name: "atlas" }, "local");

  return [
    `url ${p.settings.publicUrl()}`,
    ...[w.chris, w.robert, w.bill, w.dana].map((person) => `cookie ${person.handle} ${signIn(p, person)}`),
    "page today /",
    `page portico /p/${w.launch.id}`,
    `page held /held/${held.message.id}`,
    `page question /q/${question.id}`,
    `page join /c/${join.id}`,
    `task ${PREVIEW_TASK}`,
  ];
}

if (import.meta.main) {
  const out = process.argv[2];
  if (!out) {
    console.error("Usage: PORTICO_DATA_DIR=<new folder> PORTICO_SECRETS_KEY=<key> PORT=<port> bun server/scripts/dev-seed.ts <out file>");
    process.exit(1);
  }
  let config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    console.error(err.message);
    process.exit(1);
  }
  if (existsSync(config.dbPath)) {
    console.error(`${config.dbPath} exists already. The seed only goes into a new data folder.`);
    process.exit(1);
  }
  if (config.descopeProjectId !== null) {
    console.error("The seed makes people with local accounts. Unset PORTICO_DESCOPE_PROJECT_ID.");
    process.exit(1);
  }
  if (config.publicUrl !== null && !isLocalUrl(config.publicUrl)) {
    console.error(`The seed is for a Portico on this computer, not ${config.publicUrl}.`);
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
