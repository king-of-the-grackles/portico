import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { SECRETS_KEY_HELP, SECRETS_KEY_MISSING, secretsKeyBytes } from "./core/secrets";
import { log } from "./log";
import type { OldSigningKey } from "./core/old-signing-key";
import { REVIEW_TOKEN_MIN_CHARS } from "./core/feedback";
import { LIMITS } from "./core/limits";
import { cleanPublicUrl } from "./core/settings";
import type { AnalyticsConfig, BucketConfig, MailConfig, PorticoConfig } from "./core/types";

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Invalid configuration:\n- ${problems.join("\n- ")}`);
    this.name = "ConfigError";
  }
}

/** Not 8787 (Claude Code's fakechat channel demo) or 8788 (the Channels webhook example). */
export const DEFAULT_PORT = 8790;
export const DEFAULT_DATA_DIR = "./data";
const DB_FILE = "portico.db";
const SIGNING_KEY_FILE = "signing.key";

type Env = Record<string, string | undefined>;

/** Settings from before Portico had one data folder, and what replaces each. */
const RETIRED: Record<string, string> = {
  PORTICO_DB_PATH: "PORTICO_DB_PATH is no longer read. Set PORTICO_DATA_DIR to the data folder: the database is portico.db inside it.",
  PORTICO_HOSTED_DOMAIN:
    "PORTICO_HOSTED_DOMAIN is no longer read. Set PORTICO_PUBLIC_URL to the address people open, and PORTICO_DATA_DIR to the data folder.",
  PORTICO_HOSTED_DATA: "PORTICO_HOSTED_DATA is no longer read. Set PORTICO_DATA_DIR to the data folder.",
};

/** The most PORTICO_JOIN_STARTS_PER_ADDRESS can raise the join limit to: still a limit, even on a test deployment. */
export const JOIN_STARTS_MAX = 1000;

/**
 * Everything is optional: PORT, PORTICO_LISTEN_HOST (every interface unless set), PORTICO_DATA_DIR (default ./data), PORTICO_PUBLIC_URL, PORTICO_PLUGIN_SOURCE,
 * PORTICO_WEBHOOKS_ALLOW_PRIVATE, PORTICO_SECRETS_KEY (optional here, required to serve: see loadConfig), the bucket for files, email through Resend, and PORTICO_DESCOPE_PROJECT_ID, which
 * switches sign-in from this server's own passwords to Descope, and PORTICO_POSTHOG_KEY, which turns product analytics on. PORTICO_SIGNING_KEY is checked here; the data
 * folder's signing key, when that setting is missing, is passed in, so this stays free of file access (see loadConfig).
 */
export function parseEnv(env: Env, signingKey: string): PorticoConfig {
  const problems: string[] = [];
  for (const [name, problem] of Object.entries(RETIRED)) if (env[name]?.trim()) problems.push(problem);
  const port = env.PORT?.trim() ? Number(env.PORT) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push(`PORT "${env.PORT}" is not a valid port`);
  // An address, not a name: Bun listens on only one of the addresses a name has (localhost: ::1 alone, here).
  const listenHost = env.PORTICO_LISTEN_HOST?.trim() || null;
  if (listenHost !== null && isIP(listenHost) === 0) problems.push(`PORTICO_LISTEN_HOST "${listenHost}" must be an IP address, such as 127.0.0.1`);
  let publicUrl: string | null = null;
  const rawUrl = env.PORTICO_PUBLIC_URL?.trim();
  if (rawUrl) {
    publicUrl = cleanPublicUrl(rawUrl);
    if (!publicUrl) {
      problems.push(
        `PORTICO_PUBLIC_URL "${rawUrl}" must be an https:// address (http:// is allowed only for localhost and 127.0.0.1)`,
      );
    }
  }
  const retiredHosts = (env.PORTICO_RETIRED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== "");
  for (const host of retiredHosts) {
    if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)) {
      problems.push(`PORTICO_RETIRED_HOSTS lists host names separated by commas, such as old.portico.example: "${host}" is not one`);
    } else if (publicUrl !== null && new URL(publicUrl).hostname === host) {
      problems.push(`PORTICO_RETIRED_HOSTS can't list ${host}: PORTICO_PUBLIC_URL says this server answers there`);
    }
  }
  const descopeProjectId = env.PORTICO_DESCOPE_PROJECT_ID?.trim() || null;
  if (descopeProjectId !== null && !/^[A-Za-z0-9]{8,64}$/.test(descopeProjectId)) {
    problems.push("PORTICO_DESCOPE_PROJECT_ID must be a Descope project ID: letters and digits only");
  }
  const secretsKey = env.PORTICO_SECRETS_KEY?.trim() || null;
  const secretsKeyOld = env.PORTICO_SECRETS_KEY_OLD?.trim() || null;
  // Never the value itself in a message: a key that is nearly right is still most of a key.
  for (const [name, value] of [["PORTICO_SECRETS_KEY", secretsKey], ["PORTICO_SECRETS_KEY_OLD", secretsKeyOld]] as const) {
    if (value !== null && !secretsKeyBytes(value)) problems.push(`${name} must be 32 random bytes as base64. ${SECRETS_KEY_HELP}`);
  }
  if (secretsKey !== null && secretsKey === secretsKeyOld) {
    problems.push("PORTICO_SECRETS_KEY_OLD is the same key as PORTICO_SECRETS_KEY. Set PORTICO_SECRETS_KEY to a new key, or remove PORTICO_SECRETS_KEY_OLD.");
  }
  const signingKeySetting = env.PORTICO_SIGNING_KEY?.trim() || null;
  // Never the value itself in a message, as for the secrets key.
  if (signingKeySetting !== null && !validSigningKey(signingKeySetting)) problems.push(`PORTICO_SIGNING_KEY must be a signing key. ${SIGNING_KEY_HELP}`);
  const onOff = (name: string, fallback: boolean): boolean => {
    const raw = env[name]?.trim().toLowerCase();
    if (!raw) return fallback;
    if (raw !== "on" && raw !== "off") problems.push(`${name} must be on or off`);
    return raw !== "off";
  };
  const clientDocuments = onOff("PORTICO_CLIENT_DOCUMENTS", true);
  const contentEncryption = onOff("PORTICO_CONTENT_ENCRYPTION", true);
  const fileEncryption = onOff("PORTICO_FILE_ENCRYPTION", contentEncryption);
  if (fileEncryption && !contentEncryption) problems.push("PORTICO_FILE_ENCRYPTION can't be on while PORTICO_CONTENT_ENCRYPTION is off");
  const feedbackReviewToken = env.PORTICO_FEEDBACK_REVIEW_TOKEN?.trim() || null;
  if (feedbackReviewToken !== null && (feedbackReviewToken.length < REVIEW_TOKEN_MIN_CHARS || /\s/.test(feedbackReviewToken))) {
    problems.push(`PORTICO_FEEDBACK_REVIEW_TOKEN must be a random value of at least ${REVIEW_TOKEN_MIN_CHARS} characters, without spaces`);
  }
  let joinStartsPerClient: number = LIMITS.consentStartsPerClient;
  const rawJoinStarts = env.PORTICO_JOIN_STARTS_PER_ADDRESS?.trim();
  if (rawJoinStarts) {
    joinStartsPerClient = Number(rawJoinStarts);
    if (!/^\d+$/.test(rawJoinStarts) || joinStartsPerClient < 1 || joinStartsPerClient > JOIN_STARTS_MAX) {
      problems.push(`PORTICO_JOIN_STARTS_PER_ADDRESS must be a whole number from 1 to ${JOIN_STARTS_MAX}`);
    }
  }
  const files = bucketConfig(env, problems);
  const mail = mailConfig(env, problems, publicUrl ? `Portico <invites@mail.${new URL(publicUrl).hostname}>` : null);
  const analytics = analyticsConfig(env, problems);
  const operatorEmail = env.PORTICO_OPERATOR_EMAIL?.trim() || null;
  if (operatorEmail !== null && !/^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/.test(operatorEmail)) {
    problems.push("PORTICO_OPERATOR_EMAIL must be one email address, such as ops@portico.example");
  }
  if (problems.length > 0) throw new ConfigError(problems);
  const dataDir = env.PORTICO_DATA_DIR?.trim() || DEFAULT_DATA_DIR;
  return {
    port,
    listenHost,
    dbPath: join(dataDir, DB_FILE),
    dataDir,
    pluginSource: env.PORTICO_PLUGIN_SOURCE?.trim() || null,
    publicUrl,
    signingKey: signingKey || signingKeySetting || "",
    signingKeyOld: null,
    signingKeySetting,
    secretsKey,
    secretsKeyOld,
    clientDocuments,
    contentEncryption,
    fileEncryption,
    webhooksAllowPrivate: env.PORTICO_WEBHOOKS_ALLOW_PRIVATE?.trim() === "1",
    retiredHosts,
    feedbackReviewToken,
    joinStartsPerClient,
    commit: env.PORTICO_COMMIT?.trim() || "unknown",
    startWarnings: [],
    files,
    mail,
    operatorEmail,
    descopeProjectId,
    analytics,
  };
}

