"""Match City of Austin lane-use arrows (point features) to lanes of the OSM lane graph.

Source: data.austintexas.gov dataset 53jy-y8pj (TRANSPORTATION_markings_specialty_point),
type 2 = Arrow, subtypes 1-8 = lane-use arrows. Coded values from the City's ArcGIS service:
  1 Through, 2 Left, 3 Right, 4 Left+Right, 5 Left+Right+Through, 6 Left+Through, 7 Right+Through, 8 U-turn.

Matching (per arrow):
  * candidate directed edges within ~25 m; the arrow must lie inside that direction's carriageway
    (lane bounds from the OSM lane model, +1 lane of slack for turn bays) -> this also picks the
    travel direction on two-way roads; the optional `direction` field (8-point compass) is checked
  * lateral position -> fractional lane index; arrows are carried to the edge that actually
    reaches the intersection (across simple way splits)
Per approach: arrows are clustered into lanes, ordered left-to-right, extra lanes are added for
turn bays outside the OSM lane count, and US lane-order rules are applied (left-only lanes leftmost,
right-only lanes rightmost). Approaches without OSM turn:lanes get the City version (tls='city');
approaches with both are compared ('cmp' = agree / differ, City version kept in 'ctl').
"""
import json
import math
from collections import Counter, defaultdict

SUBTYPE = {
    1: ["through"], 2: ["left"], 3: ["right"], 4: ["left", "right"], 5: ["left", "through", "right"],
    6: ["left", "through"], 7: ["through", "right"], 8: ["reverse"],
}
COMPASS = {"N": 0, "NE": 45, "E": 90, "SE": 135, "S": 180, "SW": 225, "W": 270, "NW": 315}
LEFTISH = {"left", "reverse", "sharp_left", "slight_left"}
RIGHTISH = {"right", "sharp_right", "slight_right"}
MAX_DIST_TO_STOPLINE = 200.0


def _angle_diff(a, b):
    d = (b - a) % 360
    return d - 360 if d > 180 else d


class _Proj:
    def __init__(self, bbox):
        s, w, n, e = bbox
        self.lon0, self.lat0 = (w + e) / 2, (s + n) / 2
        r = 6371008.8 * math.pi / 180
        self.kx = math.cos(math.radians(self.lat0)) * r
        self.ky = r

    def xy(self, lon, lat):
        return ((lon - self.lon0) * self.kx, (lat - self.lat0) * self.ky)


def _project(pts, q):
    """closest point on polyline: (s, signed lateral offset (+right), dist, bearing)"""
    best = None
    acc = 0.0
    for i in range(len(pts) - 1):
        ax, ay = pts[i]
        bx, by = pts[i + 1]
        dx, dy = bx - ax, by - ay
        l2 = dx * dx + dy * dy
        seg = math.sqrt(l2) if l2 > 0 else 0.0
        if l2 == 0:
            continue
        t = max(0.0, min(1.0, ((q[0] - ax) * dx + (q[1] - ay) * dy) / l2))
        px, py = ax + dx * t, ay + dy * t
        d = math.hypot(q[0] - px, q[1] - py)
        if best is None or d < best[2]:
            tx, ty = dx / seg, dy / seg
            off = (q[0] - px) * ty - (q[1] - py) * tx  # dot with right normal (ty, -tx)
            brg = (math.degrees(math.atan2(tx, ty)) + 360) % 360
            best = (acc + t * seg, off, d, brg)
        acc += seg
    return best


def _lanes_from_clusters(clusters, n):
    """clusters: [(p, inds)] sorted by p (lane units from the left boundary) -> lane list"""
    left_bays = sum(1 for p, inds in clusters if p < -0.15 and set(inds) <= LEFTISH)
    right_bays = sum(1 for p, inds in clusters if p > n + 0.15 and set(inds) <= RIGHTISH)
    n2 = max(n + left_bays + right_bays, len(clusters))
    targets = []
    for p, _inds in clusters:
        targets.append(min(n2 - 1, max(0, int(math.floor(p)) + left_bays)))
    # strictly increasing, inside [0, n2)
    for i in range(1, len(targets)):
        targets[i] = max(targets[i], targets[i - 1] + 1)
    over = targets[-1] - (n2 - 1) if targets else 0
    if over > 0:
        targets = [t - over for t in targets]
        for i in range(len(targets) - 2, -1, -1):
            targets[i] = min(targets[i], targets[i + 1] - 1)
        if targets[0] < 0:
            targets = list(range(len(targets)))
    lanes = [["none"] for _ in range(n2)]
    for (p, inds), t in zip(clusters, targets):
        lanes[t] = list(inds)
    # US lane order: left-only lanes are leftmost, right-only lanes rightmost
    lefts = [l for l in lanes if set(l) <= LEFTISH and l != ["none"]]
    rights = [l for l in lanes if set(l) <= RIGHTISH and l != ["none"]]
    middle = [l for l in lanes if l not in lefts and l not in rights]
    return lefts + middle + rights


def _signature(tl):
    left = 0
    for l in tl:
        if set(l) <= LEFTISH and l != ["none"]:
            left += 1
        else:
            break
    right = 0
    for l in reversed(tl):
        if set(l) <= RIGHTISH and l != ["none"]:
            right += 1
        else:
            break
    return left, right


