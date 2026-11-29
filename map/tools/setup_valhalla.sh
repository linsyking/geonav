#!/usr/bin/env bash
# Build Valhalla routing tiles for the Austin extract with the pip-installed Valhalla (no container).
#   python3 -m venv .venv && .venv/bin/pip install pyvalhalla osmium
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$PWD/.venv/bin:$PATH"   # pyvalhalla's wrappers look their binaries up on PATH
mkdir -p valhalla
valhalla_build_config --mjolnir-tile-dir "$PWD/valhalla/tiles" --mjolnir-tile-extract "$PWD/valhalla/tiles.tar" \
  --mjolnir-traffic-extract "$PWD/valhalla/traffic.tar" --mjolnir-admin "$PWD/valhalla/admins.sqlite" \
  --mjolnir-timezone "$PWD/valhalla/timezones.sqlite" --httpd-service-listen "tcp://127.0.0.1:8002" \
  --mjolnir-concurrency 4 > valhalla/valhalla.json
valhalla_build_tiles -c valhalla/valhalla.json data/raw/osm/Austin.osm.pbf
du -sh valhalla/tiles
