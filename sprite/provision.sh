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
	postgresql postgresql-contrib redis-server ripgrep fd-find ffmpeg imagemagick librsvg2-bin tmux w3m >/dev/null
sudo ln -sf "$(command -v fdfind)" /usr/local/bin/fd

log "pnpm"
npm install -g pnpm >/dev/null 2>&1
sudo ln -sf "$(npm prefix -g)/bin/pnpm" /usr/local/bin/pnpm
# pnpm 12 fails an install (ERR_PNPM_IGNORED_BUILDS) when it skips a dependency's build script; a desk is disposable and
# runs the repo's code anyway, so let installs run them.
pnpm config set --global dangerously-allow-all-builds true >/dev/null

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
# After a restore, postmaster.pid can name a PID that another process (Redis, say) now has, and Postgres then refuses
# to start. Remove it unless that PID really is a postgres.
pid=\$(head -n 1 $PGDATA/postmaster.pid 2>/dev/null)
[ -n "\$pid" ] && [ "\$(ps -o comm= -p "\$pid" 2>/dev/null)" = postgres ] || rm -f $PGDATA/postmaster.pid
exec $PGBIN/postgres -D $PGDATA -k /var/run/postgresql
PG
sudo chmod +x /usr/local/bin/intern-postgres
sprite-env services create postgres --cmd /usr/local/bin/intern-postgres --no-stream >/dev/null
sprite-env services create redis --cmd /usr/bin/redis-server --args "--save,,--dir,/tmp,--bind,127.0.0.1" --no-stream >/dev/null
for _ in $(seq 1 30); do "$PGBIN/pg_isready" -q -h 127.0.0.1 && break; sleep 0.5; done
createdb -h 127.0.0.1 sprite 2>/dev/null || true
echo 'export PGUSER=sprite DATABASE_URL=postgres://sprite@127.0.0.1/sprite REDIS_URL=redis://127.0.0.1:6379' |
	sudo tee /etc/profile.d/intern.sh >/dev/null

log "python packages"
python3 -m pip install -q numpy pillow >/dev/null 2>&1

log "git push through the gateway"
# The gateway speaks GitHub's REST API, not git, so pushes to GitHub go to git-remote-gh, which HR installs on each
# reset. Fetches still go to GitHub directly.
sudo git config --system --replace-all url."gh::https://github.com/".pushInsteadOf https://github.com/
sudo git config --system --add url."gh::https://github.com/".pushInsteadOf git@github.com:

log "headless chromium and agent-browser"
# Playwright goes in /home/sprite/node_modules, so a script anywhere under /home/sprite can import it, and installs the
# Chromium that matches its version.
npm install --prefix /home/sprite --no-save --no-package-lock playwright >/dev/null 2>&1
/home/sprite/node_modules/.bin/playwright install --with-deps chromium >/dev/null 2>&1
# Node looks for packages in every parent folder, so this lets a script in /tmp or anywhere else import them too.
sudo ln -sfn /home/sprite/node_modules /node_modules
# The same Chromium as a plain `chromium` command, for scripts and tools that look for one on PATH.
CHROME=$(ls -d /home/sprite/.cache/ms-playwright/chromium-*/chrome-linux*/chrome 2>/dev/null | sort -V | tail -1)
[ -n "$CHROME" ] && sudo ln -sf "$CHROME" /usr/local/bin/chromium
npm install -g agent-browser >/dev/null 2>&1
sudo ln -sf "$(npm prefix -g)/bin/agent-browser" /usr/local/bin/agent-browser
agent-browser install --with-deps >/dev/null 2>&1

log "semoji"
# semoji finds a Hack Club Slack emoji from emojis.raygen.dev. The intern's emoji tool uses the same service.
# provision.sh reaches the Sprite on its own, so the command is written here rather than copied from a file next to it.
sudo tee /usr/local/bin/semoji >/dev/null <<'SEMOJI'
#!/bin/sh
# semoji: find a Hack Club Slack emoji by name or meaning. Uses https://emojis.raygen.dev, which needs no token.
# Usage: semoji "this is fine"        one emoji name, as :name:
#        semoji -n 5 "sad frog"       up to 5 names
#        semoji -k "party"            keyword mode, no AI, faster
set -eu
n=1
mode=hybrid
while [ $# -gt 0 ]; do
	case "$1" in
	-n) n=$2; shift 2 ;;
	-k) mode=keyword; shift ;;
	*) break ;;
	esac
done
[ $# -gt 0 ] || { echo "usage: semoji [-n count] [-k] query" >&2; exit 2; }
if [ "$n" = 1 ]; then
	curl -fsS -m 8 -G "https://emojis.raygen.dev/v1/emoji" --data-urlencode "mode=$mode" --data-urlencode "q=$*" |
		awk '{ print ":" $0 ":" }' || { echo "semoji: no match or the service is down" >&2; exit 1; }
else
	curl -fsS -m 8 -G "https://emojis.raygen.dev/v1/search" --data-urlencode "mode=$mode" --data-urlencode "limit=$n" --data-urlencode "q=$*" |
		python3 -c 'import json,sys
print(" ".join(":"+r["name"]+":" for r in json.load(sys.stdin).get("results",[])))' ||
		{ echo "semoji: no match or the service is down" >&2; exit 1; }
fi
SEMOJI
sudo chmod 0755 /usr/local/bin/semoji

log "firecrawl-cli"
# sprite/firecrawl installs it on first use otherwise, which costs the intern's first search several seconds. Keep the
# version in step with that wrapper's.
npm install -g --silent --prefix /home/sprite/.firecrawl-cli firecrawl-cli@1.30.0 >/dev/null 2>&1 || true

touch /home/sprite/.intern-ready
log "ready"
