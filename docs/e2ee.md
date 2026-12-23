# Device verification

[← README](../README.md)

## Cross-signing keys

The bot signs its own device with the account's cross-signing keys. The setup takes care of them, and signs the device right away:

- **The account was set up in Element** (the usual case: Element asked you to set up recovery): setup restores the keys with that **recovery key**.
- **A fresh account:** the bot creates the keys on first start.
- **To restore them later** (skipped in setup, lost data): `docker compose run --rm -it scrobbler node src/restore_keys.ts`, then restart the bot.
- **Keys but no recovery key:** start the bot once with `CROSS_SIGNING_ALLOW_RESET=1` (add `environment: [CROSS_SIGNING_ALLOW_RESET=1]` to the service, remove it afterwards). On matrix.org the log then shows a link: open it, log in as the bot, approve the reset, restart the bot. Everyone who verified the bot has to verify it again.

**After a reinstall** (or lost data), log the bot's old sessions out: in Element logged in as the bot, Settings → Sessions, sign out every session but the current one (after [upgrading from the Python version](upgrading.md#upgrading-from-the-python-version): the old Python session, once the new version works). Otherwise they can show as unverified sessions of the bot.

## Verifying the bot (recommended)

Verification adds the green shield. Log in to Element as the bot in a separate browser or private window (skip this if it is still logged in; if Element asks to verify that session, use the recovery key, **never "Reset"**). Then in your own Element open the bot's profile → **Verify**, accept in the bot's session and compare the emoji. You can log that session out afterwards.
