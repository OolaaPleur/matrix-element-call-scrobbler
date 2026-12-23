# Upgrading from the Python version

Version 2 is a TypeScript rewrite (`@vector-im/matrix-bot-sdk` instead of `matrix-nio`; Node 24 runs the source directly, no build step). It does the same as before, with the same `config/config.toml`, the same `data/scrobbler.db` (linked Last.fm accounts, queue) and the same `data/credentials.json`, so **nobody has to link Last.fm again**. The one thing that can't carry over is the E2EE session: the Python version's keys (`data/crypto_store`) don't fit the new library, so the bot logs in as a **new device** of the same Matrix account.

What the setup does when it finds a Python install (`data/credentials.json` or `data/crypto_store`, no `data/bot-sdk/`):

1. asks once for the bot's **password** (not stored; or give it in the `SCROBBLER_BOT_PASSWORD` environment variable, or on standard input), logs in as a new device and keeps its login and keys in `data/bot-sdk/`;
2. signs the new device with the account's existing cross-signing keys from `data/cross_signing_keys.json`, so users see the same green shield without verifying again. If that file is missing, it says what to do (give the recovery key, or replace the keys);
3. **leaves every Python file as it is** and does not log the old device out, so going back works.

If the setup is interrupted after the login, run it again: it carries on with the same new device and does not make another one.

```bash
docker compose pull
docker compose down                                         # stop the old bot first
docker compose run --rm -it scrobbler node src/setup.ts    # asks for the password
docker compose up -d
docker compose logs -f
```

Without Docker (see [docs/install-raw.md](install-raw.md)): `git pull`, `npm ci`, `node src/setup.ts`, then restart the service (the unit now runs `node src/main.ts`).

When the new version works, remove the Python version's device: in Element, logged in as the bot, Settings → Sessions → the old `scrobbler` session (its ID is in `data/device_id`) → Sign out. The setup prints the ID.

**Going back to the Python version** (before you remove its device): stop the new bot and start the old one again. With Docker, pin the last Python image in `docker-compose.yml` (`image: ghcr.io/oolaapleur/matrix-element-call-scrobbler:20ae847f62e8ce249f74efd63478b191511c71f0`) and `docker compose up -d`; without Docker, `git checkout v1.0.0` (the Python code) and start the old unit. Its `data/` files are untouched and the database is shared, so plays queued by either version are not lost. Never run both at the same time.

Good to know: the first start of the new device only has the room keys shared after it appeared. The music bot's current key session is shared with it when the music bot sends its next message; if the first track after the switch is missed, that is why.
