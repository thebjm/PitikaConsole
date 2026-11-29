#!/usr/bin/env bash
# Restore a backup made by deploy/scripts/backup.sh into the pitika-data volume.
#
# Usage (from the repository root):
#   deploy/scripts/restore.sh ./backups/pitika-data-YYYYMMDD-HHMMSS.tar.gz [--force]
#
# - Stops the server, restores, and leaves it stopped; start it with
#   docker compose -f deploy/docker-compose.yml up -d   and unlock the vault.
# - Refuses to replace an existing database unless --force; with --force the current files are
#   moved inside the volume to pre-restore-<timestamp>/ first.
set -euo pipefail

COMPOSE_FILE="deploy/docker-compose.yml"
PROJECT="pitikaconsole"
IMAGE="${PITIKA_IMAGE:-pitikaconsole/pitikaconsole:0.1.0}"
FILE=""
FORCE=0

die() { echo "error: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --force) FORCE=1; shift ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    -*) die "unknown option: $1 (see --help)" ;;
    *) [ -z "$FILE" ] || die "only one archive at a time"; FILE="$1"; shift ;;
  esac
done

[ -n "$FILE" ] || die "give the backup file, e.g. ./backups/pitika-data-20261129-170000.tar.gz"
[ -f "$FILE" ] || die "file not found: $FILE"
[ -f "$COMPOSE_FILE" ] || die "run this from the repository root (where $COMPOSE_FILE is)"
command -v docker >/dev/null || die "docker is not installed"
docker image inspect "$IMAGE" >/dev/null 2>&1 || die "image $IMAGE not found; build the stack first"
case "$(basename "$FILE")" in *\'*) die "rename the file: no ' in the name" ;; esac
LISTING="$(tar -tzf "$FILE")" || die "$FILE is not a readable .tar.gz"
grep -qx './pitikaconsole.db' <<<"$LISTING" || die "$FILE has no pitikaconsole.db"
grep -qx './auth.key' <<<"$LISTING" || die "$FILE has no auth.key"

docker compose -f "$COMPOSE_FILE" stop pitikaconsole >/dev/null 2>&1 || true
docker compose -f "$COMPOSE_FILE" up --no-start >/dev/null

DIR_ABS="$(cd "$(dirname "$FILE")" && pwd)"
NAME="$(basename "$FILE")"

docker run --rm --user 0:0 --network none --entrypoint /bin/sh \
  -v "${PROJECT}_pitika-data:/data" -v "$DIR_ABS:/backup:ro" "$IMAGE" -euc "
    if [ -e /data/pitikaconsole.db ]; then
      if [ '$FORCE' != 1 ]; then
        echo 'error: the volume already has a database; re-run with --force to replace it' >&2
        exit 3
      fi
      b=/data/pre-restore-\$(date +%Y%m%d-%H%M%S)
      mkdir -p \"\$b\"
      for f in pitikaconsole.db pitikaconsole.db-wal pitikaconsole.db-shm auth.key; do
        [ -e /data/\$f ] && mv /data/\$f \"\$b/\"
      done
      echo \"kept the current files in \$b\"
    fi
    tar -xzf '/backup/$NAME' -C /data
    chown -R 1000:1000 /data
    chmod 700 /data
    find /data -type d -exec chmod 700 {} +
    find /data -type f -exec chmod 600 {} +
  "
echo "Restored. Start it:  docker compose -f $COMPOSE_FILE up -d   (then unlock the vault)"
