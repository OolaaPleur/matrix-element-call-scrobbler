// !fm link / confirm / unlink / on / off / status / ignore (linking.py)
import type { LastFm } from "./lastfm.ts";
import { errText, makeLogger } from "./matrix.ts";
import type { Storage } from "./storage.ts";

const log = makeLogger("linking");

const p2 = (n: number): string => String(n).padStart(2, "0");

/** Python's `f"{datetime.fromtimestamp(ts):%Y-%m-%d %H:%M}"` (local time) */
export function formatLinkedAt(ts: number): string {
  const d = new Date(ts * 1000);
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

export class LinkingManager {
  private readonly storage: Storage;
  private readonly scrobbler: LastFm;

  constructor(storage: Storage, scrobbler: LastFm) {
    this.storage = storage;
    this.scrobbler = scrobbler;
  }

  async cmdLink(matrixUserId: string): Promise<string> {
    const [token, url] = await this.scrobbler.startLinking(matrixUserId);
    this.storage.savePendingLink(matrixUserId, token);
    return url;
  }

  async cmdConfirm(matrixUserId: string): Promise<string> {
    const token = this.storage.popPendingLink(matrixUserId);
    if (!token) return "No pending link found. Run `!fm link` first.";
    let creds;
    try {
      creds = await this.scrobbler.finalizeLinking(token);
    } catch (e) {
      log.warn(`finalize_linking failed for ${matrixUserId}: ${errText(e)}`);
      return `Linking failed: ${e instanceof Error ? e.message : String(e)}. Make sure you approved the request on Last.fm, then try \`!fm confirm\` again.`;
    }
    this.storage.saveLinkedAccount(matrixUserId, creds);
    log.info(`Linked ${matrixUserId} to Last.fm as ${creds.username}`);
    return `Linked to Last.fm as **${creds.username}**. Scrobbling is now active.`;
  }

  cmdUnlink(matrixUserId: string): string {
    if (!this.storage.getLinkedInfo(matrixUserId)) return "No Last.fm account linked.";
    this.storage.deleteLinkedAccount(matrixUserId);
    return "Unlinked from Last.fm.";
  }

  cmdOn(matrixUserId: string): string {
    const info = this.storage.getLinkedInfo(matrixUserId);
    if (!info) return "No Last.fm account linked. Run `!fm link` first.";
    this.storage.setEnabled(matrixUserId, true);
    return `Scrobbling enabled for **${info.username}**.`;
  }

  cmdOff(matrixUserId: string): string {
    const info = this.storage.getLinkedInfo(matrixUserId);
    if (!info) return "No Last.fm account linked.";
    this.storage.setEnabled(matrixUserId, false);
    return `Scrobbling paused for **${info.username}**.`;
  }

  cmdStatus(matrixUserId: string): string {
    const info = this.storage.getLinkedInfo(matrixUserId);
    if (!info) return "Not linked to Last.fm. Use `!fm link` to link your account.";
    const blacklisted = this.storage.getBlacklistedRooms(matrixUserId);
    const lines = [
      `Last.fm: **${info.username}**`,
      `Scrobbling: ${info.enabled ? "on" : "off (use `!fm on` to re-enable)"}`,
      `Linked at: ${formatLinkedAt(info.linked_at)}`,
    ];
    if (blacklisted.length) lines.push(`Ignored rooms: ${blacklisted.length} room(s)`);
    return lines.join("\n");
  }

  cmdIgnoreHere(matrixUserId: string, roomId: string): string {
    this.storage.addRoomBlacklist(matrixUserId, roomId);
    return "Scrobbling disabled for this room. Use `!fm unignore here` to re-enable.";
  }

  cmdUnignoreHere(matrixUserId: string, roomId: string): string {
    this.storage.removeRoomBlacklist(matrixUserId, roomId);
    return "Scrobbling re-enabled for this room.";
  }
}
