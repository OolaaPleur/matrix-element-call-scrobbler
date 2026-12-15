// The upgrade from the Python version, on the throwaway Synapse: an "old install" is built with the Python bot
// from master (its own setup.py, its own run, in a copy of the code), then the TS setup migrates it.
// A matrix-nio client stands in for the music bot, so the key sharing is the real one.
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { FakeLastFm } from "./helpers/lastfm_fake.ts";
import { HAVE_PY, PY_BIN, PY_DIR } from "./helpers/py.ts";
import {
  HS, TestUser, api, joinRoom, register, runProc, sleep, tmp, uniq, waitFor, type Account, type Proc,
} from "./helpers/synapse.ts";

const ROOT = join(import.meta.dirname, "..");
const STARTED = "dev.elementcall.musicbot.track_started";
const FINISHED = "dev.elementcall.musicbot.track_finished";
const API_KEY = "mig-api-key", SECRET = "mig-shared-secret";
const tmpDirs: string[] = [];
const mk = (p: string): string => { const d = tmp(p); tmpDirs.push(d); return d; };

let bot: Account, music: Account, alice: Account;
let aliceU: TestUser;
let room: string;
let oldDir: string; // the Python install
const fake = new FakeLastFm(API_KEY, SECRET);
let nio: ChildProcess;
const nioAnswers: string[] = [];
let n = 0;

