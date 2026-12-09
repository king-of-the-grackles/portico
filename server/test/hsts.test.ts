import { describe, expect, test } from "bun:test";
import { HSTS, servedOverHttps } from "../src/app";
import { addComputer, addOwner, addSession, makePortico, PUBLIC_URL, sseReader } from "./helpers";

const hsts = (res: Response) => res.headers.get("strict-transport-security");

describe("Strict-Transport-Security", () => {
  test("goes out on every answer that went over HTTPS to a Portico whose public URL is https", async () => {
    const p = makePortico();
    const https = { "x-forwarded-proto": "https" };
    for (const path of [
      "/healthz",
      "/",
      "/sign-in",
      "/api/me",
      "/api/agent/agents",
      "/mcp",
      "/no-such-page",
      "/api/nothing",
    ]) {
      const res = await p.app.request(path, { headers: https });
      expect(`${path}: ${hsts(res)}`).toBe(`${path}: ${HSTS}`);
    }
    expect(HSTS).toBe("max-age=31536000");
    // A proxy chain names the client's own leg first.
    expect(
      hsts(await p.app.request("/healthz", { headers: { "x-forwarded-proto": "https, http" } })),
    ).toBe(HSTS);
    // A retired address answers 410 over the same HTTPS.
    const moved = makePortico({ config: { retiredHosts: ["old.portico.example"] } });
    const gone = await moved.app.request("/", {
      headers: { ...https, host: "old.portico.example" },
    });
    expect(gone.status).toBe(410);
    expect(hsts(gone)).toBe(HSTS);
  });

  test("a live stream gets it too, and still streams", async () => {
    const p = makePortico();
    const { computer, token } = addComputer(p, await addOwner(p));
    const session = addSession(p, computer);
    const res = await p.app.request("/api/agent/stream?repo=api", {
      headers: {
        authorization: `Bearer ${token}`,
        "x-portico-session": session.key,
        "x-portico-folder": "a".repeat(64),
        "x-forwarded-proto": "https",
      },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(hsts(res)).toBe(HSTS);
    const events = sseReader(res);
    expect((await events.next()).event).toBe("hello");
    await res.body!.cancel().catch(() => {});
  });

  test("never over plain HTTP, and never for a Portico on http or with no public URL yet", async () => {
    const p = makePortico();
    expect(
      hsts(await p.app.request("/healthz", { headers: { "x-forwarded-proto": "http" } })),
    ).toBeNull();
    // No proxy said HTTPS: the request reached Portico itself, which serves plain HTTP.
    expect(hsts(await p.app.request("/healthz"))).toBeNull();
    const local = makePortico({ config: { publicUrl: "http://localhost:8790" } });
    expect(
      hsts(await local.app.request("/healthz", { headers: { "x-forwarded-proto": "https" } })),
    ).toBeNull();
    const fresh = makePortico({ config: { publicUrl: null }, setup: false });
    expect(
      hsts(await fresh.app.request("/healthz", { headers: { "x-forwarded-proto": "https" } })),
    ).toBeNull();
    // The public URL confirmed at setup counts as one set in the environment.
    fresh.settings.set("public_url", PUBLIC_URL);
    expect(
      hsts(await fresh.app.request("/healthz", { headers: { "x-forwarded-proto": "https" } })),
    ).toBe(HSTS);
  });

  test("the rule itself", () => {
    expect(servedOverHttps(PUBLIC_URL, "http://portico.example.com/", "https")).toBe(true);
    expect(servedOverHttps(PUBLIC_URL, "http://portico.example.com/", "HTTPS")).toBe(true);
    expect(servedOverHttps(PUBLIC_URL, "http://portico.example.com/", "http, https")).toBe(false);
    expect(servedOverHttps(PUBLIC_URL, "https://portico.example.com/", undefined)).toBe(true);
    expect(servedOverHttps(PUBLIC_URL, "http://portico.example.com/", undefined)).toBe(false);
    expect(servedOverHttps(null, "https://portico.example.com/", "https")).toBe(false);
    expect(servedOverHttps("http://127.0.0.1:8790", "https://127.0.0.1/", "https")).toBe(false);
  });
});
