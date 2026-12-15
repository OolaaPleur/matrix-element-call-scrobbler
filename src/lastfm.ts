// Last.fm client (same requests as scrobblers/lastfm.py): signed form POSTs, errors classified by the
// error code in the JSON body, not by the HTTP status.
import { createHash } from "node:crypto";
import { makeLogger } from "./matrix.ts";

const log = makeLogger("lastfm");

export interface TrackInfo {
  artist: string;
  track: string;
  album: string | null;
  durationS: number | null;
  timestamp: number; // Unix seconds
}

export interface UserCreds {
  service: string; // "lastfm"
  username: string;
  secret: string; // the session key
}

export const REAL_LASTFM_API = "https://ws.audioscrobbler.com/2.0/";

// https://www.last.fm/api/errorcodes
export const ERR_INVALID_SESSION = 9;
export const ERR_RATE_LIMIT = 29;
// The request itself is wrong (invalid parameters / resource): a retry can't succeed.
// Everything else (outages, rate limit, a bad or suspended API key that may get fixed)
// goes through the normal retry backoff.
const PERMANENT_ERRORS = new Set([6, 7]);

export class LastFmError extends Error {
  readonly code: number;
  readonly httpStatus: number;
  constructor(code: number, message: string, httpStatus: number) {
    super(`Last.fm error ${code} (HTTP ${httpStatus}): ${message}`);
    this.code = code;
    this.httpStatus = httpStatus;
    this.name = "LastFmError";
  }
  get invalidSession(): boolean { return this.code === ERR_INVALID_SESSION; }
  get retryable(): boolean { return !PERMANENT_ERRORS.has(this.code); }
}

/** Last.fm accepted the request but ignored the scrobble (ignoredMessage.code): 5 = daily limit, try again later. */
export class ScrobbleIgnored extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`Last.fm ignored scrobble (code ${code}): ${message}`);
    this.code = code;
    this.name = "ScrobbleIgnored";
  }
  get retryable(): boolean { return this.code === "5"; }
}

export function sign(params: Record<string, string>, sharedSecret: string): string {
  const keys = Object.keys(params).filter((k) => k !== "format").sort();
  const sig = keys.map((k) => `${k}${params[k]}`).join("") + sharedSecret;
  return createHash("md5").update(sig, "utf8").digest("hex");
}

type Json = Record<string, unknown>;

export class LastFm {
  private readonly apiKey: string;
  private readonly secret: string;
  private readonly apiUrl: string;

  // The tests point apiUrl (or LASTFM_API_URL) at a local fake. NAVI_REFUSE_REAL_LASTFM=1 makes the
  // real API unreachable by accident.
  constructor(apiKey: string, secret: string, apiUrl: string = process.env["LASTFM_API_URL"] ?? REAL_LASTFM_API) {
    this.apiKey = apiKey;
    this.secret = secret;
    this.apiUrl = apiUrl;
    if (process.env["NAVI_REFUSE_REAL_LASTFM"] === "1" && apiUrl === REAL_LASTFM_API) {
      throw new Error("NAVI_REFUSE_REAL_LASTFM is set: refusing to talk to the real Last.fm API");
    }
  }

  async close(): Promise<void> {}

  private baseParams(method: string, sk?: string): Record<string, string> {
    const p: Record<string, string> = { method, api_key: this.apiKey, format: "json" };
    if (sk) p["sk"] = sk;
    return p;
  }

