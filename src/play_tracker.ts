// The play state machine (play_tracker.py): track_started -> play_state rows and "now playing";
// track_finished -> scrobble queue; a drain loop submits the queue to Last.fm with backoff; a sweep
// loop drops plays whose track_finished never came.
import type { Config } from "./config.ts";
import {
  ERR_RATE_LIMIT, LastFmError, ScrobbleIgnored, type TrackInfo, type UserCreds,
} from "./lastfm.ts";
import { makeLogger } from "./matrix.ts";
import type { NewScrobble, QueueRow, Storage } from "./storage.ts";

const log = makeLogger("play_tracker");

export interface Scrobbler {
  nowPlaying(creds: UserCreds, track: TrackInfo): Promise<void>;
  scrobble(creds: UserCreds, track: TrackInfo): Promise<void>;
}

type Content = Record<string, unknown>;
type Rules = Pick<Config, "emittersAllowedUserIds" | "sourcesAllowed" | "sourcesDenied" | "qualityRequireHigh">;

const nowS = (): number => Date.now() / 1000;

// Python's `or`: empty / 0 / null / undefined / false are all "falsy"
const falsy = (v: unknown): boolean => v === undefined || v === null || v === false || v === 0 || v === "" ||
  (Array.isArray(v) && v.length === 0);

/** int(v or default) like the Python bot: numbers truncate, numeric strings parse, anything else throws. */
export function pyInt(v: unknown, dflt: number): number {
  if (falsy(v)) return Math.trunc(dflt);
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error("cannot convert float to integer");
    return Math.trunc(v);
  }
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string" && /^\s*[+-]?\d+(_\d+)*\s*$/.test(v)) return Number.parseInt(v.replace(/_/g, ""), 10);
  throw new Error(`invalid literal for int() with base 10: ${JSON.stringify(v)}`);
}

export function emitterAllowed(sender: string, cfg: Pick<Config, "emittersAllowedUserIds">): boolean {
  // The event's real sender, not content["emitter"]: anyone in the room could write that.
  const a = cfg.emittersAllowedUserIds;
  return (a.length === 1 && a[0] === "*") || a.includes(sender);
}

export function shouldAcceptTrack(content: Content, sender: string, cfg: Rules): [boolean, string | null] {
  const source = (falsy(content["source"]) && content["source"] === undefined ? "" : content["source"]) as string;
  const quality = (content["metadata_quality"] === undefined ? "low" : content["metadata_quality"]) as string;
  const artist = String(falsy(content["artist"]) ? "" : content["artist"]).trim();
  const track = String(falsy(content["track"]) ? "" : content["track"]).trim();

  if (!emitterAllowed(sender, cfg)) return [false, `emitter not allowed: ${sender}`];

  if (!(cfg.sourcesAllowed.length === 1 && cfg.sourcesAllowed[0] === "*")) {
    if (!cfg.sourcesAllowed.includes(source)) return [false, `source not in allowed: ${source}`];
  }
  if (cfg.sourcesDenied.includes(source)) return [false, `source in denied: ${source}`];

  if (cfg.qualityRequireHigh && quality !== "high") return [false, `metadata_quality=${quality}, require_high=true`];

  if (!artist || !track) return [false, "empty artist or track"];
  return [true, null];
}

export function meetsLastfmThreshold(playedS: number, durationS: number): boolean {
  return playedS >= 30 && (playedS >= durationS / 2 || playedS >= 240);
}

type PlayCfg = Rules & Pick<Config, "abandonedPlayGraceSeconds">;

export class PlayTracker {
  private drainTimer: { cancel: () => void; done: Promise<void> } | null = null;
  private sweepTimer: { cancel: () => void; done: Promise<void> } | null = null;
  private readonly nowPlayingTasks = new Set<Promise<void>>();

  private readonly storage: Storage;
  private readonly scrobbler: Scrobbler;
  private readonly sendMessage: (roomId: string, text: string) => Promise<void>;
  private readonly cfg: PlayCfg;

  constructor(storage: Storage, scrobbler: Scrobbler, sendMessage: (roomId: string, text: string) => Promise<void>, cfg: PlayCfg) {
    this.storage = storage;
    this.scrobbler = scrobbler;
    this.sendMessage = sendMessage;
    this.cfg = cfg;
  }

  startBackgroundTasks(drainIntervalS: number, sweepIntervalS: number): void {
    this.drainTimer = this.loop(drainIntervalS, () => this.drainLoopStep());
    this.sweepTimer = this.loop(sweepIntervalS, () => this.sweepLoopStep());
  }

