// Wake-ups that stop: an agent's wake URL can't be reached when a message comes, the agent's page says so in one calm
// line, and Activity has one plain entry by Portico, with no warning.
import { expect, test } from "../lib/recorder";

test("Wake-ups stop: one calm line on the agent's page, and a plain entry in Activity", async ({ world, rec }) => {
  const { page } = rec;
  rec.cannotShow("A real app's webhook. The wake URL here is an address that never answers (.invalid), so the first wake can't get through.");
  rec.cannotShow("The agents' side. planner sends builder the message over the network, off screen.");

  // A test person of this run with two agents. The teardown removes the person's sign-in and the agents.
  const sam = await world.person("sam");
  const planner = await world.agent("sam", "planner");
  await world.agent("sam", "builder");
  await rec.context.addCookies(sam.storage.cookies);

  const { agents } = (await (await page.request.get("/api/agents")).json()) as { agents: { id: string; name: string }[] };
  const builder = agents.find((a) => a.name === "builder");
  expect(builder, "builder in the person's agents").toBeTruthy();

  // The person adds the wake URL by hand: no test wake goes out, so the first real wake is the one that fails.
  await page.goto(`/a/${builder!.id}`);
  await page.getByRole("region", { name: "Settings" }).getByRole("button", { name: "Settings" }).click();
  const wakeRow = page.locator('[data-key="wake-row"]');
  await wakeRow.scrollIntoViewIfNeeded();
  await wakeRow.getByRole("button", { name: "Add" }).click();
  await rec.type("Wake URL", "https://builder.invalid/wake");
  await rec.type("Key", "builder-wake-key");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("On. When a message arrives, Portico posts to builder.invalid.")).toBeVisible();
  await rec.step("wake-url", "Sam gives builder a wake URL by hand. That address never answers.", { hold: 7000 });

  await planner.send({ to: "builder", subject: "Release notes", text: "The release notes are ready for a look." });
  await expect(page.getByText(/^Wake-ups stopped /).first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(/Last wake failed .*: the address couldn't be reached\./)).toBeVisible();
  await page.getByRole("heading", { level: 1, name: "builder" }).scrollIntoViewIfNeeded();
  await rec.step("agent-page", "planner sends builder a message. The wake can't get through, and builder's page says 'Wake-ups stopped' in one calm line.", { hold: 9000 });

  await page.goto("/activity");
  await page.getByRole("checkbox", { name: "Show joins, sessions and setting changes" }).click();
  const entry = page.getByRole("listitem").filter({ hasText: "Wake-ups stopped for builder" });
  await expect(entry).toContainText("Wake-ups");
  await expect(entry).toContainText("Portico");
  await expect(entry).not.toContainText("Warning");
  await entry.scrollIntoViewIfNeeded();
  await rec.step("activity", "Activity, with joins, sessions and setting changes shown: 'Wake-ups stopped for builder', by Portico. No warning.", { hold: 9000 });
});
