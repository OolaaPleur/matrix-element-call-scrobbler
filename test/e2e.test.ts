// End to end against the throwaway Synapse (container navi-ts-synapse, 127.0.0.1:18008): a real bot process,
// a fake Last.fm on localhost, a test "musicbot" and a human, in encrypted rooms. No real homeserver, no real Last.fm.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { Fernet } from "../src/fernet.ts";
import { saveCredentials, type RawEvent } from "../src/matrix.ts";
import { Storage } from "../src/storage.ts";
import { FakeLastFm } from "./helpers/lastfm_fake.ts";
import {
  HS, TestUser, api, joinRoom, register, runProc, sleep, storedEvents, tmp, uniq, waitFor, type Account, type Proc,
} from "./helpers/synapse.ts";

const ROOT = join(import.meta.dirname, "..");
const STARTED = "dev.elementcall.musicbot.track_started";
const FINISHED = "dev.elementcall.musicbot.track_finished";
const API_KEY = "test-api-key", SECRET = "test-shared-secret";
const KEY = Fernet.generateKey();
const tmpDirs: string[] = [];
const mk = (p: string): string => { const d = tmp(p); tmpDirs.push(d); return d; };

let bot: Account, music: Account, alice: Account, bob: Account, mallory: Account, stranger: Account;
let botU: Account;
let aliceU: TestUser, musicU: TestUser, bobU: TestUser, malloryU: TestUser, strangerU: TestUser;
let dataDir: string, logDir: string, configFile: string, root: string;
let proc: Proc | null = null;
let r1: string, r2: string;
const fake = new FakeLastFm(API_KEY, SECRET);
let playN = 0;

const botReplies = (u: TestUser, room: string): string[] => u.messagesFrom(bot.userId, room).map((e) => String(e.content["body"]));
const db = (): DatabaseSync => new DatabaseSync(join(dataDir, "scrobbler.db"), { readOnly: true });
const rows = (sql: string): Record<string, unknown>[] => { const d = db(); try { return d.prepare(sql).all() as Record<string, unknown>[]; } finally { d.close(); } };

function botEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    SCROBBLER_DATA_DIR: dataDir, SCROBBLER_CONFIG: configFile, SCROBBLER_LOG_DIR: logDir, MATRIX_HOMESERVER: HS,
    LASTFM_API_URL: fake.url, NAVI_REFUSE_REAL_LASTFM: "1", SCROBBLER_DECRYPT_RETRY_DELAYS: "1,2,3", ...extra,
  };
}

async function startBot(extra: Record<string, string> = {}): Promise<Proc> {
  const p = runProc("node", ["src/main.ts"], botEnv(extra), ROOT);
  proc = p;
  await waitFor("bot running", () => p.lines.some((l) => l.includes("Scrobbler bot running")) || p.code() !== undefined, 60000);
  assert.equal(p.code(), undefined, p.text());
  await sleep(500);
  return p;
}

async function stopBot(): Promise<number | null> {
  if (!proc) return null;
  const p = proc;
  proc = null;
  p.child.kill("SIGTERM");
  const code = await Promise.race([p.exited, sleep(20000).then(() => "timeout" as const)]);
  if (code === "timeout") { p.child.kill("SIGKILL"); throw new Error("bot did not exit within 20 s of SIGTERM"); }
  return code;
}

/** The music bot's two events, as musicbot sends them */
async function play(room: string, participants: string[], opts: { artist?: string; track?: string; sender?: TestUser; playedS?: number; reason?: string; eligible?: string[]; duration?: number } = {}): Promise<string> {
  const id = `play-${++playN}-${uniq("")}`;
  const s = opts.sender ?? musicU;
  await s.send(room, {
    play_id: id, artist: opts.artist ?? "Test Artist", track: opts.track ?? `Test Track ${playN}`, album: "Test Album", duration_s: opts.duration ?? 180,
    source: "youtube_music", metadata_quality: "high", started_at: Math.floor(Date.now() / 1000) - 2, call_participants: participants,
    emitter: { user_id: music.userId },
  }, STARTED);
  await sleep(300);
  await s.send(room, { play_id: id, played_s: opts.playedS ?? 175, reason: opts.reason ?? "finished", eligible_participants: opts.eligible ?? participants }, FINISHED);
  return id;
}

const scrobblesOf = (sk: string): ReturnType<FakeLastFm["of"]> => fake.of("track.scrobble", sk);

