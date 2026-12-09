import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { CONTENT_VERSION, SCHEMA_VERSION } from "../src/db";
import { startServer } from "../src/server";
import { testConfig, TEST_SECRETS_KEY } from "./helpers";

describe("server", () => {
  test("starts on a free port with a database file, answers health checks, and stops", async () => {
    const dir = mkdtempSync(join(tmpdir(), "portico-server-"));
    const running = startServer(testConfig({ dbPath: join(dir, "portico.db"), dataDir: dir }), {
      port: 0,
    });
    try {
      const res = await fetch(`http://localhost:${running.port}/healthz`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        ok: true,
        commit: "unknown",
        schema: SCHEMA_VERSION,
        content_schema: CONTENT_VERSION,
        warnings: [],
      });
    } finally {
      running.stop();
    }
  });

  test("the health check names the commit the build was made from, without sign-in", async () => {
    const dir = mkdtempSync(join(tmpdir(), "portico-server-"));
    const running = startServer(
      testConfig({ dbPath: join(dir, "portico.db"), dataDir: dir, commit: "75fc629abc" }),
      { port: 0 },
    );
    try {
      const res = await fetch(`http://localhost:${running.port}/healthz`);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, commit: "75fc629abc" });
    } finally {
      running.stop();
    }
  });

  test("the health check names the start's warnings, and nothing about them but the name", async () => {
    const dir = mkdtempSync(join(tmpdir(), "portico-server-"));
    // Without PORTICO_SIGNING_KEY the start makes signing.key in the data folder and warns that it should move.
    const config = loadConfig(
      { PORTICO_SECRETS_KEY: TEST_SECRETS_KEY, PORTICO_DATA_DIR: dir },
      () => {},
    );
    const running = startServer(config, { port: 0 });
    try {
      const body = await (await fetch(`http://localhost:${running.port}/healthz`)).json();
      expect(body).toEqual({
        ok: true,
        commit: "unknown",
        schema: SCHEMA_VERSION,
        content_schema: CONTENT_VERSION,
        warnings: ["signing_key_in_data_folder"],
      });
      expect(JSON.stringify(body)).not.toContain(dir);
      expect(JSON.stringify(body)).not.toContain(config.signingKey);
    } finally {
      running.stop();
    }
  });

  // An address of this computer's that isn't loopback, where there is one: what another computer on the network reaches.
  const outside = Object.values(networkInterfaces())
    .flat()
    .find((a) => a?.family === "IPv4" && !a.internal)?.address;
  const answers = (host: string, port: number) =>
    fetch(`http://${host}:${port}/healthz`, { signal: AbortSignal.timeout(2000) }).then(
      (res) => res.status === 200,
      () => false,
    );

  test.skipIf(!outside)(
    "by default every interface answers; with PORTICO_LISTEN_HOST=127.0.0.1 only this computer does",
    async () => {
      for (const listenHost of [null, "127.0.0.1"]) {
        const dir = mkdtempSync(join(tmpdir(), "portico-server-"));
        const running = startServer(
          testConfig({ dbPath: join(dir, "portico.db"), dataDir: dir, listenHost }),
          { port: 0 },
        );
        try {
          expect(await answers("127.0.0.1", running.port)).toBe(true);
          expect(await answers("localhost", running.port)).toBe(true);
          expect(await answers(outside!, running.port)).toBe(listenHost === null);
        } finally {
          running.stop();
        }
      }
    },
  );
});
