import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashSecret } from "../src/core/tokens";
import { DIRECTORY_MIGRATIONS } from "../src/migrations";
import { prepare } from "../src/db";
import { captureLogs } from "../src/log";
import {
  addAppAgent,
  addComputer,
  addOwner,
  addSession,
  askToJoin,
  callAs,
  DAY,
  fakeWebhooks,
  finishJoin,
  flush,
  HOUR,
  makePortico,
  signIn,
} from "./helpers";

type P = ReturnType<typeof makePortico>;

const row = (p: P, token: string) =>
  p.db
    .query(
      "SELECT expires_at, last_used_at, rotated_at, parent_id FROM agent_tokens WHERE token_hash = $hash",
    )
    .get({ hash: hashSecret(token) }) as {
    expires_at: string | null;
    last_used_at: string | null;
    rotated_at: string | null;
    parent_id: string | null;
  } | null;

const at = (p: P, offset = 0) => new Date(p.clock.now().getTime() + offset).toISOString();
const works = async (p: P, token: string) =>
  (await callAs(p, { token }, "GET", "/api/agent/agents")).status === 200;

async function replace(p: P, token: string) {
  const res = await callAs(p, { token }, "POST", "/api/agent/key");
  return {
    res,
    body: (await res.json()) as {
      token: string;
      expires_at: string;
      previous_key_expires_at: string;
      error?: string;
      message?: string;
    },
  };
}

