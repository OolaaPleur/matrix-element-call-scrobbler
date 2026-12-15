// A fake Last.fm API on localhost: records every request, checks the api_sig, answers per session key.
import { createServer, type Server } from "node:http";
import { sign } from "../../src/lastfm.ts";

export interface Req { method: string; http: string; params: Record<string, string>; sigOk: boolean }

export class FakeLastFm {
  readonly requests: Req[] = [];
  /** per session key: "ok" (default) | "session" (error 9) | "outage" (error 11) */
  readonly modes = new Map<string, string>();
  /** auth.getSession answers: token -> [username, session key] */
  readonly sessions = new Map<string, [string, string]>();
  private tokens = 0;
  private server!: Server;
  url = "";

  readonly apiKey: string;
  readonly secret: string;

  constructor(apiKey: string, secret: string) {
    this.apiKey = apiKey;
    this.secret = secret;
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => { body += d; });
      req.on("end", () => {
        const params: Record<string, string> = Object.fromEntries(new URLSearchParams(req.method === "POST" ? body : (req.url ?? "").split("?")[1] ?? ""));
        const { api_sig, ...rest } = params;
        const sigOk = (params["method"] === "track.updateNowPlaying" || params["method"] === "track.scrobble" || params["method"] === "track.love" ||
          params["method"] === "auth.getToken" || params["method"] === "auth.getSession") && api_sig === sign(rest, this.secret) && params["api_key"] === this.apiKey;
        this.requests.push({ method: params["method"] ?? "?", http: req.method ?? "?", params, sigOk });
        const send = (status: number, json: unknown): void => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(json)); };
        if (!sigOk) return send(403, { error: 13, message: "Invalid method signature supplied" });
        const mode = this.modes.get(params["sk"] ?? "") ?? "ok";
        if (mode === "session") return send(403, { error: 9, message: "Invalid session key - Please re-authenticate" });
        if (mode === "outage") return send(503, { error: 11, message: "Service Offline" });
        switch (params["method"]) {
          case "auth.getToken": return send(200, { token: `tok-${++this.tokens}` });
          case "auth.getSession": {
            const s = this.sessions.get(params["token"] ?? "");
            return s ? send(200, { session: { name: s[0], key: s[1], subscriber: 0 } }) : send(403, { error: 14, message: "Unauthorized Token" });
          }
          case "track.updateNowPlaying": return send(200, { nowplaying: { track: { "#text": params["track"] } } });
          case "track.scrobble": return send(200, { scrobbles: { "@attr": { accepted: 1, ignored: 0 }, scrobble: { track: { "#text": params["track"] } } } });
          case "track.love": return send(200, {});
          default: return send(400, { error: 3, message: "Invalid Method" });
        }
      });
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as { port: number }).port}/2.0/`;
  }

  async close(): Promise<void> {
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  of(method: string, sk?: string): Req[] {
    return this.requests.filter((r) => r.method === method && (sk === undefined || r.params["sk"] === sk));
  }
}
