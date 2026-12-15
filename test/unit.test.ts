// Unit tests: the parts that must behave exactly like the Python bot, checked against the Python code.
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { markdownToHtml } from "../src/bot.ts";
import { HELP_TEXT } from "../src/commands.ts";
import { Fernet, InvalidToken } from "../src/fernet.ts";
import { formatLinkedAt } from "../src/linking.ts";
import { sign } from "../src/lastfm.ts";
import { parseToml } from "../src/toml.ts";
import { Storage } from "../src/storage.ts";
import {
  b64, generateKeys, publicFromSeed, signDevice, verifyDeviceSig,
} from "../src/cross_signing.ts";
import { FIXTURES, HAVE_PY, py } from "./helpers/py.ts";

const dirs: string[] = [];
const mk = (): string => { const d = mkdtempSync(join(tmpdir(), "scr-unit-")); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const skipPy = HAVE_PY ? false : "no Python checkout of the old bot";

describe("Fernet", () => {
  const key = Fernet.generateKey();
  it("round trip, wrong key, damaged token", () => {
    const f = new Fernet(key);
    const t = f.encrypt("sk-1234");
    assert.equal(f.decrypt(t), "sk-1234");
    assert.throws(() => new Fernet(Fernet.generateKey()).decrypt(t), InvalidToken);
    const bad = Buffer.from(t);
    bad[20] = bad[20] === 65 ? 66 : 65;
    assert.throws(() => f.decrypt(bad), InvalidToken);
    assert.throws(() => new Fernet("short"), /32 url-safe/);
  });
  it("Python decrypts what TS encrypts, TS decrypts what Python encrypts (incl. non-ASCII)", { skip: skipPy }, () => {
    const f = new Fernet(key);
    for (const text of ["abc123", "", "ключ ✓ 日本"]) {
      const tsToken = f.encrypt(text).toString("ascii");
      const out = py(`from cryptography.fernet import Fernet\nprint(json.dumps(Fernet(sys.stdin.readline().strip().encode()).decrypt(sys.stdin.readline().strip().encode()).decode()))`, `${key}\n${tsToken}\n`);
      assert.equal(out, text);
      const pyToken = py(`from cryptography.fernet import Fernet\nk=sys.stdin.readline().strip().encode()\nprint(json.dumps(Fernet(k).encrypt(sys.stdin.readline().rstrip("\\n").encode()).decode()))`, `${key}\n${text}\n`) as string;
      assert.equal(f.decrypt(pyToken), text);
    }
  });
});

describe("Storage on a copy of the real scrobbler.db", { skip: existsSync(join(FIXTURES, "scrobbler.db")) ? false : "no fixture copy" }, () => {
  const creds = JSON.parse(readFileSync(join(FIXTURES, "credentials.json"), "utf8")) as { encryption_key: string };
  const copy = (): string => { const d = mk(); copyFileSync(join(FIXTURES, "scrobbler.db"), join(d, "scrobbler.db")); return join(d, "scrobbler.db"); };

  it("decrypts the stored session keys with the old key (without printing them)", () => {
    const db = copy();
    const s = new Storage(db, creds.encryption_key);
    s.open();
    const raw = new DatabaseSync(db, { readOnly: true });
    const users = (raw.prepare("SELECT matrix_user_id, service_username FROM linked_accounts").all() as { matrix_user_id: string; service_username: string }[]);
    raw.close();
    assert.ok(users.length >= 1);
    for (const u of users) {
      const c = s.getCreds(u.matrix_user_id);
      assert.ok(c, `creds for ${u.matrix_user_id}`);
      assert.equal(c.username, u.service_username);
      assert.ok(/^[A-Za-z0-9_-]{32}$/.test(c.secret), "a Last.fm session key is 32 URL-safe characters"); // (ok(), not match(): a failure must not print the secret)
      assert.equal(s.getLinkedInfo(u.matrix_user_id)?.enabled, true);
    }
    s.close();
  });

  it("opening it changes no table definition (same schema as Python)", () => {
    const db = copy();
    const before = new DatabaseSync(db, { readOnly: true });
    const sql = (d: DatabaseSync): unknown[] => d.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY name").all();
    const was = sql(before);
    before.close();
    const s = new Storage(db, creds.encryption_key);
    s.open();
    s.close();
    const after2 = new DatabaseSync(db, { readOnly: true });
    assert.deepEqual(sql(after2), was);
    after2.close();
  });

  it("Python reads what TS writes (new link, same key)", { skip: skipPy }, () => {
    const db = copy();
    const s = new Storage(db, creds.encryption_key);
    s.open();
    s.saveLinkedAccount("@new:test.local", { service: "lastfm", username: "newbie", secret: "f".repeat(32) });
    s.close();
    const out = py(
      `import asyncio\nfrom storage import Storage\nasync def go():\n    s = Storage(sys.argv[1] if False else ${JSON.stringify(db)}, sys.stdin.readline().strip())\n    await s.open()\n    c = await s.get_creds("@new:test.local")\n    i = await s.get_linked_info("@new:test.local")\n    await s.close()\n    print(json.dumps([c.username, c.secret, c.service, i["enabled"]]))\nasyncio.run(go())`,
      `${creds.encryption_key}\n`);
    assert.deepEqual(out, ["newbie", "f".repeat(32), "lastfm", true]);
  });
});

describe("Last.fm signing, Markdown, help text, dates: same as Python", { skip: skipPy }, () => {
  it("api_sig", () => {
    const cases: Record<string, string>[] = [
      { method: "track.scrobble", api_key: "k", sk: "s", artist: "Sigur Rós", track: "Hoppípolla", timestamp: "1700000000", format: "json" },
      { method: "auth.getToken", api_key: "abc", format: "json" },
      { z: "1", A: "2", a: "3", "é": "4" },
    ];
    for (const params of cases) {
      const expected = py(`from scrobblers.lastfm import _sign\nprint(json.dumps(_sign(json.loads(sys.stdin.read()), "sekrit")))`, JSON.stringify(params));
      assert.equal(sign(params, "sekrit"), expected);
    }
  });
  it("markdown_to_html", () => {
    const cases = [
      "plain", "**bold** and `code`", "a < b && c > d", "line1\nline2 **x**\n`co**de**`", "**a** **b**", "`a\nb`", "**unterminated", "Loved **Artist — Track** on Last.fm.",
      "- `!fm link` — link your Last.fm account", "<b>x</b> **y**", "****", "`` `",
    ];
    const out = py(`import bot\nprint(json.dumps([bot.markdown_to_html(t) for t in json.loads(sys.stdin.read())]))`, JSON.stringify(cases)) as string[];
    assert.deepEqual(cases.map(markdownToHtml), out);
  });
  it("help text and the status date format", () => {
    assert.equal(HELP_TEXT, py(`import commands\nprint(json.dumps(commands.HELP_TEXT))`));
    for (const ts of [0, 1700000000, 1767225540, 1798761600]) {
      const out = py(`from datetime import datetime\nprint(json.dumps(f"{datetime.fromtimestamp(int(sys.stdin.read())):%Y-%m-%d %H:%M}"))`, String(ts));
      assert.equal(formatLinkedAt(ts), out);
    }
  });
});

describe("TOML reader", () => {
  const corpus: string[] = [
    readFileSync(join(import.meta.dirname, "..", "config", "config.example.toml"), "utf8"),
    `# c\n[behavior]\nauto_accept_room_invites_from = ["@a:b.c", '@d:e.f',\n  "@g:h.i", # trailing\n]\nrecovery_lookback_hours = 1_2\nx = 0x1F\nf = 1.5e3\nneg = -7\n[sources]\nallowed = []\n[emitters]\nallowed_user_ids = ["*"]\n[quality]\nrequire_high = true\n`,
    `a.b.c = 1\n[t.u]\n"quoted key" = "esc \\n \\t \\u00e9 \\" end"\nlit = 'C:\\path\\n'\nml = """\nfirst\nsecond \\\n   joined"""\nlml = '''\nraw \\n'''\ninline = { x = 1, y = "two", z = [1, 2] }\nnested = [[1, 2], ["a"]]\nt = true\nf = false\nd = 1979-05-27\n`,
    "",
    "# only a comment\n",
    "[a]\n[a.b]\nk = 'v'\n",
  ];
  it("gives the same tables as tomllib", { skip: skipPy }, () => {
    const out = py(`import tomllib\nprint(json.dumps([tomllib.loads(t) for t in json.loads(sys.stdin.read())], default=str))`, JSON.stringify(corpus)) as unknown[];
    corpus.forEach((t, i) => assert.deepEqual(JSON.parse(JSON.stringify(parseToml(t))), out[i], `case ${i}`));
  });
  it("rejects what it can't read instead of guessing", () => {
    for (const bad of ["[[x]]\na=1", "a = ", "a = 1\na = 2", "[t]\n[t]", "a = 'x", "a = [1, 2", "a = nope", "= 1"]) {
      assert.throws(() => parseToml(bad), /TOML error/, bad);
    }
  });
});

describe("cross-signing crypto", () => {
  it("generated keys: public key matches the seed, sub-keys are signed by the master key", () => {
    const { keys, payload } = generateKeys("@bot:test.local");
    assert.equal(b64(publicFromSeed(keys.master_sk)), keys.master_pub);
    const ssObj = payload["self_signing_key"] as Record<string, unknown>;
    assert.ok((ssObj["signatures"] as Record<string, Record<string, string>>)["@bot:test.local"]?.[`ed25519:${keys.master_pub}`]);
  });
  it("a device signed in TS verifies in TS and in Python's _verify_device_sig", async () => {
    const { keys } = generateKeys("@bot:test.local");
    const device = { algorithms: ["m.olm.v1.curve25519-aes-sha2"], device_id: "DEV", keys: { "curve25519:DEV": "AAA", "ed25519:DEV": "BBB" }, user_id: "@bot:test.local", signatures: { "@bot:test.local": { "ed25519:DEV": "self" } }, unsigned: { device_display_name: "é" } };
    let uploaded: Record<string, unknown> = {};
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_u: unknown, init?: { body?: string }) => { uploaded = JSON.parse(init?.body ?? "{}"); return new Response("{}", { status: 200 }); }) as typeof fetch;
    try {
      const serverData = { device_keys: { "@bot:test.local": { DEV: device } } };
      assert.equal(await signDevice("http://x", "t", "@bot:test.local", "DEV", keys.self_signing_sk, serverData), true);
      const signedDevice = (uploaded["@bot:test.local"] as Record<string, unknown>)["DEV"];
      const after2 = { device_keys: { "@bot:test.local": { DEV: signedDevice } } };
      assert.equal(verifyDeviceSig(after2, "@bot:test.local", "DEV", keys.self_signing_pub), true);
      assert.equal(verifyDeviceSig(serverData, "@bot:test.local", "DEV", keys.self_signing_pub), false);
      if (HAVE_PY) {
        const pyOk = py(`from matrix_bot_common.cross_signing import _verify_device_sig\nd = json.loads(sys.stdin.read())\nprint(json.dumps(_verify_device_sig(d["server"], "@bot:test.local", "DEV", d["pub"])))`,
          JSON.stringify({ server: after2, pub: keys.self_signing_pub }));
        assert.equal(pyOk, true, "Python verifies the signature made in TS");
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
