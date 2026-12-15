# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Matrix bot (`@vector-im/matrix-bot-sdk` + E2EE) that listens for custom room events from a companion music bot and scrobbles tracks to Last.fm on behalf of linked users. It runs as one TypeScript process on Node 24 (`node src/main.ts`, no build step; `erasableSyntaxOnly`: no enums or constructor parameter properties). It was a Python/matrix-nio bot until the `bot-sdk` rewrite; the Python code is on tag `v1.0.0` / the old `master`.

## Running

```bash
npm ci
npm rebuild @matrix-org/matrix-sdk-crypto-nodejs --ignore-scripts=false   # when npm has ignore-scripts=true: fetches the native lib

# One-time setup: login (new device), IDs, Last.fm and storage keys, cross-signing (config is optional)
node src/setup.ts

node src/main.ts
```

Exit codes: 0 clean stop; **78** = not set up yet / bad config / the access token was rejected (401) (`RestartPreventExitStatus=78` in the unit: restarting can't help); 1 = crash.

**Docker:** `Dockerfile` + `docker-compose.yml`: `node:24-slim`, `npm ci --omit=dev --ignore-scripts=false`, uid 10001 (same as the Python image), `BOT_IN_DOCKER=1` (the setup picks its "start the bot" hint by it), volumes `/app/data` and `/app/logs` with fixed names `scrobbler_data` / `scrobbler_logs`, `./config` mounted read-only. CI (`.github/workflows/ci.yml`) type-checks, runs `npm run test:unit` and publishes `ghcr.io/oolaapleur/matrix-element-call-scrobbler` (`latest`, last tag, sha; amd64+arm64) on every push to `master`.

Logs go to `logs/scrobbler.log` (INFO and up, rotating, 10 MB x 5) and stdout. Env: `LOG_LEVEL=DEBUG`, `SCROBBLER_DATA_DIR`, `SCROBBLER_CONFIG`, `SCROBBLER_LOG_DIR`, `MATRIX_HOMESERVER` (override), `SCROBBLER_DECRYPT_RETRY_DELAYS` (seconds, default `1,3,8,20,60`), `LASTFM_API_URL` + `NAVI_REFUSE_REAL_LASTFM=1` (tests), `CROSS_SIGNING_ALLOW_RESET=1`.

## Files

| File | What |
|---|---|
| `src/matrix.ts` | **The only file that imports the SDK.** `MatrixPort` (several rooms, invites, history, send encrypted-or-plain, plain `m.reaction`), `BotClient` (hardened sync loop), logging with secret redaction + rotating file, `SerialQueue`/`TaskRunner`. Derived from navi-anki's, multi-room; meant to be reused by musicbot |
| `src/main.ts` | wiring, signals, exit codes |
| `src/bot.ts` | `ScrobblerBot`: event routing (EventHandler), commands, auto-accept invites, replay after start, retry of undecryptable events, `markdownToHtml` |
| `src/play_tracker.ts` | `PlayTracker`: `track_started` / `track_finished`, thresholds, queue drain with backoff, abandoned-play sweep |
| `src/storage.ts` | `node:sqlite`, same schema as Python; Fernet-encrypted session keys |
| `src/fernet.ts` | Fernet on `node:crypto`, byte-compatible with Python's `cryptography` |
| `src/lastfm.ts` | Last.fm API (signed POSTs, `LastFmError` / `ScrobbleIgnored`) |
| `src/linking.ts`, `src/commands.ts` | `!fm ...` |
| `src/config.ts`, `src/toml.ts` | `config/config.toml` (own small TOML reader, tested against Python's `tomllib`), `data/credentials.json` |
| `src/cross_signing.ts` | port of `matrix_bot_common/cross_signing.py` (Ed25519 on `node:crypto`): the bot signs its device on every start |
| `src/restore_keys.ts` | port of `matrix_bot_common/restore_keys.py` (secret storage / recovery key) |
| `src/setup.ts`, `src/prompt.ts` | setup + migration from the Python version |

## Data layout (`data/`)

Shared with the Python version, untouched by this one: `credentials.json` (Last.fm keys, `encryption_key`, `owners`, `music_bots`, the Python login), `scrobbler.db`, `cross_signing_keys.json` (read, and rewritten by `restore_keys`), `crypto_store/`, `device_id`. New: `bot-sdk/` (`credentials.json` = the SDK login, `crypto/`, `sync-storage.json`). Rolling back to Python needs only the Python files, which this version never modifies. **Never run two processes on one `data/`** (two on a crypto store break Olm sessions).

## Architecture

### Event flow

The companion music bot emits `dev.elementcall.musicbot.track_started` (artist/track/album/duration, UUID `play_id`, `call_participants`) and `track_finished` (`play_id`, `played_s`, `reason` finished|skipped|stopped|error, `eligible_participants`).

`PlayTracker.onTrackStarted`: filters (`shouldAcceptTrack`), inserts a `play_state` row per linked, non-blacklisted participant, fires `now_playing` (skipped for events replayed after a restart whose track is over). `onTrackFinished`: ignores finished `play_id`s, applies the Last.fm threshold (`played_s >= 30` and `>= duration/2` or `>= 240`), and `Storage.finishPlay` queues scrobbles + deletes `play_state` + records `finished_plays` in **one transaction** (replay safe). The drain loop retries with `BACKOFF = [60, 300, 1800, 7200, 21600]`, classifies by Last.fm error code (9 = unlink + notice in the room; 6/7 and ignored scrobbles = drop, `ignoredMessage` code 5 = retry; 29 ends the pass). The sweep loop drops `play_state` older than `2 * duration + grace` (unknown duration = 1 h).

**Events are handled one after the other** (`SerialQueue`), in sync order: a `track_finished` must not overtake its `track_started`. Callbacks never throw into the SDK.

### Start-up (`ScrobblerBot.start`)

`prepare()` (whoami check, crypto, device keys up) -> `ensureCrossSigning` -> sync (first batch awaited) -> `replayRecentTimeline` (up to 500 events per joined room within `recovery_lookback_hours`, decrypted, oldest first; idempotent through `finished_plays`) -> background loops. The first sync of a fresh device is **history**: track events older than the lookback and all commands in it are ignored (`meta.history`).

### Encryption

The SDK can't request missing room keys. Undecryptable events from allowed senders are retried for ~90 s (`retryDecrypt`); the restart replay catches the rest. A new device only has keys of megolm sessions shared after it appeared. `MatrixPort.send` encrypts in an encrypted room and refuses to send in clear when the room's encryption state can't be read; plain rooms get plain events. Reactions (none used now) go out as plain `m.reaction` like Element does.

### Commands

`!fm link | confirm | unlink | on | off | status | love | ignore here | unignore here | help`, in `commands.ts` / `linking.ts`; only plain `m.text` events starting with `!fm`.

### Filtering (`shouldAcceptTrack`)

`[emitters] allowed_user_ids` (checked against `event.sender`, never `content.emitter`; `["*"]` = all), `[sources] allowed/denied`, `[quality] require_high`, empty artist/track dropped, no `play_id` dropped. `call_participants` must be non-empty for anything to scrobble.

## Tests (`npm test`)

- `test/unit.test.ts`, `test/parity.test.ts`: Fernet, TOML, signing, Markdown, help text, the real-DB decryption, and 12 **differential scenarios** that run the Python `PlayTracker`/`Storage` (`test/py/scenario.py`) and the TS port side by side with a fake Last.fm and compare calls, messages and every table. They need the old Python checkout (`SCROBBLER_PY_DIR`, default `~/scripts/e2ee-element-bots/matrix-element-call-scrobbler`, read only) and skip without it. `test/unit.test.ts` also reads a **copy** of the real DB from `SCROBBLER_FIXTURES` (`~/foss-prep/navi-ts/fixtures/scrobbler/`).
- `test/e2e.test.ts`: a real bot process on the throwaway Synapse (container `navi-ts-synapse`, `podman start navi-ts-synapse`, 127.0.0.1:18008), fake Last.fm, test music bot + humans, encrypted rooms. `test/migration.test.ts`: builds an old install with the Python bot, a matrix-nio stand-in for the music bot, runs the migration, rollback. **Never point these at a real homeserver or the real Last.fm** (`NAVI_REFUSE_REAL_LASTFM=1` is set by the tests). `podman stop navi-ts-synapse` afterwards.
- In test assertions on secrets use `assert.ok(cond)`, not `assert.match(secret, ...)`: a failure prints the actual value.

## Upgrading from the Python version

See the README. The setup detects `data/credentials.json` / `data/crypto_store` without `data/bot-sdk/`, logs in a new device (password once: prompt, `SCROBBLER_BOT_PASSWORD` or stdin), signs it with `data/cross_signing_keys.json`, leaves the Python files alone, resumes after an interruption (the login is saved before anything else), and prints how to remove the old device.
