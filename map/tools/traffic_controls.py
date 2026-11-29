"""Merge City of Austin traffic signals and STOP/YIELD sign inventory into the lane graph.

Every directed edge can carry `ctl` = the control at its END (the approach): signal | allstop |
stop | yield, with `ctls` = source (osm | city | osm+city).

* Signals (data.austintexas.gov p53x-x73x, TRAFFIC, turned on): matched to the intersection
  vertices within 30 m (a divided-road intersection is several OSM vertices); every approach into
  that cluster (except the short links inside it) is signal-controlled.
* Signs (COA Sign Inventory, MUTCD R1-1 STOP, R1-2 YIELD, R1-3 ALL-WAY plaque): a sign stands on
  the right-hand kerb of the approach it controls, shortly before the intersection. DIRECTION_FACING
  is recorded inconsistently: mostly as the travel direction of the controlled traffic, sometimes as
  the way the sign face points (e.g. the STOP at Reinli St / I-35 frontage, recorded "E" for
  westbound traffic). So the approach is chosen by geometry (right side, near its end, about one
  kerb away) and DIRECTION_FACING only breaks ties, either reading allowed.
  An R1-3 plaque on the same pole (asset location) makes the stop all-way.
"""
import json
import math
from collections import Counter, defaultdict

COMPASS = {"N": 0, "NE": 45, "E": 90, "SE": 135, "S": 180, "SOUTH": 180, "SW": 225, "W": 270, "NW": 315}
PRIORITY = {"signal": 4, "allstop": 3, "stop": 2, "yield": 1}


def _angle_diff(a, b):
    d = (b - a) % 360
    return d - 360 if d > 180 else d


class _Proj:
    def __init__(self, bbox):
        s, w, n, e = bbox
        self.lon0, self.lat0 = (w + e) / 2, (s + n) / 2
        r = 6371008.8 * math.pi / 180
        self.kx, self.ky = math.cos(math.radians(self.lat0)) * r, r

    def xy(self, lon, lat):
        return ((lon - self.lon0) * self.kx, (lat - self.lat0) * self.ky)


def _project(pts, q):
    best, acc = None, 0.0
    for i in range(len(pts) - 1):
        (ax, ay), (bx, by) = pts[i], pts[i + 1]
        dx, dy = bx - ax, by - ay
        l2 = dx * dx + dy * dy
        if l2 == 0:
            continue
        seg = math.sqrt(l2)
        t = max(0.0, min(1.0, ((q[0] - ax) * dx + (q[1] - ay) * dy) / l2))
        px, py = ax + dx * t, ay + dy * t
        d = math.hypot(q[0] - px, q[1] - py)
        if best is None or d < best[2]:
            tx, ty = dx / seg, dy / seg
            best = (acc + t * seg, (q[0] - px) * ty - (q[1] - py) * tx, d, (math.degrees(math.atan2(tx, ty)) + 360) % 360)
        acc += seg
    return best


def _set(ed, kind, stats):
    cur = ed.get("tc")
    if cur == kind or (cur in ("stop", "allstop") and kind in ("stop", "allstop")):
        if ed.get("tcs") == "osm":
            ed["tcs"] = "osm+city"
            stats["agree_with_osm"] += 1
        if kind == "allstop" and cur == "stop":
            ed["tc"] = "allstop"
        return
    if PRIORITY[kind] > PRIORITY.get(cur, 0):
        stats["upgraded" if cur else "new_from_city"] += 1
        ed["tc"], ed["tcs"] = kind, "city"
    else:
        stats["weaker_than_existing"] += 1


