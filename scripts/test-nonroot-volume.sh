#!/bin/sh
# Check before a deploy: the image runs as the non-root user "node" and can
# still write notes when the /data volume already holds files owned by root
# (as the live volume does, from the releases that ran as root).
#
# Needs Docker. Usage, from the repo root: sh scripts/test-nonroot-volume.sh
# Uses a throwaway image, volume and container; removes them at the end.
set -eu

TAG="edk-nonroot-test:$$"
VOL="edk-nonroot-test-$$"
NAME="edk-nonroot-test-$$"
PORT="${TEST_PORT:-38931}"
KEY="test-key-not-a-real-one-$$"
fail=0

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker volume rm "$VOL" >/dev/null 2>&1 || true
  docker rmi "$TAG" >/dev/null 2>&1 || true
}
trap cleanup EXIT

check() { # check <name> <got> <want>
  if [ "$2" = "$3" ]; then echo "ok   $1 ($2)"; else echo "FAIL $1: got '$2', want '$3'"; fail=1; fi
}

docker build -q -t "$TAG" . >/dev/null
docker volume create "$VOL" >/dev/null

# 1. Make the volume look like the live one: a notes database written by root.
docker run --rm --entrypoint node -u 0 -e DATA_DIR=/data -v "$VOL:/data" "$TAG" -e '
  const Database = require("better-sqlite3");
  const db = new Database("/data/notes.db");
  db.pragma("journal_mode = WAL");
  db.exec("CREATE TABLE IF NOT EXISTS seeded_by_root (x)");
  db.exec("INSERT INTO seeded_by_root VALUES (1)");
' 2>/dev/null || docker run --rm --entrypoint sh -u 0 -v "$VOL:/data" "$TAG" -c 'echo x > /data/notes.db-wal; touch /data/root-owned-file'
docker run --rm --entrypoint sh -u 0 -v "$VOL:/data" "$TAG" -c 'touch /data/root-owned-file; chown -R 0:0 /data; chmod 755 /data'
check "volume owner before start" "$(docker run --rm --entrypoint stat -u 0 -v "$VOL:/data" "$TAG" -c %u /data)" "0"

# 2. Start the image the normal way (entrypoint included).
docker run -d --name "$NAME" -e NOTES_API_KEY="$KEY" -p "127.0.0.1:$PORT:3001" -v "$VOL:/data" "$TAG" >/dev/null
i=0
until curl -fsS -o /dev/null "http://127.0.0.1:$PORT/api/notes" 2>/dev/null; do
  i=$((i + 1)); [ "$i" -gt 30 ] && break; sleep 1
done

check "server answers" "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/notes")" "200"
check "server process user" "$(docker exec "$NAME" sh -c 'stat -c %u /proc/1')" "1000"
check "volume owner after start" "$(docker exec "$NAME" stat -c %u /data)" "1000"
check "old file owner after start" "$(docker exec "$NAME" stat -c %u /data/root-owned-file)" "1000"

# 3. The write that would break: create, read and delete a note.
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/api/notes" \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  --data '{"title":"Non-root volume test","summary":"s","content":"c"}')
check "note create" "$code" "201"
check "note read" "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/notes/non-root-volume-test")" "200"
check "note delete" "$(curl -s -o /dev/null -w '%{http_code}' -X DELETE "http://127.0.0.1:$PORT/api/notes/non-root-volume-test" -H "Authorization: Bearer $KEY")" "200"

# 4. A restart keeps working (the volume is now owned by "node").
docker restart "$NAME" >/dev/null
sleep 3
check "server answers after restart" "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/notes")" "200"

if [ "$fail" = "0" ]; then echo "RESULT pass"; else echo "RESULT FAIL"; docker logs "$NAME" 2>&1 | tail -20; fi
exit "$fail"
