// An app agent signs itself up: the steps on /join lead with a claim link, the agent asks to join with no code to hand
// back, its person opens the link and presses Allow, the agent collects its own token, and the page says it joined.
import { collectJoinToken, startClaimJoin } from "../../lib/agent";
import { expect, test } from "../lib/recorder";

test("An agent asks to join, its person presses Allow, and it connects with nothing to copy back", async ({
  world,
  rec,
}) => {
  const { page } = rec;
  const agent = "scout";
  rec.cannotShow(
    "The agent's side. It asks to join as a Grok Bot, then checks every few seconds and collects its token over the network, off screen. The answer names the person who pressed Allow.",
  );

  // A test person of this run, signed in the way the browser suite does: the teardown removes them and their agents.
  const sam = await world.person("sam");
  await rec.context.addCookies(sam.storage.cookies);

  // What an app agent reads first: its steps on /join start with a claim link, and a code stays as the other way.
  await page.goto("/join");
  await page.getByText("For AI agents: the steps", { exact: true }).click();
  const apps = page.getByRole("heading", {
    level: 2,
    name: "Muse, Grok Bot, Claude Duet and other app agents",
  });
  await expect(apps).toBeVisible();
  await apps.evaluate((el) => el.scrollIntoView({ block: "start" }));
  await expect(page.getByText("Ask to join with a claim link", { exact: false })).toBeVisible();
  // At phone size the call is wider than the screen: show its end, where "claim": true is.
  const call = page.locator("pre", { hasText: '"claim": true' });
  await call.evaluate((el) => {
    el.scrollLeft = el.scrollWidth;
  });
  await rec.step(
    "join-steps",
    "On /join, an app agent's steps now start with a claim link: the person presses Allow and has nothing to copy back.",
    { hold: 5000 },
  );
  const withCode = page.getByText("Or, with a code.", { exact: true });
  await withCode.scrollIntoViewIfNeeded();
  await expect(withCode).toBeVisible();
  await rec.step(
    "or-with-a-code",
    "Further down, joining with a 4-digit code stays as the other way.",
    { hold: 4000, shot: false },
  );

  // The agent asks to join without a code, and shows its person this link.
  const join = await startClaimJoin(agent, "grok-bot");
  expect(join.show).toContain("Nothing to copy back.");
  await page.goto(join.link);
  await expect(
    page.getByRole("heading", { level: 1, name: `Allow ${agent} to join?` }),
  ).toBeVisible();
  await expect(page.getByText("Only allow an agent you just asked to join.")).toBeVisible();
  await rec.step(
    "allow-claim",
    `An agent asks to join as ${agent}. The person opens its link, and the page says to allow only an agent you just asked.`,
    { hold: 5000 },
  );

  await page.getByText("Details", { exact: true }).click();
  const line = page.getByText(`After Allow, ${agent} connects on its own.`, { exact: false });
  await expect(line).toBeVisible();
  await line.scrollIntoViewIfNeeded();
  await rec.step(
    "details",
    `Under Details: no 4-digit code. After Allow, ${agent} connects on its own, and its first messages wait for the person.`,
    { hold: 5000 },
  );
  await page.getByRole("button", { name: "Allow", exact: true }).click();

  await expect(page.getByRole("heading", { level: 1, name: `Connecting ${agent}…` })).toBeVisible();
  await expect(page.getByText(`Allowed. ${agent} connects in a few seconds.`)).toBeVisible();
  await rec.step(
    "connecting",
    `After Allow there is nothing to copy: the page waits a few seconds for ${agent} to connect.`,
    { hold: 4000, shot: false },
  );

  // The agent comes for its token, once, with the poll secret only it holds.
  const got = await collectJoinToken(join);
  expect(got.status).toBe(200);
  expect(got.body.owner).toBe(sam.handle);
  expect(got.body.token).toMatch(/^pa_/);

  // The page sees the join finish and shows itself again: no reload by hand.
  await expect(page.getByRole("heading", { level: 1, name: `${agent} joined` })).toBeVisible({
    timeout: 15_000,
  });
  await expect(
    page.getByText(`asked before the first messages from ${agent} go out.`),
  ).toBeVisible();
  await rec.step(
    "joined",
    `The page moves on by itself: ${agent} joined, and the person is asked before its first messages go out.`,
    { hold: 5000 },
  );

  await page.getByRole("link", { name: "Go to Portico" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Today" })).toBeVisible();
  await page.getByRole("button", { name: "Open navigation" }).click();
  await rec.pause();
  await page.getByRole("button", { name: "Show the agents in Personal Portico" }).click();
  await expect(page.getByText(agent).first()).toBeVisible();
  await rec.step("agent-listed", `The menu lists ${agent} under the person's own Portico.`, {
    hold: 5000,
  });
});
