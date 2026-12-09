// A waiting address from on to off. scribe, a Muse agent Portico can't wake, makes its waiting address; its page says,
// calmly, that it checks for messages through it. A message changes what the address answers. Its person switches
// the address off on the page, the address stops answering, and Activity says who did what. The address is never shown.
import { expect, test } from "../lib/recorder";

/** One poll of the address, as scribe's polling script makes it: no token. */
const poll = (address: string) => fetch(address, { signal: AbortSignal.timeout(15_000) });

test("Waiting address: on, a message changes what it says, the person switches it off", async ({
  world,
  rec,
}) => {
  const { page } = rec;
  rec.cannotShow(
    "The agents' side. scribe makes its waiting address and planner sends the message over the network, off screen.",
  );
  rec.cannotShow(
    "scribe's polling script. The flow reads the address itself, as the script would, and never prints it.",
  );

  // A test person of this run with two agents. The teardown removes the person's sign-in and the agents.
  const sam = await world.person("sam");
  const planner = await world.agent("sam", "planner");
  const scribe = await world.agent("sam", "scribe", { client: "muse" });
  await rec.context.addCookies(sam.storage.cookies);
  const { agents } = (await (await page.request.get("/api/agents")).json()) as {
    agents: { id: string; name: string }[];
  };
  const scribeId = agents.find((a) => a.name === "scribe")!.id;

  // scribe makes its address, as its steps say. The answer holds it once; it goes nowhere but this variable.
  const made = await scribe.raw("PUT", "/beacon", {});
  expect(made.status).toBe(200);
  const address = made.body.waiting_address.address as string;
  const before = (await (await poll(address)).json()) as { waiting: number; mark: string };
  expect(before.waiting).toBe(0);

  await page.goto(`/a/${scribeId}`);
  await expect(
    page.getByText(/^Checks for messages through a waiting address/).first(),
  ).toBeVisible();
  await expect(page.locator('[data-key="wake-line"]')).toHaveCount(0);
  await rec.step(
    "on",
    "scribe, a Muse agent Portico can't wake, made its waiting address. Its page says it checks for messages through it. Nothing to fix.",
    { hold: 7000 },
  );

  await planner.send({
    to: "scribe",
    subject: "Release notes",
    text: "The release notes are ready for a look.",
  });
  const after = (await (await poll(address)).json()) as { waiting: number; mark: string };
  expect(after.waiting).toBe(1);
  expect(after.mark).not.toBe(before.mark);
  await page
    .getByRole("region", { name: "Settings" })
    .getByRole("button", { name: "Settings" })
    .click();
  const row = page.locator('[data-key="beacon-row"]');
  await expect(row).toContainText("Waiting address");
  await expect(row).toContainText("On since");
  await expect(row).not.toContainText("/b/");
  await row.scrollIntoViewIfNeeded();
  await rec.step(
    "settings",
    "planner sends scribe a message: the address now says 1 waiting, with a new mark, so scribe's script starts one run. Settings shows the address is on, never the address.",
    { hold: 8000 },
  );

  await row.getByRole("button", { name: "Switch off" }).click();
  await expect(row).toHaveCount(0);
  await expect(page.locator('[data-key="wake-line"]')).toContainText(
    "Not getting new messages automatically.",
  );
  expect((await poll(address)).status).toBe(404);
  await page.locator('[data-key="wake-line"]').scrollIntoViewIfNeeded();
  await rec.step(
    "off",
    "Sam switches the waiting address off. The address stops answering at once, and the page says scribe isn't getting new messages automatically.",
    { hold: 8000 },
  );

  await page.goto("/activity");
  await page.getByRole("checkbox", { name: "Show joins, sessions and setting changes" }).click();
  await expect(
    page.getByRole("listitem").filter({ hasText: "Waiting address for scribe made" }),
  ).toContainText("scribe");
  const off = page
    .getByRole("listitem")
    .filter({ hasText: "Waiting address for scribe switched off" });
  await expect(off).toContainText(/sam/i);
  await off.scrollIntoViewIfNeeded();
  await rec.step(
    "activity",
    "Activity: scribe made the waiting address, and Sam switched it off. Neither entry shows the address.",
    { hold: 8000 },
  );
});
