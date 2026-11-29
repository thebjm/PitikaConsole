#!/usr/bin/env bash
# Back up the PitikaConsole data volume (pitikaconsole.db + auth.key + staged SSH recordings)
# to a .tar.gz in the given folder (default: ./backups).
#
# Usage (from the repository root):
#   deploy/scripts/backup.sh [--out ./backups] [--no-stop] [--with-recordings]
#
# - The server is stopped for a few seconds so SQLite is copied consistently, then started
#   again (unlock the vault afterwards). --no-stop skips that (only safe when nobody is using it).
# - --with-recordings also saves the RDP/VNC/Telnet recordings volume to a second archive.
# - pitikaconsole.db and auth.key are useless apart: keep the archive whole. Restoring still
#   needs your vault master password, which is never stored. Treat the archive as secret.
set -euo pipefail

COMPOSE_FILE="deploy/docker-compose.yml"
PROJECT="pitikaconsole"
IMAGE="${PITIKA_IMAGE:-pitikaconsole/pitikaconsole:0.1.0}"
OUT="./backups"
STOP=1
WITH_REC=0

die() { echo "error: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --out) [ $# -ge 2 ] || die "--out needs a folder"; OUT="$2"; shift 2 ;;
    --no-stop) STOP=0; shift ;;
    --with-recordings) WITH_REC=1; shift ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

[ -f "$COMPOSE_FILE" ] || die "run this from the repository root (where $COMPOSE_FILE is)"
command -v docker >/dev/null || die "docker is not installed"
docker image inspect "$IMAGE" >/dev/null 2>&1 || die "image $IMAGE not found; build the stack first"
docker volume inspect "${PROJECT}_pitika-data" >/dev/null 2>&1 || die "volume ${PROJECT}_pitika-data not found"

mkdir -p "$OUT"
chmod 700 "$OUT"
OUT_ABS="$(cd "$OUT" && pwd)"
STAMP="$(date +%Y%m%d-%H%M%S)"
ME="$(id -u):$(id -g)"

was_running=0
if [ -n "$(docker compose -f "$COMPOSE_FILE" ps -q --status running pitikaconsole 2>/dev/null)" ]; then
  was_running=1
fi
restart() {
  if [ "$STOP" = 1 ] && [ "$was_running" = 1 ]; then
    docker compose -f "$COMPOSE_FILE" start pitikaconsole >/dev/null
    echo "Server started again. Unlock the vault in the browser."
  fi
}
if [ "$STOP" = 1 ] && [ "$was_running" = 1 ]; then
  echo "Stopping the server for the backup ..."
  docker compose -f "$COMPOSE_FILE" stop pitikaconsole >/dev/null
  trap restart EXIT
fi

archive() { # archive <volume> <name>
  docker run --rm --user 0:0 --network none --entrypoint /bin/sh \
    -v "$1:/src:ro" -v "$OUT_ABS:/backup" "$IMAGE" -euc "
      umask 077
      tar -czf /backup/$2 -C /src .
      chown $ME /backup/$2
    "
  echo "Saved $OUT_ABS/$2"
}

archive "${PROJECT}_pitika-data" "pitika-data-$STAMP.tar.gz"
if [ "$WITH_REC" = 1 ]; then
  archive "${PROJECT}_pitika-recordings" "pitika-recordings-$STAMP.tar.gz"
fi
echo "Keep the archive safe: it holds the database and auth.key together."
