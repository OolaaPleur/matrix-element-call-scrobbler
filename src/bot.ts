// The bot (bot.py + event_handler.py + auto_accept.py): joins the rooms it is invited to, scrobbles the
// music bot's track events, answers !fm commands. Talks to Matrix only through MatrixPort.
import { ensureCrossSigning } from "./cross_signing.ts";
import type { Config } from "./config.ts";
import { CommandRouter } from "./commands.ts";
import type { LastFm } from "./lastfm.ts";
import { LinkingManager } from "./linking.ts";
import {
  SerialQueue, SeenSet, TaskRunner, errText, makeLogger, type MatrixPort, type RawEvent, type RoomEventMeta,
} from "./matrix.ts";
import { PlayTracker } from "./play_tracker.ts";
import type { Storage } from "./storage.ts";

const log = makeLogger("bot");

export const EVT_TRACK_STARTED = "dev.elementcall.musicbot.track_started";
export const EVT_TRACK_FINISHED = "dev.elementcall.musicbot.track_finished";

/** The little Markdown the replies use: **bold**, `code`, line breaks. */
export function markdownToHtml(text: string): string {
  const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const parts = escaped.split(/(`[^`\n]+`)/);
  return parts
    .map((part, i) => (i % 2 ? `<code>${part.slice(1, -1)}</code>` : part.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")))
    .join("")
    .replace(/\n/g, "<br>");
}

export interface BotOptions {
  dataDir: string;
  /** Seconds to wait for a missing megolm key before giving up on an event (nio never retried; the restart replay did). */
  decryptRetryDelays?: number[];
}

export class ScrobblerBot {
  private readonly tracker: PlayTracker;
  private readonly commands: CommandRouter;
  private readonly queue = new SerialQueue();
  private readonly tasks = new TaskRunner();
  private readonly seenCommands = new SeenSet();
  private readonly trusted: Set<string>;
  // events whose megolm key hadn't arrived yet, by session id
  private readonly pendingMegolm = new Map<string, { roomId: string; events: RawEvent[] }>();
  private readonly decryptDelays: number[];
  private stopped = false;
  private skippedUndecryptable = 0;

  private readonly matrix: MatrixPort;
  private readonly cfg: Config;
  private readonly storage: Storage;
  private readonly lastfm: LastFm;
  private readonly opts: BotOptions;
  constructor(matrix: MatrixPort, cfg: Config, storage: Storage, lastfm: LastFm, opts: BotOptions) {
    this.matrix = matrix;
    this.cfg = cfg;
    this.storage = storage;
    this.lastfm = lastfm;
    this.opts = opts;
    this.trusted = new Set(cfg.autoAcceptRoomInvitesFrom);
    this.decryptDelays = opts.decryptRetryDelays ?? [1, 3, 8, 20, 60];
    const linker = new LinkingManager(storage, lastfm);
    this.commands = new CommandRouter(storage, linker, lastfm);
    this.tracker = new PlayTracker(storage, lastfm, (roomId, text) => this.sendMessage(roomId, text), cfg);
  }

  // ── Message sending ──────────────────────────────────────────────────────

  async sendMessage(roomId: string, text: string): Promise<void> {
    try {
      await this.matrix.send(roomId, "m.room.message", {
        msgtype: "m.text",
        body: text,
        format: "org.matrix.custom.html",
        formatted_body: markdownToHtml(text),
      });
    } catch (e) {
      log.error(`Failed to send message to ${roomId}`, e);
    }
  }

  // ── Events ───────────────────────────────────────────────────────────────

  /** Called by the port for every event; the work is queued so events are handled in the order they came. */
  private onRoomEvent(roomId: string, ev: RawEvent, meta: RoomEventMeta): void {
    if (this.stopped) return;
    if (ev.type === "m.room.encrypted") {
      // History of a fresh device and events older than the lookback were never going to be read
      const old = (ev.origin_server_ts ?? 0) < Date.now() - this.cfg.recoveryLookbackHours * 3600_000;
      if (meta.history || old) this.skippedUndecryptable++;
      else this.onUndecrypted(roomId, ev);
      return;
    }
    this.queue.push(`event:${ev.event_id}`, () => this.handleEvent(roomId, ev, meta));
  }

  private async handleEvent(roomId: string, ev: RawEvent, meta: RoomEventMeta): Promise<void> {
    if (ev.sender === this.matrix.userId) return;
    if (ev.type === EVT_TRACK_STARTED || ev.type === EVT_TRACK_FINISHED) {
      // The first sync of a fresh device is room history: only what the restart replay would take too.
      if (meta.history && (ev.origin_server_ts ?? 0) < Date.now() - this.cfg.recoveryLookbackHours * 3600_000) return;
      await this.onTrackEvent(roomId, ev);
    } else if (ev.type === "m.room.message" && !meta.history) {
      await this.onRoomMessage(roomId, ev);
    }
  }

  // EventHandler.on_room_event
  private async onTrackEvent(roomId: string, ev: RawEvent): Promise<void> {
    try {
      if (ev.sender === this.matrix.userId) return;
      const content = ev.content ?? {};
      log.info(`Received ${ev.type.split(".").pop()} play_id=${String(content["play_id"])} room=${roomId} sender=${ev.sender}`);
      if (ev.type === EVT_TRACK_STARTED) await this.tracker.onTrackStarted(content, roomId, ev.sender);
      else await this.tracker.onTrackFinished(content, roomId, ev.sender);
    } catch (e) {
      // Callbacks must not raise: one failing event would otherwise lose the rest of the sync batch.
      log.error(`Handling ${ev.type} in ${roomId} failed`, e);
    }
  }

  // Only plain m.text messages starting with "!fm" (nio's RoomMessageText)
  private async onRoomMessage(roomId: string, ev: RawEvent): Promise<void> {
    if (ev.sender === this.matrix.userId) return;
    if (ev.content["msgtype"] !== "m.text") return;
    const body = typeof ev.content["body"] === "string" ? (ev.content["body"] as string) : "";
    if (!body.startsWith("!fm")) return;
    if (!this.seenCommands.claim(ev.event_id)) return; // a retried sync batch must not run a command twice
    let reply: string | null;
    try {
      reply = await this.commands.handle(ev.sender, roomId, body);
    } catch (e) {
      log.error(`Command ${JSON.stringify(body)} from ${ev.sender} failed`, e);
      reply = `That didn't work: ${e instanceof Error ? e.message : String(e)}. Try again later.`;
    }
    if (reply) await this.sendMessage(roomId, reply);
  }

  // ── Missing room keys ────────────────────────────────────────────────────
  // A new device only has the keys of sessions shared after it appeared, and Element/nio can send a
  // session's key a moment after the first event in it. Events from the music bot are tried again
  // for a while; a restart replays them as well.

  private onUndecrypted(roomId: string, ev: RawEvent): void {
    if (ev.sender === this.matrix.userId) return;
    const allowed = this.cfg.emittersAllowedUserIds;
    const interesting = (allowed.length === 1 && allowed[0] === "*") || allowed.includes(ev.sender) || this.trusted.has(ev.sender);
    if (!interesting) return;
    const sessionId = String(ev.content["session_id"] ?? "");
    log.warn(`could not decrypt event ${ev.event_id} from ${ev.sender} in ${roomId} yet, will retry`);
    const entry = this.pendingMegolm.get(sessionId) ?? { roomId, events: [] };
    if (entry.events.some((e) => e.event_id === ev.event_id)) return;
    entry.events.push(ev);
    this.pendingMegolm.set(sessionId, entry);
    if (entry.events.length === 1) this.tasks.run(`decrypt:${sessionId}`, () => this.retryDecrypt(sessionId));
  }

  private async retryDecrypt(sessionId: string): Promise<void> {
    for (const delay of this.decryptDelays) {
      await new Promise((r) => setTimeout(r, delay * 1000));
      if (this.stopped) return;
      const entry = this.pendingMegolm.get(sessionId);
      if (!entry?.events.length) return;
      try {
        await this.matrix.decrypt(entry.roomId, entry.events[0] as RawEvent);
      } catch {
        continue;
      }
      this.pendingMegolm.delete(sessionId);
      for (const ev of entry.events) {
        let dec: RawEvent;
        try {
          dec = await this.matrix.decrypt(entry.roomId, ev);
        } catch (e) {
          log.warn(`retry: failed to decrypt ${ev.event_id}: ${errText(e)}`);
          continue;
        }
        log.info(`decrypted ${ev.event_id} after the key arrived (${dec.type})`);
        this.queue.push(`event:${ev.event_id}`, () => this.handleEvent(entry.roomId, dec, { history: false }));
      }
      return;
    }
    const lost = this.pendingMegolm.get(sessionId)?.events.length ?? 0;
    this.pendingMegolm.delete(sessionId);
    log.error(`key for megolm session ${sessionId} never arrived, ${lost} event(s) lost`);
  }

  // ── Invites (auto_accept.py) ─────────────────────────────────────────────

  private onInvite(roomId: string, inviter: string): void {
    if (this.stopped) return;
    if (this.trusted.has(inviter)) {
      log.info(`Auto-accepting invite from trusted user ${inviter} to ${roomId}`);
      this.tasks.run(`join:${roomId}`, async () => {
        try {
          await this.matrix.join(roomId);
        } catch (e) {
          log.error(`Failed to join ${roomId}`, e);
        }
      });
    } else {
      log.info(`Ignoring invite from ${inviter} to ${roomId} (not in auto_accept_room_invites_from)`);
    }
  }

  // ── Restart-safety replay ────────────────────────────────────────────────

  async replayRecentTimeline(): Promise<void> {
    const lookback = this.cfg.recoveryLookbackHours * 3600;
    this.storage.dropOldPlayStates(lookback);

    // The first sync after a long downtime returns only the last few events per room
    // ("limited" timeline), so walk each room's recent history and feed both track
    // events through the normal handler, oldest first. Already handled plays are
    // skipped by PlayTracker (finished_plays), so nothing is scrobbled twice. Only
    // the lookback window: finished_plays is pruned after it, and older plays were
    // handled before the restart (or are too old to matter).
    const cutoffMs = Date.now() - lookback * 1000;
    for (const roomId of await this.matrix.joinedRooms()) {
      try {
        const { events, undecryptable } = await this.matrix.history(roomId, 500);
        if (undecryptable) log.info(`Replay: ${undecryptable} event(s) of ${roomId} can't be decrypted (no key on this device)`);
        for (const ev of events.reverse()) { // the server returns newest first
          if ((ev.origin_server_ts ?? 0) < cutoffMs) continue;
          if (ev.type === EVT_TRACK_STARTED || ev.type === EVT_TRACK_FINISHED) {
            this.queue.push(`replay:${ev.event_id}`, () => this.onTrackEvent(roomId, ev));
          }
        }
      } catch (e) {
        log.error(`Replay error for room ${roomId}`, e);
      }
    }
    await this.queue.drain(120_000);
  }

  // ── Main run ─────────────────────────────────────────────────────────────

  async start(): Promise<void> {
    this.matrix.onRoomEvent((roomId, ev, meta) => this.onRoomEvent(roomId, ev, meta));
    this.matrix.onInvite((roomId, inviter) => this.onInvite(roomId, inviter));

    // Device keys go up first so the device can be signed, then the sync starts
    await this.matrix.prepare();
    log.info(`Logged in as ${this.matrix.userId} device=${this.matrix.deviceId}`);
    await ensureCrossSigning({
      homeserver: this.matrix.homeserver, token: this.matrix.accessToken, userId: this.matrix.userId,
      deviceId: this.matrix.deviceId, dataDir: this.opts.dataDir,
    });

    log.info("Performing initial sync…");
    await this.matrix.start();
    await this.replayRecentTimeline();

    if (this.skippedUndecryptable) log.info(`${this.skippedUndecryptable} old event(s) in the first sync can't be decrypted (no key on this device); not retried`);
    this.tracker.startBackgroundTasks(this.cfg.queueDrainIntervalSeconds, this.cfg.abandonedSweepIntervalSecs);
    log.info("Scrobbler bot running. Syncing…");
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.matrix.stop();
    await Promise.race([this.matrix.idle(), new Promise((r) => setTimeout(r, 10_000))]);
    await this.queue.drain(10_000);
    await this.tasks.drain(5_000);
    await this.tracker.stop();
    await this.lastfm.close();
  }
}
