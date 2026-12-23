// Settings: data/credentials.json (written by setup: Last.fm keys, storage key, user IDs; the Python
// bot's own file, kept as it is so a rollback keeps working) plus the optional config/config.toml.
// The Matrix login of this bot lives apart, in data/bot-sdk/credentials.json (see matrix.ts).
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { makeLogger } from "./matrix.ts";
import { parseToml, type TomlTable } from "./toml.ts";

const log = makeLogger("config");

export const ROOT = resolve(import.meta.dirname, "..");
export const DATA_DIR = process.env["SCROBBLER_DATA_DIR"] ?? join(ROOT, "data");
/** The SDK's own state (login, crypto store, sync token), next to the Python bot's files. */
export const SDK_DIR = join(DATA_DIR, "bot-sdk");
export const CREDENTIALS_FILE = join(DATA_DIR, "credentials.json");
export const CONFIG_FILE = process.env["SCROBBLER_CONFIG"] ?? join(ROOT, "config", "config.toml");

export type Stored = Record<string, unknown>;

export function loadStored(file = CREDENTIALS_FILE): Stored {
  try {
    const d = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return typeof d === "object" && d !== null && !Array.isArray(d) ? (d as Stored) : {};
  } catch {
    return {};
  }
}

/** Write readable by the owner only; the file never exists with wider permissions. */
export function saveStored(data: Stored, file = CREDENTIALS_FILE): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, JSON.stringify(data, null, 2));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export class ConfigError extends Error {}

export interface Config {
  lastfmApiKey: string;
  lastfmSharedSecret: string;
  encryptionKey: string;
  dbPath: string;
  autoAcceptRoomInvitesFrom: string[];
  recoveryLookbackHours: number;
  abandonedPlayGraceSeconds: number;
  queueDrainIntervalSeconds: number;
  abandonedSweepIntervalSecs: number;
  sourcesAllowed: string[];
  sourcesDenied: string[];
  emittersAllowedUserIds: string[];
  qualityRequireHigh: boolean;
}

function table(v: unknown): TomlTable {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as TomlTable) : {};
}

export function loadConfig(configPath = CONFIG_FILE, stored: Stored = loadStored()): Config {
  const data = existsSync(configPath) ? parseToml(readFileSync(configPath, "utf8")) : {};
  const owners = Array.isArray(stored["owners"]) ? (stored["owners"] as string[]) : [];
  const bh = table(data["behavior"]);
  const src = table(data["sources"]);
  const em = table(data["emitters"]);
  const ql = table(data["quality"]);
  const dbPathSetting = table(data["storage"])["db_path"];
  // default: next to the rest of the bot's data; a path from the config is relative to the install folder, like in the Python version
  const dbPath = typeof dbPathSetting === "string" ? dbPathSetting : join(DATA_DIR, "scrobbler.db");

  const cfg: Config = {
    lastfmApiKey: String(stored["lastfm_api_key"] ?? ""),
    lastfmSharedSecret: String(stored["lastfm_shared_secret"] ?? ""),
    encryptionKey: String(stored["encryption_key"] ?? ""),
    dbPath: isAbsolute(dbPath) ? dbPath : resolve(ROOT, dbPath),
    autoAcceptRoomInvitesFrom: (bh["auto_accept_room_invites_from"] ?? owners) as string[],
    recoveryLookbackHours: Number(bh["recovery_lookback_hours"] ?? 6),
    abandonedPlayGraceSeconds: Number(bh["abandoned_play_grace_seconds"] ?? 60),
    queueDrainIntervalSeconds: Number(bh["queue_drain_interval_seconds"] ?? 30),
    abandonedSweepIntervalSecs: Number(bh["abandoned_sweep_interval_secs"] ?? 300),
    sourcesAllowed: (src["allowed"] ?? ["*"]) as string[],
    sourcesDenied: (src["denied"] ?? []) as string[],
    emittersAllowedUserIds: (em["allowed_user_ids"] ?? stored["music_bots"] ?? ["*"]) as string[],
    qualityRequireHigh: Boolean(ql["require_high"] ?? false),
  };
  if (cfg.sourcesAllowed.length === 0) log.warn("config [sources] allowed is empty — scrobbler will never scrobble anything");

  const missing = [
    ["lastfm_api_key", cfg.lastfmApiKey], ["lastfm_shared_secret", cfg.lastfmSharedSecret], ["encryption_key", cfg.encryptionKey],
  ].filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) {
    throw new ConfigError(`Missing in data/credentials.json: ${missing.join(", ")}. Run the setup first: ${process.env["BOT_IN_DOCKER"] ? "docker compose run --rm -it scrobbler node src/setup.ts" : "node src/setup.ts"} (see the README).`);
  }
  return cfg;
}
