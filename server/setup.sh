#!/bin/bash
# Prepares the server for Sprinkles. Safe to run again: it never touches the
# data or the keys. Needs Node, Postgres and Caddy to be installed already.
set -euo pipefail
cd "$(dirname "$0")"
[ "$(id -u)" = 0 ] || { echo "Run this as root on the server."; exit 1; }
for tool in node psql caddy; do
  command -v "$tool" > /dev/null || { echo "$tool is not installed."; exit 1; }
done

# A user that only runs the backend. Nobody can log in as it.
id sprinkles > /dev/null 2>&1 ||
  adduser --system --group --home /srv/sprinkles --shell /usr/sbin/nologin sprinkles > /dev/null
install -d -o root -g root -m 755 /srv/sprinkles /srv/sprinkles/releases
install -d -o sprinkles -g sprinkles -m 700 /var/backups/sprinkles
install -d -o root -g root -m 700 /etc/sprinkles
install -o root -g root -m 600 settings /etc/sprinkles/settings
[ -f /etc/sprinkles/keys ] || install -o root -g root -m 600 /dev/null /etc/sprinkles/keys

# Its database. It connects as its own user on this machine, so there is no password.
as_postgres() { (cd /tmp && runuser -u postgres -- "$@"); }
[ "$(as_postgres psql -tAc "SELECT 1 FROM pg_roles WHERE rolname = 'sprinkles'")" = 1 ] ||
  as_postgres createuser sprinkles
[ "$(as_postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname = 'sprinkles'")" = 1 ] ||
  as_postgres createdb --owner=sprinkles sprinkles
as_postgres psql -q -c "ALTER DATABASE sprinkles SET timezone = 'America/New_York'" \
                    -c "REVOKE ALL ON DATABASE sprinkles FROM PUBLIC"

# The programs that install a new version and make the nightly copy.
install -o root -g root -m 755 sprinkles-release sprinkles-backup /usr/local/sbin/
install -o root -g root -m 644 sprinkles.service sprinkles-backup.service sprinkles-backup.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --quiet sprinkles
systemctl enable --quiet --now sprinkles-backup.timer

# The HTTPS front.
if ! cmp -s Caddyfile /etc/caddy/Caddyfile; then
  caddy validate --config Caddyfile --adapter caddyfile > /dev/null 2>&1 || { echo "The Caddyfile has a mistake. It was not changed."; exit 1; }
  install -o root -g root -m 644 Caddyfile /etc/caddy/Caddyfile
  systemctl reload caddy
fi

echo "The server is ready."
