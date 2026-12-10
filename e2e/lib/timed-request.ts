// A request with one timeout over the whole answer. It imports nothing, so its test runs straight from TypeScript
// under both Node and Bun (lib/timed-request.test.ts).

const REQUEST_TIMEOUT_MS = 45_000;

/**
 * fetch and read the whole answer under one timeout, so a call that stalls fails with its name instead of using a
 * test's whole budget unnamed. When the answer had started, the error says its status: a stall while the body was
 * still coming is the transport's, not the server's decision.
 */
export async function timedRequest(
  method: string,
  url: string,
  init: RequestInit,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<{ status: number; body: any }> {
  const signal = AbortSignal.timeout(timeoutMs);
  let status: number | null = null;
  try {
    const res = await fetch(url, { ...init, method, signal });
    status = res.status;
    const text = await res.text();
    let body: any = text;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {}
    return { status, body };
  } catch (e) {
    // The timeout's own signal decides, not the error: a body read the timeout cuts rejects with a TimeoutError in
    // some runtimes and an AbortError in others.
    if (!signal.aborted) throw e;
    const { pathname, search } = new URL(url);
    const where = `${method} ${pathname}${search}`;
    const seconds = timeoutMs / 1000;
    throw new Error(
      status === null
        ? `${where} stalled: no answer within ${seconds} s`
        : `${where} stalled: it answered ${status}, but the rest of the answer didn't come within ${seconds} s`,
      { cause: e },
    );
  }
}