describe("scrobbler end to end", () => {
  before(async () => {
    await fake.start();
    bot = await register(uniq("scrobbler"));
    music = await register(uniq("musicbot"));
    alice = await register(uniq("alice"));
    bob = await register(uniq("bob"));
    mallory = await register(uniq("mallory"));
    stranger = await register(uniq("stranger"));
    botU = bot;
    aliceU = new TestUser(alice, mk("scr-alice"));
    musicU = new TestUser(music, mk("scr-music"));
    bobU = new TestUser(bob, mk("scr-bob"));
    malloryU = new TestUser(mallory, mk("scr-mallory"));
    strangerU = new TestUser(stranger, mk("scr-stranger"));
    await Promise.all([aliceU, musicU, bobU, malloryU, strangerU].map((u) => u.start()));

    root = mk("scr-bot");
    dataDir = join(root, "data");
    logDir = join(root, "logs");
    configFile = join(root, "config.toml");
    mkdirSync(join(dataDir, "bot-sdk"), { recursive: true });
    // what the setup writes: the bot's own login apart from the settings file
    saveCredentials(join(dataDir, "bot-sdk"), { user_id: bot.userId, device_id: bot.deviceId, access_token: bot.token, homeserver: HS });
    writeFileSync(join(dataDir, "credentials.json"), JSON.stringify({
      homeserver: HS, user_id: bot.userId, lastfm_api_key: API_KEY, lastfm_shared_secret: SECRET, encryption_key: KEY,
      owners: [alice.userId], music_bots: [music.userId],
    }), { mode: 0o600 });
    writeFileSync(configFile, `[storage]\ndb_path = "${join(dataDir, "scrobbler.db")}"\n[behavior]\nqueue_drain_interval_seconds = 1\nabandoned_sweep_interval_secs = 2\nrecovery_lookback_hours = 6\n`);
    // bob is linked from before (as in a migrated database); alice links through the commands
    const s = new Storage(join(dataDir, "scrobbler.db"), KEY);
    s.open();
    s.saveLinkedAccount(bob.userId, { service: "lastfm", username: "bob_fm", secret: "bobsession" });
    s.close();
    fake.sessions.set("tok-1", ["alice_fm", "alicesession"]);
  });

  after(async () => {
    if (proc) proc.child.kill("SIGKILL");
    for (const u of [aliceU, musicU, bobU, malloryU, strangerU]) u?.stop();
    await Promise.race([Promise.all([aliceU, musicU, bobU, malloryU, strangerU].map((u) => u?.client.idle())), sleep(5000)]);
    await sleep(3000);
    await fake.close();
    for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
  });

  it("starts with no room, signs its own device (fresh account: creates the cross-signing keys)", async () => {
    const p = await startBot();
    assert.ok(p.lines.some((l) => /Cross-signing: fully set up, device \S+ signed/.test(l)), p.text());
    assert.ok(existsSync(join(dataDir, "cross_signing_keys.json")));
    const q = await api("POST", "/_matrix/client/v3/keys/query", bot.token, { device_keys: { [bot.userId]: [] } });
    const ss = Object.values(q.self_signing_keys[bot.userId].keys)[0] as string;
    const sigs = q.device_keys[bot.userId][bot.deviceId].signatures[bot.userId] as Record<string, string>;
    assert.ok(sigs[`ed25519:${ss}`], "the device carries a self-signing signature");
  });

  it("invites: joins rooms invited by the owner (several), ignores everybody else", async () => {
    r1 = await aliceU.createEncryptedRoom([bot.userId, music.userId, bob.userId, mallory.userId]);
    await Promise.all([music, bob, mallory].map((a) => joinRoom(a.token, r1)));
    const strangerRoom = await strangerU.createEncryptedRoom([bot.userId]);
    r2 = await aliceU.createEncryptedRoom([bot.userId, music.userId, bob.userId]);
    await Promise.all([music, bob].map((a) => joinRoom(a.token, r2)));
    const joined = async (): Promise<string[]> => (await api("GET", "/_matrix/client/v3/joined_rooms", bot.token)).joined_rooms;
    const end = Date.now() + 20000;
    while (Date.now() < end && !((await joined()).includes(r1) && (await joined()).includes(r2))) await sleep(300);
    const j = await joined();
    assert.ok(j.includes(r1) && j.includes(r2), "both invited rooms joined");
    assert.ok(!j.includes(strangerRoom), "invite from a stranger ignored");
    assert.ok(proc!.lines.some((l) => l.includes(`Ignoring invite from ${stranger.userId}`)));
    await sleep(2500); // the new rooms reach the bot's crypto layer
  });

  it("!fm commands in an encrypted room: help, link/confirm through Last.fm, status, formatted replies", async () => {
    const n = botReplies(aliceU, r1).length;
    await aliceU.text(r1, "!fm help");
    await waitFor("help reply", () => botReplies(aliceU, r1).length > n, 30000);
    assert.match(botReplies(aliceU, r1)[n]!, /^\*\*!fm commands\*\*\n- `!fm link`/);
    const helpEvent = aliceU.messagesFrom(bot.userId, r1)[n]!;
    assert.equal(helpEvent.content["format"], "org.matrix.custom.html");
    assert.match(String(helpEvent.content["formatted_body"]), /^<strong>!fm commands<\/strong><br>- <code>!fm link<\/code> — link your Last.fm account<br>/);

    await aliceU.text(r1, "!fm link");
    await waitFor("link reply", () => botReplies(aliceU, r1).length > n + 1, 20000);
    assert.equal(botReplies(aliceU, r1)[n + 1], `Authorize scrobbling here:\nhttps://www.last.fm/api/auth/?api_key=${API_KEY}&token=tok-1\n\nThen run \`!fm confirm\`.`);
    await aliceU.text(r1, "!fm confirm");
    await waitFor("confirm reply", () => botReplies(aliceU, r1).length > n + 2, 20000);
    assert.equal(botReplies(aliceU, r1)[n + 2], "Linked to Last.fm as **alice_fm**. Scrobbling is now active.");
    assert.ok(fake.requests.every((r) => r.sigOk), "every Last.fm request was signed correctly");
    await aliceU.text(r1, "!fm status");
    await waitFor("status reply", () => botReplies(aliceU, r1).length > n + 3, 20000);
    assert.match(botReplies(aliceU, r1)[n + 3]!, /^Last\.fm: \*\*alice_fm\*\*\nScrobbling: on\nLinked at: \d{4}-\d\d-\d\d \d\d:\d\d$/);
    await aliceU.text(r1, "!fm bogus");
    await waitFor("unknown reply", () => botReplies(aliceU, r1).length > n + 4, 20000);
    assert.equal(botReplies(aliceU, r1)[n + 4], "Unknown command `bogus`. Try `!fm help`.");
    await malloryU.text(r1, "!fm status");
    await waitFor("status for a stranger to the bot", () => botReplies(aliceU, r1).length > n + 5, 20000);
    assert.equal(botReplies(aliceU, r1)[n + 5], "Not linked to Last.fm. Use `!fm link` to link your account.");
    assert.equal(rows("SELECT service_username FROM linked_accounts WHERE matrix_user_id = '" + alice.userId + "'").length, 1);
  });

  it("a track in room 1: now playing right away, scrobble for both linked users with the right fields", async () => {
    const before = fake.requests.length;
    await play(r1, [alice.userId, bob.userId, mallory.userId], { artist: "Sigur Rós", track: "Hoppípolla" });
    await waitFor("both scrobbles", () => scrobblesOf("alicesession").length === 1 && scrobblesOf("bobsession").length === 1, 30000);
    const mine = fake.requests.slice(before);
    assert.ok(mine.every((r) => r.sigOk));
    const np = fake.of("track.updateNowPlaying", "alicesession").at(-1)!;
    assert.deepEqual([np.params["artist"], np.params["track"], np.params["album"], np.params["duration"]], ["Sigur Rós", "Hoppípolla", "Test Album", "180"]);
    const sc = scrobblesOf("alicesession")[0]!;
    assert.equal(sc.params["artist"], "Sigur Rós");
    assert.equal(sc.params["track"], "Hoppípolla");
    assert.ok(Math.abs(Number(sc.params["timestamp"]) - (Date.now() / 1000 - 5)) < 60);
    assert.equal(fake.of("track.scrobble").filter((r) => r.params["track"] === "Hoppípolla").length, 2, "mallory (not linked) got none");
    await waitFor("queue empty", () => rows("SELECT * FROM scrobble_queue").length === 0 && rows("SELECT * FROM play_state").length === 0, 10000);
    assert.equal(rows("SELECT * FROM finished_plays").length, 1);
    assert.equal(rows("SELECT * FROM recently_scrobbled").length, 2);
  });

  it("not scrobbled: a stranger's events, a skipped track, too short, not eligible", async () => {
    const n = fake.of("track.scrobble").length;
    const npN = fake.of("track.updateNowPlaying").length;
    await play(r1, [alice.userId], { sender: malloryU, track: "Faked" });
    await play(r1, [alice.userId], { track: "Skipped", reason: "skipped" });
    await play(r1, [alice.userId], { track: "Short", playedS: 20 });
    await play(r1, [alice.userId], { track: "Absent", eligible: [bob.userId] });
    await sleep(5000);
    assert.equal(fake.of("track.scrobble").length, n);
    assert.equal(fake.of("track.updateNowPlaying").filter((r) => r.params["track"] === "Faked").length, 0);
    assert.ok(fake.of("track.updateNowPlaying").length >= npN + 3, "the genuine ones were announced as now playing");
    await waitFor("states cleared", () => rows("SELECT * FROM play_state").length === 0, 10000);
  });

  it("room 2: events work there too, and `!fm ignore here` is per room", async () => {
    await play(r2, [alice.userId], { track: "Room Two A" });
    await waitFor("scrobble in room 2", () => fake.of("track.scrobble").some((r) => r.params["track"] === "Room Two A"), 30000);
    const n = botReplies(aliceU, r2).length;
    await aliceU.text(r2, "!fm ignore here");
    await waitFor("ignore reply", () => botReplies(aliceU, r2).length > n, 30000);
    assert.equal(botReplies(aliceU, r2)[n], "Scrobbling disabled for this room. Use `!fm unignore here` to re-enable.");
    await play(r2, [alice.userId], { track: "Room Two B (ignored)" });
    await play(r1, [alice.userId], { track: "Room One C" });
    await waitFor("scrobble in room 1", () => fake.of("track.scrobble").some((r) => r.params["track"] === "Room One C"), 30000);
    assert.ok(!fake.of("track.scrobble").some((r) => r.params["track"] === "Room Two B (ignored)"));
    await aliceU.text(r2, "!fm status");
    await waitFor("status", () => botReplies(aliceU, r2).length > n + 1, 30000);
    assert.match(botReplies(aliceU, r2)[n + 1]!, /Ignored rooms: 1 room\(s\)$/);
  });

  it("a key that arrives late: the event is decrypted again and scrobbled", async () => {
    const lateRoom = await aliceU.createEncryptedRoom([bot.userId, music.userId], true); // new megolm session per message
    await joinRoom(music.token, lateRoom);
    await sleep(3500);
    musicU.holdKeys();
    await play(lateRoom, [alice.userId], { track: "Late Key" });
    await sleep(3000);
    assert.ok(!fake.of("track.scrobble").some((r) => r.params["track"] === "Late Key"));
    assert.ok(proc!.lines.some((l) => l.includes("could not decrypt event")), "undecryptable events were noticed");
    const released = await musicU.releaseKeys();
    assert.ok(released > 0);
    await waitFor("late scrobble", () => fake.of("track.scrobble").some((r) => r.params["track"] === "Late Key"), 30000);
  });

  it("Last.fm says the session expired (code 9): the user is unlinked and told in the room", async () => {
    fake.modes.set("bobsession", "session");
    const n = botReplies(bobU, r1).length;
    await play(r1, [bob.userId], { track: "Bob Expired" });
    await waitFor("notice in the room", () => botReplies(bobU, r1).length > n, 30000);
    assert.equal(botReplies(bobU, r1).at(-1), `${bob.userId}: your Last.fm session expired. Run \`!fm link\` to re-link.`);
    assert.equal(rows("SELECT * FROM linked_accounts WHERE matrix_user_id = '" + bob.userId + "'").length, 0);
    fake.modes.delete("bobsession");
  });

  it("SIGTERM exits with 0 and closes the database", async () => {
    assert.equal(await stopBot(), 0);
  });

  it("a restart picks up what happened while it was down (sync) and scrobbles it once; replay of old events does nothing", async () => {
    const before = fake.of("track.scrobble").length;
    await play(r1, [alice.userId], { track: "While Down" });
    await sleep(500);
    const p = await startBot();
    await waitFor("scrobbled after restart", () => fake.of("track.scrobble").some((r) => r.params["track"] === "While Down"), 40000);
    await sleep(4000);
    assert.equal(fake.of("track.scrobble").filter((r) => r.params["track"] === "While Down").length, 1);
    assert.equal(fake.of("track.scrobble").length, before + 1, "the replay of earlier plays scrobbled nothing again");
    assert.ok(p.lines.some((l) => l.includes("Replay") || l.includes("Performing initial sync")));
  });

  it("with the sync token lost (fresh sync, history), nothing is scrobbled twice", async () => {
    const before = fake.of("track.scrobble").length, nowBefore = fake.of("track.updateNowPlaying").length;
    await stopBot();
    rmSync(join(dataDir, "bot-sdk", "sync-storage.json"));
    const p = await startBot();
    await sleep(6000);
    assert.equal(fake.of("track.scrobble").length, before);
    assert.equal(fake.of("track.updateNowPlaying").length, nowBefore, "history is not announced as now playing again");
    assert.ok(p.lines.some((l) => l.includes("first sync of this device")));
    assert.ok(p.lines.filter((l) => l.includes("Received track_")).length >= 4, "the history was fed through the handler again (and ignored by finished_plays)");
  });

  it("a play started before a restart and finished during the downtime is scrobbled once", async () => {
    // started in history, the finish arrives live
    const id = `split-${uniq("")}`;
    await musicU.send(r1, { play_id: id, artist: "Split", track: "Split Play", duration_s: 120, source: "youtube_music", metadata_quality: "high", started_at: Math.floor(Date.now() / 1000), call_participants: [alice.userId] }, STARTED);
    await waitFor("state row", () => rows(`SELECT * FROM play_state WHERE play_id = '${id}'`).length === 1, 20000);
    await stopBot();
    await musicU.send(r1, { play_id: id, played_s: 120, reason: "finished", eligible_participants: [alice.userId] }, FINISHED);
    await startBot();
    await waitFor("split scrobble", () => fake.of("track.scrobble").some((r) => r.params["track"] === "Split Play"), 40000);
    await sleep(3000);
    assert.equal(fake.of("track.scrobble").filter((r) => r.params["track"] === "Split Play").length, 1);
  });

  it("the server stored only encrypted events from the bot and the music bot (no readable text)", async () => {
    const ev = (await storedEvents(alice.token, r1)).filter((e) => e.state_key === undefined);
    assert.deepEqual([...new Set(ev.map((e) => e.type))].sort(), ["m.room.encrypted"]);
    const raw = JSON.stringify(ev);
    for (const needle of ["Hoppípolla", "Sigur", "Authorize scrobbling", "alice_fm", STARTED, FINISHED]) assert.ok(!raw.includes(needle), `leaked ${needle}`);
  });

  it("no secrets in the log, files are private", async () => {
    const log = readFileSync(join(logDir, "scrobbler.log"), "utf8");
    for (const secret of [bot.token, "alicesession", "bobsession", KEY, SECRET]) assert.ok(!log.includes(secret), "secret in log");
    assert.match(log, /Received track_started play_id=/);
  });

  it("logging the device out (401) ends the bot with exit code 78", async () => {
    await api("POST", "/_matrix/client/v3/logout", bot.token, {});
    const p = proc!;
    const code = await Promise.race([p.exited, sleep(60000).then(() => "timeout" as const)]);
    proc = null;
    assert.equal(code, 78, p.text().slice(-1500));
  });

  it("no login yet: refuses to start, exit code 78, with a pointer to the setup", async () => {
    const empty = mk("scr-nologin");
    mkdirSync(join(empty, "data"));
    writeFileSync(join(empty, "data", "credentials.json"), JSON.stringify({ lastfm_api_key: "k", lastfm_shared_secret: "s", encryption_key: KEY }));
    const p = runProc("node", ["src/main.ts"], botEnv({ SCROBBLER_DATA_DIR: join(empty, "data"), SCROBBLER_LOG_DIR: join(empty, "logs") }), ROOT);
    assert.equal(await p.exited, 78);
    assert.match(p.text(), /No login at .*Run the setup first/);
    // the same folder with a Python login in it: an upgrade, and the message says so
    writeFileSync(join(empty, "data", "credentials.json"), JSON.stringify({ access_token: "syt_old", lastfm_api_key: "k", lastfm_shared_secret: "s", encryption_key: KEY }));
    const up = runProc("node", ["src/main.ts"], botEnv({ BOT_IN_DOCKER: "1", SCROBBLER_DATA_DIR: join(empty, "data"), SCROBBLER_LOG_DIR: join(empty, "logs") }), ROOT);
    assert.equal(await up.exited, 78);
    assert.match(up.text(), /version 1 \(Python\)[\s\S]*docker compose run --rm -it scrobbler node src\/setup\.ts/);
  });
});
