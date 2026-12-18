#!/usr/bin/env bash
# ZCode Sites start.sh for 4C Engine (Next.js standalone + Prisma/SQLite).
# Runs in the foreground on 0.0.0.0:3000. No install/build at runtime.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

export NODE_ENV=production
export PORT="${PORT:-3000}"
# Different frameworks read different variables for the bind address; set all of them.
export HOST=0.0.0.0 HOSTNAME=0.0.0.0
# The instance has 1 GB; leave headroom for non-heap memory.
export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=768}"
# Writable but temporary storage (lost when the instance is recycled).
export DATA_DIR="${DATA_DIR:-$PWD/data}"
mkdir -p "$DATA_DIR"

# SQLite database: live file lives under $DATA_DIR; seeded on first boot from
# the packaged gz snapshot via node zlib — node is guaranteed (server.js runs
# on it), unlike python3 which the function runtime may not carry.
export APP_DB_FILE="$DATA_DIR/custom.db"
if [ ! -s "$APP_DB_FILE" ] && [ -s "db/custom.db.gz" ]; then
  node -e "const z=require('zlib'),fs=require('fs');fs.writeFileSync(process.env.APP_DB_FILE,z.gunzipSync(fs.readFileSync('db/custom.db.gz')))"
fi

# Russian Trusted CA (MinTsifry) for Finam/T-Bank TLS — public cert, committed
# upstream; guard: if the bundle is absent (gitignored locally), don't point
# NODE_EXTRA_CA_CERTS at a missing file
if [ -f "$PWD/certs/russian-trusted-ca.pem" ]; then
  export NODE_EXTRA_CA_CERTS="$PWD/certs/russian-trusted-ca.pem"
fi

# Next.js standalone server entry.
exec node server.js
