#!/usr/bin/env bash
# Copy the data from a "pnpm dev" install (pitikaconsole.db + auth.key, plus SSH recordings)
# into the Docker Compose stack's pitika-data volume. Optionally also copy the old RDP/VNC/Telnet
# recording folder into the pitika-recordings volume.
#
# Usage (from the repository root, with the dev API stopped):
#   deploy/scripts/import-dev-data.sh [--from apps/server/data] [--remote-recordings ~/pitika-recordings] [--force]
#
# - Refuses to run while the Compose server container or a dev API on 127.0.0.1:8080 is running,
#   so the SQLite files are copied in a consistent state.
# - Refuses to overwrite an existing database in the volume unless --force; with --force the old
#   files are kept in the volume under import-backup-<timestamp>/.
# - pitikaconsole.db and auth.key always travel together. Your vault master password is still
#   needed after the move (it is never stored anywhere).
set -euo pipefail

COMPOSE_FILE="deploy/docker-compose.yml"
PROJECT="pitikaconsole"
IMAGE="${PITIKA_IMAGE:-pitikaconsole/pitikaconsole:0.1.0}"
FROM="apps/server/data"
REMOTE_FROM=""
FORCE=0

die() { echo "error: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --from) [ $# -ge 2 ] || die "--from needs a folder"; FROM="$2"; shift 2 ;;
    --remote-recordings) [ $# -ge 2 ] || die "--remote-recordings needs a folder"; REMOTE_FROM="$2"; shift 2 ;;
    --force) FORCE=1; shift ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

[ -f "$COMPOSE_FILE" ] || die "run this from the repository root (where $COMPOSE_FILE is)"
command -v docker >/dev/null || die "docker is not installed"
[ -d "$FROM" ] || die "source folder not found: $FROM"
[ -f "$FROM/pitikaconsole.db" ] || die "$FROM/pitikaconsole.db not found"
[ -f "$FROM/auth.key" ] || die "$FROM/auth.key not found (the database is useless without it)"
if [ -n "$REMOTE_FROM" ]; then [ -d "$REMOTE_FROM" ] || die "folder not found: $REMOTE_FROM"; fi
FROM_ABS="$(cd "$FROM" && pwd)"

# 1) Nothing may be writing to the database.
if [ -n "$(docker compose -f "$COMPOSE_FILE" ps -q --status running pitikaconsole 2>/dev/null)" ]; then
  die "the Compose server is running. Stop it first: docker compose -f $COMPOSE_FILE stop pitikaconsole"
fi
if command -v ss >/dev/null && ss -ltn 2>/dev/null | grep -q '127.0.0.1:8080 '; then
  die "something is listening on 127.0.0.1:8080 (the dev API?). Stop it (Ctrl+C) and run again."
fi

# 2) The image (for a root helper with chown) and the volumes, created by Compose so they carry
#    its labels. `up --no-start` creates everything without starting any container.
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  echo "Building $IMAGE first ..."
  docker compose -f "$COMPOSE_FILE" build pitikaconsole
fi
docker compose -f "$COMPOSE_FILE" up --no-start >/dev/null

DATA_VOL="${PROJECT}_pitika-data"
REC_VOL="${PROJECT}_pitika-recordings"

helper() { # helper <volume>:<path> ... -- <shell script>
  local mounts=()
  while [ "$1" != "--" ]; do mounts+=(-v "$1"); shift; done
  shift
  docker run --rm --user 0:0 --network none --entrypoint /bin/sh "${mounts[@]}" "$IMAGE" -euc "$1"
}

# 3) Copy the data folder.
echo "Copying $FROM_ABS -> volume $DATA_VOL"
helper "$DATA_VOL:/data" "$FROM_ABS:/src:ro" -- "
  if [ -e /data/pitikaconsole.db ]; then
    if [ '$FORCE' != 1 ]; then
      echo 'error: the volume already has a database. Re-run with --force to replace it' >&2
      echo '       (the current files are kept in the volume under import-backup-<time>/).' >&2
      exit 3
    fi
    b=/data/import-backup-\$(date +%Y%m%d-%H%M%S)
    mkdir -p \"\$b\"
    for f in pitikaconsole.db pitikaconsole.db-wal pitikaconsole.db-shm auth.key; do
      [ -e /data/\$f ] && mv /data/\$f \"\$b/\"
    done
    echo \"kept the old files in \$b\"
  fi
  for f in pitikaconsole.db pitikaconsole.db-wal pitikaconsole.db-shm auth.key; do
    [ -e /src/\$f ] && cp -p /src/\$f /data/\$f
  done
  if [ -d /src/recordings ]; then
    mkdir -p /data/recordings
    cp -Rp /src/recordings/. /data/recordings/
  fi
  chown -R 1000:1000 /data
  chmod 700 /data
  find /data -type d -exec chmod 700 {} +
  find /data -type f -exec chmod 600 {} +
  ls -la /data
"

# 4) Optionally copy the old engine recording folder.
if [ -n "$REMOTE_FROM" ]; then
  REMOTE_ABS="$(cd "$REMOTE_FROM" && pwd)"
  echo "Copying $REMOTE_ABS -> volume $REC_VOL"
  helper "$REC_VOL:/recordings" "$REMOTE_ABS:/src:ro" -- "
    cp -Rp /src/. /recordings/
    chown -R 1000:1000 /recordings
    chmod 770 /recordings
  "
fi

echo
echo "Done. Start the stack:  docker compose -f $COMPOSE_FILE up -d"
echo "Then sign in as before and unlock the vault with your vault master password."
