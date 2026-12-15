"""Runs a scenario against the PYTHON PlayTracker/Storage (test/parity.test.ts runs the same one on the TS port).

Usage: python scenario.py <old bot dir>   (scenario JSON on stdin, result JSON on stdout)
Never touches the network or the bot's real data: a temp DB, a fake Last.fm.
"""
import asyncio, json, sys, tempfile, time, os
from types import SimpleNamespace

sys.path.insert(0, sys.argv[1])
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
from play_tracker import PlayTracker
from storage import Storage
from scrobblers.base import UserCreds, TrackInfo
from scrobblers.lastfm import LastFmError, ScrobbleIgnored


class Fake:
    def __init__(self):
        self.calls, self.modes = [], {}

    def _rec(self, kind, creds, t):
        self.calls.append([kind, creds.username, t.artist, t.track, t.album, t.duration_s, t.timestamp])

    async def now_playing(self, creds, t):
        self._rec("now_playing", creds, t)

    async def scrobble(self, creds, t):
        self._rec("scrobble", creds, t)
        mode = self.modes.get(creds.username, "ok")
        if mode == "ok":
            return
        if mode == "session": raise LastFmError(9, "Invalid session key", 403)
        if mode == "param": raise LastFmError(6, "Invalid parameters", 400)
        if mode == "rate": raise LastFmError(29, "Rate limit exceeded", 429)
        if mode == "outage": raise LastFmError(11, "Service offline", 503)
        if mode == "net": raise RuntimeError("boom")
        if mode == "ign1": raise ScrobbleIgnored("1", "artist ignored")
        if mode == "ign5": raise ScrobbleIgnored("5", "daily limit")
        raise AssertionError(mode)


async def main():
    sc = json.load(sys.stdin)
    tmp = tempfile.mkdtemp()
    st = Storage(os.path.join(tmp, "t.db"), sc["key"])
    await st.open()
    fake, messages = Fake(), []

    async def send(room, text):
        messages.append([room, text])

    cfg = SimpleNamespace(**sc["cfg"])
    tr = PlayTracker(storage=st, scrobbler=fake, send_message_fn=send, cfg=cfg, grace_seconds=cfg.abandoned_play_grace_seconds)
    log = []
    for step in sc["steps"]:
        op = step["op"]
        if op == "link":
            await st.save_linked_account(step["user"], UserCreds("lastfm", step.get("username", step["user"]), step["secret"]))
            if step.get("enabled") is False: await st.set_enabled(step["user"], False)
        elif op == "blacklist": await st.add_room_blacklist(step["user"], step["room"])
        elif op in ("started", "finished"):
            c = dict(step["content"])
            if "started_ago" in c: c["started_at"] = int(time.time()) - c.pop("started_ago")
            try:
                await (tr.on_track_started if op == "started" else tr.on_track_finished)(c, step["room"], step["sender"])
            except Exception as e:
                log.append(["raised", op, type(e).__name__ == "ValueError"])
        elif op == "drain":
            fake.modes = step.get("modes", {})
            await tr._drain_once()
        elif op == "due":
            await st._db.execute("UPDATE scrobble_queue SET next_attempt_at=0"); await st._db.commit()
        elif op == "age":  # make plays look old
            await st._db.execute("UPDATE play_state SET started_at = started_at - ?", (step["seconds"],)); await st._db.commit()
        elif op == "sweep": log.append(["swept", await st.sweep_abandoned_plays(cfg.abandoned_play_grace_seconds)])
        elif op == "drop_old": await st.drop_old_play_states(step["seconds"])
        elif op == "age_finished":
            await st._db.execute("UPDATE finished_plays SET finished_at = finished_at - ?", (step["seconds"],)); await st._db.commit()
        await asyncio.sleep(0.05)
    out = {"calls": fake.calls, "messages": messages, "log": log, "tables": {}}
    now = int(time.time())
    q = {
        "play_state": "SELECT play_id, matrix_user_id, room_id, artist, track, album, duration_s, started_at FROM play_state ORDER BY play_id, matrix_user_id",
        "scrobble_queue": "SELECT matrix_user_id, service, artist, track, album, duration_s, played_at, room_id, attempts, next_attempt_at - %d AS delay, last_error FROM scrobble_queue ORDER BY id" % now,
        "recently_scrobbled": "SELECT matrix_user_id, artist, track, scrobbled_at FROM recently_scrobbled ORDER BY matrix_user_id, scrobbled_at",
        "finished_plays": "SELECT play_id FROM finished_plays ORDER BY play_id",
        "linked_accounts": "SELECT matrix_user_id, service_username, enabled FROM linked_accounts ORDER BY matrix_user_id",
    }
    for name, sql in q.items():
        async with st._db.execute(sql) as cur:
            out["tables"][name] = [list(r) for r in await cur.fetchall()]
    await tr.stop(); await st.close()
    print(json.dumps(out))

asyncio.run(main())