describe("an app's key", () => {
  test("joining issues a key that lapses after 90 days unused; each use moves that on, written at most once a day", async () => {
    const p = makePortico();
    const chris = await addOwner(p);
    const asked = await askToJoin(p, { kind: "agent", name: "muse", client: "muse" });
    const { token } = await finishJoin(p, signIn(p, chris), asked, { name: "muse" });
    expect(token).toStartWith("pa_");
    expect(row(p, token)).toMatchObject({
      expires_at: at(p, 90 * DAY),
      last_used_at: null,
      rotated_at: null,
    });

    p.clock.advance(89 * DAY);
    expect(await works(p, token)).toBe(true);
    expect(row(p, token)).toMatchObject({ expires_at: at(p, 90 * DAY), last_used_at: at(p) });
    const written = row(p, token);
    // Within the day, a use writes nothing.
    p.clock.advance(23 * HOUR);
    expect(await works(p, token)).toBe(true);
    expect(row(p, token)).toEqual(written);
    p.clock.advance(HOUR);
    expect(await works(p, token)).toBe(true);
    expect(row(p, token)!.last_used_at).toBe(at(p));

    // Unused for the whole window, the key stops working, and the daily sweep deletes it.
    p.clock.advance(90 * DAY);
    expect(await works(p, token)).toBe(false);
    p.clock.advance(1);
    p.sweepDaily();
    expect(row(p, token)).toBeNull();
  });

  test("a key from before this version gets the full 90 days from the upgrade and works through it", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "portico-keys-"));
    const before = new Database(join(dataDir, "portico.db"), { strict: true });
    before.run("PRAGMA foreign_keys = ON");
    before.run("PRAGMA journal_mode = WAL");
    prepare(before, { migrations: DIRECTORY_MIGRATIONS.slice(0, 5) });
    const made = "2026-01-01T00:00:00.000Z";
    before
      .query(
        "INSERT INTO people (id, name, handle, role, status, password_hash, created_at) VALUES ('p1', 'Maya', 'maya', 'owner', 'active', 'h', $made)",
      )
      .run({ made });
    before
      .query(
        "INSERT INTO agents (id, owner_id, name, kind, type, description, created_at) VALUES ('a1', 'p1', 'muse', 'muse', 'app', '', $made)",
      )
      .run({ made });
    const old = "pa_an-app-key-from-before-the-upgrade-0000000000000";
    before
      .query(
        "INSERT INTO agent_tokens (id, agent_id, kind, token_hash, created_at, expires_at) VALUES ('t1', 'a1', 'api', $hash, $made, NULL)",
      )
      .run({ hash: hashSecret(old), made });
    before.close();

    const upgradeStarted = Date.now();
    const p = makePortico({ dataDir });
    const upgradeEnded = Date.now();
    const lapses = Date.parse(row(p, old)!.expires_at!);
    // The upgrade's own clock: the full window from the moment it ran.
    expect(lapses).toBeGreaterThanOrEqual(upgradeStarted + 90 * DAY);
    expect(lapses).toBeLessThanOrEqual(upgradeEnded + 90 * DAY);
    expect(await works(p, old)).toBe(true);
    expect(row(p, old)!.last_used_at).toBe(at(p));
    p.close();
    p.db.close();
  });

  test("an app replaces its key: the new one works at once, the old one for 24 hours more, and neither is logged or counted", async () => {
    const lines: string[] = [];
    captureLogs((line) => lines.push(line));
    try {
      const posts = fakeWebhooks();
      const p = makePortico({
        config: {
          analytics: { key: "phc_test_key", host: "https://ph.example.com", environment: "dev" },
        },
        analyticsPost: posts.post,
      });
      const chris = await addOwner(p);
      const { token: old } = addAppAgent(p, chris, "muse");
      p.clock.advance(HOUR);
      const { res, body } = await replace(p, old);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(body.token).toStartWith("pa_");
      expect(body.token).not.toBe(old);
      expect(body.expires_at).toBe(at(p, 90 * DAY));
      expect(body.previous_key_expires_at).toBe(at(p, 24 * HOUR));
      expect(await works(p, body.token)).toBe(true);
      expect(await works(p, old)).toBe(true);
      // Using the old key in its last day doesn't give it more time.
      p.clock.advance(23 * HOUR);
      expect(await works(p, old)).toBe(true);
      expect(row(p, old)!.expires_at).toBe(body.previous_key_expires_at);
      p.clock.advance(HOUR);
      expect(await works(p, old)).toBe(false);
      expect(await works(p, body.token)).toBe(true);

      await flush();
      await p.analytics.flush();
      const sent = posts.sent.map((req) => req.body).join("\n");
      expect(sent).toContain('"route":"/key"');
      for (const value of [old, body.token]) {
        expect(sent).not.toContain(value);
        expect(lines.join("\n")).not.toContain(value);
      }
      expect(lines.some((line) => line.includes('"msg":"app_key_replaced"'))).toBe(true);
    } finally {
      captureLogs(null);
    }
  });

  test("a replaced key never makes another and never touches the key that replaced it, even before that key is used", async () => {
    const p = makePortico();
    const chris = await addOwner(p);
    const { token: old } = addAppAgent(p, chris, "muse");
    const first = await replace(p, old);
    expect(first.res.status).toBe(200);
    // Whoever else holds the old key (a leak) asks right away, before the app used its new key: refused, nothing changes.
    for (const delay of [0, 10 * 60_000, 20 * HOUR]) {
      p.clock.advance(delay);
      const again = await replace(p, old);
      expect(again.res.status).toBe(409);
      expect(again.body.error).toBe("conflict");
    }
    expect(row(p, first.body.token)).toMatchObject({ last_used_at: null, rotated_at: null });
    expect(await works(p, first.body.token)).toBe(true);
    expect(row(p, old)!.expires_at).toBe(first.body.previous_key_expires_at);
    // The old key is cut off when its overlap ends, whatever it asked meanwhile.
    p.clock.advance(4 * HOUR);
    expect(await works(p, old)).toBe(false);
    // The new key is replaced the same way in its turn.
    const next = await replace(p, first.body.token);
    expect(next.res.status).toBe(200);
    expect(await works(p, next.body.token)).toBe(true);
    expect(row(p, next.body.token)!.parent_id).not.toBeNull();
  });

  test("only an app's key is replaced here: a session and a connector are refused and keep their credentials", async () => {
    const p = makePortico();
    const chris = await addOwner(p);
    const { computer, token: computerToken } = addComputer(p, chris);
    const session = addSession(p, computer);
    const sessionCall = await callAs(
      p,
      { token: computerToken, key: session.key },
      "POST",
      "/api/agent/key",
    );
    expect(sessionCall.status).toBe(403);
    expect(
      (await callAs(p, { token: computerToken, key: session.key }, "GET", "/api/agent/agents"))
        .status,
    ).toBe(200);

    const connector = p.agents.create({
      ownerId: chris.id,
      name: "duet",
      kind: "other",
      type: "connector",
    });
    const access = p.agents.issueToken(connector.id, "access", {
      clientId: "client-1",
      expiresAt: at(p, HOUR),
    });
    const connectorCall = await callAs(p, { token: access }, "POST", "/api/agent/key");
    expect(connectorCall.status).toBe(403);
    expect(((await connectorCall.json()) as { message: string }).message).toContain("OAuth");
    expect(await works(p, access)).toBe(true);
    // An access token is never moved on by use: it ends when OAuth said.
    expect(row(p, access)).toMatchObject({ expires_at: at(p, HOUR), last_used_at: null });

    expect((await callAs(p, { token: "pa_nothing" }, "POST", "/api/agent/key")).status).toBe(401);
  });
});