/**
 * Product analytics through PostHog, only when PORTICO_POSTHOG_KEY is set. PORTICO_POSTHOG_ENV must then say which
 * deployment this is, so dev events never count as production's. The key's value is never put in a message.
 */
function analyticsConfig(env: Env, problems: string[]): AnalyticsConfig | null {
  const key = env.PORTICO_POSTHOG_KEY?.trim();
  if (!key) return null;
  const environment = env.PORTICO_POSTHOG_ENV?.trim();
  if (environment !== "prod" && environment !== "dev") problems.push("PORTICO_POSTHOG_ENV must be prod or dev when PORTICO_POSTHOG_KEY is set");
  const rawHost = env.PORTICO_POSTHOG_HOST?.trim() || "https://us.i.posthog.com";
  let host: string | null = null;
  try {
    const url = new URL(rawHost);
    if (url.protocol === "https:" && url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password) host = url.origin;
  } catch {
    // Not an address at all.
  }
  if (host === null) problems.push(`PORTICO_POSTHOG_HOST "${rawHost}" must be an https:// address with no path, such as https://us.i.posthog.com`);
  if (host === null || (environment !== "prod" && environment !== "dev")) return null;
  return { key, host, environment };
}

/**
 * Email through Resend, only when PORTICO_RESEND_API_KEY is set. PORTICO_MAIL_FROM names the sender, on a domain
 * verified with Resend; with a public URL it defaults to invites@mail.<the URL's host>. PORTICO_RESEND_WEBHOOK_SECRET is the signing
 * secret of the Resend webhook that reports bounces and complaints to /api/mail/resend.
 */
