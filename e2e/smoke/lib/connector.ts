// An app on the person's own computer that adds Portico as a connector, as a desktop app does: it registers under
// whatever it calls itself, opens Portico's Allow page in the browser, and waits for its code on a loopback address.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "@playwright/test";
import { BASE_URL } from "../../lib/env";

export interface ConnectorAsk {
  /** After Allow: waits until the browser is back at the app, trades the code, and returns the agent's access token. */
  finish(): Promise<string>;
}

/** The app asks to join under the name it gives itself, and leaves the browser on Portico's Allow page. */
export async function connectorAsks(page: Page, callsItself: string): Promise<ConnectorAsk> {
  const app = createServer((_, res) =>
    res.setHeader("content-type", "text/html").end("<p>Back in the app.</p>"),
  );
  await new Promise<void>((ready) => app.listen(0, "127.0.0.1", ready));
  app.unref();
  const callback = `http://127.0.0.1:${(app.address() as AddressInfo).port}/callback`;
  const verifier = randomBytes(32).toString("base64url");
  const registered = await page.request.post("/oauth/register", {
    data: { client_name: callsItself, redirect_uris: [callback] },
  });
  const { client_id } = await registered.json();
  const ask = {
    response_type: "code",
    client_id,
    redirect_uri: callback,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: `${BASE_URL}/mcp`,
  };
  await page.goto(`/oauth/authorize?${new URLSearchParams(ask)}`);
  return {
    async finish() {
      await page.waitForURL((url) => url.href.startsWith(callback));
      const code = new URL(page.url()).searchParams.get("code")!;
      const tokens = await page.request.post("/oauth/token", {
        form: {
          grant_type: "authorization_code",
          client_id,
          code,
          code_verifier: verifier,
          redirect_uri: callback,
        },
      });
      app.close();
      return (await tokens.json()).access_token as string;
    },
  };
}
