#!/usr/bin/env bash
# Self-signed server certificate for the database; the node requires TLS but does not verify it.
# Usage, as root: docker/make-cert.sh <dir>. The key is handed to the postgres user (uid 999).
set -euo pipefail
dir=${1:?usage: make-cert.sh <dir>}
mkdir -p "$dir"
openssl req -new -x509 -days 3650 -nodes -subj "/CN=nightsync-db" \
  -newkey rsa:2048 -keyout "$dir/server.key" -out "$dir/server.crt"
chmod 600 "$dir/server.key"
chown 999:999 "$dir/server.key" "$dir/server.crt"
