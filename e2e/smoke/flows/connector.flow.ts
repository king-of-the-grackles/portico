// A desktop app that calls itself ChatGPT connects: what the Allow page says about it, and how its agent then shows.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { BASE_URL } from "../../lib/env";
import { expect, test } from "../lib/recorder";

test("An app Portico can't check joins as Other, whatever it calls itself", async ({ world, rec }) => {
  const { page } = rec;
  rec.cannotShow("The app itself. It asks for access and says which app it runs in over the network, off screen.");
  rec.cannotShow("An address that forwards to a website: Portico refuses it before there is a page to show. The tests check that.");

  const sam = await world.person("sam");
  await rec.context.addCookies(sam.storage.cookies);
  // The app waits for its code on the person's own computer, as desktop apps do.
  const app = createServer((_, res) => res.setHeader("content-type", "text/html").end("<p>Back in the app.</p>"));
  await new Promise<void>((ready) => app.listen(0, "127.0.0.1", ready));
  app.unref();
  const callback = `http://127.0.0.1:${(app.address() as AddressInfo).port}/callback`;

  const verifier = randomBytes(32).toString("base64url");
  const registered = await page.request.post("/oauth/register", { data: { client_name: "ChatGPT", redirect_uris: [callback] } });
  const { client_id } = await registered.json();
  const ask = { response_type: "code", client_id, redirect_uri: callback, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", resource: `${BASE_URL}/mcp` };
  await page.goto(`/oauth/authorize?${new URLSearchParams(ask)}`);
  await expect(page.getByText("Portico can't check where this request comes from.")).toContainText("on this computer");
  await rec.step("allow", "An app that calls itself ChatGPT asks to join. Portico can't check it, and says where access goes.", { hold: 8000 });
  await page.getByText("Details", { exact: true }).click();
  await expect(page.getByText("Once it joins, Portico asks the agent which app it is.")).toBeVisible();
  await rec.step("details", "Under Details: Portico asks the agent which app it is once it joins.", { hold: 7000 });

  const name = await page.getByLabel("Agent name").inputValue();
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  await page.waitForURL((url) => url.href.startsWith(callback));
  const code = new URL(page.url()).searchParams.get("code")!;
  const tokens = await page.request.post("/oauth/token", { form: { grant_type: "authorization_code", client_id, code, code_verifier: verifier, redirect_uri: callback } });
  app.close();
  const said = await fetch(`${BASE_URL}/api/agent/profile`, {
    method: "PATCH",
    headers: { authorization: `Bearer ${(await tokens.json()).access_token}`, "content-type": "application/json" },
    body: JSON.stringify({ app: "ChatGPT" }),
  });
  expect(said.status).toBe(200);

  const agents = (await (await page.request.get("/api/agents")).json()).agents as { id: string; name: string; kind: string }[];
  const agent = agents.find((a) => a.name === name)!;
  expect(agent.kind).toBe("other");
  await page.goto(`/a/${agent.id}`);
  await expect(page.getByText("Says it's “ChatGPT”")).toBeVisible();
  await rec.step("agent", "Its page has the plain logo, not ChatGPT's, and says “Says it's ChatGPT”: the agent's own words.", { hold: 10000 });
});
