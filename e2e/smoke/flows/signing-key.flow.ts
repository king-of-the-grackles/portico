// An agent joins with a signing key: what the person is told on the Allow page, a task's messages with no marks on
// them, the key under Settings, a Portico's page, "How Portico protects you" as a row in Settings, Account, and a
// request for a new key sent with the token alone.
import { finishKeyedJoin, readJoinCode, sayStartedThisJoin, startKeyedJoin } from "../../lib/agent";
import { newKeyPair } from "../../lib/signing-key";
import { expect, test } from "../lib/recorder";

test("An agent joins with a signing key, people's pages stay quiet, and a plain page says how Portico protects them", async ({
  world,
  rec,
}) => {
  const { page } = rec;
  rec.cannotShow(
    "The agents' side. One makes its key, proves it on every request and signs its message, all over the network, off screen. The tests check that its token alone is refused.",
  );
  rec.cannotShow(
    "What the receiving agent reads: 'Verified: signed with the key its person allowed for this agent', or 'Relayed by Portico: the sender did not sign this message'. The tests check that text.",
  );

  // A test person of this run with one agent that has no key. The teardown removes the person's sign-in and the agents.
  const sam = await world.person("sam");
  const helper = await world.agent("sam", "helper");
  await rec.context.addCookies(sam.storage.cookies);

  // An agent asks to join and brings the public half of a key it made.
  const name = `signer-${world.runId}`;
  const { join, pair } = await startKeyedJoin(name);
  await page.goto(join.link);
  await expect(page.getByRole("heading", { level: 1, name: /^Allow .+ to join\?$/ })).toBeVisible();
  await page.getByText("Details", { exact: true }).click();
  const line = page.getByText(
    "This agent made a signing key that stays on the machine it runs on.",
  );
  await expect(line).toBeVisible();
  await line.scrollIntoViewIfNeeded();
  await rec.step(
    "allow-with-key",
    "An agent asks to join with a signing key. Under Details: its token then works only with that key, and its messages are signed.",
    { hold: 6000 },
  );
  // As the suite does for a join that isn't the subject: the person says "started this", so the newcomer's first
  // message isn't held for being new.
  await sayStartedThisJoin(page);
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: /^Give this code to / })).toBeVisible();
  const signer = await finishKeyedJoin(name, join, pair, await readJoinCode(page));

  // The keyed agent sends a signed message; the other agent, which has no key, answers.
  const subject = "Release notes are ready";
  expect(
    (await signer.send({ to: "helper", subject, text: "The release notes are ready for a read." }))
      .status,
  ).toBe(201);
  const got = await helper.receive(subject);
  await helper.send({
    reply_to: got.id,
    subject: `Re: ${subject}`,
    text: "Read them. Two small fixes sent back.",
  });
  await signer.call("GET", "/api/agent/inbox");

  await page.goto("/");
  const task = page.getByRole("listitem").filter({ hasText: subject }).first();
  await task.getByText(subject, { exact: true }).first().click();
  await expect(task.getByText("Read them. Two small fixes sent back.")).toBeVisible();
  for (const mark of ["Verified", "Relayed"])
    await expect(task.getByText(mark, { exact: true })).toHaveCount(0);
  await task.getByText("Read them. Two small fixes sent back.").scrollIntoViewIfNeeded();
  await rec.step(
    "quiet-task",
    "The task, opened. Both messages show with no marks: what was signed is for the agents, and they are told.",
    { hold: 6000 },
  );

  await page.goto("/settings#computers");
  const row = page.getByRole("listitem").filter({ hasText: name }).last();
  await expect(row).toContainText("Signing key since");
  await row.scrollIntoViewIfNeeded();
  await rec.step(
    "settings-key",
    "Settings lists the agent with its signing key and a Remove key button, which puts it back on its token alone.",
    { hold: 6000, shot: false },
  );

  const porticos = (await (await page.request.get("/api/porticos")).json()).workspaces as {
    id: string;
    kind: string;
  }[];
  await page.goto(`/p/${porticos.find((w) => w.kind === "personal")!.id}`);
  await expect(page.getByRole("button", { name: "Check the record" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "How Portico protects you" })).toHaveCount(0);
  await page
    .getByRole("heading", { name: "Record" })
    .evaluate((el) => el.scrollIntoView({ block: "start" }));
  await rec.step(
    "record",
    "A Portico's page: its record, with no check button and no codes, and nothing at the foot.",
    { hold: 5000, shot: false },
  );

  await page.goto("/settings#account");
  const protection = page.locator('[data-key="acct-protection"]');
  await expect(protection).toContainText(
    "Who can reach your agents, and how your work is kept safe.",
  );
  await page.getByRole("heading", { level: 2, name: "Account" }).scrollIntoViewIfNeeded();
  await rec.step(
    "protection-row",
    "Settings, Account: How Portico protects you is a row of its own, just above Sign out, with Read.",
    { hold: 5000 },
  );
  await protection.getByRole("link", { name: "Read How Portico protects you" }).click();
  await expect(
    page.getByRole("heading", { level: 1, name: "How Portico protects you" }),
  ).toBeVisible();
  await rec.step(
    "protects-you",
    "The plain page: who reaches your agents, agents named by Portico, a stolen token no use alone, encrypted storage, a sealed record.",
    { hold: 8000 },
  );

  // The agent asks for a new key with its token alone, as after losing its key, and as someone with a copy of the
  // token could. The page says in one line who should allow it; Allow is the main button.
  const again = await signer.callWithoutKey("POST", "/api/join", {
    kind: "agent",
    name,
    client: "other",
    public_key: newKeyPair().x,
    key_storage: "file",
  });
  expect(again.status).toBe(201);
  await page.goto(again.body.link);
  await expect(
    page.getByRole("heading", { level: 1, name: `Give ${name} a new signing key?` }),
  ).toBeVisible();
  await expect(page.getByText(`Only allow if you just asked ${name} for a new key.`)).toBeVisible();
  await rec.step(
    "new-key-ask",
    "The agent asks for a new key with its token alone. One line says who should allow it, and Allow is the main button.",
    { hold: 6000 },
  );
  await page.getByRole("button", { name: "Don't allow", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Not allowed" })).toBeVisible();
  await expect(
    page.getByText(`Then someone may have a copy of ${name}'s access.`, { exact: false }),
  ).toBeVisible();
  await rec.step(
    "new-key-refused",
    "Don't allow: nothing changed, and the page says how to stop a copy of the agent's access: sign it out.",
    { hold: 3000, shot: false },
  );
});