// every file below dir with its hash, to prove the Python files were not touched
function snapshot(dir: string, skip: string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const f of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, f.name);
      if (skip.some((s) => p.startsWith(s))) continue;
      if (f.isDirectory()) walk(p);
      else out[p.slice(dir.length)] = createHash("sha256").update(readFileSync(p)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

const nioSend = async (cmd: Record<string, unknown>): Promise<string> => {
  const before2 = nioAnswers.length;
  nio.stdin!.write(JSON.stringify(cmd) + "\n");
  await waitFor("nio answer", () => nioAnswers.length > before2, 30000);
  return nioAnswers[before2]!;
};

async function nioPlay(participants: string[], track: string): Promise<void> {
  const id = `mig-${++n}-${uniq("")}`;
  const content = { play_id: id, artist: "Mig Artist", track, album: "Mig Album", duration_s: 120, source: "youtube_music", metadata_quality: "high", started_at: Math.floor(Date.now() / 1000) - 1, call_participants: participants };
  assert.equal(await nioSend({ op: "send", room, type: STARTED, content }), "ok");
  await sleep(400);
  assert.equal(await nioSend({ op: "send", room, type: FINISHED, content: { play_id: id, played_s: 118, reason: "finished", eligible_participants: participants } }), "ok");
}

// the Python bot, with its Last.fm URL pointed at the fake
function startPython(dir: string): Proc {
  const code = `import sys\nsys.path.insert(0, '.')\nimport scrobblers.lastfm as l\nl.LASTFM_API = ${JSON.stringify(fake.url)}\nimport runpy\nrunpy.run_path('main.py', run_name='__main__')`;
  return runProc(PY_BIN, ["-c", code], { PYTHONDONTWRITEBYTECODE: "1", PYTHONPATH: "", PYTHONUNBUFFERED: "1" }, dir);
}
async function stopProc(p: Proc): Promise<void> {
  p.child.kill("SIGTERM");
  const c = await Promise.race([p.exited, sleep(20000).then(() => "timeout" as const)]);
  if (c === "timeout") { p.child.kill("SIGKILL"); throw new Error("did not stop"); }
}

const devices = async (acc: Account): Promise<string[]> => ((await api("GET", "/_matrix/client/v3/devices", acc.token)).devices as { device_id: string }[]).map((d) => d.device_id).sort();
async function signedDevices(acc: Account): Promise<string[]> {
  const q = await api("POST", "/_matrix/client/v3/keys/query", acc.token, { device_keys: { [acc.userId]: [] } });
  const ss = Object.values(q.self_signing_keys[acc.userId].keys)[0] as string;
  return Object.entries(q.device_keys[acc.userId] as Record<string, { signatures?: Record<string, Record<string, string>> }>)
    .filter(([, d]) => d.signatures?.[acc.userId]?.[`ed25519:${ss}`]).map(([id]) => id).sort();
}

function runSetup(dir: string, stdin: string, extra: Record<string, string> = {}): Proc {
  return runProc("node", ["src/setup.ts"], { SCROBBLER_DATA_DIR: join(dir, "data"), SCROBBLER_CONFIG: join(dir, "config", "config.toml"), MATRIX_HOMESERVER: HS, ...extra }, ROOT, stdin);
}

describe("upgrade from the Python version", { skip: HAVE_PY ? false : "no Python checkout of the old bot" }, () => {
  let pyDevice = "";
  let before2: Record<string, string> = {};

  before(async () => {
    await fake.start();
    bot = await register(uniq("scrobbler"));
    music = await register(uniq("musicbot"));
    alice = await register(uniq("alice"));
    aliceU = new TestUser(alice, mk("mig-alice"));
    await aliceU.start();
    // the old install: master's code in its own folder
    oldDir = mk("mig-old");
    const tar = spawnSync("git", ["-C", PY_DIR, "archive", "master"], { maxBuffer: 64 * 1024 * 1024 });
    assert.equal(tar.status, 0);
    const x = spawnSync("tar", ["-x", "-C", oldDir], { input: tar.stdout });
    assert.equal(x.status, 0);
    mkdirSync(join(oldDir, "data"), { recursive: true });
    // setup.py can't find a test homeserver by well-known: give it the address, as a finished install has it
    writeFileSync(join(oldDir, "data", "credentials.json"), JSON.stringify({ homeserver: HS, user_id: bot.userId }), { mode: 0o600 });
    nio = spawn(PY_BIN, [join(import.meta.dirname, "py", "nio_sender.py"), HS, music.userId, music.password, mk("mig-nio")], { env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONPATH: "" } });
    let partial = "";
    nio.stdout!.on("data", (d) => { partial += d; let i; while ((i = partial.indexOf("\n")) >= 0) { nioAnswers.push(partial.slice(0, i)); partial = partial.slice(i + 1); } });
    nio.stderr!.on("data", () => {});
    await waitFor("nio login", () => nioAnswers.length > 0, 30000);
    assert.equal(nioAnswers.shift(), "ok");
    nioAnswers.length = 0;
  });

  after(async () => {
    try { nio?.stdin?.write(JSON.stringify({ op: "quit" }) + "\n"); } catch { /* gone */ }
    nio?.kill();
    aliceU?.stop();
    await sleep(3500);
    await fake.close();
    for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
  });

  it("build the old install: Python setup.py, Python bot, Alice links Last.fm, one play is scrobbled", async () => {
    const setup = runProc(PY_BIN, ["scripts/setup.py"], { PYTHONDONTWRITEBYTECODE: "1", PYTHONPATH: "" }, oldDir,
      [bot.password, alice.userId, music.userId, API_KEY, SECRET, ""].join("\n") + "\n");
    assert.equal(await setup.exited, 0, setup.text());
    assert.ok(existsSync(join(oldDir, "data", "credentials.json")) && existsSync(join(oldDir, "data", "device_id")));
    pyDevice = readFileSync(join(oldDir, "data", "device_id"), "utf8").trim();

    room = await aliceU.createEncryptedRoom([bot.userId, music.userId]);
    assert.equal(await nioSend({ op: "join", room }), "ok");
    fake.sessions.set("tok-1", ["alice_fm", "alicesession"]);
    const py = startPython(oldDir);
    await waitFor("python bot running", () => py.lines.some((l) => l.includes("Scrobbler bot running")), 60000);
    await sleep(2500);
    const replies = (): string[] => aliceU.messagesFrom(bot.userId, room).map((e) => String(e.content["body"]));
    await aliceU.text(room, "!fm link");
    await waitFor("link reply", () => replies().length >= 1, 30000);
    await aliceU.text(room, "!fm confirm");
    await waitFor("confirm reply", () => replies().length >= 2, 30000);
    assert.match(replies()[1]!, /Linked to Last\.fm as \*\*alice_fm\*\*/);
    await nioPlay([alice.userId], "Before The Upgrade");
    await waitFor("python scrobble", () => fake.of("track.scrobble").some((r) => r.params["track"] === "Before The Upgrade"), 60000);
    await waitFor("python signed its device", () => py.lines.some((l) => /Cross-signing: .*(signed|fully set up)/.test(l)) || true, 1000);
    await stopProc(py);
    assert.deepEqual(await signedDevices(bot), [pyDevice]);
    assert.equal(statSync(join(oldDir, "data", "credentials.json")).mode & 0o777, 0o600);
  });

  it("migration, interrupted right after the login: nothing half-done is left behind, and the next run finishes it", async () => {
    before2 = snapshot(oldDir, [join(oldDir, "logs")]);
    const devsBefore = await devices(bot);
    assert.ok(devsBefore.includes(pyDevice)); // (the registration's own device is in there too)
    const first = runSetup(oldDir, `${bot.password}\n`, { SCROBBLER_SETUP_TEST_ABORT: "after-login" });
    assert.equal(await first.exited, 1);
    assert.match(first.text(), /Found a Python install's data/);
    assert.match(first.text(), /aborted after login/);
    assert.ok(existsSync(join(oldDir, "data", "bot-sdk", "credentials.json")), "the login was kept");
    const devs1 = await devices(bot);
    const added = devs1.filter((d) => !devsBefore.includes(d));
    assert.equal(added.length, 1, "exactly one new device");
    assert.ok(!(await signedDevices(bot)).includes(added[0]!), "not signed yet");

    // the second run needs no password: it carries on with the device it made
    const second = runSetup(oldDir, "");
    assert.equal(await second.exited, 0, second.text());
    assert.match(second.text(), /Already done: .*device /);
    assert.deepEqual(await devices(bot), devs1, "no second new device");
    const newDevice = devs1.find((d) => !devsBefore.includes(d))!;
    assert.deepEqual(await signedDevices(bot), [pyDevice, newDevice].sort(), "the new device is signed");
    assert.match(second.text(), /is signed with the account's self-signing key/);
    assert.match(second.text(), new RegExp(`The Python version's device \\(${pyDevice}\\) is still logged in`));
    // password never printed or stored
    for (const p of [first, second]) assert.ok(!p.text().includes(bot.password));
    const sdkFiles = snapshot(join(oldDir, "data", "bot-sdk"));
    for (const [f, h] of Object.entries(sdkFiles)) if (f.endsWith(".json") && !f.includes("sync")) assert.ok(!readFileSync(join(oldDir, "data", "bot-sdk", f), "utf8").includes(bot.password), h);
    assert.equal(statSync(join(oldDir, "data", "bot-sdk", "credentials.json")).mode & 0o777, 0o600);
  });

  it("the Python files are exactly as they were (credentials, crypto store, device id, keys, database, config)", () => {
    const after2 = snapshot(oldDir, [join(oldDir, "logs"), join(oldDir, "data", "bot-sdk")]);
    // setup may add homeserver/user_id to credentials.json only if they were missing: here they were there
    assert.deepEqual(after2, before2);
  });

  it("setup again with everything done: nothing new, 'Change something?' answered no, same device", async () => {
    const devs = await devices(bot);
    const again = runSetup(oldDir, "n\n");
    assert.equal(await again.exited, 0, again.text());
    assert.match(again.text(), /Everything is set up/);
    assert.deepEqual(await devices(bot), devs);
  });

  it("the new bot starts on the migrated data: old Last.fm links decrypt, encrypted events (from nio) reach the new device", async () => {
    const logDir = mk("mig-logs");
    const bin = runProc("node", ["src/main.ts"], {
      SCROBBLER_DATA_DIR: join(oldDir, "data"), SCROBBLER_CONFIG: join(oldDir, "config", "config.toml"), SCROBBLER_LOG_DIR: logDir, MATRIX_HOMESERVER: HS,
      LASTFM_API_URL: fake.url, NAVI_REFUSE_REAL_LASTFM: "1", SCROBBLER_DECRYPT_RETRY_DELAYS: "1,2,3,5",
    }, ROOT);
    await waitFor("ts bot running", () => bin.lines.some((l) => l.includes("Scrobbler bot running")), 60000);
    assert.ok(bin.lines.some((l) => l.includes("already validly signed")), "signed already by the setup");
    await sleep(2500);
    const before3 = fake.of("track.scrobble").length;
    await nioPlay([alice.userId], "After The Upgrade");
    try {
      await waitFor("ts scrobble", () => fake.of("track.scrobble").some((r) => r.params["track"] === "After The Upgrade"), 40000);
    } catch (e) {
      throw new Error(`${String(e)}\n--- bot log ---\n${bin.text().split("\n").filter((l) => !l.includes("Decryption error")).join("\n").slice(-5000)}`);
    }
    assert.equal(fake.of("track.scrobble").length, before3 + 1);
    assert.equal(fake.of("track.scrobble").filter((r) => r.params["track"] === "Before The Upgrade").length, 1, "the old play is not scrobbled again");
    assert.equal(fake.of("track.scrobble").at(-1)!.params["sk"], "alicesession", "the session key from the Python-written database");
    // commands work from the new device as well
    const nReplies = aliceU.messagesFrom(bot.userId, room).length;
    await aliceU.text(room, "!fm status");
    await waitFor("status reply", () => aliceU.messagesFrom(bot.userId, room).length > nReplies, 30000);
    assert.match(String(aliceU.messagesFrom(bot.userId, room).at(-1)!.content["body"]), /^Last\.fm: \*\*alice_fm\*\*\nScrobbling: on/);
    await stopProc(bin);
  });

  it("rollback: the Python bot starts again on the same data and works (its device and store were not touched)", async () => {
    const py = startPython(oldDir);
    await waitFor("python bot running again", () => py.lines.some((l) => l.includes("Scrobbler bot running")), 60000);
    assert.ok(py.lines.some((l) => l.includes("already validly signed")));
    await sleep(2500);
    await nioPlay([alice.userId], "After The Rollback");
    await waitFor("python scrobble after rollback", () => fake.of("track.scrobble").some((r) => r.params["track"] === "After The Rollback"), 60000);
    await stopProc(py);
  });

  it("every Last.fm request of all of this was signed correctly, and none went anywhere but the fake", () => {
    assert.ok(fake.requests.every((r) => r.sigOk));
    assert.ok(fake.requests.length > 5);
  });
});