  // Last.fm reports errors as a JSON body {"error": <code>, "message": ...}, usually with a 4xx/5xx
  // status; the code says whether it's the session, the API key or a temporary outage.
  private async read(resp: Response): Promise<Json> {
    let data: unknown = null;
    try {
      data = JSON.parse(await resp.text());
    } catch {
      data = null;
    }
    if (typeof data === "object" && data !== null && !Array.isArray(data) && "error" in data) {
      const d = data as Json;
      const code = Number(d["error"]);
      if (!Number.isInteger(code)) throw new Error(`invalid literal for int() with base 10: ${JSON.stringify(d["error"])}`);
      throw new LastFmError(code, String(d["message"] ?? ""), resp.status);
    }
    if (!resp.ok) throw new Error(`${resp.status}, message='${resp.statusText}', url='${resp.url}'`);
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      throw new Error(`Last.fm returned a non-JSON response (HTTP ${resp.status})`);
    }
    return data as Json;
  }

  private async post(params: Record<string, string>): Promise<Json> {
    params["api_sig"] = sign(params, this.secret);
    log.debug(`POST method=${params["method"]}`);
    const resp = await fetch(this.apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(300_000),
    });
    return this.read(resp);
  }

  private async get(params: Record<string, string>): Promise<Json> {
    log.debug(`GET method=${params["method"]}`);
    const resp = await fetch(`${this.apiUrl}?${new URLSearchParams(params).toString()}`, { signal: AbortSignal.timeout(300_000) });
    return this.read(resp);
  }

  private static trackParams(t: TrackInfo): Record<string, string> {
    const p: Record<string, string> = { artist: t.artist, track: t.track };
    if (t.album) p["album"] = t.album;
    if (t.durationS) p["duration"] = String(t.durationS);
    return p;
  }

  async nowPlaying(creds: UserCreds, track: TrackInfo): Promise<void> {
    await this.post({ ...this.baseParams("track.updateNowPlaying", creds.secret), ...LastFm.trackParams(track) });
  }

  async scrobble(creds: UserCreds, track: TrackInfo): Promise<void> {
    const params = { ...this.baseParams("track.scrobble", creds.secret), ...LastFm.trackParams(track), timestamp: String(track.timestamp) };
    const data = await this.post(params);
    const scrobbles = (typeof data["scrobbles"] === "object" && data["scrobbles"] !== null ? data["scrobbles"] : {}) as Json;
    const attr = (typeof scrobbles["@attr"] === "object" && scrobbles["@attr"] !== null ? scrobbles["@attr"] : {}) as Json;
    if (Number.parseInt(String(attr["accepted"] ?? 0), 10) === 0 || Number.isNaN(Number.parseInt(String(attr["accepted"] ?? 0), 10))) {
      let scrobble = scrobbles["scrobble"] ?? {};
      if (Array.isArray(scrobble)) scrobble = scrobble[0] ?? {}; // a batch; we always send one
      const ignored = (typeof scrobble === "object" && scrobble !== null ? ((scrobble as Json)["ignoredMessage"] ?? {}) : {}) as Json;
      throw new ScrobbleIgnored(String(ignored["code"] ?? "?"), String(ignored["#text"] ?? ""));
    }
    log.info(`Scrobbled '${track.artist}' - '${track.track}' for ${creds.username}`);
  }

  async love(creds: UserCreds, track: TrackInfo): Promise<void> {
    await this.post({ ...this.baseParams("track.love", creds.secret), artist: track.artist, track: track.track });
  }

  // ---- linking

  async startLinking(_matrixUserId: string): Promise<[string, string]> {
    const params: Record<string, string> = { method: "auth.getToken", api_key: this.apiKey, format: "json" };
    params["api_sig"] = sign(params, this.secret);
    const data = await this.get(params);
    const token = data["token"];
    if (typeof token !== "string") throw new Error("KeyError: 'token'");
    return [token, `https://www.last.fm/api/auth/?api_key=${this.apiKey}&token=${token}`];
  }

  async finalizeLinking(requestToken: string): Promise<UserCreds> {
    const params = this.baseParams("auth.getSession");
    params["token"] = requestToken;
    const data = await this.post(params);
    const session = data["session"] as { name?: unknown; key?: unknown } | undefined;
    if (!session || typeof session.name !== "string" || typeof session.key !== "string") throw new Error("KeyError: 'session'");
    return { service: "lastfm", username: session.name, secret: session.key };
  }
}
