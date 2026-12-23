#!/bin/sh
# Runs the server as the non-root user "node".
#
# The /data volume is mounted at start and its files (notes.db and the WAL
# files) were written by root in earlier releases. So: when started as root,
# hand /data to "node" first, then drop to "node" for good. If the hand-over
# fails, stop: a server that cannot write its notes must not start.
set -eu

DATA="${DATA_DIR:-/data}"

if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA"
  chown -R node:node "$DATA"
  exec su-exec node:node "$@"
fi

exec "$@"
