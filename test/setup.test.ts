// The restore-keys crypto against Python's, and a fresh install through src/setup.ts on the throwaway Synapse:
// login, recovery key from a secret storage made the way Element makes it, signed device.
import assert from "node:assert/strict";
import { createCipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { b64, generateKeys, type CrossSigningKeys } from "../src/cross_signing.ts";
import { decodeRecoveryKey, decryptSecret, checkKey } from "../src/restore_keys.ts";
import { HAVE_PY, py } from "./helpers/py.ts";
import { HS, api, register, runProc, tmp, uniq, type Account } from "./helpers/synapse.ts";

const ROOT = join(import.meta.dirname, "..");
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

// --- what Element does, written from the spec, independent of src/restore_keys.ts
function encodeRecoveryKey(key: Buffer): string {
  const raw = Buffer.concat([Buffer.from([0x8b, 0x01]), key]);
  let parity = 0;
  for (const b of raw) parity ^= b;
  const full = Buffer.concat([raw, Buffer.from([parity])]);
  let n = BigInt("0x" + full.toString("hex"));
  let out = "";
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  const zeros = full.findIndex((b) => b !== 0);
  out = "1".repeat(zeros < 0 ? full.length : zeros) + out;
  return out.match(/.{1,4}/g)!.join(" ");
}

function encryptSecret(key: Buffer, name: string, plaintext: string): { iv: string; ciphertext: string; mac: string } {
  const okm = Buffer.from(hkdfSync("sha256", key, Buffer.alloc(32), Buffer.from(name), 64));
  const iv = randomBytes(16);
  iv[8] = (iv[8] ?? 0) & 0x7f; // the way Element clears a bit so the counter doesn't overflow
  const c = createCipheriv("aes-256-ctr", okm.subarray(0, 32), iv);
  const ct = Buffer.concat([c.update(Buffer.from(plaintext)), c.final()]);
  return { iv: iv.toString("base64"), ciphertext: ct.toString("base64"), mac: createHmac("sha256", okm.subarray(32)).update(ct).digest("base64").replace(/=+$/, "") };
}

describe("recovery key and secret storage crypto", () => {
  const key = randomBytes(32);
  it("decodes the recovery key as Element writes it; rejects typos and wrong lengths", () => {
    const text = encodeRecoveryKey(key);
    assert.deepEqual(decodeRecoveryKey(text), key);
    assert.deepEqual(decodeRecoveryKey(text.replace(/ /g, "")), key);
    assert.throws(() => decodeRecoveryKey(text.replace(/^./, (c) => (c === "E" ? "F" : "E"))), /parity|prefix|length/i);
    assert.throws(() => decodeRecoveryKey("0OIl"), /unexpected characters/);
    assert.throws(() => decodeRecoveryKey("abcd"), /wrong length/);
  });
  it("decrypts a secret, and refuses a wrong key (bad MAC)", () => {
    const enc = encryptSecret(key, "m.cross_signing.master", "c2VjcmV0");
    assert.equal(decryptSecret(key, "m.cross_signing.master", enc).toString(), "c2VjcmV0");
    assert.throws(() => decryptSecret(randomBytes(32), "m.cross_signing.master", enc), /bad MAC/);
    assert.throws(() => decryptSecret(key, "m.cross_signing.self_signing", enc), /bad MAC/);
  });
  it("Python's restore_keys reads the same key text and the same ciphertext", { skip: HAVE_PY ? false : "no Python checkout" }, () => {
    const text = encodeRecoveryKey(key);
    const enc = encryptSecret(key, "m.cross_signing.user_signing", "dGVzdC1zZWNyZXQtYm9keQ");
    const out = py(`from matrix_bot_common import restore_keys as r\nd = json.loads(sys.stdin.read())\nk = r.decode_recovery_key(d["text"])\nprint(json.dumps([k.hex(), r._decrypt(k, d["name"], d["enc"]).decode()]))`,
      JSON.stringify({ text, name: "m.cross_signing.user_signing", enc })) as string[];
    assert.deepEqual(out, [key.toString("hex"), "dGVzdC1zZWNyZXQtYm9keQ"]);
    assert.equal(decryptSecret(key, "m.cross_signing.user_signing", enc).toString(), "dGVzdC1zZWNyZXQtYm9keQ");
  });
  it("the key check of the secret storage description", () => {
    const okm = Buffer.from(hkdfSync("sha256", key, Buffer.alloc(32), Buffer.from(""), 64));
    const iv = randomBytes(16);
    const c = createCipheriv("aes-256-ctr", okm.subarray(0, 32), iv);
    const ct = Buffer.concat([c.update(Buffer.alloc(32)), c.final()]);
    const desc = { iv: iv.toString("base64"), mac: createHmac("sha256", okm.subarray(32)).update(ct).digest("base64") };
    assert.equal(checkKey(key, desc), true);
    assert.equal(checkKey(randomBytes(32), desc), false);
    assert.equal(checkKey(key, {}), true);
  });
});

describe("fresh install: src/setup.ts on the Synapse", () => {
  const dirs: string[] = [];
  let acc: Account, owner: Account, mb: Account;
  let recovery = "";
  let keys: CrossSigningKeys;
  let dir = "";

  before(async () => {
    acc = await register(uniq("scrobbler"));
    owner = await register(uniq("owner"));
    mb = await register(uniq("musicbot"));
    dir = tmp("setup-fresh");
    dirs.push(dir);
    // the account as Element leaves it: cross-signing keys on the server and in secret storage, recovery key shown once
    const gen = generateKeys(acc.userId);
    keys = gen.keys;
    await api("POST", "/_matrix/client/v3/keys/device_signing/upload", acc.token, gen.payload);
    const ssKey = randomBytes(32);
    recovery = encodeRecoveryKey(ssKey);
    const okm = Buffer.from(hkdfSync("sha256", ssKey, Buffer.alloc(32), Buffer.from(""), 64));
    const iv = randomBytes(16);
    const c = createCipheriv("aes-256-ctr", okm.subarray(0, 32), iv);
    const ct = Buffer.concat([c.update(Buffer.alloc(32)), c.final()]);
    const put = (type: string, content: unknown): Promise<unknown> => api("PUT", `/_matrix/client/v3/user/${encodeURIComponent(acc.userId)}/account_data/${encodeURIComponent(type)}`, acc.token, content);
    await put("m.secret_storage.key.KEYID1", { algorithm: "m.secret_storage.v1.aes-hmac-sha2", iv: iv.toString("base64"), mac: createHmac("sha256", okm.subarray(32)).update(ct).digest("base64") });
    await put("m.secret_storage.default_key", { key: "KEYID1" });
    for (const [name, seed] of [["master", keys.master_sk], ["self_signing", keys.self_signing_sk], ["user_signing", keys.user_signing_sk]] as const) {
      await put(`m.cross_signing.${name}`, { encrypted: { KEYID1: encryptSecret(ssKey, `m.cross_signing.${name}`, b64(seed)) } });
    }
  });
  after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

  const run = (stdin: string, extra: Record<string, string> = {}) =>
    runProc("node", ["src/setup.ts"], { SCROBBLER_DATA_DIR: join(dir, "data"), SCROBBLER_CONFIG: join(dir, "none.toml"), MATRIX_HOMESERVER: HS, ...extra }, ROOT, stdin);

  it("asks for everything, restores the keys with the recovery key (a wrong one first), signs the new device", async () => {
    rmSync(join(dir, "data"), { recursive: true, force: true });
    const wrong = encodeRecoveryKey(randomBytes(32));
    const p = run([acc.userId, acc.password, owner.userId, mb.userId, "the-api-key", "the-shared-secret", "", wrong, recovery].join("\n") + "\n");
    assert.equal(await p.exited, 0, p.text());
    const out = p.text();
    assert.match(out, /Wrong recovery key for this account's secret storage/);
    assert.match(out, /Restored the cross-signing keys/);
    assert.match(out, /is signed with the account's self-signing key/);
    assert.match(out, /Setup done\. Start the bot: node src\/main\.ts/);
    assert.ok(!out.includes(acc.password) && !out.includes("the-shared-secret") && !out.includes(recovery));
    const stored = JSON.parse(readFileSync(join(dir, "data", "credentials.json"), "utf8"));
    assert.deepEqual([stored.owners, stored.music_bots, stored.lastfm_api_key, stored.lastfm_shared_secret, stored.user_id, stored.homeserver],
      [[owner.userId], [mb.userId], "the-api-key", "the-shared-secret", acc.userId, HS]);
    assert.match(stored.encryption_key, /^[A-Za-z0-9_-]{43}=$/);
    assert.equal(stored.access_token, undefined, "no Python-style token is written");
    assert.equal(statSync(join(dir, "data", "credentials.json")).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, "data", "bot-sdk", "credentials.json")).mode & 0o777, 0o600);
    const kf = JSON.parse(readFileSync(join(dir, "data", "cross_signing_keys.json"), "utf8"));
    assert.equal(kf.self_signing_pub, keys.self_signing_pub);
    assert.equal(statSync(join(dir, "data", "cross_signing_keys.json")).mode & 0o777, 0o600);
    // the server agrees: the new device carries the account's self-signing signature
    const sdk = JSON.parse(readFileSync(join(dir, "data", "bot-sdk", "credentials.json"), "utf8"));
    const q = await api("POST", "/_matrix/client/v3/keys/query", acc.token, { device_keys: { [acc.userId]: [] } });
    assert.ok(q.device_keys[acc.userId][sdk.device_id].signatures[acc.userId][`ed25519:${keys.self_signing_pub}`]);
  });

  it("run again: everything is already done, nothing changes; the password is not asked", async () => {
    const before = readFileSync(join(dir, "data", "credentials.json"), "utf8");
    const p = run("n\n");
    assert.equal(await p.exited, 0, p.text());
    assert.match(p.text(), /Everything is set up/);
    assert.equal(readFileSync(join(dir, "data", "credentials.json"), "utf8"), before);
    assert.ok(existsSync(join(dir, "data", "bot-sdk", "crypto")));
  });

  it("without the keys file and with Enter at the recovery key: says how to go on", async () => {
    const d2 = tmp("setup-nokeys");
    dirs.push(d2);
    const acc2 = await register(uniq("scrobbler"));
    const gen = generateKeys(acc2.userId);
    await api("POST", "/_matrix/client/v3/keys/device_signing/upload", acc2.token, gen.payload); // keys, but no secret storage
    const p = runProc("node", ["src/setup.ts"], { SCROBBLER_DATA_DIR: join(d2, "data"), SCROBBLER_CONFIG: join(d2, "none.toml"), MATRIX_HOMESERVER: HS }, ROOT,
      [acc2.userId, acc2.password, "", mb.userId, "k", "s", ""].join("\n") + "\n");
    assert.equal(await p.exited, 0, p.text());
    assert.match(p.text(), /NOT signed|keys but no recovery set up/);
    assert.match(p.text(), /CROSS_SIGNING_ALLOW_RESET=1/);
  });

  it("a wrong password: a clear error, nothing saved", async () => {
    const d3 = tmp("setup-badpw");
    dirs.push(d3);
    const p = runProc("node", ["src/setup.ts"], { SCROBBLER_DATA_DIR: join(d3, "data"), SCROBBLER_CONFIG: join(d3, "none.toml"), MATRIX_HOMESERVER: HS }, ROOT, [acc.userId, "wrong-password"].join("\n") + "\n");
    assert.equal(await p.exited, 1);
    assert.match(p.text(), /Login failed/);
    assert.ok(!existsSync(join(d3, "data", "bot-sdk", "credentials.json")));
  });
});
