import type { PorticoConfig } from "./core/types";
import { LIMITS, MAX_BODY_BYTES } from "./core/limits";
import { ConfigError } from "./config";
import { SECRETS_KEY_MISSING } from "./core/secrets";
import { openDb } from "./db";
import { log } from "./log";
import { createPortico, type Portico } from "./portico";

export interface RunningServer {
  port: number;
  portico: Portico;
  stop(): void;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** The one way Portico runs: the directory database and each workspace's content in the data folder, one address. */
export function startServer(config: PorticoConfig, opts: { port?: number } = {}): RunningServer {
  // Before the database is opened or made: nothing starts without the key that encrypts what Portico stores.
  if (config.secretsKey === null) throw new ConfigError([SECRETS_KEY_MISSING]);
  const db = openDb(config.dbPath, (msg, fields) => log("info", msg, fields));
  const portico = createPortico(config, { db });
  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({
      port: opts.port ?? config.port,
      // Every interface unless PORTICO_LISTEN_HOST names one address.
      ...(config.listenHost !== null ? { hostname: config.listenHost } : {}),
      fetch: portico.app.fetch,
      // A backstop above jsonBodyLimit. With files in the data folder, uploads come through Portico, so the backstop
      // rises to the file limit and every route but /files keeps the old one (see buildApp).
      maxRequestBodySize: portico.files.takesUploads
        ? LIMITS.maxFileMb * 1024 * 1024 + MAX_BODY_BYTES
        : MAX_BODY_BYTES * 2,
      // Above the streams' heartbeat (25 s), so quiet live streams aren't cut. Bun's default is 10 s.
      idleTimeout: 60,
    });
  } catch (err) {
    // E.g. the port is in use: release the databases before the error reaches the CLI.
    portico.close();
    db.close();
    throw err;
  }

  portico.sweepMinute();
  portico.sweepDaily();
  // Old rows come under the secrets key while the server already answers; what the pass found is in the log.
  void portico.secretsReady;
  const minuteTimer = setInterval(() => portico.sweepMinute(), MINUTE_MS);
  const dailyTimer = setInterval(() => {
    portico.sweepDaily();
    portico.sweepBackups();
  }, DAY_MS);
  // The copies made before an upgrade go only once this start has served for an hour (see sweepBackups).
  const backupTimer = setTimeout(() => portico.sweepBackups(), HOUR_MS);

  const port = server.port as number;
  log("info", "portico_started", {
    port,
    public_url: portico.settings.publicUrl(),
    setup_done: portico.settings.setupDone(),
  });

  return {
    port,
    portico,
    stop() {
      clearInterval(minuteTimer);
      clearInterval(dailyTimer);
      clearTimeout(backupTimer);
      server.stop(true);
      portico.close();
      db.close();
    },
  };
}