def merge_city_arrows(graph, path):
    with open(path, encoding="utf-8") as f:
        features = json.load(f)["features"]
    proj = _Proj(graph["meta"]["bbox"])
    segs, edges = graph["segments"], graph["edges"]

    seg_pts = [[proj.xy(lon, lat) for lon, lat in sg["c"]] for sg in segs]
    seg_edges = defaultdict(list)
    for i, ed in enumerate(edges):
        seg_edges[ed["s"]].append(i)
    deg = Counter()
    out_by_node = defaultdict(list)
    for si, eids in seg_edges.items():
        if segs[si]["hw"] == "service":
            continue  # street degree: a driveway joining a street is not an intersection
        deg[edges[eids[0]]["f"]] += 1
        deg[edges[eids[0]]["t"]] += 1
    for i, ed in enumerate(edges):
        out_by_node[ed["f"]].append(i)

    cell = 50.0
    grid = defaultdict(set)
    for si, pts in enumerate(seg_pts):
        for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
            for cx in range(int(math.floor(min(x0, x1) / cell)), int(math.floor(max(x0, x1) / cell)) + 1):
                for cy in range(int(math.floor(min(y0, y1) / cell)), int(math.floor(max(y0, y1) / cell)) + 1):
                    grid[(cx, cy)].add(si)

    def bounds(ei):
        ed = edges[ei]
        sg = segs[ed["s"]]
        opp = sg["nb"] if ed["d"] == 1 else sg["nf"]
        W = (ed["n"] + opp + sg["cl"]) * sg["w"]
        left = -W / 2 + (opp + sg["cl"]) * sg["w"]
        return left, left + ed["n"] * sg["w"], sg["w"]

    def edge_pts(ei):
        ed = edges[ei]
        pts = seg_pts[ed["s"]]
        return pts if ed["d"] == 1 else pts[::-1]

    per_edge = defaultdict(list)
    stats = Counter()
    for ft in features:
        props, geom = ft["properties"], ft.get("geometry")
        stats["arrows"] += 1
        if not geom:
            stats["no_geometry"] += 1
            continue
        try:
            inds = SUBTYPE[int(props.get("specialty_point_sub_type"))]
        except (TypeError, ValueError, KeyError):
            stats["unknown_subtype"] += 1
            continue
        q = proj.xy(*geom["coordinates"][:2])
        compass = COMPASS.get(props.get("direction") or "")
        cx, cy = int(math.floor(q[0] / cell)), int(math.floor(q[1] / cell))
        cands = set()
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                cands |= grid.get((cx + dx, cy + dy), set())
        best = None
        for si in cands:
            if segs[si]["hw"] == "service":
                continue  # lane-use arrows are painted on public streets, not driveways / parking aisles
            for ei in seg_edges[si]:
                pr = _project(edge_pts(ei), q)
                if pr is None or pr[2] > 25:
                    continue
                s, off, _d, brg = pr
                left, right, w = bounds(ei)
                if off < left - 1.2 * w or off > right + 1.2 * w:
                    continue
                if compass is not None and abs(_angle_diff(brg, compass)) > 50:
                    continue
                outside = max(0.0, left - off, off - right)
                score = outside + 0.01 * pr[2]
                if best is None or score < best[0]:
                    best = (score, ei, s, (off - left) / w)
        if best is None:
            stats["unmatched"] += 1
            continue
        _score, ei, s, p = best
        # carry to the edge that reaches the intersection
        dist = edges[ei]["len"] - s
        cur = ei
        for _hop in range(3):
            v = edges[cur]["t"]
            if deg[v] >= 3:
                break
            nxt = [j for j in out_by_node[v] if edges[j]["hw"] != "service" and edges[j]["s"] != edges[cur]["s"]]
            if len(nxt) != 1:
                break
            cur = nxt[0]
            dist += edges[cur]["len"]
        if deg[edges[cur]["t"]] < 3 or dist > MAX_DIST_TO_STOPLINE:
            stats["not_near_intersection"] += 1
            continue
        per_edge[cur].append((p, tuple(inds), dist))
        stats["matched"] += 1

    for ei, items in per_edge.items():
        ed = edges[ei]
        items.sort()
        # Same lane: close laterally, or the same arrow repeated further back (lanes flare, so the
        # lateral position drifts along the approach). Different lanes: side by side (similar distance
        # to the stop line) and laterally apart.
        def joins(c, p, inds, dist):
            side_by_side = any(abs(dist - md) < 6 and abs(p - mp) > 0.5 for mp, _mi, md in c)
            if side_by_side:
                return False
            return any(abs(p - mp) < 0.6 or (mi == inds and abs(p - mp) < 1.1 and abs(dist - md) > 10)
                       for mp, mi, md in c)

        clusters = []
        for it in items:
            if clusters and joins(clusters[-1], *it):
                clusters[-1].append(it)
            else:
                clusters.append([it])
        cl2 = []
        for c in clusters:
            votes = Counter(inds for _p, inds, _d in c).most_common()
            top = votes[0][1]
            winners = [v for v, k in votes if k == top]
            merged = []
            for v in winners:
                merged += [x for x in v if x not in merged]
            cl2.append((sum(p for p, _i, _d in c) / len(c), merged))
        lanes = _lanes_from_clusters(cl2, ed["n"])
        stats["approaches"] += 1
        sg = segs[ed["s"]]
        if ed["tl"]:
            agree = _signature(ed["tl"]) == _signature(lanes)
            ed["cmp"] = "agree" if agree else "differ"
            if not agree:
                ed["ctl"] = lanes
            stats["compared_agree" if agree else "compared_differ"] += 1
        else:
            if len(lanes) > ed["n"]:
                stats["bay_lanes_added"] += len(lanes) - ed["n"]
            ed["tl"], ed["tls"], ed["n"] = lanes, "city", len(lanes)
            sg["nf" if ed["d"] == 1 else "nb"] = ed["n"]
            if sg["q"] < 2:
                sg["q"] = 3
            stats["filled_from_city"] += 1
    return dict(stats)
