#!/usr/bin/env python3
"""Offline place index for location search (place -> coordinate), from the Austin OSM extract.

usage: .venv/bin/python -I tools/build_places.py data/raw/osm/Austin.osm.pbf data/graph/places.json

Items: [name, lon, lat, kind, detail, cat, weight]
  cat  = poi | address | street | place
  weight = importance for ranking (kind + size of the area)
  kind = e.g. restaurant, fuel, park, university, house, residential, neighbourhood
  detail = street address of a POI, or "Austin, TX 78701" style locality for addresses
"""
import json
import math
import sys
import time

import osmium

AUSTIN = (30.0985, -97.9368, 30.5166, -97.5605)
PAD = 0.03
POI_KEYS = ("amenity", "shop", "tourism", "leisure", "office", "healthcare", "craft", "aeroway",
            "historic", "railway", "building", "man_made", "sport", "club", "landuse")
LANDUSE_KEEP = {"retail", "commercial", "residential", "industrial"}  # named shopping centres, subdivisions
SKIP = {("railway", "rail"), ("railway", "abandoned"), ("railway", "disused"), ("amenity", "bench"),
        ("amenity", "waste_basket"), ("amenity", "parking_space"), ("amenity", "bicycle_parking")}
PLACE_KINDS = {"city", "town", "village", "suburb", "neighbourhood", "quarter", "locality", "hamlet", "island"}
# importance of well-known kinds of places (added to a size bonus for areas)
KIND_WEIGHT = {"retail": 3, "commercial": 2, "residential": 1, "industrial": 1, "aerodrome": 6, "university": 4, "stadium": 4, "hospital": 4, "mall": 4, "park": 3, "college": 3,
               "museum": 3, "theatre": 2, "zoo": 3, "attraction": 2, "government": 2, "public": 2, "library": 2,
               "supermarket": 2, "school": 1, "station": 2, "city": 6, "suburb": 3, "neighbourhood": 2, "quarter": 2,
               "motorway": 3, "trunk": 3, "primary": 2, "secondary": 1.5, "tertiary": 1}


def ring_area(pts):
    """area (m²) of a lat/lon ring"""
    if len(pts) < 3:
        return 0.0
    lat0 = pts[0][0]
    kx = math.cos(math.radians(lat0)) * 111320.0
    xy = [((lon - pts[0][1]) * kx, (lat - lat0) * 110540.0) for lat, lon in pts]
    return abs(sum(xy[i][0] * xy[i - 1][1] - xy[i - 1][0] * xy[i][1] for i in range(len(xy)))) / 2


def inside(lat, lon):
    s, w, n, e = AUSTIN
    return s - PAD <= lat <= n + PAD and w - PAD <= lon <= e + PAD


def street_address(t):
    hn, st = t.get("addr:housenumber"), t.get("addr:street")
    return f"{hn} {st}" if hn and st else ""


def locality(t):
    city = t.get("addr:city") or "Austin"
    pc = t.get("addr:postcode")
    return f"{city}, TX {pc}" if pc else f"{city}, TX"


class Handler(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.items = []
        self.addr_seen = set()
        self.streets = {}  # name -> (length, lon, lat, kind)

    def emit(self, t, lat, lon, area=0.0):
        if not inside(lat, lon):
            return
        name = t.get("name")
        size = math.log10(area + 1) * 0.6 if area > 0 else 0.0
        if name:
            for k in POI_KEYS:
                v = t.get(k)
                if v and (k, v) not in SKIP and (k != "landuse" or v in LANDUSE_KEEP):
                    if k == "building" and v in ("yes", "house", "residential", "garage", "shed") and not t.get("amenity"):
                        kind = "building"
                    else:
                        kind = v if v not in ("yes", "*") else k
                    w = KIND_WEIGHT.get(kind, 0.5) + size
                    if t.get("wikidata") or t.get("wikipedia"):
                        w += 4  # notable enough for Wikipedia
                    if kind in ("information", "surveillance", "board", "guidepost"):
                        w = 0.1
                    w = round(w, 2)
                    self.items.append([name, round(lon, 6), round(lat, 6), kind, street_address(t), "poi", w])
                    break
            place = t.get("place")
            if place in PLACE_KINDS:
                self.items.append([name, round(lon, 6), round(lat, 6), place, "", "place", KIND_WEIGHT.get(place, 2)])
        addr = street_address(t)
        if addr:
            key = (addr.lower(), t.get("addr:unit") or "")
            if key not in self.addr_seen:
                self.addr_seen.add(key)
                unit = t.get("addr:unit")
                self.items.append([addr + (f" #{unit}" if unit else ""), round(lon, 6), round(lat, 6), "house", locality(t), "address", 0])

    def node(self, n):
        if n.tags and n.location.valid():
            self.emit(n.tags, n.location.lat, n.location.lon)

    def way(self, w):
        t = w.tags
        pts = [(nd.location.lat, nd.location.lon) for nd in w.nodes if nd.location.valid()]
        if not pts:
            return
        hw, name = t.get("highway"), t.get("name")
        if hw and name and hw not in ("footway", "path", "steps", "cycleway", "platform", "bus_stop"):
            length = sum(math.dist(pts[i], pts[i + 1]) for i in range(len(pts) - 1))
            mid = pts[len(pts) // 2]
            if inside(*mid):
                best = self.streets.get(name)
                if best is None or length > best[0]:
                    self.streets[name] = (length, mid[1], mid[0], hw)
            return
        if not (t.get("name") or t.get("addr:housenumber")):
            return
        lat = sum(p[0] for p in pts) / len(pts)
        lon = sum(p[1] for p in pts) / len(pts)
        closed = len(pts) > 3 and pts[0] == pts[-1]
        self.emit(t, lat, lon, ring_area(pts) if closed else 0.0)

    def area(self, a):
        # multipolygon relations (big parks, campuses, the Capitol); closed ways were handled above
        if a.from_way() or not a.tags.get("name"):
            return
        best, best_area = None, 0.0
        for ring in a.outer_rings():
            pts = [(n.location.lat, n.location.lon) for n in ring if n.location.valid()]
            ar = ring_area(pts)
            if ar > best_area:
                best, best_area = pts, ar
        if best:
            self.emit(a.tags, sum(p[0] for p in best) / len(best), sum(p[1] for p in best) / len(best), best_area)


def main():
    src, out = sys.argv[1], sys.argv[2]
    t0 = time.time()
    h = Handler()
    h.apply_file(src, locations=True)
    for name, (_l, lon, lat, hw) in h.streets.items():
        h.items.append([name, round(lon, 6), round(lat, 6), hw, "Austin, TX", "street", KIND_WEIGHT.get(hw, 0.5)])
    cats = {}
    for it in h.items:
        cats[it[5]] = cats.get(it[5], 0) + 1
    with open(out, "w", encoding="utf-8") as f:
        json.dump({"v": 1, "source": "OpenStreetMap (ODbL)", "items": h.items}, f, separators=(",", ":"))
    print(f"{len(h.items)} places {cats} in {time.time() - t0:.1f}s -> {out}")


if __name__ == "__main__":
    main()
