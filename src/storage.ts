// SQLite storage (node:sqlite), same file and schema as storage.py so the Python bot can take over again.
// Last.fm session keys are encrypted at rest with Fernet.
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Fernet } from "./fernet.ts";
import type { UserCreds } from "./lastfm.ts";
import { makeLogger } from "./matrix.ts";

const log = makeLogger("storage");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS linked_accounts (
  matrix_user_id        TEXT PRIMARY KEY,
  service               TEXT NOT NULL DEFAULT 'lastfm',
  service_username      TEXT NOT NULL,
  session_key_encrypted BLOB NOT NULL,
  enabled               INTEGER NOT NULL DEFAULT 1,
  linked_at             INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_links (
  matrix_user_id  TEXT PRIMARY KEY,
  service         TEXT NOT NULL DEFAULT 'lastfm',
  request_token   TEXT NOT NULL,
  created_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS play_state (
  play_id         TEXT NOT NULL,
  matrix_user_id  TEXT NOT NULL,
  room_id         TEXT NOT NULL,
  started_at      INTEGER NOT NULL,
  artist          TEXT NOT NULL,
  track           TEXT NOT NULL,
  album           TEXT,
  duration_s      INTEGER NOT NULL,
  PRIMARY KEY (play_id, matrix_user_id)
);

CREATE TABLE IF NOT EXISTS scrobble_queue (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  matrix_user_id   TEXT NOT NULL,
  service          TEXT NOT NULL DEFAULT 'lastfm',
  artist           TEXT NOT NULL,
  track            TEXT NOT NULL,
  album            TEXT,
  duration_s       INTEGER,
  played_at        INTEGER NOT NULL,
  room_id          TEXT,
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  INTEGER NOT NULL,
  last_error       TEXT
);

CREATE TABLE IF NOT EXISTS recently_scrobbled (
  matrix_user_id  TEXT NOT NULL,
  artist          TEXT NOT NULL,
  track           TEXT NOT NULL,
  scrobbled_at    INTEGER NOT NULL,
  PRIMARY KEY (matrix_user_id, scrobbled_at)
);

-- play_ids whose track_finished was handled, so a replayed track_started or
-- track_finished for them is ignored (pruned with play_state after the lookback)
CREATE TABLE IF NOT EXISTS finished_plays (
  play_id      TEXT PRIMARY KEY,
  finished_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS room_blacklist (
  matrix_user_id  TEXT NOT NULL,
  room_id         TEXT NOT NULL,
  PRIMARY KEY (matrix_user_id, room_id)
);

CREATE INDEX IF NOT EXISTS idx_play_state_started_at ON play_state(started_at);
CREATE INDEX IF NOT EXISTS idx_scrobble_queue_next   ON scrobble_queue(next_attempt_at);
`;

export const BACKOFF = [60, 300, 1800, 7200, 21600];
// A play with an unknown duration (0) is swept after this many seconds instead.
export const UNKNOWN_DURATION_S = 3600;

export interface PlayStateRow {
  play_id: string;
  matrix_user_id: string;
  room_id: string;
  started_at: number;
  artist: string;
  track: string;
  album: string | null;
  duration_s: number;
}

export interface QueueRow {
  id: number;
  matrix_user_id: string;
  service: string;
  artist: string;
  track: string;
  album: string | null;
  duration_s: number | null;
  played_at: number;
  room_id: string | null;
  attempts: number;
  next_attempt_at: number;
  last_error: string | null;
}

export interface NewScrobble {
  matrix_user_id: string;
  service: string;
  artist: string;
  track: string;
  album: string | null;
  duration_s: number | null;
  played_at: number;
  room_id: string | null;
}

export interface LinkedInfo { username: string; enabled: boolean; linked_at: number }

const now = (): number => Math.floor(Date.now() / 1000);

export class Storage {
  private readonly fernet: Fernet;
  private db: DatabaseSync | null = null;

  private readonly dbPath: string;
  constructor(dbPath: string, encryptionKey: string) {
    this.dbPath = dbPath;
    this.fernet = new Fernet(encryptionKey);
  }

  private get d(): DatabaseSync {
    if (!this.db) throw new Error("storage is not open");
    return this.db;
  }

  open(): void {
    mkdirSync(dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.d.exec(SCHEMA);
    // room_id was added to scrobble_queue on 2026-11-25 (for the "session expired" notice)
    const columns = new Set((this.d.prepare("PRAGMA table_info(scrobble_queue)").all() as { name: string }[]).map((r) => r.name));
    if (!columns.has("room_id")) this.d.exec("ALTER TABLE scrobble_queue ADD COLUMN room_id TEXT");
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }

  private tx<T>(fn: () => T): T {
    this.d.exec("BEGIN");
    try {
      const r = fn();
      this.d.exec("COMMIT");
      return r;
    } catch (e) {
      this.d.exec("ROLLBACK");
      throw e;
    }
  }

  // ---- linked accounts

  getCreds(matrixUserId: string, service = "lastfm"): UserCreds | null {
    const row = this.d.prepare(
      "SELECT service_username, session_key_encrypted, enabled FROM linked_accounts WHERE matrix_user_id=? AND service=?",
    ).get(matrixUserId, service) as { service_username: string; session_key_encrypted: Uint8Array; enabled: number } | undefined;
    if (!row || !row.enabled) return null;
    return { service, username: row.service_username, secret: this.fernet.decrypt(Buffer.from(row.session_key_encrypted)) };
  }

  saveLinkedAccount(matrixUserId: string, creds: UserCreds): void {
    this.d.prepare(
      "INSERT OR REPLACE INTO linked_accounts (matrix_user_id, service, service_username, session_key_encrypted, enabled, linked_at) VALUES (?,?,?,?,1,?)",
    ).run(matrixUserId, creds.service, creds.username, this.fernet.encrypt(creds.secret), now());
  }

  deleteLinkedAccount(matrixUserId: string, service = "lastfm"): void {
    this.d.prepare("DELETE FROM linked_accounts WHERE matrix_user_id=? AND service=?").run(matrixUserId, service);
  }

  setEnabled(matrixUserId: string, enabled: boolean, service = "lastfm"): void {
    this.d.prepare("UPDATE linked_accounts SET enabled=? WHERE matrix_user_id=? AND service=?").run(enabled ? 1 : 0, matrixUserId, service);
  }

  getLinkedInfo(matrixUserId: string, service = "lastfm"): LinkedInfo | null {
    const row = this.d.prepare(
      "SELECT service_username, enabled, linked_at FROM linked_accounts WHERE matrix_user_id=? AND service=?",
    ).get(matrixUserId, service) as { service_username: string; enabled: number; linked_at: number } | undefined;
    return row ? { username: row.service_username, enabled: Boolean(row.enabled), linked_at: row.linked_at } : null;
  }

  // ---- pending links

  savePendingLink(matrixUserId: string, requestToken: string, service = "lastfm"): void {
    this.d.prepare("INSERT OR REPLACE INTO pending_links (matrix_user_id, service, request_token, created_at) VALUES (?,?,?,?)")
      .run(matrixUserId, service, requestToken, now());
  }

  popPendingLink(matrixUserId: string, service = "lastfm"): string | null {
    return this.tx(() => {
      const row = this.d.prepare("SELECT request_token FROM pending_links WHERE matrix_user_id=? AND service=?")
        .get(matrixUserId, service) as { request_token: string } | undefined;
      if (!row) return null;
      this.d.prepare("DELETE FROM pending_links WHERE matrix_user_id=? AND service=?").run(matrixUserId, service);
      return row.request_token;
    });
  }

  // ---- play state

  insertPlayState(playId: string, matrixUserId: string, roomId: string, startedAt: number, artist: string, track: string,
    album: string | null, durationS: number): void {
    this.d.prepare(
      "INSERT OR IGNORE INTO play_state (play_id, matrix_user_id, room_id, started_at, artist, track, album, duration_s) VALUES (?,?,?,?,?,?,?,?)",
    ).run(playId, matrixUserId, roomId, startedAt, artist, track, album, durationS);
  }

  getPlayStateRows(playId: string): PlayStateRow[] {
    return (this.d.prepare("SELECT * FROM play_state WHERE play_id=?").all(playId) as unknown[]).map((r) => ({ ...(r as PlayStateRow) }));
  }

  isPlayFinished(playId: string): boolean {
    return this.d.prepare("SELECT 1 FROM finished_plays WHERE play_id=?").get(playId) !== undefined;
  }

  /**
   * In one transaction: queue the scrobbles, drop the play's state, mark it finished.
   * A crash can't leave a queued scrobble whose play is still pending (which a replay would queue again).
   */
  finishPlay(playId: string, scrobbles: NewScrobble[]): void {
    const t = now();
    this.tx(() => {
      const ins = this.d.prepare(
        "INSERT INTO scrobble_queue (matrix_user_id, service, artist, track, album, duration_s, played_at, room_id, attempts, next_attempt_at) VALUES (?,?,?,?,?,?,?,?,0,?)",
      );
      for (const s of scrobbles) ins.run(s.matrix_user_id, s.service, s.artist, s.track, s.album, s.duration_s, s.played_at, s.room_id, t);
      this.d.prepare("DELETE FROM play_state WHERE play_id=?").run(playId);
      this.d.prepare("INSERT OR IGNORE INTO finished_plays (play_id, finished_at) VALUES (?,?)").run(playId, t);
    });
  }

  sweepAbandonedPlays(graceSeconds: number): number {
    const t = now();
    const rows = this.d.prepare(
      "SELECT play_id, matrix_user_id, artist, track, duration_s, started_at FROM play_state " +
      "WHERE started_at < (? - 2 * (CASE WHEN duration_s > 0 THEN duration_s ELSE ? END) - ?)",
    ).all(t, UNKNOWN_DURATION_S, graceSeconds) as unknown as PlayStateRow[];
    for (const r of rows) log.warn(`Sweeping abandoned play_id=${r.play_id} user=${r.matrix_user_id} track='${r.artist} - ${r.track}'`);
    if (rows.length) {
      this.tx(() => {
        for (const id of new Set(rows.map((r) => r.play_id))) this.d.prepare("DELETE FROM play_state WHERE play_id=?").run(id);
      });
    }
    return rows.length;
  }

  dropOldPlayStates(maxAgeSeconds: number): void {
    const cutoff = now() - maxAgeSeconds;
    this.d.prepare("DELETE FROM play_state WHERE started_at < ?").run(cutoff);
    this.d.prepare("DELETE FROM finished_plays WHERE finished_at < ?").run(cutoff);
  }

  // ---- scrobble queue

  getDueScrobbles(): QueueRow[] {
    return (this.d.prepare("SELECT * FROM scrobble_queue WHERE next_attempt_at <= ? ORDER BY id").all(now()) as unknown[])
      .map((r) => ({ ...(r as QueueRow) }));
  }

  deleteScrobbleQueueRow(rowId: number): void {
    this.d.prepare("DELETE FROM scrobble_queue WHERE id=?").run(rowId);
  }

  bumpScrobbleRetry(rowId: number, attempts: number, error: string): void {
    if (attempts >= BACKOFF.length) {
      log.error(`Scrobble id=${rowId} exhausted retries, dropping. Last error: ${error}`);
      this.deleteScrobbleQueueRow(rowId);
      return;
    }
    const delay = BACKOFF[attempts] as number;
    this.d.prepare("UPDATE scrobble_queue SET attempts=?, next_attempt_at=?, last_error=? WHERE id=?")
      .run(attempts + 1, now() + delay, error.slice(0, 500), rowId);
  }

  // ---- recently scrobbled

  /** After Last.fm accepted it: drop the queue row and remember it for !fm love, atomically. */
  completeScrobble(rowId: number, matrixUserId: string, artist: string, track: string, scrobbledAt: number): void {
    this.tx(() => {
      this.d.prepare("DELETE FROM scrobble_queue WHERE id=?").run(rowId);
      this.d.prepare("INSERT OR REPLACE INTO recently_scrobbled (matrix_user_id, artist, track, scrobbled_at) VALUES (?,?,?,?)")
        .run(matrixUserId, artist, track, scrobbledAt);
      // Only the last hour is ever read (!fm love); keep a day.
      this.d.prepare("DELETE FROM recently_scrobbled WHERE scrobbled_at < ?").run(now() - 86400);
    });
  }

  getRecentScrobble(matrixUserId: string, withinSeconds = 3600): { artist: string; track: string; scrobbled_at: number } | null {
    const row = this.d.prepare(
      "SELECT artist, track, scrobbled_at FROM recently_scrobbled WHERE matrix_user_id=? AND scrobbled_at >= ? ORDER BY scrobbled_at DESC LIMIT 1",
    ).get(matrixUserId, now() - withinSeconds) as { artist: string; track: string; scrobbled_at: number } | undefined;
    return row ? { ...row } : null;
  }

  // ---- room blacklist

  addRoomBlacklist(matrixUserId: string, roomId: string): void {
    this.d.prepare("INSERT OR IGNORE INTO room_blacklist (matrix_user_id, room_id) VALUES (?,?)").run(matrixUserId, roomId);
  }

  removeRoomBlacklist(matrixUserId: string, roomId: string): void {
    this.d.prepare("DELETE FROM room_blacklist WHERE matrix_user_id=? AND room_id=?").run(matrixUserId, roomId);
  }

  isRoomBlacklisted(matrixUserId: string, roomId: string): boolean {
    return this.d.prepare("SELECT 1 FROM room_blacklist WHERE matrix_user_id=? AND room_id=?").get(matrixUserId, roomId) !== undefined;
  }

  getBlacklistedRooms(matrixUserId: string): string[] {
    return (this.d.prepare("SELECT room_id FROM room_blacklist WHERE matrix_user_id=?").all(matrixUserId) as { room_id: string }[]).map((r) => r.room_id);
  }
}
