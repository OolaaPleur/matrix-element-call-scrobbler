// The Python PlayTracker/Storage and the TS port are run through the same scenarios, with a fake
// Last.fm, and must end with the same calls, messages and database rows. (No network, temp DBs.)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Fernet } from "../src/fernet.ts";
import { runScenarioTs, type Scenario, type Step } from "./helpers/scenario.ts";
import { HAVE_PY, PY_BIN, PY_DIR } from "./helpers/py.ts";

const KEY = Fernet.generateKey();
const BOT = "@musicbot:test.local";
const ROOM = "!room:test.local";
const ROOM2 = "!other:test.local";
const cfg = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  emitters_allowed_user_ids: [BOT], sources_allowed: ["*"], sources_denied: [], quality_require_high: false,
  abandoned_play_grace_seconds: 60, ...over,
});
const links: Step[] = [
  { op: "link", user: "@a:test.local", username: "alice_fm", secret: "a".repeat(32) },
  { op: "link", user: "@b:test.local", username: "bob_fm", secret: "b".repeat(32) },
  { op: "link", user: "@c:test.local", username: "carol_fm", secret: "c".repeat(32), enabled: false },
];
const T0 = Math.floor(Date.now() / 1000); // one clock for both sides
const started = (id: string, extra: Record<string, unknown> = {}, room = ROOM, sender = BOT): Step => {
  const { started_ago = 5, ...rest } = { ...extra } as Record<string, unknown> & { started_ago?: number };
  return {
    op: "started", room, sender,
    content: { play_id: id, artist: "Artist", track: `Track ${id}`, album: "Album", duration_s: 200, source: "youtube_music",
      metadata_quality: "high", started_at: started_ago === undefined ? undefined : T0 - started_ago,
      call_participants: ["@a:test.local", "@b:test.local", "@c:test.local", "@nobody:test.local"], ...rest },
  };
};
const finished = (id: string, extra: Record<string, unknown> = {}, room = ROOM, sender = BOT): Step => ({
  op: "finished", room, sender,
  content: { play_id: id, played_s: 200, reason: "finished", eligible_participants: ["@a:test.local", "@b:test.local", "@c:test.local"], ...extra },
});

