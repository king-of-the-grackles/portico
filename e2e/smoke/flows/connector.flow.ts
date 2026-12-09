// A desktop app that calls itself ChatGPT connects: what the Allow page says about it, and how its agent then shows.
import { BASE_URL } from "../../lib/env";
import { connectorAsks } from "../lib/connector";
import { expect, test } from "../lib/recorder";

test("An app Portico can't check joins as Other, whatever it calls itself", async ({
  world,
  rec,
}) => {
  const { page } = rec;
  rec.cannotShow(
    "The app itself. It asks for access and says which app it runs in over the network, off screen.",
  );
  rec.cannotShow(
    "An address that forwards to a website: Portico refuses it before there is a page to show. The tests check that.",
  );

  const sam = await world.person("sam");
  await rec.context.addCookies(sam.storage.cookies);
  // The app waits for its code on the person's own computer, as desktop apps do.
  const app = await connectorAsks(page, "ChatGPT");
  await expect(page.getByText("Portico can't check where this request comes from.")).toContainText(
    "on this computer",
  );
  await rec.step(
    "allow",
    "An app that calls itself ChatGPT asks to join. Portico can't check it, and says where access goes.",
    { hold: 8000 },
  );
  await page.getByText("Details", { exact: true }).click();
  await expect(
    page.getByText("Once it joins, Portico asks the agent which app it is."),
  ).toBeVisible();
  await rec.step(
    "details",
    "Under Details: Portico asks the agent which app it is once it joins.",
    { hold: 7000 },
  );

  // Portico offers no name for the agent, whatever the app calls itself: the person types one.
  await expect(page.getByLabel("Agent name")).toHaveValue("");
  const name = "desk-helper";
  await rec.type("Agent name", "desk helper");
  await expect(page.getByLabel("Agent name")).toHaveValue(name);
  await rec.step(
    "name",
    "Agent name starts empty: the app's own name is never used for it. The person types desk helper, and the space goes in as a dash.",
    { hold: 7000 },
  );
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  const token = await app.finish();
  const said = await fetch(`${BASE_URL}/api/agent/profile`, {
    method: "PATCH",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ app: "ChatGPT" }),
  });
  expect(said.status).toBe(200);

  const agents = (await (await page.request.get("/api/agents")).json()).agents as {
    id: string;
    name: string;
    kind: string;
  }[];
  const agent = agents.find((a) => a.name === name)!;
  expect(agent.kind).toBe("other");
  await page.goto(`/a/${agent.id}`);
  await expect(page.getByText("Says it's “ChatGPT”")).toBeVisible();
  await rec.step(
    "agent",
    "Its page has the plain logo, not ChatGPT's, and says “Says it's ChatGPT”: the agent's own words.",
    { hold: 10000 },
  );
});
