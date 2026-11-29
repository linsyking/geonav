#!/usr/bin/env python3
"""Download City of Austin traffic-control inventories (stdlib only).

  * traffic signals: data.austintexas.gov p53x-x73x "Traffic Signals and Pedestrian Signals"
  * STOP / YIELD / ALL-WAY signs: ArcGIS "COA Sign Inventory (Public)" (Sign_Assets_Maint_Public_View),
    MUTCD R1-1 (STOP), R1-2 (YIELD), R1-3* (ALL-WAY / 4-WAY plaque), active assets only

usage: python3 -I tools/fetch_city_controls.py data/raw/city
"""
import json
import os
import sys
import urllib.parse
import urllib.request

SIGNALS = "https://data.austintexas.gov/resource/p53x-x73x.geojson"
SIGNS = ("https://services.arcgis.com/0L95CJ0VTaxqcmED/arcgis/rest/services/"
         "Sign_Assets_Maint_Public_View/FeatureServer/0/query")
UA = {"User-Agent": "austin-lane-demo/0.3"}


def get(url, params):
    req = urllib.request.Request(url + "?" + urllib.parse.urlencode(params), headers=UA)
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.load(r)


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else "data/raw/city"
    os.makedirs(out, exist_ok=True)

    sig = get(SIGNALS, {"$where": "signal_status in('TURNED_ON','ON FLASH')", "$limit": 5000,
                        "$select": "location,signal_id,location_name,signal_type,signal_status"})
    with open(os.path.join(out, "signals.geojson"), "w") as f:
        json.dump(sig, f)
    print(f"signals: {len(sig['features'])}")

    feats, offset = [], 0
    where = "ASSET_STATUS=1 AND (MUTCD_CODE LIKE 'R1-1%' OR MUTCD_CODE LIKE 'R1-2%' OR MUTCD_CODE LIKE 'R1-3%')"
    while True:
        page = get(SIGNS, {"where": where, "outFields": "SIGN_ASSET_ID,ASSET_LOCATION_ID,MUTCD_CODE,DIRECTION_FACING,SIGN_MOUNT",
                           "outSR": 4326, "f": "geojson", "resultOffset": offset, "resultRecordCount": 2000,
                           "orderByFields": "OBJECTID_1"})
        batch = page.get("features", [])
        feats += batch
        offset += len(batch)
        if len(batch) < 2000:
            break
    with open(os.path.join(out, "signs.geojson"), "w") as f:
        json.dump({"type": "FeatureCollection", "features": feats}, f)
    kinds = {}
    for ft in feats:
        k = (ft["properties"].get("MUTCD_CODE") or "")[:4]
        kinds[k] = kinds.get(k, 0) + 1
    print(f"signs: {len(feats)} {kinds}")


if __name__ == "__main__":
    main()
