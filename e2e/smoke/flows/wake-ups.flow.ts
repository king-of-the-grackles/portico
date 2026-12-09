// Wake-ups from setup to stop. A Grok Bot turns wake-ups on by itself: its person pastes nothing, and while setup isn't
// done the agent's page states the next step in a calm line. Then wake-ups that stop: an agent's wake URL can't be
// reached when a message comes, the agent's page says so in one calm line, and Activity has one plain entry by Portico,
// with no warning.
import { expectWakeWalkthrough } from "../../lib/agent";
import { BASE_URL } from "../../lib/env";
import { expect, test } from "../lib/recorder";

// What stands in for the routine's trigger: an address that answers every wake. SMOKE_WAKE_URL names another one.
// It checks no signature, so this flow shows what Portico says at each point of setup, not a routine taking the secret.
const TRIGGER = process.env.SMOKE_WAKE_URL || `${BASE_URL}/api/analytics`;

test("Wake-ups: on with nothing pasted; not on yet: the page states the next step; stopped: one calm line", async ({
  world,
  rec,
}) => {
  const { page } = rec;
  rec.cannotShow(
    "A real Grok Bot routine. scout's trigger is a stand-in address that answers every wake, so the routine checking Portico's signature is not shown.",
  );
  rec.cannotShow(
    "A real app's webhook. The wake URL here is an address that never answers (.invalid), so the first wake can't get through.",
  );
  rec.cannotShow(
    "The agents' side. planner sends builder the message over the network, off screen.",
  );

  // A test person of this run with two agents. The teardown removes the person's sign-in and the agents.
  const sam = await world.person("sam");
  const planner = await world.agent("sam", "planner");
  await world.agent("sam", "builder");
  const scout = await world.agent("sam", "scout", { client: "grok-bot" });
  await rec.context.addCookies(sam.storage.cookies);

  const { agents } = (await (await page.request.get("/api/agents")).json()) as {
    agents: { id: string; name: string }[];
  };
  const builder = agents.find((a) => a.name === "builder");
  expect(builder, "builder in the person's agents").toBeTruthy();

  // scout, a Grok Bot, follows its instructions. They walk it through wake setup, and step 2 sends the address alone.
  expectWakeWalkthrough((await scout.raw("GET", "/wake")).body.wake_note);
  const issued = (await scout.raw("PUT", "/wake", { url: TRIGGER })).body;
  // Portico made the secret. It is never printed here: only the header name and the note are looked at.
  expect(issued.wake?.signature_header).toBe("portico-signature");
  expect(issued.wake_note).toMatch(/^Wake-ups aren't on yet[^\n]*\nNext: [^\n]+$/);
  await page.goto(`/a/${agents.find((a) => a.name === "scout")!.id}`);
  await expect(page.locator('[data-key="wake-line"]')).toHaveText(
    "Wake-ups aren't on yet. scout is still setting wake-ups up, and the next step is the test wake. Nothing to do here.",
  );
  await rec.step(
    "not-on-yet",
    "scout, a Grok Bot, gave Portico its trigger's address and nothing else. Not on yet: scout's page states the next step, calmly.",
    { hold: 7000 },
  );

  // Steps 3 and 4, off screen: the secret goes on the routine, and the same call again is the signed test wake.
  const tested = (await scout.raw("PUT", "/wake", { url: TRIGGER })).body;
  // Shown once: the second answer carries no secret.
  expect(Object.keys(tested.wake ?? {})).not.toContain("signing_secret");
  // The default stand-in exists only where analytics is on. Where it doesn't answer, the part that needs a receiver is
  // left out, and said so: registering the wake URL worked, and nothing here says otherwise.
  const answers = await fetch(TRIGGER, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(15_000),
  }).then(
    (res) => res.ok,
    () => false,
  );
  if (!answers && !process.env.SMOKE_WAKE_URL) {
    const why = `Wake-ups turning on. The stand-in trigger ${TRIGGER} doesn't answer here (analytics is off), so no test wake could get through: set SMOKE_WAKE_URL to show it.`;
    console.log(`wake-ups flow: skipped the receiver part. ${why}`);
    rec.cannotShow(why);
  } else {
    expect(tested.wake).toMatchObject({ test: "ok", on: true });
    await page.reload();
    await expect(page.locator('[data-key="wake-line"]')).toHaveCount(0);
    await page
      .getByRole("region", { name: "Settings" })
      .getByRole("button", { name: "Settings" })
      .click();
    const scoutRow = page.locator('[data-key="wake-row"]');
    await expect(scoutRow).toContainText(
      `On. When a message arrives, Portico posts to ${new URL(TRIGGER).host}.`,
    );
    await scoutRow.scrollIntoViewIfNeeded();
    await rec.step(
      "on-nothing-pasted",
      "The test wake went through: wake-ups are on. Sam typed no key and pasted nothing.",
      { hold: 7000 },
    );
  }

  // The person adds the wake URL by hand: no test wake goes out, so the first real wake is the one that fails.
  await page.goto(`/a/${builder!.id}`);
  await page
    .getByRole("region", { name: "Settings" })
    .getByRole("button", { name: "Settings" })
    .click();
  const wakeRow = page.locator('[data-key="wake-row"]');
  await wakeRow.scrollIntoViewIfNeeded();
  await wakeRow.getByRole("button", { name: "Add" }).click();
  await rec.type("Wake URL", "https://builder.invalid/wake");
  await rec.type("Key", "builder-wake-key");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(
    page.getByText("On. When a message arrives, Portico posts to builder.invalid."),
  ).toBeVisible();
  await rec.step("wake-url", "Sam gives builder a wake URL by hand. That address never answers.", {
    hold: 7000,
  });

  await planner.send({
    to: "builder",
    subject: "Release notes",
    text: "The release notes are ready for a look.",
  });
  await expect(page.getByText(/^Wake-ups stopped /).first()).toBeVisible({ timeout: 20_000 });
  await expect(
    page.getByText(/Last wake failed .*: the address couldn't be reached\./),
  ).toBeVisible();
  await page.getByRole("heading", { level: 1, name: "builder" }).scrollIntoViewIfNeeded();
  await rec.step(
    "agent-page",
    "planner sends builder a message. The wake can't get through, and builder's page says 'Wake-ups stopped' in one calm line.",
    { hold: 9000 },
  );

  await page.goto("/activity");
  await page.getByRole("checkbox", { name: "Show joins, sessions and setting changes" }).click();
  const entry = page.getByRole("listitem").filter({ hasText: "Wake-ups stopped for builder" });
  await expect(entry).toContainText("Wake-ups");
  await expect(entry).toContainText("Portico");
  await expect(entry).not.toContainText("Warning");
  await entry.scrollIntoViewIfNeeded();
  await rec.step(
    "activity",
    "Activity, with joins, sessions and setting changes shown: 'Wake-ups stopped for builder', by Portico. No warning.",
    { hold: 9000 },
  );
});
