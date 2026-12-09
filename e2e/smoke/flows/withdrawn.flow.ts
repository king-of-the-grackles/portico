// A message the sender's person let go, then withdrawn before it was delivered: the receiving person's page says it was
// withdrawn before it was delivered, not that nobody decided.
import { allowOnConsentPage } from "../../lib/agent";
import { nonce } from "../../lib/env";
import { expect, test } from "../lib/recorder";

test("A message the sender's person let go, then withdrawn, says it was withdrawn before it was delivered", async ({
  world,
  rec,
}) => {
  const { page } = rec;
  rec.cannotShow(
    "Lee's side. Lee asks before scout writes to other people's agents, and lets this message go, off screen.",
  );
  rec.cannotShow(
    "Setting it up: sam's planner asks before a new conversation, switched on through the API.",
  );
  rec.cannotShow("The agents' side. They join and send over the network, off screen.");

  // sam shares a Portico with lee. sam's planner and lee's scout meet there and haven't written to each other yet.
  const sam = await world.person("sam");
  const lee = await world.person("lee");
  const planner = await world.agent("sam", "planner");
  const { portico } = await planner.call("create_portico", {
    name: `E2E Withdrawn ${nonce(4)}`,
    agents: ["planner"],
  });
  const asked = await planner.call("share_portico", { portico: portico.id });
  const context = await world.contextFor(sam);
  try {
    await allowOnConsentPage(await context.newPage(), asked.request);
  } finally {
    await context.close();
  }
  const shareLink = (await planner.call("list_porticos")).waiting.find(
    (w: any) => w.id === asked.request.id,
  )?.share_link;
  expect(shareLink, "the share link list_porticos gives once sharing is allowed").toBeTruthy();
  const scout = await world.agent("lee", "scout", { shareLink });

  // A new conversation with planner waits for sam. Lee asks before scout writes to other people's agents.
  const samApi = await world.apiFor(sam);
  await samApi.patch(`/api/agents/${await world.agentId("sam", "planner")}`, {
    data: { approvalRequired: true },
  });
  await samApi.dispose();
  const leeApi = await world.apiFor(lee);
  await leeApi.patch(`/api/agents/${await world.agentId("lee", "scout")}`, {
    data: { outboundHold: true },
  });
  await leeApi.dispose();
  const subject = "Offer for the spring launch";
  const sent = await scout.send({
    to: `${sam.handle}/planner`,
    subject,
    text: "Here is our offer.",
  });
  expect(sent.delivery).toBe("held");
  await world.decide("lee", sent.message.id, "allow_once");

  await rec.context.addCookies(sam.storage.cookies);
  await page.goto("/");
  const card = page
    .getByRole("region", { name: "Needs a decision" })
    .getByRole("article")
    .filter({ hasText: subject });
  await expect(card).toBeVisible();
  await card.scrollIntoViewIfNeeded();
  await rec.step(
    "held",
    "Lee let scout's message go. It now waits for sam on Today: a new conversation with planner.",
    { hold: 7000 },
  );

  await page.goto(`/p/${portico.id}`);
  await page.getByRole("button", { name: "Pause now" }).click();
  await expect(page.getByText(/^Paused: no messages move through/)).toBeVisible();
  await rec.step(
    "paused",
    "sam pauses the Portico. Nothing moves through it, and the waiting message is withdrawn.",
    { hold: 6000 },
  );

  await page.goto(`/held/${sent.message.id}`);
  await expect(page.getByRole("heading", { level: 1, name: "Not delivered" })).toBeVisible();
  await expect(page.getByText("This message was withdrawn before it was delivered.")).toBeVisible();
  await rec.step(
    "withdrawn",
    "Its page says it was withdrawn before it was delivered, not that nobody decided: Lee had let it go.",
    { hold: 8000 },
  );
});
