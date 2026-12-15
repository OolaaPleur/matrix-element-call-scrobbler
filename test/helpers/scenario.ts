// The TS side of test/py/scenario.py: the same scenario steps against the TS PlayTracker/Storage.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ERR_RATE_LIMIT, LastFmError, ScrobbleIgnored, type TrackInfo, type UserCreds } from "../../src/lastfm.ts";
import { PlayTracker } from "../../src/play_tracker.ts";
import { Storage } from "../../src/storage.ts";

export interface Step { op: string; [k: string]: unknown }
export interface Scenario { key: string; cfg: Record<string, unknown>; steps: Step[] }

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
void ERR_RATE_LIMIT;

export async function runScenarioTs(sc: Scenario): Promise<unknown> {
  const dir = mkdtempSync(join(tmpdir(), "scr-scn-"));
  const dbPath = join(dir, "t.db");
  const st = new Storage(dbPath, sc.key);
  st.open();
  const calls: unknown[][] = [];
  let modes: Record<string, string> = {};
  const rec = (kind: string, c: UserCreds, t: TrackInfo): void => { calls.push([kind, c.username, t.artist, t.track, t.album, t.durationS, t.timestamp]); };
  const fake = {
    async nowPlaying(c: UserCreds, t: TrackInfo) { rec("now_playing", c, t); },
    async scrobble(c: UserCreds, t: TrackInfo) {
      rec("scrobble", c, t);
      const mode = modes[c.username] ?? "ok";
      switch (mode) {
        case "ok": return;
        case "session": throw new LastFmError(9, "Invalid session key", 403);
        case "param": throw new LastFmError(6, "Invalid parameters", 400);
        case "rate": throw new LastFmError(29, "Rate limit exceeded", 429);
        case "outage": throw new LastFmError(11, "Service offline", 503);
        case "net": throw new Error("boom");
        case "ign1": throw new ScrobbleIgnored("1", "artist ignored");
        case "ign5": throw new ScrobbleIgnored("5", "daily limit");
        default: throw new Error(mode);
      }
    },
  };
  const messages: string[][] = [];
  const cfg = {
    emittersAllowedUserIds: sc.cfg["emitters_allowed_user_ids"] as string[], sourcesAllowed: sc.cfg["sources_allowed"] as string[],
    sourcesDenied: sc.cfg["sources_denied"] as string[], qualityRequireHigh: sc.cfg["quality_require_high"] as boolean,
    abandonedPlayGraceSeconds: sc.cfg["abandoned_play_grace_seconds"] as number,
  };
  const tr = new PlayTracker(st, fake, async (room, text) => { messages.push([room, text]); }, cfg);
  const log: unknown[][] = [];
  const raw = new DatabaseSync(dbPath);
  for (const step of sc.steps) {
    switch (step.op) {
      case "link":
        st.saveLinkedAccount(step["user"] as string, { service: "lastfm", username: (step["username"] ?? step["user"]) as string, secret: step["secret"] as string });
        if (step["enabled"] === false) st.setEnabled(step["user"] as string, false);
        break;
      case "blacklist": st.addRoomBlacklist(step["user"] as string, step["room"] as string); break;
      case "started":
      case "finished": {
        const c = { ...(step["content"] as Record<string, unknown>) };
        if ("started_ago" in c) { c["started_at"] = Math.floor(Date.now() / 1000) - (c["started_ago"] as number); delete c["started_ago"]; }
        try {
          if (step.op === "started") await tr.onTrackStarted(c, step["room"] as string, step["sender"] as string);
          else await tr.onTrackFinished(c, step["room"] as string, step["sender"] as string);
        } catch (e) {
          log.push(["raised", step.op, e instanceof Error]);
        }
        break;
      }
      case "drain": modes = (step["modes"] ?? {}) as Record<string, string>; await tr.drainOnce(); break;
      case "due": raw.exec("UPDATE scrobble_queue SET next_attempt_at=0"); break;
      case "age": raw.prepare("UPDATE play_state SET started_at = started_at - ?").run(step["seconds"] as number); break;
      case "sweep": log.push(["swept", st.sweepAbandonedPlays(cfg.abandonedPlayGraceSeconds)]); break;
      case "drop_old": st.dropOldPlayStates(step["seconds"] as number); break;
      case "age_finished": raw.prepare("UPDATE finished_plays SET finished_at = finished_at - ?").run(step["seconds"] as number); break;
      default: throw new Error(step.op);
    }
    await sleep(50);
  }
  const now = Math.floor(Date.now() / 1000);
  const q: Record<string, string> = {
    play_state: "SELECT play_id, matrix_user_id, room_id, artist, track, album, duration_s, started_at FROM play_state ORDER BY play_id, matrix_user_id",
    scrobble_queue: `SELECT matrix_user_id, service, artist, track, album, duration_s, played_at, room_id, attempts, next_attempt_at - ${now} AS delay, last_error FROM scrobble_queue ORDER BY id`,
    recently_scrobbled: "SELECT matrix_user_id, artist, track, scrobbled_at FROM recently_scrobbled ORDER BY matrix_user_id, scrobbled_at",
    finished_plays: "SELECT play_id FROM finished_plays ORDER BY play_id",
    linked_accounts: "SELECT matrix_user_id, service_username, enabled FROM linked_accounts ORDER BY matrix_user_id",
  };
  const tables: Record<string, unknown[][]> = {};
  for (const [name, sql] of Object.entries(q)) tables[name] = (raw.prepare(sql).all() as Record<string, unknown>[]).map((r) => Object.values(r));
  raw.close();
  await tr.stop();
  st.close();
  rmSync(dir, { recursive: true, force: true });
  return { calls, messages, log, tables };
}
