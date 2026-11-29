#!/usr/bin/env bash
# Runs once on every new intern Sprite: installs the dev tools a fresh Sprite lacks and starts Postgres and Redis as
# Sprite services, so they come back whenever the Sprite wakes. Writes /home/sprite/.intern-ready when done.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
log() { echo "[provision $(date +%T)] $*"; }

log "apt packages"
# Sprites can't reach Canonical's archive.ubuntu.com or security.ubuntu.com; use a mirror that answers.
sudo sed -i -E 's#https?://(archive|security)\.ubuntu\.com/ubuntu/?#https://mirror.pit.teraswitch.com/ubuntu/#g' \
	/etc/apt/sources.list.d/*.sources /etc/apt/sources.list 2>/dev/null || true
# Sprites have no IPv6 egress, and apt otherwise tries a mirror's IPv6 addresses first and fails.
echo 'Acquire::ForceIPv4 "true";' | sudo tee /etc/apt/apt.conf.d/99force-ipv4 >/dev/null
sudo -E apt-get update -qq
sudo -E apt-get install -y -qq --no-install-recommends \
	postgresql postgresql-contrib redis-server ripgrep fd-find ffmpeg imagemagick >/dev/null
sudo ln -sf "$(command -v fdfind)" /usr/local/bin/fd

log "pnpm"
npm install -g pnpm >/dev/null 2>&1
sudo ln -sf "$(npm prefix -g)/bin/pnpm" /usr/local/bin/pnpm

log "postgres"
PGBIN=$(ls -d /usr/lib/postgresql/*/bin | sort -V | tail -1)
sudo pg_dropcluster --stop "$(basename "$(dirname "$PGBIN")")" main >/dev/null 2>&1 || true
PGDATA=/home/sprite/.local/share/postgres
if [ ! -s "$PGDATA/PG_VERSION" ]; then
	mkdir -p "$PGDATA" && "$PGBIN/initdb" -D "$PGDATA" -U sprite --auth=trust >/dev/null
fi
# /var/run is emptied on every restart, so the service recreates the socket directory each time it starts. That keeps
# plain `psql` working in shells that never read a profile, like the intern's tools.
sudo tee /usr/local/bin/intern-postgres >/dev/null <<PG
#!/bin/sh
sudo mkdir -p /var/run/postgresql && sudo chown sprite /var/run/postgresql
exec $PGBIN/postgres -D $PGDATA -k /var/run/postgresql
PG
sudo chmod +x /usr/local/bin/intern-postgres
sprite-env services create postgres --cmd /usr/local/bin/intern-postgres --no-stream >/dev/null
sprite-env services create redis --cmd /usr/bin/redis-server --args "--save,,--dir,/tmp" --no-stream >/dev/null
for _ in $(seq 1 30); do "$PGBIN/pg_isready" -q -h 127.0.0.1 && break; sleep 0.5; done
createdb -h 127.0.0.1 sprite 2>/dev/null || true
echo 'export PGUSER=sprite DATABASE_URL=postgres://sprite@127.0.0.1/sprite REDIS_URL=redis://127.0.0.1:6379' |
	sudo tee /etc/profile.d/intern.sh >/dev/null

log "headless chromium and agent-browser"
npx -y playwright@latest install --with-deps chromium >/dev/null 2>&1
npm install -g agent-browser >/dev/null 2>&1
sudo ln -sf "$(npm prefix -g)/bin/agent-browser" /usr/local/bin/agent-browser
agent-browser install --with-deps >/dev/null 2>&1

log "semoji"
# semoji finds a Hack Club Slack emoji from emojis.raygen.dev. The intern's emoji tool uses the same service.
[ -f "$(dirname "$0")/semoji" ] && sudo install -m 0755 "$(dirname "$0")/semoji" /usr/local/bin/semoji

log "semoji"
# semoji finds a Hack Club Slack emoji from emojis.raygen.dev. The intern's emoji tool uses the same service.
[ -f "$(dirname "$0")/semoji" ] && sudo install -m 0755 "$(dirname "$0")/semoji" /usr/local/bin/semoji

touch /home/sprite/.intern-ready
log "ready"
