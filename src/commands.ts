// The !fm command router (commands.py)
import type { LastFm, TrackInfo } from "./lastfm.ts";
import { errText, makeLogger } from "./matrix.ts";
import type { LinkingManager } from "./linking.ts";
import type { Storage } from "./storage.ts";

const log = makeLogger("commands");

export const HELP_TEXT = [
  "**!fm commands**",
  "- `!fm link` — link your Last.fm account",
  "- `!fm confirm` — complete linking after approving on Last.fm",
  "- `!fm unlink` — unlink your account",
  "- `!fm on` / `!fm off` — enable or pause scrobbling",
  "- `!fm status` — show link status and settings",
  "- `!fm love` — love the last scrobbled track on Last.fm",
  "- `!fm ignore here` — stop scrobbling in this room",
  "- `!fm unignore here` — resume scrobbling in this room",
  "- `!fm help` — show this list",
  "",
  "For read-only stats (!fm np, !fm recent, !fm top) see https://github.com/zerw0/fmatrix",
].join("\n");

export class CommandRouter {
  private readonly storage: Storage;
  private readonly linker: LinkingManager;
  private readonly scrobbler: LastFm;

  constructor(storage: Storage, linker: LinkingManager, scrobbler: LastFm) {
    this.storage = storage;
    this.linker = linker;
    this.scrobbler = scrobbler;
  }

  /** The reply text, or null when `text` isn't a command at all. */
  async handle(sender: string, roomId: string, text: string): Promise<string | null> {
    text = text.trim();
    if (!text.startsWith("!fm")) return null;
    const parts = text.split(/\s+/);
    if (parts.length < 2) return HELP_TEXT;

    const sub = (parts[1] as string).toLowerCase();
    const arg = (parts[2] ?? "").toLowerCase();

    if (sub === "link") {
      const url = await this.linker.cmdLink(sender);
      return `Authorize scrobbling here:\n${url}\n\nThen run \`!fm confirm\`.`;
    }
    if (sub === "confirm") return this.linker.cmdConfirm(sender);
    if (sub === "unlink") return this.linker.cmdUnlink(sender);
    if (sub === "on") return this.linker.cmdOn(sender);
    if (sub === "off") return this.linker.cmdOff(sender);
    if (sub === "status") return this.linker.cmdStatus(sender);
    if (sub === "love") return this.cmdLove(sender);
    if (sub === "ignore" && parts.length >= 3 && arg === "here") return this.linker.cmdIgnoreHere(sender, roomId);
    if (sub === "unignore" && parts.length >= 3 && arg === "here") return this.linker.cmdUnignoreHere(sender, roomId);
    if (sub === "help") return HELP_TEXT;
    return `Unknown command \`${sub}\`. Try \`!fm help\`.`;
  }

  private async cmdLove(sender: string): Promise<string> {
    const creds = this.storage.getCreds(sender);
    if (!creds) return "Not linked to Last.fm. Use `!fm link` first.";
    const recent = this.storage.getRecentScrobble(sender, 3600);
    if (!recent) return "No track scrobbled in the past hour.";
    const ti: TrackInfo = { artist: recent.artist, track: recent.track, album: null, durationS: null, timestamp: recent.scrobbled_at };
    try {
      await this.scrobbler.love(creds, ti);
    } catch (e) {
      log.warn(`love failed for ${sender}: ${errText(e)}`);
      return `Failed to love track: ${e instanceof Error ? e.message : String(e)}`;
    }
    return `Loved **${ti.artist} — ${ti.track}** on Last.fm.`;
  }
}