function mailConfig(env: Env, problems: string[], defaultFrom: string | null): MailConfig | null {
  const apiKey = env.PORTICO_RESEND_API_KEY?.trim();
  if (!apiKey) return null;
  const from = env.PORTICO_MAIL_FROM?.trim() || defaultFrom;
  if (!from || !/^[^<>\r\n]*<?[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+>?$/.test(from)) {
    problems.push("PORTICO_MAIL_FROM must name the sender, such as Portico <invites@mail.portico.example>");
    return null;
  }
  return { apiKey, from, webhookSecret: env.PORTICO_RESEND_WEBHOOK_SECRET?.trim() || null };
}

/**
 * The bucket for files, only when PORTICO_FILES_BUCKET names one. The endpoint, region and key fall back to the names
 * `fly storage create` and AWS set: AWS_ENDPOINT_URL_S3, AWS_REGION, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY.
 * Without a bucket, files live in the data folder.
 */
function bucketConfig(env: Env, problems: string[]): BucketConfig | null {
  const pick = (...names: string[]) => names.map((name) => env[name]?.trim()).find((value) => value) ?? null;
  const bucket = pick("PORTICO_FILES_BUCKET");
  if (!bucket) return null;
  const accessKeyId = pick("PORTICO_FILES_ACCESS_KEY_ID", "AWS_ACCESS_KEY_ID");
  const secretAccessKey = pick("PORTICO_FILES_SECRET_ACCESS_KEY", "AWS_SECRET_ACCESS_KEY");
  if (!accessKeyId || !secretAccessKey) {
    problems.push(
      `The bucket "${bucket}" needs a key: PORTICO_FILES_ACCESS_KEY_ID and PORTICO_FILES_SECRET_ACCESS_KEY (or the AWS_ names)`,
    );
    return null;
  }
  return {
    bucket,
    endpoint: pick("PORTICO_FILES_ENDPOINT", "AWS_ENDPOINT_URL_S3"),
    region: pick("PORTICO_FILES_REGION", "AWS_REGION"),
    accessKeyId,
    secretAccessKey,
  };
}

/** How to make a signing key, or move the data folder's one, said wherever a missing or unusable one is reported. */
export const SIGNING_KEY_HELP =
  "To move the key a Portico server already has, set PORTICO_SIGNING_KEY to the contents of signing.key in the data folder, " +
  "restart, then delete the file. For a new server, make one with `openssl rand -hex 32`. Keep it where the server's " +
  "settings are kept, never in the data folder.";

/** The data folder's key as signing.key holds it (64 hex characters), or a key made like the secrets key (32 bytes, base64). */
function validSigningKey(key: string): boolean {
  return /^[a-f0-9]{64}$/.test(key) || secretsKeyBytes(key) !== null;
}

/** The data folder's signing key, made on first start: 32 random bytes as hex, readable only by this account. */
export function ensureSigningKey(dataDir: string): string {
  const key = readSigningKeyFile(dataDir);
  if (key !== null) return key;
  mkdirSync(dataDir, { recursive: true });
  const made = randomBytes(32).toString("hex");
  writeFileSync(signingKeyPath(dataDir), `${made}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(signingKeyPath(dataDir), 0o600);
  return made;
}

export function signingKeyPath(dataDir: string): string {
  return join(dataDir, SIGNING_KEY_FILE);
}

/** The key in the data folder's signing.key, or null when there is no such file. Throws for a file that isn't one. */
function readSigningKeyFile(dataDir: string): string | null {
  const path = signingKeyPath(dataDir);
  if (!existsSync(path)) return null;
  const key = readFileSync(path, "utf8").trim();
  if (/^[a-f0-9]{64}$/.test(key)) return key;
  throw new ConfigError([`${path} isn't a Portico signing key. Move it aside and start again to make a new one.`]);
}

/** What a start says about where its signing key came from. Names the file, never a key. */
export type SigningKeyNotice = (msg: string, fields: Record<string, unknown>) => void;

/**
 * The signing key a server starts with. PORTICO_SIGNING_KEY when set; until then, the data folder's signing.key, made
 * on first start as before, with a notice at each start that the key should move. Moving it: set PORTICO_SIGNING_KEY
 * to the file's key and restart. Every link and cookie signed before still checks out, since the key is the same.
 * Deleting the file is the last step, done by hand: Portico never deletes it. While the file is there beside a
 * PORTICO_SIGNING_KEY that holds another key, what the file's key signed still checks out (signingKeyOld), so a new
 * key can take over without cutting off the links sent before. Deleting the file ends that at once, without a
 * restart: each check reads the file again (oldKeyStillHeld).
 */
export function resolveSigningKey(
  dataDir: string,
  setting: string | null,
  notice: SigningKeyNotice,
): { signingKey: string; signingKeyOld: OldSigningKey | null } {
  const path = signingKeyPath(dataDir);
  if (setting === null) {
    const key = ensureSigningKey(dataDir);
    notice("signing_key_in_data_folder", {
      path,
      next: "Set PORTICO_SIGNING_KEY to the key in this file where the server's settings are kept, restart, then delete the file.",
    });
    return { signingKey: key, signingKeyOld: null };
  }
  let file: string | null;
  try {
    file = readSigningKeyFile(dataDir);
  } catch {
    notice("signing_key_file_ignored", { path, next: "PORTICO_SIGNING_KEY is set and this file isn't a signing key: delete the file." });
    return { signingKey: setting, signingKeyOld: null };
  }
  if (file === null) return { signingKey: setting, signingKeyOld: null };
  if (file === setting) {
    notice("signing_key_file_left", { path, next: "PORTICO_SIGNING_KEY holds this file's key now: delete the file." });
    return { signingKey: setting, signingKeyOld: null };
  }
  notice("signing_key_file_differs", {
    path,
    next: "PORTICO_SIGNING_KEY holds another key. Links and cookies the file's key signed work only while the file is there: deleting it ends them at once, with no restart.",
  });
  return { signingKey: setting, signingKeyOld: { key: file, path } };
}

/**
 * The address a cloud platform gives Portico, when Portico runs on one: Render's RENDER_EXTERNAL_URL, or
 * https://<app>.fly.dev from Fly's FLY_APP_NAME. Null elsewhere.
 */
export function platformUrl(env: Env): string | null {
  const render = env.RENDER_EXTERNAL_URL?.trim();
  if (render) return cleanPublicUrl(render);
  const fly = env.FLY_APP_NAME?.trim();
  if (fly && /^[a-z0-9]+(-[a-z0-9]+)*$/i.test(fly)) return `https://${fly.toLowerCase()}.fly.dev`;
  return null;
}

/**
 * The address host-side commands (setup, doctor) put in links: PORTICO_PUBLIC_URL, else the URL confirmed at setup,
 * else the platform's address, else this computer's own.
 */
export function hostUrl(config: Pick<PorticoConfig, "publicUrl" | "port">, env: Env, saved: string | null): string {
  return config.publicUrl ?? saved ?? platformUrl(env) ?? `http://localhost:${config.port}`;
}

/**
 * The config a server starts with, from the environment, with the data folder, made if missing, and the signing key:
 * PORTICO_SIGNING_KEY, or else the data folder's signing.key, made if missing (see resolveSigningKey). Refused without
 * PORTICO_SECRETS_KEY, before anything is made. The names of the notices it gave are kept as startWarnings.
 */
export function loadConfig(env: Env = process.env, notice: SigningKeyNotice = (msg, fields) => log("warn", msg, fields)): PorticoConfig {
  const config = parseEnv(env, "");
  if (config.secretsKey === null) throw new ConfigError([SECRETS_KEY_MISSING]);
  // The data folder is made here, whatever the signing key comes from: a new install with PORTICO_SIGNING_KEY makes no
  // signing.key, and the database is opened in this folder next.
  mkdirSync(config.dataDir, { recursive: true });
  const startWarnings: string[] = [];
  const signingKey = resolveSigningKey(config.dataDir, config.signingKeySetting, (msg, fields) => {
    if (!startWarnings.includes(msg)) startWarnings.push(msg);
    notice(msg, fields);
  });
  // An address for alerts and no way to email: said at the start and in /healthz, since no alert will ever say it.
  if (config.operatorEmail !== null && config.mail === null) {
    startWarnings.push("operator_email_without_mail");
    notice("operator_email_without_mail", { next: "PORTICO_OPERATOR_EMAIL is set and PORTICO_RESEND_API_KEY isn't: no alert is emailed until both are." });
  }
  return { ...config, ...signingKey, startWarnings };
}
