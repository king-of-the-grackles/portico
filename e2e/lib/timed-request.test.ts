// The browser suite's request helper, run under both runtimes from e2e/: `node --test lib/timed-request.test.ts`
// (Playwright runs on Node) and `bun test lib/timed-request.test.ts`. CI runs both.
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { timedRequest } from "./timed-request.ts";

const SHORT_MS = 200;

/** Answers that end, and answers that stall before or after their first bytes. */
const server = http.createServer((req, res) => {
  if (req.url === "/json") return void res.end(JSON.stringify({ ok: true }));
  if (req.url === "/text") return void res.end("plain words");
  if (req.url === "/body") {
    res.writeHead(201, { "Content-Length": "100" });
    res.write("the first ten");
    return;
  }
  // "/none": headers never come.
});
let base = "";

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
});

/** Runs `run` with fetch replaced by `fake`. */
async function withFetch(
  fake: (url: string, init: RequestInit) => Promise<Response>,
  run: () => Promise<void>,
) {
  const real = globalThis.fetch;
  globalThis.fetch = ((url: string, init: RequestInit) => fake(url, init)) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = real;
  }
}

/** A promise that rejects with an AbortError once the request's signal aborts, as some runtimes do on a timeout. */
function abortErrorOn(init: RequestInit): Promise<never> {
  return new Promise((_, reject) =>
    init.signal?.addEventListener("abort", () =>
      reject(new DOMException("This operation was aborted", "AbortError")),
    ),
  );
}

describe("timedRequest", () => {
  test("reads JSON, and keeps an answer that isn't JSON as text", async () => {
    assert.deepEqual(await timedRequest("GET", `${base}/json`, {}, SHORT_MS), {
      status: 200,
      body: { ok: true },
    });
    assert.deepEqual(await timedRequest("GET", `${base}/text`, {}, SHORT_MS), {
      status: 200,
      body: "plain words",
    });
  });

  test("names a stall before any answer", async () => {
    await assert.rejects(timedRequest("POST", `${base}/none`, {}, SHORT_MS), {
      message: "POST /none stalled: no answer within 0.2 s",
    });
  });

  test("names a stall during the body, with the status that came", async () => {
    await assert.rejects(timedRequest("POST", `${base}/body`, {}, SHORT_MS), {
      message:
        "POST /body stalled: it answered 201, but the rest of the answer didn't come within 0.2 s",
    });
  });

  test("names a body stall the runtime reports as an AbortError", async () => {
    await withFetch(
      async (_url, init) =>
        ({ status: 201, text: () => abortErrorOn(init) }) as unknown as Response,
      () =>
        assert.rejects(timedRequest("POST", "http://portico.test/api/x", {}, SHORT_MS), {
          message:
            "POST /api/x stalled: it answered 201, but the rest of the answer didn't come within 0.2 s",
        }),
    );
  });

  test("names a stall before any answer the runtime reports as an AbortError", async () => {
    await withFetch(
      (_url, init) => abortErrorOn(init),
      () =>
        assert.rejects(timedRequest("GET", "http://portico.test/api/x", {}, SHORT_MS), {
          message: "GET /api/x stalled: no answer within 0.2 s",
        }),
    );
  });

  test("passes any other failure on unchanged", async () => {
    const dropped = new TypeError("fetch failed");
    await withFetch(
      async () => {
        throw dropped;
      },
      () =>
        assert.rejects(
          timedRequest("GET", "http://portico.test/api/x", {}, SHORT_MS),
          (e) => e === dropped,
        ),
    );
    const cut = new DOMException("This operation was aborted", "AbortError");
    await withFetch(
      async () => ({ status: 200, text: () => Promise.reject(cut) }) as unknown as Response,
      () =>
        assert.rejects(
          timedRequest("GET", "http://portico.test/api/x", {}, SHORT_MS),
          (e) => e === cut,
        ),
    );
  });
});