def merge_city_controls(graph, signals_path=None, signs_path=None):
    proj = _Proj(graph["meta"]["bbox"])
    segs, edges, nodes = graph["segments"], graph["edges"], graph["nodes"]
    seg_pts = [[proj.xy(lon, lat) for lon, lat in sg["c"]] for sg in segs]
    node_xy = [proj.xy(n[0], n[1]) for n in nodes]
    seg_edges = defaultdict(list)
    in_by_node, out_by_node = defaultdict(list), defaultdict(list)
    deg = Counter()
    for i, ed in enumerate(edges):
        seg_edges[ed["s"]].append(i)
        in_by_node[ed["t"]].append(i)
        out_by_node[ed["f"]].append(i)
    for si, eids in seg_edges.items():
        if segs[si]["hw"] == "service":
            continue  # street degree: a driveway joining a street is not an intersection
        deg[edges[eids[0]]["f"]] += 1
        deg[edges[eids[0]]["t"]] += 1

    cell = 50.0
    grid, vgrid = defaultdict(set), defaultdict(list)
    for si, pts in enumerate(seg_pts):
        for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
            for cx in range(int(math.floor(min(x0, x1) / cell)), int(math.floor(max(x0, x1) / cell)) + 1):
                for cy in range(int(math.floor(min(y0, y1) / cell)), int(math.floor(max(y0, y1) / cell)) + 1):
                    grid[(cx, cy)].add(si)
    for v, (x, y) in enumerate(node_xy):
        if deg[v] >= 3:
            vgrid[(int(x // cell), int(y // cell))].append(v)

    def near_vertices(q, r):
        cx, cy = int(q[0] // cell), int(q[1] // cell)
        out = []
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for v in vgrid.get((cx + dx, cy + dy), []):
                    if math.dist(q, node_xy[v]) <= r:
                        out.append(v)
        return out

    stats = Counter()
    # ---- signals
    if signals_path:
        with open(signals_path, encoding="utf-8") as f:
            feats = json.load(f)["features"]
        for ft in feats:
            p = ft["properties"]
            if (p.get("signal_type") or "").upper() != "TRAFFIC" or not ft.get("geometry"):
                continue
            stats["signals"] += 1
            q = proj.xy(*ft["geometry"]["coordinates"][:2])
            cluster = set(near_vertices(q, 30))
            if not cluster:
                stats["signals_unmatched"] += 1
                continue
            already = any(nodes[v][2] & 1 for v in cluster)
            stats["signals_already_in_osm" if already else "signals_new"] += 1
            for v in cluster:
                nodes[v][2] |= 1
                for ei in in_by_node[v]:
                    ed = edges[ei]
                    if ed["f"] in cluster and ed["len"] < 40:
                        continue  # link inside a divided-road intersection
                    _set(ed, "signal", stats)

    # ---- signs
    if signs_path:
        with open(signs_path, encoding="utf-8") as f:
            feats = json.load(f)["features"]
        plaques = set()
        for ft in feats:
            p = ft["properties"]
            if (p.get("MUTCD_CODE") or "").startswith("R1-3"):
                plaques.add(p.get("ASSET_LOCATION_ID"))
        for ft in feats:
            p = ft["properties"]
            code = p.get("MUTCD_CODE") or ""
            if code.startswith("R1-1"):
                kind = "allstop" if p.get("ASSET_LOCATION_ID") in plaques else "stop"
            elif code.startswith("R1-2"):
                kind = "yield"
            else:
                continue
            stats[f"signs_{'yield' if kind == 'yield' else 'stop'}"] += 1
            facing = COMPASS.get((p.get("DIRECTION_FACING") or "").upper())
            if facing is None or not ft.get("geometry"):
                stats["signs_no_direction"] += 1
                continue
            q = proj.xy(*ft["geometry"]["coordinates"][:2])
            cx, cy = int(q[0] // cell), int(q[1] // cell)
            cands = set()
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    cands |= grid.get((cx + dx, cy + dy), set())
            best = None
            for si in cands:
                if segs[si]["hw"] == "service":
                    continue  # the City inventory is street signs; don't let a driveway take them
                for ei in seg_edges[si]:
                    ed = edges[ei]
                    pts = seg_pts[si] if ed["d"] == 1 else seg_pts[si][::-1]
                    pr = _project(pts, q)
                    if pr is None or pr[2] > 30:
                        continue
                    s, off, d, brg = pr
                    to_end = ed["len"] - s
                    if off < -3 or to_end > 45:
                        continue  # a sign is on the right kerb, before the stop line
                    sg = segs[ed["s"]]
                    kerb = (sg["nf"] + sg["nb"] + sg["cl"]) * sg["w"] / 2 + 2.5
                    # 8-point compass on a street grid rotated in places: ±55°, either convention
                    same = abs(_angle_diff(brg, facing))
                    opposite = abs(_angle_diff(brg, (facing + 180) % 360))
                    if same <= 55:
                        heading_cost = 0
                    elif opposite <= 55:
                        heading_cost = 6
                    else:
                        continue
                    score = 0.4 * to_end + 0.3 * abs(off - kerb) + heading_cost
                    if best is None or score < best[0]:
                        best = (score, ei)
            if best is None:
                stats["signs_unmatched"] += 1
                continue
            ei = best[1]
            # carry across simple way splits to the edge that reaches the intersection
            for _hop in range(3):
                v = edges[ei]["t"]
                if deg[v] >= 3:
                    break
                nxt = [j for j in out_by_node[v] if edges[j]["hw"] != "service" and edges[j]["s"] != edges[ei]["s"]]
                if len(nxt) != 1:
                    break
                ei = nxt[0]
            if deg[edges[ei]["t"]] < 3:
                stats["signs_not_at_intersection"] += 1
                continue
            stats["signs_matched"] += 1
            _set(edges[ei], kind, stats)

    counts = Counter(e.get("tc") for e in edges if e.get("tc"))
    srcs = Counter(e.get("tcs") for e in edges if e.get("tc"))
    return {**dict(stats), "approaches_by_control": dict(counts), "approaches_by_source": dict(srcs)}
