# Installing agent-radio (written for an AI agent)

You are an AI coding agent and the user said something like "take this repo and install the radio". Do not guess: run the interview in
[`skills/agent-radio-setup/SKILL.md`](skills/agent-radio-setup/SKILL.md) (ask one short question at a time, with a recommended answer), then do the
steps below. Everything runs in Docker; nothing needs to be installed on the host except Docker (and optionally `cloudflared`).

## What gets installed

`docker compose` starts four containers: `icecast` (the public mounts), `liquidsoap` (the audio engine: one station per user, music bed + ducked voice +
uploaded files), `front` (Caddy: the only published port, `127.0.0.1:${PORT}`; streams go through it straight to icecast, so an app update does not cut the listeners) and `app` (web UI + API + TTS + library index, SQLite in the
`data` volume; it publishes no port). `liquidsoap` and `icecast` sit on a docker network without internet access; relayed radio streams reach the engine only
through the app (SSRF-safe fetch on an internal port that is never published). An optional fifth container, `tts-local` (neural voices), is off unless `COMPOSE_PROFILES=local-tts` is set.
A separate client (`agent-radio` command + a Claude skill) is installed on every computer whose agents should talk: from the server's
`/client/install.sh`.

## Steps

1. **Check the machine.** `uname -s` (Linux or Darwin), `docker --version`, `docker compose version`. If Docker is missing: Linux
   `curl -fsSL https://get.docker.com | sh` (ask first, needs sudo) and add the user to the `docker` group; macOS: Docker Desktop
   (https://www.docker.com/products/docker-desktop) or `brew install --cask docker`, then start it once.
2. **Get the interview answers** (see the setup skill): server or client-only, public address, TTS provider and keys, music folder, admin email + password.
3. **Create `.env`** from `.env.example` (never commit it):
   - `PORT` (default 8791), `PUBLIC_URL` (the address people and agents use, with `https://` when behind a tunnel),
   - `ADMIN_EMAIL`, `ADMIN_PASSWORD` (12+ characters),
   - `TRUST_PROXY=1` when the app is behind a tunnel or reverse proxy (Cloudflare Tunnel), so the login rate limit sees the real client address,
   - `MUSIC_DIR` (an absolute path to the music folder; mounted read-only into `liquidsoap` and read-write into `app`: web uploads go to `uploads/`, deleted tracks to `.trash/`; the folder must be writable by uid 1000),
   - `ICECAST_SOURCE_PASSWORD`, `ICECAST_ADMIN_PASSWORD` = random strings, `APP_SECRET` = random (encrypts the stored TTS keys; keep it with backups):
     `openssl rand -base64 32 | tr -d '/+=' | head -c 40`
4. **Start:** `docker compose up -d --build`. First start builds the web app, migrates a fresh database, seeds the admin and scans the music folder.
   The Piper voice model (about 100 MB) is downloaded in the background on first start.
5. **Health check:** `curl -fsS http://127.0.0.1:$PORT/healthz` returns `{"ok":true}`; `docker compose ps` shows all four containers up; `docker compose logs app`
   shows `library scan` and `engine sync` lines.
6. **TTS keys (optional):** sign in at `PUBLIC_URL` as the admin > Админка > Голос и TTS > Подключить (Azure: key + region, OpenAI, Gemini), press
   "Проверить голос". Piper works without any key.
7. **Public access:** Cloudflare Tunnel, Tailscale or LAN, see the setup skill. After it works, make sure `PUBLIC_URL` in `.env` matches and run
   `docker compose up -d` again.
8. **First API key:** `docker compose exec app npm run cli -- create-key <admin email> "<computer name>"` prints the key once. Do not store it anywhere
   except the client config.
9. **Client on this machine:** `curl -fsSL $PUBLIC_URL/client/install.sh | AGENT_RADIO_KEY=<key> sh` (the variable stands before `sh`, not before `curl`; or run the script and paste the key at the prompt).
   It installs `agent-radio` to `~/.local/bin` and the skill to `~/.claude/skills/agent-radio/`.
10. **Listen link:** `docker compose exec app npm run cli -- show <admin email>` prints the personal stream link (or use the web UI, "Слушать на телефоне").
    Show a QR code in the terminal when `qrencode` exists: `qrencode -t ansiutf8 "<link>"`. Recommend VLC (iOS / Android) for the phone: it keeps playing with
    the screen off. Safari / Chrome play only in the foreground.
11. **Test:** with the stream open somewhere, `agent-radio say "Радио установлено и работает"`; expect `agent-radio: aired`.
    With nobody listening the answer is `skipped (nobody listening)`, which is also correct.

## Updating, backups, uninstall

- Update: `git pull && docker compose up -d --build`. Migrations run on start.
- Backup: `scripts/backup.sh [--with-uploads] [dir]` (default `./backups`). It saves a SQLite copy checked with `PRAGMA integrity_check` (`radio-<time>.db`) and the data volume without the database and the piper models
  (`data-<time>.tar.gz`: `app-secret` and clips); it exits non-zero and removes partial files on any failure. The music uploaded through the web UI (`MUSIC_DIR/uploads`) is NOT in the backup unless `--with-uploads`
  is given (it may be large); the rest of `MUSIC_DIR` is your own library and is never saved. Rotation keeps the newest 30 backups and one per month for 12 months (`BACKUP_KEEP_LAST`, `BACKUP_KEEP_MONTHS`).
  Run it from cron, for example `17 3 * * * cd /path/to/checkout && scripts/backup.sh >>backups/backup.log 2>&1`.
- Restore, one command: `scripts/restore.sh --yes backups/radio-<time>.db backups/data-<time>.tar.gz [backups/uploads-<time>.tar.gz]` (without `--yes` it only prints the plan). Always restore the `data-` archive of the SAME
  backup, or keep the same `APP_SECRET`: the TTS keys inside the database are encrypted with `app-secret`.
- Restore, by hand (what the script does, in this order; `DC` = `docker compose`, `RUN` = `docker compose run --rm --no-deps -T --entrypoint sh app -c`):
  1. `DC stop app` (liquidsoap and icecast keep running).
  2. Delete the old database and its stale journal files: `RUN 'rm -f /data/radio.db /data/radio.db-wal /data/radio.db-shm'`. A leftover `-wal` / `-shm` next to a restored database corrupts it.
  3. Unpack the data archive (this brings back `app-secret`): `RUN 'tar xzf - -C /data' < backups/data-<time>.tar.gz`.
  4. Write the database as the app user: `RUN 'cat > /data/radio.db && chmod 600 /data/radio.db' < backups/radio-<time>.db`, and `RUN '[ ! -e /data/app-secret ] || chmod 600 /data/app-secret'`.
  5. Optional uploads: `RUN 'tar xzf - -C /music' < backups/uploads-<time>.tar.gz`.
  6. Check the database: `docker compose run --rm --no-deps -T app node --input-type=module -e "import D from 'better-sqlite3'; console.log(new D('/data/radio.db',{readonly:true}).pragma('integrity_check'))"` must print `ok`.
  7. `DC up -d app`, then the health check of step 5 above.
- Uninstall: `docker compose down -v` (removes the database), delete `~/.local/bin/agent-radio`, `~/.claude/skills/agent-radio`, `~/.config/agent-radio`.

## Do not

- Do not open the app port to the internet without TLS; use the tunnel.
- Do not print the API key or `ADMIN_PASSWORD` back to the user after you have written them to their files.
- Do not edit `liquidsoap/radio.liq` to "fix" things before reading `docker compose logs liquidsoap`.
