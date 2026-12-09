import type { Context } from "hono";
import { clientIp } from "./client-ip";
import { WindowLimiter } from "./computer-api/limiter";
import { POLLS_PER_MINUTE } from "./core/beacons";
import type { Core } from "./core/core";
import { MINUTE_MS } from "./core/limits";

/**
 * GET /b/<random part>: a waiting address, read with no sign-in by an app's polling script. Answers
 * {"waiting", "mark"} and nothing else: no name, ID, sender, subject or text. Everything that isn't a live address
 * (unknown, switched off, malformed, another method) gets one and the same 404. Never cached, no CORS headers, and
 * at most POLLS_PER_MINUTE a minute for one address and for one client, with Retry-After. A poll writes nothing.
 * The route's pattern is "/b/*", so an error report names the pattern and never the address.
 */
export function beaconRoute(core: Pick<Core, "beacons" | "now">): (c: Context) => Response {
  const perClient = new WindowLimiter(core.now, POLLS_PER_MINUTE, MINUTE_MS);
  const perAddress = new WindowLimiter(core.now, POLLS_PER_MINUTE, MINUTE_MS);
  const allowed = (c: Context, limiter: WindowLimiter, key: string): Response | null => {
    if (!limiter.blocked(key)) return (limiter.record(key), null);
    c.header("Retry-After", String(limiter.retryAfter(key)));
    return c.json(
      { error: "rate_limited", message: `Too many polls. At most ${POLLS_PER_MINUTE} a minute.` },
      429,
    );
  };
  return (c) => {
    c.header("Cache-Control", "no-store");
    const client = clientIp(c);
    // "local" is every client no proxy reported an address for: counted as one, one client could keep all the others out.
    const refused = client === "local" ? null : allowed(c, perClient, client);
    if (refused) return refused;
    const random = c.req.method === "GET" ? c.req.path.slice("/b/".length) : "";
    const agentId = core.beacons.find(random);
    if (agentId === null) return c.json({ error: "not_found", message: "No such address." }, 404);
    return allowed(c, perAddress, agentId) ?? c.json(core.beacons.state(agentId, random));
  };
}
