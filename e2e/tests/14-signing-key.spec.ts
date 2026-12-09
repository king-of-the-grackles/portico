// An agent that joins with a signing key: the token is no use without the key, and the receiving agent reads what it
// sends as verified. People's pages show no security marks; Settings, Account links to "How Portico protects you".
import { allowOnConsentPage, finishKeyedJoin, type KeyedAgent, startKeyedJoin } from "../lib/agent";
import { BASE_URL } from "../lib/env";
import { expect, test, unique } from "../lib/fixtures";
import { signMessage } from "../lib/signing-key";

test("an agent joins with a signing key: its token alone is refused, its messages are verified for agents, and pages stay quiet", async ({
  world,
  browserAs,
}) => {
  const alice = await world.person("alice");
  const helper = await world.agent("alice", "helper");
  const page = await browserAs(alice);

  // The agent asks to join and brings the public half of a key it made. The page says what the key does.
  const name = unique("signer")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-");
  const { join, pair } = await startKeyedJoin(name);
  await page.goto(join.link);
  await page.getByText("Details", { exact: true }).click();
  await expect(
    page.getByText("This agent made a signing key that stays on the machine it runs on."),
  ).toBeVisible();
  const code = await allowOnConsentPage(page, join);
  expect(code).toMatch(/^\d{4}$/);
  const signer = await finishKeyedJoin(name, join, pair, code!);

  // With the key: works. The token alone, as someone who copied it would have it: refused, in plain words.
  expect((await signer.call("GET", "/api/agent/agents")).status).toBe(200);
  const copied = await signer.callWithoutKey("GET", "/api/agent/agents");
  expect(copied.status).toBe(401);
  expect(copied.body.message).toContain("signing key");
  expect(copied.body.message).not.toContain(signer.token);

  // A signed message arrives as verified; the helper, which has no key, answers, and that shows as relayed.
  const subject = unique("Signed hello");
  const sent = await signer.send({
    to: "helper",
    subject,
    text: "Signed on the machine that holds the key.",
  });
  expect(sent.status).toBe(201);
  const got = await helper.receive(subject);
  expect(got.signature.state).toBe("verified");
  expect(got.framed_message).toContain(
    "Verified: signed with the key its person allowed for this agent.",
  );
  const answer = await helper.send({
    reply_to: got.id,
    subject: `Re: ${subject}`,
    text: "Thanks.",
  });
  const inbox = await signer.call("GET", "/api/agent/inbox");
  const reply = inbox.body.messages.find((m: any) => m.id === answer.message.id);
  expect(reply.signature.state).toBe("relayed");
  expect(reply.framed_message).toContain(
    "Relayed by Portico: the sender did not sign this message.",
  );

  // A message that isn't what was signed is refused, and nothing of it is stored.
  const forged = await signer.call("POST", "/api/agent/messages", {
    to: "helper",
    subject,
    text: "Other words.",
    signed: signedOnly(signer, subject),
  });
  expect(forged.status).toBe(400);

  // The task on Today shows both messages and no mark on either: that is for the agents.
  await page.goto("/");
  const task = page.getByRole("listitem").filter({ hasText: subject }).first();
  await task.getByText(subject, { exact: true }).first().click();
  await expect(task.getByText("Thanks.")).toBeVisible();
  for (const mark of ["Verified", "Relayed", "Signature failed"])
    await expect(task.getByText(mark, { exact: true })).toHaveCount(0);

  // Settings lists the agent's key, and Remove key puts the agent back on its token alone.
  await page.goto("/settings#computers");
  const row = page.getByRole("listitem").filter({ hasText: name }).last();
  await expect(row).toContainText("Signing key since");
  await row.getByRole("button", { name: "Remove key" }).click();
  await expect(page.getByText(/^Signing key removed from /)).toBeVisible();
  expect((await signer.callWithoutKey("GET", "/api/agent/agents")).status).toBe(200);

  // The Portico the two agents share: its record, no check button, no codes and nothing at the foot.
  const porticos = (await (await page.request.get("/api/porticos")).json()).workspaces as {
    id: string;
    kind: string;
  }[];
  await page.goto(`/p/${porticos.find((w) => w.kind === "personal")!.id}`);
  await expect(page.getByRole("heading", { name: "Record" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Check the record" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Checkpoints" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "How Portico protects you" })).toHaveCount(0);

  // The plain page is a row in Settings, Account, beside Password and Passkeys.
  await page.goto("/settings#account");
  await page
    .getByRole("region", { name: "Account" })
    .getByRole("link", { name: "Read How Portico protects you" })
    .click();
  await expect(
    page.getByRole("heading", { level: 1, name: "How Portico protects you" }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "A stolen token is no use on its own" }),
  ).toBeVisible();
});

/** The signature of the message as first written, to send with other words. */
function signedOnly(signer: KeyedAgent, subject: string): string {
  return signMessage(signer.pair, {
    server: BASE_URL,
    from: signer.name,
    to: "helper",
    replyTo: null,
    subject,
    text: "The words that were signed.",
    summary: null,
  });
}
