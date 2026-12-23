# Matrix Element Call Scrobbler

A Matrix bot that scrobbles what [matrix-element-call-musicbot](https://github.com/OolaaPleur/matrix-element-call-musicbot) plays to Last.fm, for everyone in the Element Call: each linked user gets the scrobbles on their own Last.fm account.

> [!TIP]
> Issues and pull requests are welcome: bug reports, ideas, fixes. [Open an issue](https://github.com/OolaaPleur/matrix-element-call-scrobbler/issues) · [pull requests](https://github.com/OolaaPleur/matrix-element-call-scrobbler/pulls)

## Contents

- [How It Works](#how-it-works)
- [Setup](#setup) · [optional settings](#optional-settings) · [without Docker](docs/install-raw.md)
- [Upgrading from the Python version](#upgrading-from-the-python-version)
- [User Commands](#user-commands)
- [Access and Filters](#access-and-filters)
- [Device Verification](#device-verification)
- Developer notes: [CLAUDE.md](CLAUDE.md)

## How It Works

The music bot sends a room event when a track starts and ends, with the track and the call's participants. The scrobbler sets "now playing" on Last.fm for every linked participant and scrobbles the track when it ends (≥30 s played and ≥50% of it, or ≥240 s). Failed scrobbles are retried for several hours and survive restarts.

## Setup

You need:

- a Matrix account for the bot, Git and Docker with Compose v2 (`docker compose version` must work);
- a [Last.fm API account](https://www.last.fm/api/account/create) (free): its API key and shared secret;
- the music bot in the same room(s), with `scrobbler_events = true` in the `[bot]` section of its `config.toml` (off by default).

`src/setup.ts` asks once for everything: the bot's user ID and password (the password is not stored), your user ID (the bot joins rooms you invite it to; Enter to skip), the music bot's user ID, the Last.fm key and secret, the key that encrypts the linked Last.fm accounts (Enter for a new one) and the account's recovery key ([Device Verification](#device-verification)). It keeps them in `data/credentials.json` (mode 600), so there is no config to fill in. Run it again if a step failed: done steps are skipped.

The bot runs from the prebuilt image `ghcr.io/oolaapleur/matrix-element-call-scrobbler` (amd64 and arm64); the clone only provides `docker-compose.yml` and the example config.

### Linux

```bash
git clone https://github.com/OolaaPleur/matrix-element-call-scrobbler
cd matrix-element-call-scrobbler

# optional, only to change settings (the defaults work without this file):
cp config/config.example.toml config/config.toml
nano config/config.toml

docker compose run --rm -it scrobbler node src/setup.ts   # asks for the values above
docker compose up -d             # start the bot
docker compose logs -f           # watch it start (Ctrl+C to stop watching)
```

Then invite the bot to the music bot's room and type `!fm link`.

Update to the latest version:

```bash
git pull
docker compose pull
docker compose up -d
```

Coming from the Python version (v1, before the TypeScript rewrite)? Then it takes one more step: [Upgrading from the Python version](#upgrading-from-the-python-version).

If the bot still says it has no login (or that settings are missing) right after a successful setup (Fedora/RHEL with SELinux, when it was started before the setup), recreate its container: `docker compose up -d --force-recreate`.

To change setup's answers later (another bot account, who may invite it, the music bot, the Last.fm API key, the cross-signing keys), stop the bot and run setup again: when everything is set up, it asks what to change.

```bash
docker compose stop
docker compose run --rm -it scrobbler node src/setup.ts
docker compose up -d
```

### Windows (PowerShell)

Linux is the recommended host for the bot (a server, VPS or home machine that runs 24/7); use Windows only if you have no Linux machine. Tested on Windows 11 Home with Docker Desktop (WSL 2) and Windows PowerShell 5.1.

Git, WSL 2 and Docker Desktop are set up as in the music bot's [Prerequisites on Windows](https://github.com/OolaaPleur/matrix-element-call-musicbot#prerequisites-on-windows) (three `winget`/`wsl` commands and a reboot). Docker Desktop must be running (*Engine running*) whenever you use `docker` or the bot runs; otherwise docker fails with `failed to connect to the docker API at npipe:////./pipe/docker_engine`.

```powershell
git clone https://github.com/OolaaPleur/matrix-element-call-scrobbler
Set-Location .\matrix-element-call-scrobbler

# optional, only to change settings (the defaults work without this file):
Copy-Item .\config\config.example.toml .\config\config.toml
notepad .\config\config.toml

docker compose run --rm -it scrobbler node src/setup.ts
docker compose up -d
docker compose logs -f
```

Updating and changing setup's answers work with the same commands as on Linux.

### Good to know

- **Back up the `scrobbler_data` volume** (setup values, linked accounts, scrobble queue, E2EE and cross-signing keys): without it the bot logs in as a new device (and, without the storage key, every user has to link Last.fm again). After switching the bot to another account, `data/previous-account-<date>/` holds the old account's keys; delete it once the new account works.
- Build it yourself: uncomment `build: .` in `docker-compose.yml` and run `docker compose up -d --build`.
- Without Docker: [docs/install-raw.md](docs/install-raw.md), including a systemd unit.

### Optional settings

Filters and timings live in `config/config.toml` (copied from `config/config.example.toml`); restart the bot after a change. The room-invite and music-bot lists set there replace the ones from the setup; the login and keys can only be changed by running the setup again.

## User Commands

Any user in a room with the bot can link their own Last.fm account; they never share credentials with the bot owner.

| Command | Description |
|---------|-------------|
| `!fm link` | Start linking: returns a Last.fm URL to open in your browser |
| `!fm confirm` | Finish linking after authorizing at that URL |
| `!fm unlink` | Unlink your Last.fm account |
| `!fm on` / `!fm off` | Resume or pause your scrobbling |
| `!fm status` | Show whether your Last.fm account is linked, and its settings |
| `!fm love` | Love the most recently scrobbled track |
| `!fm ignore here` | Stop scrobbling for you in this room |
| `!fm unignore here` | Scrobble for you in this room again |
| `!fm help` | List the commands |

## Access and Filters

The bot joins rooms only on invites from `auto_accept_room_invites_from` (setup puts your user ID there; list more users in the optional config). In the optional config you can also limit what gets scrobbled:

| Section | Key | Effect |
|---------|-----|--------|
| `[emitters]` | `allowed_user_ids` | Music bots whose events count (setup puts the music bot there; `["*"]` = anyone in the room, who could then scrobble anything to linked accounts) |
| `[sources]` | `allowed` / `denied` | Sources to allow or deny: `"youtube_music"`, `"youtube"`, `"other"` |
| `[quality]` | `require_high` | `true` = only tracks whose artist/title came from file tags, not guessed from the video title |

Events with an empty artist or track name are always dropped.

## Device Verification

The bot signs its own device with the account's cross-signing keys. The setup takes care of them, and signs the device right away:

- **The account was set up in Element** (the usual case: Element asked you to set up recovery): setup restores the keys with that **recovery key**.
- **A fresh account:** the bot creates the keys on first start.
- **To restore them later** (skipped in setup, lost data): `docker compose run --rm -it scrobbler node src/restore_keys.ts`, then restart the bot.
- **Keys but no recovery key:** start the bot once with `CROSS_SIGNING_ALLOW_RESET=1` (add `environment: [CROSS_SIGNING_ALLOW_RESET=1]` to the service, remove it afterwards). On matrix.org the log then shows a link: open it, log in as the bot, approve the reset, restart the bot. Everyone who verified the bot has to verify it again.

**After a reinstall** (or lost data), log the bot's old sessions out: in Element logged in as the bot, Settings → Sessions, sign out every session but the current one (after [upgrading from the Python version](#upgrading-from-the-python-version): the old Python session, once the new version works). Otherwise they can show as unverified sessions of the bot.

**Verifying the bot (recommended)** adds the green shield. Log in to Element as the bot in a separate browser or private window (skip this if it is still logged in; if Element asks to verify that session, use the recovery key, **never "Reset"**). Then in your own Element open the bot's profile → **Verify**, accept in the bot's session and compare the emoji. You can log that session out afterwards.

## Upgrading from the Python version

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

Without Docker (see [docs/install-raw.md](docs/install-raw.md)): `git pull`, `npm ci`, `node src/setup.ts`, then restart the service (the unit now runs `node src/main.ts`).

When the new version works, remove the Python version's device: in Element, logged in as the bot, Settings → Sessions → the old `scrobbler` session (its ID is in `data/device_id`) → Sign out. The setup prints the ID.

**Going back to the Python version** (before you remove its device): stop the new bot and start the old one again. With Docker, pin the last Python image in `docker-compose.yml` (`image: ghcr.io/oolaapleur/matrix-element-call-scrobbler:20ae847f62e8ce249f74efd63478b191511c71f0`) and `docker compose up -d`; without Docker, `git checkout v1.0.0` (the Python code) and start the old unit. Its `data/` files are untouched and the database is shared, so plays queued by either version are not lost. Never run both at the same time.

Good to know: the first start of the new device only has the room keys shared after it appeared. The music bot's current key session is shared with it when the music bot sends its next message; if the first track after the switch is missed, that is why.

## License

MIT — see [LICENSE](LICENSE).
