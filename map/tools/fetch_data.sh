#!/usr/bin/env bash
# Download the raw inputs: BBBike Austin OSM extract (also used by Valhalla) and the City of Austin
# lane-use arrows (TRANSPORTATION_markings_specialty_point, type 2 = Arrow, subtypes 1-8, active only).
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p data/raw/osm data/raw/city
curl -fsSL -o data/raw/osm/Austin.osm.pbf https://download.bbbike.org/osm/bbbike/Austin/Austin.osm.pbf
curl -fsS -G "https://data.austintexas.gov/resource/53jy-y8pj.geojson" \
  --data-urlencode "\$where=specialty_point_type=2 AND specialty_point_sub_type in(1,2,3,4,5,6,7,8) AND upper(location_status)='ACTIVE'" \
  --data-urlencode "\$select=the_geom,markings_specialty_point_id,specialty_point_sub_type,direction,segment_id,intersection_id,modified_date,install_date,asset_condition" \
  --data-urlencode "\$limit=50000" -o data/raw/city/lane_use_arrows.geojson
python3 -I tools/fetch_city_controls.py data/raw/city   # traffic signals + STOP/YIELD/ALL-WAY signs
ls -la data/raw/osm data/raw/city
