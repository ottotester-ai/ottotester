#!/bin/bash
# First-boot: bring up MariaDB, install OrangeHRM headlessly, then hand off
# to supervisord (mariadb + apache). Idempotent — a restart won't reinstall.
set -euo pipefail
APP=/var/www/html
DATADIR=/var/lib/mysql

MARIADBD="$(command -v mariadbd || command -v mysqld || echo /usr/sbin/mariadbd)"
INSTALL_DB="$(command -v mariadb-install-db || command -v mysql_install_db)"
MYSQL="$(command -v mariadb || command -v mysql)"
MYSQLADMIN="$(command -v mariadb-admin || command -v mysqladmin)"
MYSQLDUMP="$(command -v mariadb-dump || command -v mysqldump)"

# 0. MariaDB needs its runtime socket dir; containers don't have systemd-tmpfiles
#    to create it, so mariadbd would fail to start without this.
mkdir -p /run/mysqld
chown -R mysql:mysql /run/mysqld

# 1. Initialize the data dir if the system tables aren't there yet.
if [ ! -d "$DATADIR/mysql" ]; then
  echo "[ohrm] initializing MariaDB data directory..."
  "$INSTALL_DB" --user=mysql --datadir="$DATADIR" --auth-root-authentication-method=normal
fi
chown -R mysql:mysql "$DATADIR"

# 2. Start MariaDB in the background (to stdout) for the install phase.
echo "[ohrm] starting MariaDB for setup..."
"$MARIADBD" --user=mysql --datadir="$DATADIR" --bind-address=127.0.0.1 2>&1 | sed 's/^/[mariadb] /' &
for _ in $(seq 1 60); do
  "$MYSQLADMIN" ping --silent 2>/dev/null && break
  sleep 1
done
if ! "$MYSQLADMIN" ping --silent 2>/dev/null; then
  echo "[ohrm] ERROR: MariaDB did not come up; aborting." >&2
  exit 1
fi
echo "[ohrm] MariaDB is up."

# 3. Ensure root/root works over TCP (127.0.0.1) — what the installer config uses.
#    Root has no password only on the first boot; this step sets it, so a
#    later boot on the same saved database has to sign in with it.
ROOT_AUTH=()
"$MYSQL" -u root -e 'SELECT 1' >/dev/null 2>&1 || ROOT_AUTH=(-proot)
"$MYSQL" -u root "${ROOT_AUTH[@]}" <<'SQL'
ALTER USER 'root'@'localhost' IDENTIFIED BY 'root';
CREATE USER IF NOT EXISTS 'root'@'127.0.0.1' IDENTIFIED BY 'root';
GRANT ALL PRIVILEGES ON *.* TO 'root'@'127.0.0.1' WITH GRANT OPTION;
FLUSH PRIVILEGES;
SQL

# 4. Install OrangeHRM once. The shipped cli_install_config.yaml already targets
#    127.0.0.1:3306 as root/root, db `orangehrm_mysql`, admin Admin / Ohrm@1423.
if [ ! -f "$DATADIR/.ohrm_installed" ]; then
  echo "[ohrm] running headless OrangeHRM installer (~30-60s)..."
  chmod -R 777 "$APP/src/log" "$APP/src/config" "$APP/src/cache" "$APP/lib/confs" 2>/dev/null || true
  ( cd "$APP" && php installer/cli_install.php )
  touch "$DATADIR/.ohrm_installed"
  echo "[ohrm] install complete."
  # Snapshot the clean, freshly-installed DB so `ohrm-reset` can restore it
  # in seconds — every bake-off run then starts from the identical state.
  # Written inside the data directory on purpose, so one named volume
  # carries both the installed database and the snapshot that resets it.
  # Kept apart, recreating the container would skip the install (its marker
  # is here) and then fail every reset (the snapshot would not be).
  echo "[ohrm] capturing clean baseline snapshot..."
  "$MYSQLDUMP" -u root -proot --databases orangehrm_mysql \
    --add-drop-database --routines --events --single-transaction > "$DATADIR/ohrm-baseline.sql"
  echo "[ohrm] baseline saved ($(wc -c < "$DATADIR/ohrm-baseline.sql") bytes)."
fi

# 5. Stop the setup MariaDB and hand off to supervisord (mariadb + apache).
"$MYSQLADMIN" -u root -proot shutdown 2>/dev/null || true
# With credentials: step 3 set a root password, so an unauthenticated ping
# fails on auth rather than on the server being gone, and the loop would
# break on its first pass and hand off while the setup server still held
# the port.
for _ in $(seq 1 20); do "$MYSQLADMIN" -u root -proot ping --silent 2>/dev/null || break; sleep 1; done
echo "[ohrm] ready -> http://localhost:8080   login: Admin / Ohrm@1423"
exec supervisord -c /etc/supervisor/conf.d/orangehrm.conf -n
