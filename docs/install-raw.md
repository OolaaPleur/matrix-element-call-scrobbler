# Running without Docker

[← README](../README.md)

Requires Node.js 24 or newer (`node --version`). There is no build step: Node runs the TypeScript source directly.

```bash
git clone https://github.com/OolaaPleur/matrix-element-call-scrobbler
cd matrix-element-call-scrobbler

npm ci
# Some setups turn npm install scripts off (ignore-scripts=true). The crypto library needs its script
# to fetch the native library, so run it by hand then:
npm rebuild @matrix-org/matrix-sdk-crypto-nodejs --ignore-scripts=false

cp config/config.example.toml config/config.toml
nano config/config.toml           # settings (optional, the defaults work)
node src/setup.ts
node src/main.ts
```

Logs go to `logs/scrobbler.log` (INFO and up, rotating, 10 MB × 5 files) and to standard output. SIGTERM/Ctrl+C stop the bot cleanly. Exit code 78 means "not set up yet" or "the access token was rejected": run `node src/setup.ts` again.

To change setup's answers later, stop the bot and run `node src/setup.ts` again. To restore the cross-signing keys only: `node src/restore_keys.ts`, then restart the bot.

Upgrading an install of the Python version: [Upgrading from the Python version](../README.md#upgrading-from-the-python-version). `git pull`, `npm ci`, `node src/setup.ts`; the old `.venv` and Python files are not needed any more (keep them until the new version has worked for a while, in case you go back).

Windows: not tested. The bot is plain Node, so the same steps should work in PowerShell; reports welcome.

## systemd user service

To keep it running, `~/.config/systemd/user/matrix-scrobbler.service` (adjust the paths to where you cloned it and where `node` is):

```ini
[Unit]
Description=Matrix Element Call scrobbler
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=%h/matrix-element-call-scrobbler
ExecStart=/usr/bin/node src/main.ts
Restart=on-failure
RestartSec=30
RestartPreventExitStatus=78

[Install]
WantedBy=default.target
```

```bash
systemctl --user enable --now matrix-scrobbler
loginctl enable-linger "$USER"   # keep it running while you're logged out
```
