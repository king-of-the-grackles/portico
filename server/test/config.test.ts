import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConfigError,
  ensureSigningKey,
  loadConfig,
  parseEnv,
  resolveSigningKey,
} from "../src/config";
import { sign, verifySigned } from "../src/core/tokens";
import { startServer } from "../src/server";
import { takePasskeyChallenge } from "../src/api/session";
import { Hono } from "hono";
import { makePortico, T0, TEST_SECRETS_KEY } from "./helpers";

describe("config", () => {
  test("every setting is optional", () => {
    expect(parseEnv({}, "k")).toEqual({
      port: 8790,
      listenHost: null,
      dbPath: "data/portico.db",
      dataDir: "./data",
      pluginSource: null,
      publicUrl: null,
      signingKey: "k",
      signingKeyOld: null,
      signingKeySetting: null,
      secretsKey: null,
      secretsKeyOld: null,
      clientDocuments: true,
      contentEncryption: true,
      fileEncryption: true,
      webhooksAllowPrivate: false,
      retiredHosts: [],
      feedbackReviewToken: null,
      joinStartsPerClient: 10,
      commit: "unknown",
      startWarnings: [],
      files: null,
      mail: null,
      descopeProjectId: null,
      analytics: null,
    });
  });

  test("analytics is off without PORTICO_POSTHOG_KEY, and with it needs prod or dev and an https:// host with no path", () => {
    // The deployment files say which deployment each is, and nothing more: alone, that turns nothing on.
    expect(
      parseEnv(
        { PORTICO_POSTHOG_ENV: "prod", PORTICO_POSTHOG_HOST: "https://eu.i.posthog.com" },
        "k",
      ).analytics,
    ).toBeNull();
    expect(
      parseEnv({ PORTICO_POSTHOG_KEY: " phc_abc ", PORTICO_POSTHOG_ENV: "dev" }, "k").analytics,
    ).toEqual({ key: "phc_abc", host: "https://us.i.posthog.com", environment: "dev" });
    expect(
      parseEnv(
        {
          PORTICO_POSTHOG_KEY: "phc_abc",
          PORTICO_POSTHOG_ENV: "prod",
          PORTICO_POSTHOG_HOST: "https://eu.i.posthog.com/",
        },
        "k",
      ).analytics,
    ).toEqual({
      key: "phc_abc",
      host: "https://eu.i.posthog.com",
      environment: "prod",
    });
    for (const environment of [undefined, "", "production", "staging"]) {
      expect(() =>
        parseEnv({ PORTICO_POSTHOG_KEY: "phc_abc", PORTICO_POSTHOG_ENV: environment }, "k"),
      ).toThrow("PORTICO_POSTHOG_ENV must be prod or dev");
    }
    for (const host of [
      "http://us.i.posthog.com",
      "us.i.posthog.com",
      "https://us.i.posthog.com/batch",
      "https://user:pass@us.i.posthog.com",
      "https://us.i.posthog.com?x=1",
    ]) {
      expect(() =>
        parseEnv(
          {
            PORTICO_POSTHOG_KEY: "phc_abc",
            PORTICO_POSTHOG_ENV: "prod",
            PORTICO_POSTHOG_HOST: host,
          },
          "k",
        ),
      ).toThrow("PORTICO_POSTHOG_HOST");
    }
    // A problem never repeats the key.
    try {
      parseEnv(
        {
          PORTICO_POSTHOG_KEY: "phc_secret_value",
          PORTICO_POSTHOG_ENV: "nope",
          PORTICO_POSTHOG_HOST: "bad",
        },
        "k",
      );
      throw new Error("expected a ConfigError");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as Error).message).not.toContain("phc_secret_value");
    }
    const root = join(import.meta.dir, "..", "..");
    expect(readFileSync(join(root, "fly.dev.toml"), "utf8")).toContain(
      'PORTICO_POSTHOG_ENV = "dev"',
    );
    expect(readFileSync(join(root, "fly.hosted.toml"), "utf8")).toContain(
      'PORTICO_POSTHOG_ENV = "prod"',
    );
    for (const file of ["fly.dev.toml", "fly.hosted.toml", "fly.toml", "render.yaml", "Dockerfile"])
      expect(readFileSync(join(root, file), "utf8")).not.toMatch(/PORTICO_POSTHOG_KEY\s*=/);
  });

  test("PORTICO_LISTEN_HOST is one IP address, and no deployment file sets it", () => {
    expect(parseEnv({ PORTICO_LISTEN_HOST: " 127.0.0.1 " }, "k").listenHost).toBe("127.0.0.1");
    expect(parseEnv({ PORTICO_LISTEN_HOST: "::1" }, "k").listenHost).toBe("::1");
    expect(parseEnv({ PORTICO_LISTEN_HOST: "" }, "k").listenHost).toBeNull();
    // A name is refused: Bun would listen on only one of its addresses (localhost: ::1 alone on some computers).
    for (const bad of ["localhost", "example.com", "127.0.0.1:8790", "0.0.0.0 ::"]) {
      expect(() => parseEnv({ PORTICO_LISTEN_HOST: bad }, "k")).toThrow(
        `PORTICO_LISTEN_HOST "${bad}" must be an IP address, such as 127.0.0.1`,
      );
    }
    // A deployment listens on every interface: its proxy reaches it from outside.
    const root = join(import.meta.dir, "..", "..");
    for (const file of ["fly.dev.toml", "fly.hosted.toml", "fly.toml", "render.yaml", "Dockerfile"])
      expect(readFileSync(join(root, file), "utf8")).not.toContain("PORTICO_LISTEN_HOST");
  });

  test("PORTICO_JOIN_STARTS_PER_ADDRESS is a whole number from 1 to 1000, and no deployment file but dev's sets it", () => {
    expect(parseEnv({ PORTICO_JOIN_STARTS_PER_ADDRESS: " 500 " }, "k").joinStartsPerClient).toBe(
      500,
    );
    expect(parseEnv({ PORTICO_JOIN_STARTS_PER_ADDRESS: "" }, "k").joinStartsPerClient).toBe(10);
    for (const bad of ["0", "-5", "1.5", "1001", "many", "1e2"]) {
      expect(() => parseEnv({ PORTICO_JOIN_STARTS_PER_ADDRESS: bad }, "k")).toThrow(
        "PORTICO_JOIN_STARTS_PER_ADDRESS must be a whole number from 1 to 1000",
      );
    }
    // The live app keeps the usual limit: only the dev app's file may raise it, and the Deploy workflow never sets it.
    const root = join(import.meta.dir, "..", "..");
    const mentions = (file: string) =>
      readFileSync(join(root, file), "utf8").includes("PORTICO_JOIN_STARTS_PER_ADDRESS");
    expect(mentions("fly.dev.toml")).toBe(true);
    for (const file of [
      "fly.hosted.toml",
      "fly.toml",
      "render.yaml",
      "Dockerfile",
      ".github/workflows/deploy.yml",
    ])
      expect(mentions(file)).toBe(false);
  });

  test("PORTICO_COMMIT names the commit the build was made from, and is unknown when unset or blank", () => {
    expect(parseEnv({ PORTICO_COMMIT: " 75fc629abc " }, "k").commit).toBe("75fc629abc");
    expect(parseEnv({ PORTICO_COMMIT: "  " }, "k").commit).toBe("unknown");
  });

  test("PORTICO_DATA_DIR names the data folder, which holds the database", () => {
    expect(parseEnv({ PORTICO_DATA_DIR: "/data/portico" }, "k")).toMatchObject({
      dataDir: "/data/portico",
      dbPath: "/data/portico/portico.db",
    });
  });

  test("the settings from before the data folder are refused, each with what to set now", () => {
    for (const name of ["PORTICO_DB_PATH", "PORTICO_HOSTED_DOMAIN", "PORTICO_HOSTED_DATA"]) {
      let problems: string[] = [];
      try {
        parseEnv({ [name]: "x" }, "k");
      } catch (err) {
        problems = (err as ConfigError).problems;
      }
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(`${name} is no longer read`);
      expect(problems[0]).toContain("PORTICO_DATA_DIR");
    }
    expect(() => parseEnv({ PORTICO_HOSTED_DOMAIN: "portico.example" }, "k")).toThrow(
      "PORTICO_PUBLIC_URL",
    );
  });

  test("PORTICO_DESCOPE_PROJECT_ID switches sign-in to Descope, and has to look like a project ID", () => {
    expect(parseEnv({ PORTICO_DESCOPE_PROJECT_ID: " P2abcDEF123 " }, "k").descopeProjectId).toBe(
      "P2abcDEF123",
    );
    expect(() => parseEnv({ PORTICO_DESCOPE_PROJECT_ID: "not a project" }, "k")).toThrow(
      ConfigError,
    );
  });

  test("email needs a sender: PORTICO_MAIL_FROM, or the public URL's host", () => {
    expect(parseEnv({ PORTICO_PUBLIC_URL: "https://portico.example" }, "k").mail).toBeNull();
    expect(
      parseEnv(
        {
          PORTICO_PUBLIC_URL: "https://portico.example",
          PORTICO_RESEND_API_KEY: "re_x",
          PORTICO_RESEND_WEBHOOK_SECRET: "whsec_abc",
        },
        "k",
      ).mail,
    ).toEqual({
      apiKey: "re_x",
      from: "Portico <invites@mail.portico.example>",
      webhookSecret: "whsec_abc",
    });
    expect(
      parseEnv(
        { PORTICO_RESEND_API_KEY: "re_x", PORTICO_MAIL_FROM: "Portico <hi@portico.example>" },
        "k",
      ).mail?.from,
    ).toBe("Portico <hi@portico.example>");
    expect(() => parseEnv({ PORTICO_RESEND_API_KEY: "re_x" }, "k")).toThrow(ConfigError);
    expect(() =>
      parseEnv(
        {
          PORTICO_PUBLIC_URL: "https://portico.example",
          PORTICO_RESEND_API_KEY: "re_x",
          PORTICO_MAIL_FROM: "not an address",
        },
        "k",
      ),
    ).toThrow(ConfigError);
  });

  test("private webhook addresses are allowed only with PORTICO_WEBHOOKS_ALLOW_PRIVATE=1", () => {
    expect(parseEnv({ PORTICO_WEBHOOKS_ALLOW_PRIVATE: "1" }, "k").webhooksAllowPrivate).toBe(true);
    expect(parseEnv({ PORTICO_WEBHOOKS_ALLOW_PRIVATE: "true" }, "k").webhooksAllowPrivate).toBe(
      false,
    );
  });

  test("a public URL must be https, or http on localhost; a bad port is refused", () => {
    expect(parseEnv({ PORTICO_PUBLIC_URL: "https://portico.example.com/" }, "k").publicUrl).toBe(
      "https://portico.example.com",
    );
    expect(parseEnv({ PORTICO_PUBLIC_URL: "http://localhost:8790" }, "k").publicUrl).toBe(
      "http://localhost:8790",
    );
    expect(() => parseEnv({ PORTICO_PUBLIC_URL: "http://portico.example.com" }, "k")).toThrow(
      ConfigError,
    );
    expect(() => parseEnv({ PORT: "99999" }, "k")).toThrow(ConfigError);
  });

  test("the signing key is made once in the data folder, readable only by this account", () => {
    const dir = mkdtempSync(join(tmpdir(), "portico-config-"));
    const key = ensureSigningKey(dir);
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(ensureSigningKey(dir)).toBe(key);
    expect(statSync(join(dir, "signing.key")).mode & 0o777).toBe(0o600);
    writeFileSync(join(dir, "signing.key"), "nonsense");
    expect(() => ensureSigningKey(dir)).toThrow(ConfigError);
    expect(readFileSync(join(dir, "signing.key"), "utf8")).toBe("nonsense");
  });
});

