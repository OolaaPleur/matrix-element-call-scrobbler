# Installing on Windows (PowerShell)

[← README](../README.md)

Linux is the recommended host for the bot (a server, VPS or home machine that runs 24/7); use Windows only if you have no Linux machine. Tested on Windows 11 Home with Docker Desktop (WSL 2) and Windows PowerShell 5.1.

Git, WSL 2 and Docker Desktop are set up as in the music bot's [Prerequisites on Windows](https://github.com/OolaaPleur/matrix-element-call-musicbot/blob/main/docs/install-windows.md#prerequisites-on-windows) (three `winget`/`wsl` commands and a reboot). Docker Desktop must be running (*Engine running*) whenever you use `docker` or the bot runs; otherwise docker fails with `failed to connect to the docker API at npipe:////./pipe/docker_engine`.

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

What you need and what setup asks for: see [Setup](../README.md#setup) in the README. Updating and changing setup's answers work with the same commands as [on Linux](../README.md#linux).
