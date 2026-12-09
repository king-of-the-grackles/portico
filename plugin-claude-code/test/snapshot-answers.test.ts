import { expect, test } from "bun:test";
import {
  addAppAgent,
  addComputer,
  addMember,
  addOwner,
  addSession,
  fakeConnection,
  makePortico,
  together,
} from "../../server/test/helpers";
import { PorticoClient } from "../src/portico-client";
import { runTool } from "../src/tools";

// What a session reads back from the tools whose answers have a fixed shape, pinned in
// __snapshots__/snapshot-answers.test.ts.snap: one representative answer each, from a real Portico with a fixed clock
// and counting IDs. Agents read these word for word: a changed snapshot is a change they see.

/** Every text of a tool's answer, in order, as the session reads them. */
const texts = (result: Awaited<ReturnType<typeof runTool>>) =>
  (result.content as { text: string }[]).map((c) => c.text).join("\n\n");

test("send_message (pushed, queued, held), list_agents, whoami, list_tasks and request_input", async () => {
  const p = makePortico();
  const chris = p.people.setHandle((await addOwner(p, "Chris")).id, "chris");
  const bob = p.people.setHandle((await addMember(p, "Bob")).id, "bob");
  const { computer, token } = addComputer(p, chris);
  const { agent: caller, key } = addSession(p, computer);
  // A second session on the computer with its live stream open, an app agent, and another person's agent that
  // requires approval.
  const { agent: live } = addSession(p, computer, { repo: "web" });
  p.agentStreams.connect(live.id, live.id, fakeConnection().conn);
  addAppAgent(p, chris, "muse");
  const scout = addAppAgent(p, bob, "scout", { approvalRequired: true });
  together(p, caller, scout.agent);
  // Requests go straight into the Portico, as the plugin sends them.
  const local = (async (input: RequestInfo | URL, init?: RequestInit) =>
    p.app.request(String(input).replace("http://portico.test", ""), init)) as typeof fetch;
  const client = new PorticoClient({
    url: "http://portico.test",
    token,
    sessionKey: key,
    fetch: local,
  });

  const pushed = await runTool(client, "send_message", {
    to: live.name,
    subject: "Build is green",
    text: "Merge when ready.",
  });
  expect(texts(pushed)).toMatchSnapshot("send_message pushed");
  const queued = await runTool(client, "send_message", {
    to: "muse",
    subject: "Draft the notes",
    text: "From today's call.",
  });
  expect(texts(queued)).toMatchSnapshot("send_message queued");
  const held = await runTool(client, "send_message", {
    to: "bob/scout",
    subject: "Review the API",
    text: "Two endpoints changed.",
  });
  expect(texts(held)).toMatchSnapshot("send_message held");
  expect(texts(await runTool(client, "list_agents", {}))).toMatchSnapshot("list_agents");
  // The server's version changes with each release: the snapshot pins the line, not the number.
  const whoami = texts(await runTool(client, "whoami", {}));
  expect((JSON.parse(whoami) as { server_version: unknown }).server_version).toBeString();
  expect(
    whoami.replace(/"server_version": "[^"]*"/, '"server_version": "<version>"'),
  ).toMatchSnapshot("whoami");
  expect(texts(await runTool(client, "list_tasks", { limit: 1 }))).toMatchSnapshot("list_tasks");
  const asked = await runTool(client, "request_input", {
    question: "Ship today?",
    options: ["Yes", "No"],
  });
  expect(texts(asked)).toMatchSnapshot("request_input");
  for (const result of [pushed, queued, held, asked]) expect(result.isError).toBeFalsy();
});