describe("PORTICO_SIGNING_KEY", () => {
  const FILE_KEY = "b".repeat(64);
  const OTHER_KEY = "c".repeat(64);
  const folder = (key: string | null = FILE_KEY) => {
    const dir = mkdtempSync(join(tmpdir(), "portico-signing-"));
    if (key !== null) writeFileSync(join(dir, "signing.key"), `${key}\n`, { mode: 0o600 });
    return dir;
  };
  const noticed = () => {
    const said: { msg: string; fields: Record<string, unknown> }[] = [];
    return {
      said,
      notice: (msg: string, fields: Record<string, unknown>) => said.push({ msg, fields }),
    };
  };

  test("takes the data folder's form (64 hex characters) or a key like the secrets key, and never repeats a wrong value", () => {
    expect(parseEnv({ PORTICO_SIGNING_KEY: ` ${FILE_KEY}\n` }, "").signingKeySetting).toBe(
      FILE_KEY,
    );
    expect(parseEnv({ PORTICO_SIGNING_KEY: TEST_SECRETS_KEY }, "").signingKeySetting).toBe(
      TEST_SECRETS_KEY,
    );
    expect(parseEnv({}, "").signingKeySetting).toBeNull();
    // Upper case would be another HMAC key than the file's, so links signed before would stop working: refused.
    for (const wrong of ["B".repeat(64), "b".repeat(63), "not-a-key", "zz".repeat(32)]) {
      try {
        parseEnv({ PORTICO_SIGNING_KEY: wrong }, "");
        throw new Error("accepted");
      } catch (err) {
        expect(err).toBeInstanceOf(ConfigError);
        expect((err as ConfigError).message).toContain("PORTICO_SIGNING_KEY must be a signing key");
        expect((err as ConfigError).message).not.toContain(wrong);
      }
    }
  });

  test("unset, the data folder's file is used and made as before, and every start says to move it", () => {
    const dir = folder(null);
    const { said, notice } = noticed();
    const first = resolveSigningKey(dir, null, notice);
    expect(first.signingKey).toMatch(/^[a-f0-9]{64}$/);
    expect(first.signingKeyOld).toBeNull();
    expect(readFileSync(join(dir, "signing.key"), "utf8").trim()).toBe(first.signingKey);
    expect(resolveSigningKey(dir, null, notice).signingKey).toBe(first.signingKey);
    expect(said.map((s) => s.msg)).toEqual([
      "signing_key_in_data_folder",
      "signing_key_in_data_folder",
    ]);
    expect(said[0]!.fields.path).toBe(join(dir, "signing.key"));
    expect(JSON.stringify(said)).not.toContain(first.signingKey);
  });

  test("set to the file's key, that key signs, so every link signed before still works, and the start says the file can go", () => {
    const dir = folder();
    const { said, notice } = noticed();
    expect(resolveSigningKey(dir, FILE_KEY, notice)).toEqual({
      signingKey: FILE_KEY,
      signingKeyOld: null,
    });
    expect(said.map((s) => s.msg)).toEqual(["signing_key_file_left"]);
    // Portico never removes the file itself: that is the last step, by hand.
    expect(existsSync(join(dir, "signing.key"))).toBe(true);
    expect(JSON.stringify(said)).not.toContain(FILE_KEY);
  });

  test("set with no file, nothing is made in the data folder and nothing is said", () => {
    const dir = folder(null);
    const { said, notice } = noticed();
    expect(resolveSigningKey(dir, OTHER_KEY, notice)).toEqual({
      signingKey: OTHER_KEY,
      signingKeyOld: null,
    });
    expect(existsSync(join(dir, "signing.key"))).toBe(false);
    expect(said).toEqual([]);
    // A file that isn't a key is left alone, with a notice, instead of stopping a server that doesn't need it.
    writeFileSync(join(dir, "signing.key"), "nonsense");
    expect(resolveSigningKey(dir, OTHER_KEY, notice)).toEqual({
      signingKey: OTHER_KEY,
      signingKeyOld: null,
    });
    expect(said.map((s) => s.msg)).toEqual(["signing_key_file_ignored"]);
    expect(readFileSync(join(dir, "signing.key"), "utf8")).toBe("nonsense");
  });

  test("set to another key while the file is there: the new key signs, and what the file's key signed checks out only while the file holds it, with no restart", () => {
    const dir = folder();
    const { said, notice } = noticed();
    const moved = resolveSigningKey(dir, OTHER_KEY, notice);
    expect(moved).toEqual({
      signingKey: OTHER_KEY,
      signingKeyOld: { key: FILE_KEY, path: join(dir, "signing.key") },
    });
    expect(said.map((s) => s.msg)).toEqual(["signing_key_file_differs"]);
    expect(JSON.stringify(said)).not.toContain(FILE_KEY);
    expect(JSON.stringify(said)).not.toContain(OTHER_KEY);

    // Links signed before the move: an email's stop link and a download address.
    const before = makePortico({ config: { signingKey: FILE_KEY } });
    const stop = new URL(before.mail.stopUrl("robert@example.com")).searchParams.get("t")!;
    const until = String(T0.getTime() + 10 * 60_000);
    const sig = createHmac("sha256", FILE_KEY)
      .update(`file:get:w1:f1:${new Date(Number(until)).toISOString()}`)
      .digest("hex");
    expect(before.files.signed("get", "w1", "f1", until, sig)).toBe(true);

    const after = makePortico({ config: moved });
    expect(after.mail.stopTarget(stop)).toBe("robert@example.com");
    expect(after.files.signed("get", "w1", "f1", until, sig)).toBe(true);
    // What it signs from now on is under the new key.
    const fresh = new URL(after.mail.stopUrl("maya@example.com")).searchParams.get("t")!;
    expect(verifySigned(OTHER_KEY, "mail-stop", fresh)).toEqual({ email: "maya@example.com" });
    expect(verifySigned(FILE_KEY, "mail-stop", fresh)).toBeNull();

    // The file deleted by hand, as the notice says: the same running Portico refuses the old key at once.
    rmSync(join(dir, "signing.key"));
    expect(after.mail.stopTarget(stop)).toBeNull();
    expect(after.files.signed("get", "w1", "f1", until, sig)).toBe(false);
    expect(after.mail.stopTarget(fresh)).toBe("maya@example.com");
    // A file put back with another key in it doesn't bring the old key back either.
    writeFileSync(join(dir, "signing.key"), `${"d".repeat(64)}\n`);
    expect(after.mail.stopTarget(stop)).toBeNull();
    expect(after.files.signed("get", "w1", "f1", until, sig)).toBe(false);
  });

  test("a passkey challenge signed with the old key checks out only while the file holds it", async () => {
    const dir = folder();
    const p = makePortico({ config: resolveSigningKey(dir, OTHER_KEY, () => {}) });
    const app = new Hono();
    app.get("/", (c) => {
      try {
        return c.text(takePasskeyChallenge(c, p, "add", null));
      } catch {
        return c.text("refused", 400);
      }
    });
    const value = sign(FILE_KEY, "passkey-add", {
      challenge: "abc",
      personId: null,
      expiresAt: T0.getTime() + 60_000,
    });
    const take = async () =>
      (await app.request("/", { headers: { cookie: `portico_passkey=${value}` } })).text();
    expect(await take()).toBe("abc");
    rmSync(join(dir, "signing.key"));
    expect(await take()).toBe("refused");
  });

  test("loadConfig: a new install with the setting makes its data folder and no signing.key, and the server starts there", async () => {
    const dir = join(folder(null), "new", "data");
    const config = loadConfig(
      {
        PORTICO_SECRETS_KEY: TEST_SECRETS_KEY,
        PORTICO_DATA_DIR: dir,
        PORTICO_SIGNING_KEY: OTHER_KEY,
      },
      () => {},
    );
    expect(existsSync(dir)).toBe(true);
    expect(existsSync(join(dir, "signing.key"))).toBe(false);
    expect(config.startWarnings).toEqual([]);
    const running = startServer(config, { port: 0 });
    try {
      expect((await fetch(`http://localhost:${running.port}/healthz`)).status).toBe(200);
      expect(existsSync(join(dir, "portico.db"))).toBe(true);
    } finally {
      running.stop();
    }
    expect(existsSync(join(dir, "signing.key"))).toBe(false);
  });

  test("loadConfig: an existing install keeps its file's key before and after the setting is set", () => {
    const dir = folder();
    const env = { PORTICO_SECRETS_KEY: TEST_SECRETS_KEY, PORTICO_DATA_DIR: dir };
    const { said, notice } = noticed();
    // Each start keeps the names of its notices, for /healthz.
    expect(loadConfig(env, notice)).toMatchObject({
      signingKey: FILE_KEY,
      signingKeyOld: null,
      startWarnings: ["signing_key_in_data_folder"],
    });
    expect(loadConfig({ ...env, PORTICO_SIGNING_KEY: FILE_KEY }, notice)).toMatchObject({
      signingKey: FILE_KEY,
      signingKeyOld: null,
      startWarnings: ["signing_key_file_left"],
    });
    expect(said.map((s) => s.msg)).toEqual(["signing_key_in_data_folder", "signing_key_file_left"]);
    // Without the secrets key nothing is made, as before.
    const empty = folder(null);
    expect(() =>
      loadConfig({ PORTICO_DATA_DIR: empty, PORTICO_SIGNING_KEY: FILE_KEY }, notice),
    ).toThrow(ConfigError);
    expect(existsSync(join(empty, "signing.key"))).toBe(false);
  });
});