  async stop(): Promise<void> {
    for (const t of [this.drainTimer, this.sweepTimer]) {
      if (t) {
        t.cancel();
        await t.done;
      }
    }
    await Promise.allSettled([...this.nowPlayingTasks]);
  }

  // run fn now, then every `intervalS` seconds, until cancelled
  private loop(intervalS: number, fn: () => Promise<void>): { cancel: () => void; done: Promise<void> } {
    let cancelled = false;
    let wake: () => void = () => {};
    const done = (async () => {
      while (!cancelled) {
        await fn();
        if (cancelled) break;
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, intervalS * 1000);
          wake = () => { clearTimeout(t); resolve(); };
        });
      }
    })();
    return { cancel: () => { cancelled = true; wake(); }, done };
  }

  // ---- track_started

  async onTrackStarted(content: Content, roomId: string, sender: string): Promise<void> {
    let [accept, dropReason] = shouldAcceptTrack(content, sender, this.cfg);
    if (accept && falsy(content["play_id"])) [accept, dropReason] = [false, "no play_id"];
    if (accept && this.storage.isPlayFinished(content["play_id"] as string)) {
      log.debug(`track_started play_id=${String(content["play_id"])} already finished (replay), ignored`);
      return;
    }
    if (!accept) {
      log.info(`track_started dropped: play_id=${String(content["play_id"])} reason=${dropReason} artist=${JSON.stringify(content["artist"])} ` +
        `track=${JSON.stringify(content["track"])} source=${JSON.stringify(content["source"])} quality=${JSON.stringify(content["metadata_quality"])}`);
      return;
    }

    const playId = content["play_id"] as string;
    const artist = content["artist"] as string;
    const track = content["track"] as string;
    const album = falsy(content["album"]) ? null : (content["album"] as string);
    const durationS = pyInt(content["duration_s"], 0);
    const startedAt = pyInt(content["started_at"], nowS());
    const participants = (Array.isArray(content["call_participants"]) ? content["call_participants"] : []) as string[];
    log.debug(`play_id=${playId} participants=${JSON.stringify(participants)}`);
    // Events replayed after a restart can be long over: track them (their
    // track_finished may follow), but don't announce them as playing now.
    const stillPlaying = nowS() - startedAt < Math.max(durationS, 60);

    let inserted = 0;
    for (const userId of participants) {
      const creds = this.getEligibleCreds(userId, roomId);
      if (creds === null) {
        log.debug(`play_id=${playId} skipped user=${userId} (no creds or blacklisted)`);
        continue;
      }
      this.storage.insertPlayState(playId, userId, roomId, startedAt, artist, track, album, durationS);
      log.info(`play_id=${playId} RECEIVED_STARTED for user=${userId}`);
      inserted++;

      if (stillPlaying) {
        const ti: TrackInfo = { artist, track, album, durationS, timestamp: startedAt };
        const task = this.sendNowPlaying(creds, ti).finally(() => this.nowPlayingTasks.delete(task));
        this.nowPlayingTasks.add(task);
      }
    }
    if (inserted === 0) {
      log.warn(`play_id=${playId} track_started produced no play_state rows (participants=${participants.length}, none linked/eligible)`);
    }
  }

  private async sendNowPlaying(creds: UserCreds, track: TrackInfo): Promise<void> {
    try {
      await this.scrobbler.nowPlaying(creds, track);
    } catch (e) {
      log.debug(`now_playing failed (silenced): ${String(e)}`);
    }
  }

  // ---- track_finished

  async onTrackFinished(content: Content, roomId: string, sender: string): Promise<void> {
    const playId = content["play_id"] as string | undefined;
    if (!emitterAllowed(sender, this.cfg)) {
      log.info(`track_finished dropped: play_id=${String(playId)} emitter not allowed: ${sender}`);
      return;
    }
    if (falsy(playId)) {
      log.info("track_finished dropped: no play_id");
      return;
    }
    const id = playId as string;
    if (this.storage.isPlayFinished(id)) {
      log.debug(`track_finished play_id=${id} already handled (replay), ignored`);
      return;
    }
    const playedS = pyInt(content["played_s"], 0);
    const reason = falsy(content["reason"]) && content["reason"] === undefined ? "" : content["reason"];
    const eligible = new Set(Array.isArray(content["eligible_participants"]) ? (content["eligible_participants"] as string[]) : []);

    const rows = this.storage.getPlayStateRows(id).filter((r) => r.room_id === roomId);
    if (rows.length === 0) log.debug(`play_id=${id} no play_state rows found (never started for a linked user)`);

    const scrobbles: NewScrobble[] = [];
    for (const row of rows) {
      const userId = row.matrix_user_id;
      if (eligible.has(userId) && reason === "finished" && meetsLastfmThreshold(playedS, row.duration_s)) {
        scrobbles.push({
          matrix_user_id: userId, service: "lastfm", artist: row.artist, track: row.track, album: row.album,
          duration_s: row.duration_s, played_at: row.started_at, room_id: row.room_id,
        });
        log.info(`play_id=${id} ENQUEUED_SCROBBLE for user=${userId} track='${row.artist} - ${row.track}'`);
      } else {
        log.info(`play_id=${id} DROPPED for user=${userId} (eligible=${eligible.has(userId)} reason=${String(reason)} played_s=${playedS} duration_s=${row.duration_s})`);
      }
    }
    // Queue, clear the play and mark it finished in one transaction (replay-safe).
    this.storage.finishPlay(id, scrobbles);
  }

  // ---- queue drain

  private async drainLoopStep(): Promise<void> {
    try {
      await this.drainOnce();
    } catch (e) {
      log.error("Drain loop error", e);
    }
  }

  async drainOnce(): Promise<void> {
    for (const row of this.storage.getDueScrobbles()) {
      const { id: rowId, matrix_user_id: userId, service, attempts } = row;

      const creds = this.storage.getCreds(userId, service);
      if (creds === null) {
        log.warn(`Scrobble id=${rowId}: user=${userId} has no valid creds, dropping`);
        this.storage.deleteScrobbleQueueRow(rowId);
        continue;
      }
      const ti: TrackInfo = { artist: row.artist, track: row.track, album: row.album, durationS: row.duration_s, timestamp: row.played_at };

      try {
        await this.scrobbler.scrobble(creds, ti);
      } catch (e) {
        if (e instanceof ScrobbleIgnored) {
          if (e.retryable) { // daily scrobble limit
            log.warn(`Scrobble id=${rowId} attempt=${attempts} deferred: ${e.message}`);
            this.storage.bumpScrobbleRetry(rowId, attempts, e.message);
          } else {
            log.warn(`Scrobble id=${rowId} user=${userId} dropped: ${e.message}`);
            this.storage.deleteScrobbleQueueRow(rowId);
          }
        } else if (e instanceof LastFmError) {
          if (e.invalidSession) {
            await this.unlinkExpired(row, e);
          } else if (e.retryable) {
            log.warn(`Scrobble id=${rowId} attempt=${attempts} failed: ${e.message}`);
            this.storage.bumpScrobbleRetry(rowId, attempts, e.message);
            if (e.code === ERR_RATE_LIMIT) {
              log.warn("Last.fm rate limit: stopping this drain pass");
              return;
            }
          } else {
            // Invalid parameters / resource: a retry won't help.
            log.error(`Scrobble id=${rowId} user=${userId} dropped: ${e.message}`);
            this.storage.deleteScrobbleQueueRow(rowId);
          }
        } else { // network errors, Last.fm outages without a JSON body
          const msg = e instanceof Error ? e.message : String(e);
          log.warn(`Scrobble id=${rowId} attempt=${attempts} failed: ${msg}`);
          this.storage.bumpScrobbleRetry(rowId, attempts, msg);
        }
        continue;
      }
      this.storage.completeScrobble(rowId, userId, ti.artist, ti.track, ti.timestamp);
      log.info(`SCROBBLED id=${rowId} user=${userId} '${ti.artist} - ${ti.track}'`);
    }
  }

  private async unlinkExpired(row: QueueRow, e: Error): Promise<void> {
    // Unlink rather than disable: `!fm on` would just re-enable the dead session key.
    // The user's other queued scrobbles are dropped as "no valid creds" on their turn.
    log.error(`Bad session for user=${row.matrix_user_id}, unlinking. Error: ${e.message}`);
    this.storage.deleteLinkedAccount(row.matrix_user_id, row.service);
    this.storage.deleteScrobbleQueueRow(row.id);
    if (row.room_id) {
      await this.sendMessage(row.room_id, `${row.matrix_user_id}: your Last.fm session expired. Run \`!fm link\` to re-link.`);
    }
  }

  // ---- abandoned sweep

  private async sweepLoopStep(): Promise<void> {
    try {
      const count = this.storage.sweepAbandonedPlays(this.cfg.abandonedPlayGraceSeconds);
      if (count) log.warn(`Swept ${count} abandoned play_state rows`);
    } catch (e) {
      log.error("Sweep loop error", e);
    }
  }

  // ---- helpers

  private getEligibleCreds(userId: string, roomId: string): UserCreds | null {
    const creds = this.storage.getCreds(userId, "lastfm");
    if (creds === null) return null;
    if (this.storage.isRoomBlacklisted(userId, roomId)) return null;
    return creds;
  }
}
