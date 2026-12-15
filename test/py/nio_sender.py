"""A stand-in for the real musicbot: a matrix-nio client that sends custom events into encrypted rooms the way the
musicbot does (share_group_session + room_send, unverified devices ignored). Test only.

Commands, one JSON object per stdin line: {"op":"join","room":...} | {"op":"send","room":...,"type":...,"content":{...}} | {"op":"quit"}
Answers with one line per command ("ok" or "error: ..."). Args: homeserver user_id password store_dir
"""
import asyncio, json, sys
from nio import AsyncClient, AsyncClientConfig


async def main():
    hs, user, password, store = sys.argv[1:5]
    client = AsyncClient(hs, user, store_path=store, config=AsyncClientConfig(store_sync_tokens=True, encryption_enabled=True))
    resp = await client.login(password, device_name="musicbot-nio-test")
    if not getattr(resp, "access_token", None):
        print("error: login failed", flush=True); return
    await client.sync(timeout=2000, full_state=True)
    print("ok", flush=True)
    loop = asyncio.get_running_loop()
    while True:
        line = await loop.run_in_executor(None, sys.stdin.readline)
        if not line:
            break
        cmd = json.loads(line)
        try:
            if cmd["op"] == "quit":
                break
            await client.sync(timeout=1500)  # learn about new devices and rooms
            # sync_forever (what the real bots run) does this by itself after every sync
            if client.should_query_keys:
                await client.keys_query()
            if cmd["op"] == "join":
                r = await client.join(cmd["room"])
                await client.sync(timeout=1500)
                print("ok" if getattr(r, "room_id", None) else f"error: {r}", flush=True)
            elif cmd["op"] == "send":
                try:
                    await client.share_group_session(cmd["room"], ignore_unverified_devices=True)
                except Exception:
                    pass
                r = await client.room_send(cmd["room"], cmd["type"], cmd["content"], ignore_unverified_devices=True)
                print("ok" if getattr(r, "event_id", None) else f"error: {r}", flush=True)
        except Exception as e:
            print(f"error: {e}", flush=True)
    await client.close()

asyncio.run(main())
