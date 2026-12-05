#!/bin/bash
# Reset OrangeHRM to the clean, freshly-installed baseline captured on first
# boot. Restores the whole `orangehrm_mysql` database (the dump carries its own
# DROP DATABASE + CREATE) and clears the app's compiled cache, so the next run
# starts from an identical state. Takes ~1-3s — far cheaper than reinstalling.
#
#   docker exec ottotester-demo ohrm-reset
set -euo pipefail
MYSQL="$(command -v mariadb || command -v mysql)"
BASELINE=/var/lib/mysql/ohrm-baseline.sql

if [ ! -f "$BASELINE" ]; then
  echo "ohrm-reset: no baseline snapshot at $BASELINE — was this container installed from scratch?" >&2
  exit 1
fi

"$MYSQL" -u root -proot < "$BASELINE"
# OrangeHRM caches compiled config/metadata on disk; clear it so nothing stale
# survives the DB reset. Sessions are per-run (each test signs in fresh).
rm -rf /var/www/html/src/cache/* 2>/dev/null || true
echo "OrangeHRM reset to clean baseline."
