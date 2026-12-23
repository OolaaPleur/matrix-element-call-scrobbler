// matrix-element-call-scrobbler: scrobbles the music bot's tracks to Last.fm for linked room members.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ScrobblerBot } from "./bot.ts";
import { ConfigError, DATA_DIR, ROOT, SDK_DIR, loadConfig } from "./config.ts";
import { LastFm } from "./lastfm.ts";
import {
  credentialsExist, credentialsPath, installProcessGuards, makeLogger, openSession, setLogFile, setupLogging,
} from "./matrix.ts";
import { Storage } from "./storage.ts";

const log = makeLogger("main");

setupLogging();
setLogFile(join(process.env["SCROBBLER_LOG_DIR"] ?? join(ROOT, "logs"), "scrobbler.log"));

let shuttingDown = false;
let bot: ScrobblerBot | null = null;
let storage: Storage | null = null;

async function shutdown(code: number, reason: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`shutting down: ${reason}`);
  setTimeout(() => process.exit(code || 1), 20000).unref();
  try {
    await bot?.stop();
  } catch (e) {
    log.error("error while stopping", e);
  }
  storage?.close();
  log.info("Shut down");
  process.exit(code);
}

installProcessGuards(() => void shutdown(1, "uncaught exception"));
process.on("SIGTERM", () => void shutdown(0, "SIGTERM"));
process.on("SIGINT", () => void shutdown(0, "SIGINT"));

/** Why the bot can't start without a login, and what to type. After an upgrade from the Python version it says so. */
function noLoginMessage(): string {
  const docker = Boolean(process.env["BOT_IN_DOCKER"]);
  const setup = docker ? "docker compose run --rm -it scrobbler node src/setup.ts" : "node src/setup.ts";
  let python = existsSync(join(DATA_DIR, "crypto_store"));
  try {
    python ||= typeof JSON.parse(readFileSync(join(DATA_DIR, "credentials.json"), "utf8")).access_token === "string";
  } catch { /* no such file: a new install */ }
  if (!python) return `No login at ${credentialsPath(SDK_DIR)}. Run the setup first: ${setup} (see the README).`;
  return [
    "This is version 2 of the bot, and its data is from version 1 (Python).",
    "Nothing is lost: settings, linked Last.fm accounts and the scrobble queue are kept.",
    "Run the setup first, once (it asks for the bot's password):",
    "",
    ...(docker ? ["  docker compose down", `  ${setup}`, "  docker compose up -d"] : ["  (stop the bot)", `  ${setup}`, "  (start the bot)"]),
    "",
    "Details, and how to stay on version 1: README, \"Upgrading from the Python version\".",
  ].join("\n");
}

async function main(): Promise<void> {
  // 78 (EX_CONFIG): systemd must not restart-loop on something only the user can fix (RestartPreventExitStatus=78)
  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    log.error(e instanceof ConfigError ? e.message : "bad configuration", e instanceof ConfigError ? undefined : e);
    return void (await shutdown(78, "configuration"));
  }
  if (!credentialsExist(SDK_DIR)) {
    log.error(noLoginMessage());
    return void (await shutdown(78, "not logged in"));
  }

  storage = new Storage(cfg.dbPath, cfg.encryptionKey);
  storage.open();
  const matrix = openSession(SDK_DIR, process.env["MATRIX_HOMESERVER"]);
  matrix.onFatal = (reason) => void shutdown(78, reason); // 401: restarting cannot help, log in again
  const delays = process.env["SCROBBLER_DECRYPT_RETRY_DELAYS"];
  bot = new ScrobblerBot(matrix, cfg, storage, new LastFm(cfg.lastfmApiKey, cfg.lastfmSharedSecret), {
    dataDir: DATA_DIR,
    ...(delays ? { decryptRetryDelays: delays.split(",").map(Number) } : {}),
  });
  await bot.start();
}

main().catch((e) => {
  log.error("startup failed", e);
  void shutdown(1, "startup failed");
});
