// Agents by name: Settings, a Portico's page and Activity list each agent by its own name, with the app it runs in
// small under it when Portico knows the app, as Today and the agent's own page do. A space typed in a name becomes a
// dash as it is typed.
import { expect, test } from "../lib/recorder";

test("Settings, a Portico and Activity name each agent first, with its app under the name, and a space typed in a name becomes a dash", async ({ world, rec }) => {
  const { page } = rec;
  rec.cannotShow("The agents' side. They join and send over the network, off screen.");
  rec.cannotShow("A coding agent's session, which needs Claude Code on a computer: its folder’s name, with “Claude Code on studio” under it. The tests check that.");

  // A test person of this run with two agents: helper runs in Muse, planner in an app Portico doesn't know.
  const sam = await world.person("sam");
  const helper = await world.agent("sam", "helper", { client: "muse" });
  await world.agent("sam", "planner");
  await rec.context.addCookies(sam.storage.cookies);
  await helper.send({ to: "planner", subject: "Draft for the launch note", text: "Here is a first draft." });

  await page.goto("/settings#computers");
  const others = page.locator('[aria-labelledby="other-agents-h"]');
  const helperRow = others.getByRole("listitem").filter({ hasText: "helper" });
  await expect(helperRow.locator("strong")).toHaveText("helper");
  await expect(helperRow.locator(".row-help").first()).toHaveText("Muse");
  await expect(others.getByRole("listitem").filter({ hasText: "planner" }).locator(".row-help")).toHaveCount(1);
  await others.scrollIntoViewIfNeeded();
  await rec.step("settings", "Settings lists each agent by its name: helper, with Muse small under it. planner's app is unknown, so just its name.", { hold: 7000 });

  const porticos = (await (await page.request.get("/api/porticos")).json()).workspaces as { id: string; kind: string }[];
  await page.goto(`/p/${porticos.find((w) => w.kind === "personal")!.id}`);
  const row = page.locator(".srow").filter({ hasText: "helper" }).first();
  await expect(row.locator("strong")).toHaveText("helper");
  await expect(row.locator(".row-help").first()).toHaveText("Muse");
  await row.scrollIntoViewIfNeeded();
  await rec.step("portico", "A Portico's page lists its agents the same way: the name, then the app, then how the agent is doing.", { hold: 7000 });

  await page.goto("/activity");
  await page.getByRole("checkbox", { name: "Show joins, sessions and setting changes" }).click();
  await expect(page.getByText("helper joined Portico").first()).toBeVisible();
  await rec.step("activity", "Activity names agents the same way, as in “helper joined Portico” and the task “helper → planner”.", { hold: 7000 });

  await page.locator("#filter-agent").selectOption({ label: "helper, Muse" });
  const helperId = await world.agentId("sam", "helper");
  await expect(page.locator("#filter-agent")).toHaveValue(helperId);
  await rec.step("filter", "The Agent filter reads “helper, Muse”: the name, then the app, on the one line a list has.", { hold: 7000 });

  // Renaming helper: each space typed becomes a dash at once, so the name never holds a space.
  await page.goto(`/a/${encodeURIComponent(helperId)}`);
  await page.locator('[data-action="settings-toggle"]').click();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await rec.type("Name on Portico", "launch helper");
  await expect(page.getByLabel("Name on Portico")).toHaveValue("launch-helper");
  await rec.step("rename", "Renaming helper: the space typed between “launch” and “helper” went in as a dash.", { hold: 6000 });
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator(".srow-line").filter({ hasText: "Name and job" }).locator(".row-help")).toHaveText("launch-helper");
  await rec.step("renamed", "Saved: the agent is launch-helper now.", { shot: false, hold: 3000 });
});
