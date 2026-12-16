#!/usr/bin/env bash
# First start of the database: a writer role that owns the schema, a read-only role for the node.
set -euo pipefail
: "${NIGHTSYNC_DB_PASSWORD:?}" "${NODE_DB_PASSWORD:?}"
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
  -v writer_pw="$NIGHTSYNC_DB_PASSWORD" -v node_pw="$NODE_DB_PASSWORD" <<'EOF'
CREATE ROLE nightsync LOGIN PASSWORD :'writer_pw';
CREATE ROLE node LOGIN PASSWORD :'node_pw';
ALTER SCHEMA public OWNER TO nightsync;
EOF
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" <<'EOF'
SET ROLE nightsync;
\i /nightsync-sql/schema.sql
GRANT USAGE ON SCHEMA public TO node;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO node;
ALTER DEFAULT PRIVILEGES FOR ROLE nightsync IN SCHEMA public GRANT SELECT ON TABLES TO node;
EOF
