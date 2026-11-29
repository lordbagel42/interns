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
# /var/run is emptied on every restart, so the socket lives in the home directory; tools connect over 127.0.0.1.
PGSOCK=/home/sprite/.local/run/postgresql
mkdir -p "$PGSOCK"
sprite-env services create postgres --cmd "$PGBIN/postgres" --args "-D,$PGDATA,-k,$PGSOCK" --no-stream >/dev/null
sprite-env services create redis --cmd /usr/bin/redis-server --args "--save,,--dir,/tmp" --no-stream >/dev/null
for _ in $(seq 1 30); do "$PGBIN/pg_isready" -q -h 127.0.0.1 && break; sleep 0.5; done
createdb -h 127.0.0.1 sprite 2>/dev/null || true
{
	echo 'export PGHOST=127.0.0.1 PGUSER=sprite'
	echo 'export DATABASE_URL=postgres://sprite@127.0.0.1/sprite REDIS_URL=redis://127.0.0.1:6379'
} >> /home/sprite/.bashrc

log "headless chromium"
npx -y playwright@latest install --with-deps chromium >/dev/null 2>&1

touch /home/sprite/.intern-ready
log "ready"
