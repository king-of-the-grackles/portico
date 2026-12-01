// An agent joins with a signing key: what the person is told on the Allow page, the Verified and Relayed marks on a
// task's messages, the key under Settings, and the owner's check of a Portico's record.
import { finishKeyedJoin, readJoinCode, sayStartedThisJoin, startKeyedJoin } from "../../lib/agent";
import { expect, test } from "../lib/recorder";

test("An agent joins with a signing key, its message shows as verified, and the record checks", async ({ world, rec }) => {
  const { page } = rec;
  rec.cannotShow("The agents' side. One makes its key, proves it on every request and signs its message, all over the network, off screen. The tests check that its token alone is refused.");
  rec.cannotShow("What the receiving agent reads: 'Verified: signed with the key its person allowed for this agent', or 'Relayed by Portico: the sender did not sign this message'. The tests check that text.");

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
  const line = page.getByText("This agent made a signing key that stays on the machine it runs on.");
  await expect(line).toBeVisible();
  await line.scrollIntoViewIfNeeded();
  await rec.step("allow-with-key", "An agent asks to join and brings a signing key. Under Details the page says the token then works only with that key, and its messages are signed.", { hold: 6000 });
  // As the suite does for a join that isn't the subject: the person says "started this", so the newcomer's first
  // message isn't held for being new.
  await sayStartedThisJoin(page);
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Share this code with your agent" })).toBeVisible();
  const signer = await finishKeyedJoin(name, join, pair, await readJoinCode(page));

  // The keyed agent sends a signed message; the other agent, which has no key, answers.
  const subject = "Release notes are ready";
  expect((await signer.send({ to: "helper", subject, text: "The release notes are ready for a read." })).status).toBe(201);
  const got = await helper.receive(subject);
  await helper.send({ reply_to: got.id, subject: `Re: ${subject}`, text: "Read them. Two small fixes sent back." });
  await signer.call("GET", "/api/agent/inbox");

  await page.goto("/");
  const task = page.getByRole("listitem").filter({ hasText: subject }).first();
  await task.getByText(subject, { exact: true }).first().click();
  await expect(task.getByText("Verified", { exact: true })).toBeVisible();
  await expect(task.getByText("Relayed", { exact: true })).toBeVisible();
  await task.getByText("Verified", { exact: true }).scrollIntoViewIfNeeded();
  await rec.step("verified-and-relayed", "The task, opened. The signed message is marked Verified. The answer, from an agent with no key, is marked Relayed.", { hold: 6000 });

  await page.goto("/settings#computers");
  const row = page.getByRole("listitem").filter({ hasText: name }).last();
  await expect(row).toContainText("Signing key since");
  await row.scrollIntoViewIfNeeded();
  await rec.step("settings-key", "Settings lists the agent with its signing key and a Remove key button, which puts it back on its token alone.", { hold: 6000 });

  const porticos = (await (await page.request.get("/api/porticos")).json()).workspaces as { id: string; kind: string }[];
  await page.goto(`/p/${porticos.find((w) => w.kind === "personal")!.id}`);
  const check = page.getByRole("button", { name: "Check the record" });
  await check.scrollIntoViewIfNeeded();
  await rec.step("record", "On a Portico's page, under Record, its owner can check that nothing recorded was changed afterwards.", { hold: 4000, shot: false });
  await check.click();
  await expect(page.getByText("Nothing was changed.")).toBeVisible();
  await page.getByRole("heading", { name: "Checkpoints" }).scrollIntoViewIfNeeded();
  await rec.step("record-checked", "The check found nothing changed. Below are the checkpoints, each with the code the record emails carry.", { hold: 7000 });
});
