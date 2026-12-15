// First-time setup of the scrobbler, in one run (port of scripts/setup.py), and the upgrade from the Python
// version. Asks for everything the bot needs and keeps it in data/credentials.json (mode 600), so the
// config is optional and holds no secrets:
//
// 1. the bot's Matrix login: logs in once with the password (not stored) as a NEW device and keeps the
//    session, device keys and crypto store in data/bot-sdk/. Upgrading from the Python version
//    (data/credentials.json + data/crypto_store, no data/bot-sdk/) logs in the same account as another device,
//    leaves every Python file as it is, and signs the new device with the old cross-signing keys;
// 2. your Matrix user ID: the bot joins rooms you invite it to (Enter to skip, more users in the config);
// 3. the music bot's user ID (whose track events are scrobbled);
// 4. the Last.fm API key and shared secret;
// 5. the key that encrypts the Last.fm sessions in the database (new, or the one of an earlier install
//    whose scrobbler.db you keep);
// 6. cross-signing: signs the new device with the account's keys (data/cross_signing_keys.json; or asks
//    for the recovery key from Element and restores them), so users see a trusted bot without comparing emoji.
//
// Safe to run again: done steps are skipped, an interrupted run carries on with the same device instead of
// creating another. When everything is done, it offers to change the answers. Stop the bot first.
//
//   docker compose run --rm -it scrobbler node src/setup.ts
//   node src/setup.ts                       (without Docker)
//
// The password is asked on the terminal; for a script, give it in SCROBBLER_BOT_PASSWORD or on stdin.
import { existsSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import {
  ALLOW_RESET_ENV, KEYS_FILE, ensureCrossSigning, queryServer, verifyDeviceSig, loadLocalKeys,
} from "./cross_signing.ts";
import {
  CONFIG_FILE, CREDENTIALS_FILE, DATA_DIR, SDK_DIR, loadStored, saveStored, type Stored,
} from "./config.ts";
import { Fernet } from "./fernet.ts";
import {
  credentialsExist, credentialsPath, errText, loadCredentials, passwordLogin, saveCredentials, setupLogging, uploadDeviceKeys,
  type Credentials,
} from "./matrix.ts";
import { ask } from "./prompt.ts";
import { Abort, restore } from "./restore_keys.ts";
import { parseToml } from "./toml.ts";
import { readFileSync } from "node:fs";

const DEVICE_NAME = process.env["SCROBBLER_DEVICE_NAME"] ?? "scrobbler";
const INDENT = "   ";
const say = (t: string): void => console.log(INDENT + t);
let worked = false; // a step did something on this run
let keysSkipped = false; // the recovery key was skipped: setup isn't complete
const done = (t: string): void => { worked = true; console.log(`${INDENT}✓ ${t}`); };
const already = (t: string): void => console.log(`${INDENT}✓ ${t}`);
const fail = (t: string): never => { throw new Abort(t); };
const yes = async (prompt: string): Promise<boolean> => ["y", "yes"].includes((await ask(`${INDENT}${prompt} [y/N]: `)).toLowerCase());

function checkUserId(v: string): string {
  if (!v.startsWith("@") || !v.includes(":") || /[ ,]/.test(v)) fail(`A full user ID is needed: @name:server (got ${JSON.stringify(v)})`);
  return v;
}
const userIds = (text: string): string[] => text.replace(/,/g, " ").split(/\s+/).filter(Boolean).map(checkUserId);

async function askRequired(prompt: string, secret = false): Promise<string> {
  const v = await ask(INDENT + prompt, secret);
  if (!v) fail("Cancelled");
  return v;
}

// ---- Matrix helpers

async function homeserverApi(homeserver: string, method: string, path: string, token?: string, body?: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
  const resp = await fetch(homeserver.replace(/\/+$/, "") + path, {
    method, signal: AbortSignal.timeout(30_000), body: body === undefined ? undefined : JSON.stringify(body),
    // Cloudflare in front of some homeservers (matrix.org) rejects unknown clients
    headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": "matrix-element-call-scrobbler", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  let data: unknown = {};
  try { data = await resp.json(); } catch { /* no body */ }
  return { status: resp.status, data: (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown> };
}

async function discoverHomeserver(serverName: string): Promise<string> {
  try {
    const r = await homeserverApi(`https://${serverName}`, "GET", "/.well-known/matrix/client");
    const base = (r.data["m.homeserver"] as { base_url?: string } | undefined)?.base_url;
    if (base) return base.replace(/\/+$/, "");
  } catch { /* fall through */ }
  return `https://${serverName}`;
}

// What belongs to the bot's account, moved aside when it changes. The database (linked Last.fm accounts,
// scrobble queue) stays.
const ACCOUNT_FILES = ["bot-sdk", "crypto_store", "device_id", KEYS_FILE];

function moveAccountFiles(): void {
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}-${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}${String(d.getSeconds()).padStart(2, "0")}`;
  const target = join(DATA_DIR, `previous-account-${stamp}`);
  const moved = existsSync(DATA_DIR) ? readdirSync(DATA_DIR).filter((f) => ACCOUNT_FILES.includes(f) || f.startsWith(`${KEYS_FILE}.stale-`)) : [];
  if (!moved.length) return;
  mkdirSync(target, { recursive: true });
  for (const f of moved) renameSync(join(DATA_DIR, f), join(target, f));
  say(`The old account's keys and device are in data/${target.split("/").pop()}/`);
}

function configOverrides(section: string, keys: string[]): string[] {
  if (!existsSync(CONFIG_FILE)) return [];
  const t = parseToml(readFileSync(CONFIG_FILE, "utf8"))[section];
  const table = typeof t === "object" && t !== null && !Array.isArray(t) ? t : {};
  return keys.filter((k) => k in table);
}

async function askIds(stored: Stored, key: string, section: string, configKey: string, empty: boolean): Promise<void> {
  if (configOverrides(section, [configKey]).length) {
    say(`${configKey} in [${section}] of the config overrides this; change it there.`);
    return;
  }
  const answer = await ask(`${INDENT}Enter to keep, ${empty ? "- for nobody, " : ""}or user IDs (space-separated): `);
  if (!answer) return;
  const ids = answer === "-" && empty ? [] : userIds(answer);
  if (!ids.length && !empty) fail("At least one user ID is needed");
  stored[key] = ids;
  saveStored(stored);
  done(ids.join(", ") || "nobody");
}

// ---- 1. login

async function passwordFor(userId: string): Promise<string> {
  const fromEnv = process.env["SCROBBLER_BOT_PASSWORD"];
  if (fromEnv) return fromEnv;
  return askRequired(`Bot's password for ${userId} (not shown, not stored): `, true);
}

async function newDevice(stored: Stored, userId: string, homeserver: string): Promise<Credentials> {
  say(`Homeserver: ${homeserver}`);
  try {
    const flows = ((await homeserverApi(homeserver, "GET", "/_matrix/client/v3/login")).data["flows"] ?? []) as { type?: string }[];
    if (!flows.some((f) => f.type === "m.login.password")) fail("This homeserver doesn't allow password login for bots (no m.login.password).");
    const password = await passwordFor(userId);
    return await passwordLogin(homeserver, userId, password, DEVICE_NAME);
  } catch (e) {
    if (e instanceof Abort) throw e;
    throw new Abort(`Login failed: ${errText(e)}`);
  } finally {
    void stored;
  }
}

function saveLogin(stored: Stored, creds: Credentials): void {
  saveCredentials(SDK_DIR, creds);
  // the settings file gets the account's name if it hasn't one (a Python install has it; its access_token stays as it was)
  if (!stored["homeserver"]) stored["homeserver"] = creds.homeserver;
  if (!stored["user_id"]) stored["user_id"] = creds.user_id;
  saveStored(stored);
  done(`Device ${creds.device_id}, saved in data/bot-sdk/`);
  if (process.env["SCROBBLER_SETUP_TEST_ABORT"] === "after-login") throw new Error("aborted after login (test)");
}

async function switchAccount(stored: Stored, creds: Credentials): Promise<Credentials> {
  const newId = await ask(`${INDENT}Enter to keep, or another account's user ID: `);
  if (!newId || newId === creds.user_id) return creds;
  checkUserId(newId);
  say("The bot's keys and device belong to its account: the old ones are moved aside and logged");
  say("out, and the next steps set up the new account. Linked Last.fm accounts stay.");
  if (!(await yes(`Switch the bot to ${newId}?`))) return creds;
  const homeserver = await discoverHomeserver(newId.split(":", 2)[1] as string);
  const fresh = await newDevice(stored, newId, homeserver);
  try {
    await homeserverApi(creds.homeserver, "POST", "/_matrix/client/v3/logout", creds.access_token, {});
    say("Old device logged out");
  } catch (e) {
    say(`Couldn't log the old device out (${errText(e)}); sign it out in Element`);
  }
  moveAccountFiles();
  delete stored["access_token"]; // the Python bot's token belonged to the old account
  delete stored["user_id"];
  delete stored["homeserver"];
  saveLogin(stored, fresh);
  await uploadDeviceKeys(SDK_DIR, fresh.homeserver);
  return fresh;
}

async function stepLogin(stored: Stored, change: boolean): Promise<Credentials> {
  console.log("1. Login");
  if (credentialsExist(SDK_DIR)) {
    const creds = loadCredentials(SDK_DIR);
    let status = 0;
    try {
      status = (await homeserverApi(creds.homeserver, "GET", "/_matrix/client/v3/account/whoami", creds.access_token)).status;
    } catch (e) {
      fail(`Can't reach ${creds.homeserver}: ${errText(e)}`);
    }
    if (status === 200) {
      already(`${change ? "Now" : "Already done"}: ${creds.user_id}, device ${creds.device_id}`);
      await uploadDeviceKeys(SDK_DIR, creds.homeserver); // a no-op, or finishes an interrupted run
      return change ? switchAccount(stored, creds) : creds;
    }
    if (status !== 401) fail(`Checking the saved login failed: HTTP ${status}`);
    say("The saved token no longer works (device logged out?), logging in again.");
    moveAccountFiles(); // the crypto store belongs to the dead device
  }

  const legacy = !credentialsExist(SDK_DIR) && (existsSync(join(DATA_DIR, "crypto_store")) || typeof stored["access_token"] === "string");
  if (legacy) {
    say("Found a Python install's data (data/credentials.json, data/crypto_store...).");
    say("The bot will log in to the same account as a new device. Nothing of the Python version is changed or");
    say("deleted, so you can go back to it; its device stays logged in until you remove it yourself (see the end).");
  }
  const userId = (typeof stored["user_id"] === "string" && stored["user_id"]) || checkUserId(await askRequired("Scrobbler bot's Matrix user ID (e.g. @scrobbler:matrix.org): "));
  const homeserver = (typeof stored["homeserver"] === "string" && stored["homeserver"]) || process.env["MATRIX_HOMESERVER"] || await discoverHomeserver(userId.split(":", 2)[1] as string);
  const creds = await newDevice(stored, userId, homeserver.replace(/\/+$/, ""));
  saveLogin(stored, creds);
  await uploadDeviceKeys(SDK_DIR, creds.homeserver);
  return creds;
}

// ---- 2-5

async function stepOwner(stored: Stored, change: boolean): Promise<void> {
  console.log("2. Room invites");
  if ("owners" in stored) {
    const owners = (stored["owners"] as string[]).join(", ") || "nobody (skipped)";
    already(`${change ? "Now" : "Already done"}: accepted from ${owners}`);
    if (change) await askIds(stored, "owners", "behavior", "auto_accept_room_invites_from", true);
    return;
  }
  const owner = await ask(`${INDENT}Your Matrix user ID; the bot joins rooms you invite it to (Enter to skip; more users: auto_accept_room_invites_from in the config): `);
  if (owner) checkUserId(owner);
  stored["owners"] = owner ? [owner] : [];
  saveStored(stored);
  if (owner) done(`Accepted from ${owner}`);
  else done("Skipped: the bot joins no room by itself; set auto_accept_room_invites_from in the config");
}

async function stepMusicBot(stored: Stored, change: boolean): Promise<void> {
  console.log("3. Music bot");
  const bots = stored["music_bots"] as string[] | undefined;
  if (bots?.length) {
    already(`${change ? "Now" : "Already done"}: scrobbling track events from ${bots.join(", ")}`);
    if (change) await askIds(stored, "music_bots", "emitters", "allowed_user_ids", false);
    return;
  }
  stored["music_bots"] = [checkUserId(await askRequired("The music bot's Matrix user ID: "))];
  saveStored(stored);
  done(`Scrobbling track events from ${(stored["music_bots"] as string[]).join(", ")}`);
}

async function stepLastfm(stored: Stored, change: boolean): Promise<void> {
  console.log("4. Last.fm");
  if (stored["lastfm_api_key"] && stored["lastfm_shared_secret"]) {
    already(`${change ? "Now" : "Already done"}: API key ${String(stored["lastfm_api_key"]).slice(0, 4)}…`);
    if (!change) return;
    say("Linked accounts belong to the API key: with another one, everyone links Last.fm again.");
    if (!(await yes("Use another API key?"))) return;
  }
  say("From your API account: https://www.last.fm/api/account/create");
  stored["lastfm_api_key"] = await askRequired("API key: ");
  stored["lastfm_shared_secret"] = await askRequired("Shared secret (not shown): ", true);
  saveStored(stored);
  done("Saved");
}

async function stepStorageKey(stored: Stored, change: boolean): Promise<void> {
  console.log("5. Storage encryption key");
  if (stored["encryption_key"]) {
    already(`Already done${change ? " (can't be changed: the linked accounts in scrobbler.db are encrypted with it)" : ""}`);
    return;
  }
  const key = await ask(`${INDENT}Enter for a new key, or paste the old one to keep an earlier scrobbler.db (not shown): `, true);
  if (key) {
    try { new Fernet(key); } catch { fail("That isn't a valid key (Fernet, 44 characters)."); }
  }
  stored["encryption_key"] = key || Fernet.generateKey();
  saveStored(stored);
  done(key ? "Old key kept" : "New key generated");
}

// ---- 6. cross-signing

async function stepCrossSigning(creds: Credentials, change: boolean): Promise<boolean> {
  console.log("6. Cross-signing");
  const hadKeys = existsSync(join(DATA_DIR, KEYS_FILE));
  if (hadKeys) {
    already("Keys found: data/cross_signing_keys.json");
    if (change && (await yes("Restore them again with the recovery key (e.g. after a reset in Element)?"))) {
      /* fall through to the restore below */
    } else {
      return await signThisDevice(creds, true);
    }
  }
  let result;
  for (;;) {
    try {
      result = await restore(creds.homeserver, creds.access_token, DATA_DIR, () => ask(`${INDENT}Recovery key from Element (not shown; Enter to skip): `, true), () => {});
      break;
    } catch (e) {
      if (!(e instanceof Abort)) throw e;
      say(e.message);
      if (!e.message.toLowerCase().includes("recovery key")) return false;
    }
  }
  if (result === "restored") {
    say("master, self-signing, user-signing: match the server");
    done("Restored the cross-signing keys");
  } else if (result === "fresh") {
    done("The account has no keys yet: they are created now");
  } else if (result === "no_secret_storage") {
    already("The account has keys but no recovery set up, so they can't be restored. The device stays unsigned until you replace them (README, Device Verification)");
  } else if (hadKeys) {
    already("Skipped: the keys stay as they were");
  } else {
    keysSkipped = true;
    already("Skipped: the bot can't sign its device without the keys; restore or replace them later (README, Device Verification)");
  }
  return await signThisDevice(creds, hadKeys || result === "restored" || result === "fresh");
}

/** Signs this device with the account's self-signing key right away, and checks the server agrees. */
async function signThisDevice(creds: Credentials, expect: boolean): Promise<boolean> {
  const isSigned = async (): Promise<boolean> => {
    const server = await queryServer(creds.homeserver, creds.access_token, creds.user_id);
    const ss = Object.values((((server["self_signing_keys"] as Record<string, { keys?: Record<string, string> }> | undefined)?.[creds.user_id])?.keys) ?? {})[0];
    return Boolean(ss && verifyDeviceSig(server, creds.user_id, creds.device_id, ss));
  };
  const wasSigned = await isSigned().catch(() => false);
  await ensureCrossSigning({ homeserver: creds.homeserver, token: creds.access_token, userId: creds.user_id, deviceId: creds.device_id, dataDir: DATA_DIR });
  if (await isSigned()) {
    (wasSigned ? already : done)(`Device ${creds.device_id} is signed with the account's self-signing key`);
    return true;
  }
  if (expect || loadLocalKeys(DATA_DIR)) {
    say(`Device ${creds.device_id} is NOT signed. See the Cross-signing lines above for why.`);
  }
  if (!existsSync(join(DATA_DIR, KEYS_FILE))) {
    say("Without data/cross_signing_keys.json the bot can't sign its device. Either:");
    say("  - run this setup again and give the account's recovery key (Element > Settings > Encryption), or");
    say(`  - start the bot once with ${ALLOW_RESET_ENV}=1 to make new keys (this un-verifies the bot for everyone), or`);
    say("  - verify the device by hand from an Element session of the bot account (README, Device Verification).");
  }
  return true; // the bot still runs, with an unsigned device
}

// ---- main

export async function main(): Promise<void> {
  setupLogging();
  const stored = loadStored();
  const legacyDeviceId = existsSync(join(DATA_DIR, "device_id")) ? readFileSync(join(DATA_DIR, "device_id"), "utf8").trim() : "";
  const wasLegacy = !credentialsExist(SDK_DIR) && (existsSync(join(DATA_DIR, "crypto_store")) || typeof stored["access_token"] === "string");
  let change = false;
  let creds: Credentials;
  for (;;) {
    creds = await stepLogin(stored, change);
    await stepOwner(stored, change);
    await stepMusicBot(stored, change);
    await stepLastfm(stored, change);
    await stepStorageKey(stored, change);
    if (!(await stepCrossSigning(creds, change))) throw new Abort("Setup isn't complete: fix the problem above and run the setup again.");
    if (worked || change) break;
    console.log(keysSkipped ? "\nSet up, except the cross-signing keys (skipped)." : "\nEverything is set up.");
    if (!(await yes("Change something?"))) return;
    console.log();
    change = true;
  }
  const start = process.env["BOT_IN_DOCKER"]
    ? "docker compose up -d"
    : `node src/main.ts, or with the systemd unit: systemctl --user ${change ? "restart" : "enable --now"} matrix-scrobbler`;
  console.log(change ? `\nDone. Start the bot again: ${start}` : `\nSetup done. Start the bot: ${start}`);
  if (wasLegacy || legacyDeviceId) {
    console.log("\nThe Python version's device" + (legacyDeviceId ? ` (${legacyDeviceId})` : "") + " is still logged in, and its files are untouched.");
    console.log("Once this version works, remove it: Element > Settings > Sessions > the old 'scrobbler' session > Sign out.");
    console.log("To go back to Python before that: stop this bot, start the Python one (README, Upgrading from the Python version).");
  }
  void CREDENTIALS_FILE;
  void credentialsPath;
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  main().then(() => process.exit(0), (e) => {
    console.error(`\n${e instanceof Abort ? e.message : errText(e)}`);
    process.exit(1);
  });
}