const scenarios: Record<string, Scenario> = {
  "happy path: started, finished, drain": { key: KEY, cfg: cfg(), steps: [...links, started("p1"), finished("p1"), { op: "drain" }] },
  "threshold rules (30 s minimum, half or 240 s) and the reasons": {
    key: KEY, cfg: cfg(), steps: [...links,
      started("t1"), finished("t1", { played_s: 29 }),
      started("t2", { duration_s: 100 }), finished("t2", { played_s: 50 }),
      started("t3", { duration_s: 100 }), finished("t3", { played_s: 49 }),
      started("t4", { duration_s: 1000 }), finished("t4", { played_s: 240 }),
      started("t5", { duration_s: 1000 }), finished("t5", { played_s: 239 }),
      started("t6", { duration_s: 0 }), finished("t6", { played_s: 31 }),
      started("t7"), finished("t7", { reason: "skipped" }),
      started("t8"), finished("t8", { eligible_participants: ["@b:test.local"] }),
      { op: "drain" }],
  },
  "filters: emitter, source allow/deny, quality, empty artist/track, no play_id": {
    key: KEY, cfg: cfg({ sources_allowed: ["youtube_music", "youtube"], sources_denied: ["youtube"], quality_require_high: true }), steps: [...links,
      started("f1", {}, ROOM, "@mallory:test.local"), started("f2", { source: "other" }), started("f3", { source: "youtube" }),
      started("f4", { metadata_quality: "low" }), started("f5", { artist: "  " }), started("f6", { track: "" }), started("f7", { play_id: "" }),
      started("f8", { source: undefined }), started("f9", { metadata_quality: undefined }),
      started("ok1"), finished("f1", {}, ROOM, "@mallory:test.local"), finished("ok1"), { op: "drain" }],
  },
  "wildcard emitters and sources": {
    key: KEY, cfg: cfg({ emitters_allowed_user_ids: ["*"] }), steps: [...links, started("w1", {}, ROOM, "@anyone:test.local"), finished("w1", {}, ROOM, "@anyone:test.local"), { op: "drain" }],
  },
  "replay: duplicate events, finished before started, other room": {
    key: KEY, cfg: cfg(), steps: [...links,
      started("r1"), started("r1"), finished("r1"), started("r1"), finished("r1"),
      finished("r2"), started("r2"),
      started("r3"), finished("r3", {}, ROOM2),
      { op: "drain" }],
  },
  "old events replayed after a restart: tracked, but no now-playing": {
    key: KEY, cfg: cfg(), steps: [...links, started("o1", { started_ago: 4000 }), started("o2", { started_ago: 30, duration_s: 0 }), started("o3", { started_ago: 90, duration_s: 0 }), finished("o1"), { op: "drain" }],
  },
  "blacklisted room and disabled user": {
    key: KEY, cfg: cfg(), steps: [...links, { op: "blacklist", user: "@a:test.local", room: ROOM }, started("b1"), finished("b1"), { op: "drain" }],
  },
  "bad numbers: strings, floats, garbage": {
    key: KEY, cfg: cfg(), steps: [...links, started("n1", { duration_s: "200", started_ago: undefined, started_at: "1700000000" }), finished("n1", { played_s: "200" }),
      started("n2", { duration_s: 200.9 }), finished("n2", { played_s: 100.5 }),
      started("n3", { duration_s: "abc" }), finished("n4", { played_s: "x" }), { op: "drain" }],
  },
  "Last.fm errors: session expired, bad params, outage, network, ignored, daily limit, rate limit": {
    key: KEY, cfg: cfg(), steps: [...links,
      { op: "link", user: "@d:test.local", username: "dave_fm", secret: "d".repeat(32) },
      { op: "link", user: "@e:test.local", username: "eve_fm", secret: "e".repeat(32) },
      { op: "link", user: "@f:test.local", username: "frank_fm", secret: "f".repeat(32) },
      started("e1", { call_participants: ["@a:test.local", "@b:test.local", "@d:test.local", "@e:test.local", "@f:test.local"] }),
      finished("e1", { eligible_participants: ["@a:test.local", "@b:test.local", "@d:test.local", "@e:test.local", "@f:test.local"] }),
      { op: "drain", modes: { alice_fm: "session", bob_fm: "outage", dave_fm: "net", eve_fm: "ign5", frank_fm: "ign1" } },
      { op: "due" },
      { op: "drain", modes: { bob_fm: "param", dave_fm: "ok", eve_fm: "ign5" } },
      started("e2", { call_participants: ["@a:test.local", "@b:test.local"] }), finished("e2", { eligible_participants: ["@a:test.local", "@b:test.local"] }),
      { op: "link", user: "@a:test.local", username: "alice_fm", secret: "a".repeat(32) },
      { op: "drain", modes: { alice_fm: "rate" } }],
  },
  "retries run out after five failures": {
    key: KEY, cfg: cfg(), steps: [...links, started("x1"), finished("x1"),
      ...[1, 2, 3, 4, 5, 6].flatMap((): Step[] => [{ op: "drain", modes: { alice_fm: "outage", bob_fm: "net" } }, { op: "due" }])],
  },
  "sweep of abandoned plays and pruning of old state": {
    key: KEY, cfg: cfg(), steps: [...links, started("s1"), started("s2", { duration_s: 0 }), started("s3", { duration_s: 3000 }),
      { op: "sweep" }, { op: "age", seconds: 500 }, { op: "sweep" }, { op: "age", seconds: 7000 }, { op: "sweep" },
      started("s4"), finished("s4"), { op: "age_finished", seconds: 30000 }, { op: "drop_old", seconds: 21600 }, { op: "sweep" }],
  },
  "two rooms, the same play id": {
    key: KEY, cfg: cfg(), steps: [...links, started("m1", {}, ROOM), started("m1", {}, ROOM2), finished("m1", {}, ROOM2), { op: "drain" }],
  },
};

// JSON drops `undefined` keys: that is the Python side's view of "missing"
const prune = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

describe("PlayTracker + Storage: Python and TS give the same result", { skip: HAVE_PY ? false : "no Python checkout of the old bot" }, () => {
  for (const [name, sc] of Object.entries(scenarios)) {
    it(name, async () => {
      const scenario = prune(sc) as Scenario;
      const r = spawnSync(PY_BIN, [join(import.meta.dirname, "py", "scenario.py"), PY_DIR], {
        input: JSON.stringify(scenario), encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONPATH: "" },
      });
      assert.equal(r.status, 0, r.stderr);
      const py = JSON.parse(r.stdout) as Record<string, unknown>;
      const ts = prune(await runScenarioTs(scenario)) as Record<string, unknown>;
      // delays are "next attempt minus now", measured a moment apart
      const norm = (x: Record<string, unknown>): Record<string, unknown> => {
        const t = (x["tables"] as Record<string, unknown[][]>)["scrobble_queue"] as unknown[][];
        for (const row of t) row[9] = Math.round((row[9] as number) / 5) * 5 || 0; // (|| 0: no -0)
        return x;
      };
      assert.deepEqual(norm(ts), norm(py));
      // a scenario that does nothing proves nothing
      assert.ok(((py["calls"] as unknown[]).length + (py["tables"] as Record<string, unknown[]>)["finished_plays"]!.length) > 0 || name.includes("filters"));
    });
  }
});
