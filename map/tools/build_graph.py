#!/usr/bin/env python3
"""Build a lane-annotated routing graph from OpenStreetMap (+ optional City of Austin lane arrows).

Usage (whole city, from the same PBF Valhalla uses; needs pyosmium from .venv):
    .venv/bin/python -I tools/build_graph.py --pbf data/raw/osm/Austin.osm.pbf \
        --city-arrows data/raw/city/lane_use_arrows.geojson --out data/graph/austin.json

Usage (small area via Overpass, stdlib only):
    python3 -I tools/build_graph.py --raw data/raw/downtown.json --out web/data/downtown.json [--fetch]

Steps:
  1. read drivable roads, signals and turn restrictions (PBF or Overpass JSON)
  2. split OSM ways into segments at intersections
  3. directed edges with per-direction lane counts and turn:lanes arrows
  4. carry turn:lanes across simple way splits, resolve turn restrictions
  5. (optional) match City of Austin lane-use arrows to lanes, fill gaps, compare with OSM
  6. write compact JSON for the server / web client
"""
import argparse
import json
import math
import os
import sys
import time
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # our own sibling modules only

AUSTIN_BBOX = (30.0985, -97.9368, 30.5166, -97.5605)   # city limits (OSM relation 113314)
DOWNTOWN_BBOX = (30.257, -97.760, 30.290, -97.725)

DRIVABLE = {
    "motorway", "motorway_link", "trunk", "trunk_link", "primary", "primary_link",
    "secondary", "secondary_link", "tertiary", "tertiary_link", "unclassified",
    "residential", "living_street",
    # parking aisles, driveways, alleys: trips start and end there, and some streets connect to the
    # network only through them
    "service",
}
SERVICE_SKIP = {"emergency_access", "utility"}
SERVICE_MPH = {"parking_aisle": 8, "driveway": 10, "alley": 10, "drive-through": 8}
NO_ACCESS = {"private", "no"}

DEFAULT_LANES = {
    "motorway": 2, "trunk": 2, "primary": 2, "secondary": 1, "tertiary": 1,
    "unclassified": 1, "residential": 1, "living_street": 1, "service": 1,
}
DEFAULT_MPH = {
    "motorway": 60, "trunk": 50, "primary": 35, "secondary": 30, "tertiary": 30,
    "unclassified": 25, "residential": 25, "living_street": 15, "service": 15,
}
MPH = 0.44704
SIGNAL, STOP = 1, 2


def base_class(hw):
    return hw[:-5] if hw.endswith("_link") else hw


def lane_width(hw):
    if hw == "service":
        return 2.8
    b = base_class(hw)
    if b in ("motorway", "trunk"):
        return 3.6
    if b in ("residential", "living_street", "unclassified"):
        return 3.0
    return 3.3


def parse_int(v):
    if v is None:
        return None
    try:
        n = int(str(v).split(";")[0].strip())
        return n if n > 0 else None
    except ValueError:
        return None


def parse_speed(v, hw, service=None):
    if hw == "service" and not v:
        return SERVICE_MPH.get(service, DEFAULT_MPH["service"]) * MPH
    if v:
        s = str(v).strip().lower()
        try:
            if s.endswith("mph"):
                return float(s[:-3]) * MPH
            return float(s) / 3.6
        except ValueError:
            pass
    mph = DEFAULT_MPH.get(base_class(hw), 25)
    if hw.endswith("_link"):
        mph = min(mph, 40)
    return mph * MPH


def parse_turn_lanes(v):
    if not v:
        return None
    return [[x.strip() or "none" for x in lane.split(";")] for lane in str(v).split("|")]


def oneway_of(tags, hw):
    ow = tags.get("oneway")
    if ow in ("yes", "true", "1"):
        return 1
    if ow == "-1":
        return -1
    if ow in ("no", "false", "0"):
        return 0
    if tags.get("junction") in ("roundabout", "circular"):
        return 1
    if hw in ("motorway", "motorway_link"):
        return 1
    return 0


def direction_attrs(tags, hw, oneway):
    """(fwd, bwd, center, quality); fwd/bwd None if not drivable that way, else {base, turn}."""
    lanes = parse_int(tags.get("lanes"))
    default = 1 if hw.endswith("_link") else DEFAULT_LANES.get(base_class(hw), 1)
    quality = 1 if lanes else 0
    center = 0
    if oneway != 0:
        turn = parse_turn_lanes(tags.get("turn:lanes") or
                                tags.get("turn:lanes:forward" if oneway == 1 else "turn:lanes:backward"))
        d = {"base": lanes or (len(turn) if turn else default), "turn": turn}
        if turn:
            quality = 2
        return (d, None, 0, quality) if oneway == 1 else (None, d, 0, quality)
    lf = parse_int(tags.get("lanes:forward"))
    lb = parse_int(tags.get("lanes:backward"))
    if parse_int(tags.get("lanes:both_ways")) or tags.get("turn:lanes:both_ways"):
        center = 1
    tf = parse_turn_lanes(tags.get("turn:lanes:forward"))
    tb = parse_turn_lanes(tags.get("turn:lanes:backward"))
    if lanes:
        rest = lanes - center
        if lf and not lb:
            lb = max(1, rest - lf)
        elif lb and not lf:
            lf = max(1, rest - lb)
        elif not lf and not lb:
            lf = lb = max(1, rest // 2)
            if rest - lf - lb >= 1 and center == 0:
                center = 1  # odd count: most often a two-way left-turn lane
    if lf or lb:
        quality = max(quality, 1)
    lf = lf or (len(tf) if tf else default)
    lb = lb or (len(tb) if tb else default)
    if tf or tb:
        quality = 2
    return {"base": lf, "turn": tf}, {"base": lb, "turn": tb}, center, quality


def drivable(tags):
    return (tags.get("highway") in DRIVABLE and tags.get("area") != "yes"
            and tags.get("access") not in NO_ACCESS and tags.get("motor_vehicle") not in NO_ACCESS
            and tags.get("service") not in SERVICE_SKIP)


# ---------------------------------------------------------------------------------------------
# input readers -> (nodes {id: (lat, lon, flags)}, ways [(id, tags, [node ids])], restrictions)

def fetch_overpass(bbox, path):
    s, w, n, e = bbox
    query = f"""
[out:json][timeout:180][bbox:{s},{w},{n},{e}];
way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service)(_link)?$"]
   ["area"!="yes"]["access"!~"^(private|no)$"]["motor_vehicle"!~"^(private|no)$"]->.roads;
.roads out body;
.roads >;
out body;
relation(bw.roads)["type"="restriction"];
out body;
"""
    req = urllib.request.Request(
        "https://overpass-api.de/api/interpreter", data=urllib.parse.urlencode({"data": query}).encode(),
        headers={"User-Agent": "austin-lane-demo/0.2", "Accept": "application/json"})
    print(f"Fetching OSM data for bbox {bbox} ...", file=sys.stderr)
    with urllib.request.urlopen(req, timeout=240) as r:
        body = r.read()
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "wb") as f:
        f.write(body)


CONTROL_KIND = {"traffic_signals": "signal", "stop": "stop", "give_way": "yield"}


def control_of(tags):
    """OSM node tags -> {k: signal|stop|yield, dir, all, minor} or None"""
    k = CONTROL_KIND.get(tags.get("highway"))
    if not k:
        return None
    d = tags.get("direction") or tags.get("traffic_signals:direction")
    return {"k": k, "dir": d if d in ("forward", "backward", "both") else None,
            "all": tags.get("stop") == "all", "minor": tags.get("stop") == "minor"}


def read_overpass(path):
    with open(path, encoding="utf-8") as f:
        raw = json.load(f)
    nodes, ways, restr, controls = {}, [], [], {}
    for el in raw["elements"]:
        t = el["type"]
        if t == "node":
            tags = el.get("tags", {})
            hw = tags.get("highway")
            flags = SIGNAL if hw == "traffic_signals" else STOP if hw == "stop" else 0
            nodes[el["id"]] = (el["lat"], el["lon"], flags)
            c = control_of(tags)
            if c:
                controls[el["id"]] = c
        elif t == "way":
            tags = el.get("tags", {})
            if drivable(tags) and len(el.get("nodes", [])) >= 2:
                ways.append((el["id"], tags, el["nodes"]))
        elif t == "relation":
            restr.append((el.get("tags", {}), [(m["type"], m["ref"], m.get("role", "")) for m in el.get("members", [])]))
    return nodes, ways, restr, raw.get("osm3s", {}).get("timestamp_osm_base"), controls


def read_pbf(path, bbox, pad=0.002):
    import osmium  # from .venv (pip install osmium)

    s, w, n, e = bbox
    s, w, n, e = s - pad, w - pad, n + pad, e + pad
    nodes, ways, restr = {}, [], []
    flags, controls = {}, {}

    class H(osmium.SimpleHandler):
        def node(self, nd):
            hw = nd.tags.get("highway")
            if hw == "traffic_signals":
                flags[nd.id] = SIGNAL
            elif hw == "stop":
                flags[nd.id] = STOP
            if hw in CONTROL_KIND:
                controls[nd.id] = control_of(nd.tags)

        def way(self, wy):
            tags = wy.tags
            if not drivable(tags):
                return
            refs = []
            inside = False
            for nr in wy.nodes:
                loc = nr.location
                if not loc.valid():
                    continue
                lat, lon = loc.lat, loc.lon
                refs.append((nr.ref, lat, lon))
                if s <= lat <= n and w <= lon <= e:
                    inside = True
            if not inside or len(refs) < 2:
                return
            for ref, lat, lon in refs:
                if ref not in nodes:
                    nodes[ref] = (lat, lon, flags.get(ref, 0))
            ways.append((wy.id, dict(tags), [r[0] for r in refs]))

        def relation(self, rel):
            if rel.tags.get("type") == "restriction":
                restr.append((dict(rel.tags), [(m.type if len(m.type) > 1 else {"n": "node", "w": "way", "r": "relation"}[m.type],
                                                m.ref, m.role) for m in rel.members]))

    H().apply_file(path, locations=True)
    rd = osmium.io.Reader(path, osmium.osm.osm_entity_bits.NOTHING)
    ts = rd.header().get("osmosis_replication_timestamp") or rd.header().get("timestamp") or None
    rd.close()
    return nodes, ways, restr, ts, {k: v for k, v in controls.items() if k in nodes}


# ---------------------------------------------------------------------------------------------

def haversine(a, b):
    lon1, lat1 = a
    lon2, lat2 = b
    p1, p2 = math.radians(lat1), math.radians(lat2)
    h = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lon2 - lon1) / 2) ** 2
    return 2 * 6371008.8 * math.asin(math.sqrt(h))


RANK = {"motorway": 7, "trunk": 6, "primary": 5, "secondary": 4, "tertiary": 3,
        "unclassified": 2, "residential": 1, "living_street": 0}
CTL_PRIORITY = {"signal": 4, "allstop": 3, "stop": 2, "yield": 1}


def set_ctl(ed, kind, src):
    """traffic control at the END of a directed edge (the approach); keeps the strongest"""
    if CTL_PRIORITY.get(kind, 0) > CTL_PRIORITY.get(ed.get("tc"), 0):
        ed["tc"], ed["tcs"] = kind, src


def assign_osm_controls(controls, node_idx, seg_nodes, seg_edges, edges, nodes):
    """OSM highway=traffic_signals/stop/give_way nodes -> controlled approach edges"""
    in_by_node, deg = {}, {}
    for ed in edges:
        in_by_node.setdefault(ed["t"], []).append(ed)
    for (_si, _way, fe, be) in seg_edges:
        ed = edges[fe] if fe is not None else edges[be]
        if ed["hw"] == "service":
            continue  # street degree
        for v in (ed["f"], ed["t"]):
            deg[v] = deg.get(v, 0) + 1
    n = 0
    # controls on interior nodes (mapped on the approach, usually with direction=forward/backward)
    for (si, _way, fe, be), nl in zip(seg_edges, seg_nodes):
        for k in range(1, len(nl) - 1):
            c = controls.get(nl[k])
            if not c:
                continue
            kind = "allstop" if c["k"] == "stop" and c["all"] else c["k"]
            if c["dir"] == "forward":
                targets = [fe]
            elif c["dir"] == "backward":
                targets = [be]
            elif c["dir"] == "both":
                targets = [fe, be]
            else:  # no direction: it controls traffic heading to the nearer intersection
                la = sum(haversine(nodes[nl[i]][1::-1], nodes[nl[i + 1]][1::-1]) for i in range(k))
                lb = sum(haversine(nodes[nl[i]][1::-1], nodes[nl[i + 1]][1::-1]) for i in range(k, len(nl) - 1))
                end_v, start_v = node_idx.get(nl[-1]), node_idx.get(nl[0])
                if lb <= la and deg.get(end_v, 0) >= 3:
                    targets = [fe]
                elif la < lb and deg.get(start_v, 0) >= 3:
                    targets = [be]
                else:
                    targets = [fe, be]
            for t in targets:
                if t is not None:
                    set_ctl(edges[t], kind, "osm")
                    n += 1
    # controls on intersection nodes
    for nid, c in controls.items():
        v = node_idx.get(nid)
        if v is None or v not in in_by_node:
            continue
        inc = in_by_node[v]
        if c["k"] == "signal" or (c["k"] == "stop" and c["all"]):
            targets = inc
        else:  # two-way stop / yield: the minor roads stop
            ranks = [RANK.get(base_class(e["hw"]), 1) for e in inc]
            top = max(ranks)
            targets = [e for e, r in zip(inc, ranks) if r < top] or inc
        kind = "allstop" if c["k"] == "stop" and (c["all"] or len(targets) == len(inc) and len(inc) >= 3) else c["k"]
        for e in targets:
            set_ctl(e, kind, "osm")
            n += 1
    return n


def build(nodes, ways, restrictions, bbox, osm_base=None, controls=None):
    s, w, n, e = bbox
    pad = 0.0015

    def inside(nid):
        nd = nodes.get(nid)
        return nd is not None and (s - pad) <= nd[0] <= (n + pad) and (w - pad) <= nd[1] <= (e + pad)

    use = {}
    for _wid, _tags, nl in ways:
        for i, nid in enumerate(nl):
            use[nid] = use.get(nid, 0) + (2 if i in (0, len(nl) - 1) else 1)

    segments = []
    for wid, tags, nl0 in ways:
        hw = tags["highway"]
        nl = [nid for nid in nl0 if nid in nodes]
        if len(nl) < 2:
            continue
        oneway = oneway_of(tags, hw)
        fwd, bwd, center, quality = direction_attrs(tags, hw, oneway)
        cuts = [0] + [i for i in range(1, len(nl) - 1) if use.get(nl[i], 0) >= 2] + [len(nl) - 1]
        nseg = len(cuts) - 1
        for k in range(nseg):
            part = nl[cuts[k]:cuts[k + 1] + 1]
            if not any(inside(x) for x in part):
                continue
            segments.append({"way": wid, "tags": tags, "hw": hw, "nodes": part, "first": k == 0,
                             "last": k == nseg - 1, "fwd": fwd, "bwd": bwd, "center": center, "quality": quality})

    node_idx, node_list = {}, []

    def nidx(nid):
        if nid not in node_idx:
            lat, lon, flags = nodes[nid]
            node_idx[nid] = len(node_list)
            node_list.append([round(lon, 7), round(lat, 7), flags])
        return node_idx[nid]

    out_segments, edges, seg_edges, seg_nodes = [], [], [], []
    for seg in segments:
        coords = [[round(nodes[x][1], 7), round(nodes[x][0], 7)] for x in seg["nodes"]]
        length = sum(haversine(coords[i], coords[i + 1]) for i in range(len(coords) - 1))
        if length < 0.5:
            continue
        tags, hw = seg["tags"], seg["hw"]
        a, b = nidx(seg["nodes"][0]), nidx(seg["nodes"][-1])
        for x in seg["nodes"][1:-1]:
            if nodes[x][2] & SIGNAL:
                node_list[b][2] |= SIGNAL
        name = tags.get("name") or ""
        ref = tags.get("ref") or ""
        if not name and hw.endswith("_link"):
            name = tags.get("destination") or tags.get("destination:ref") or ""

        def lanes_for(d, apply_turn):
            if d is None:
                return 0, None
            turn = d["turn"] if apply_turn else None
            return (len(turn) if turn else d["base"]), turn

        nf, tf = lanes_for(seg["fwd"], seg["last"])
        nb, tb = lanes_for(seg["bwd"], seg["first"])
        si = len(out_segments)
        layer = parse_int(tags.get("layer")) or 0
        if str(tags.get("layer", "")).startswith("-"):
            layer = -1
        sv = (tags.get("service") or "service") if hw == "service" else None
        out_segments.append({"c": coords, "nf": nf, "nb": nb, "cl": seg["center"], "w": lane_width(hw), "hw": hw,
                             "layer": layer, "q": seg["quality"], "way": seg["way"],
                             "bridge": 1 if tags.get("bridge") not in (None, "no") else 0, **({"sv": sv} if sv else {})})
        common = {"len": round(length, 2), "v": round(parse_speed(tags.get("maxspeed"), hw, sv), 2),
                  "nm": name, "ref": ref, "hw": hw, **({"sv": sv} if sv else {})}
        fe = be = None
        if nf:
            fe = len(edges)
            edges.append({"s": si, "d": 1, "f": a, "t": b, "n": nf, "tl": tf, "tls": "osm" if tf else None, **common})
        if nb:
            be = len(edges)
            edges.append({"s": si, "d": -1, "f": b, "t": a, "n": nb, "tl": tb, "tls": "osm" if tb else None, **common})
        seg_edges.append((si, seg["way"], fe, be))
        seg_nodes.append(seg["nodes"])

    osm_ctl = assign_osm_controls(controls or {}, node_idx, seg_nodes, seg_edges, edges, nodes) if controls else 0

    out_by_node = {}
    for i, ed in enumerate(edges):
        out_by_node.setdefault(ed["f"], []).append(i)
    # street degree: driveways / parking aisles joining a street don't make an intersection
    deg = {}
    for (_si, _way, fe, be) in seg_edges:
        ed = edges[fe] if fe is not None else edges[be]
        if ed["hw"] == "service":
            continue
        for v in (ed["f"], ed["t"]):
            deg[v] = deg.get(v, 0) + 1

    # carry turn:lanes across simple way splits so arrows reach the real decision point
    propagated = 0
    for ed in edges:
        if not ed["tl"] or ed["tls"] != "osm":
            continue
        cur, travelled = ed, 0.0
        for _hop in range(4):
            v = cur["t"]
            if deg.get(v, 0) != 2:
                break
            nxt = [j for j in out_by_node.get(v, []) if edges[j]["s"] != cur["s"] and edges[j]["hw"] != "service"]
            if len(nxt) != 1:
                break
            nx = edges[nxt[0]]
            travelled += nx["len"]
            if nx["tl"] or travelled > 400:
                break
            if nx["n"] != len(ed["tl"]) and out_segments[nx["s"]]["q"] > 0:
                break
            nx["tl"], nx["tls"], nx["n"] = ed["tl"], "propagated", len(ed["tl"])
            sg = out_segments[nx["s"]]
            sg["nf" if nx["d"] == 1 else "nb"] = nx["n"]
            propagated += 1
            cur = nx

    # turn restrictions -> banned (from edge, to edge) pairs
    by_way_to, by_way_from = {}, {}
    for i, ed in enumerate(edges):
        way = out_segments[ed["s"]]["way"]
        by_way_to.setdefault((way, ed["t"]), []).append(i)
        by_way_from.setdefault((way, ed["f"]), []).append(i)
    banned, used = set(), 0
    for rt, members in restrictions:
        kind = rt.get("restriction") or rt.get("restriction:motorcar")
        if not kind or "motorcar" in rt.get("except", ""):
            continue
        frm = [m for m in members if m[2] == "from" and m[0] == "way"]
        to = [m for m in members if m[2] == "to" and m[0] == "way"]
        via = [m for m in members if m[2] == "via"]
        if len(frm) != 1 or len(to) != 1 or len(via) != 1 or via[0][0] != "node":
            continue
        v = node_idx.get(via[0][1])
        if v is None:
            continue
        f_edges = by_way_to.get((frm[0][1], v), [])
        t_edges = by_way_from.get((to[0][1], v), [])
        if not f_edges:
            continue
        for fe in f_edges:
            if kind.startswith("no_"):
                banned.update((fe, te) for te in t_edges)
            elif kind.startswith("only_"):
                banned.update((fe, te) for te in out_by_node.get(v, []) if te not in t_edges)
        used += 1

    stats = {
        "segments": len(out_segments), "edges": len(edges), "nodes": len(node_list),
        "edges_with_turn_lanes": sum(1 for e in edges if e["tls"] == "osm"),
        "edges_with_propagated_turn_lanes": propagated, "restrictions_used": used, "banned_turns": len(banned),
        "controlled_approaches_osm": sum(1 for e in edges if e.get("tc")),
    }
    return {
        "meta": {"bbox": list(bbox), "generated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                 "osm_base": osm_base, "attribution": "© OpenStreetMap contributors (ODbL)", "stats": stats},
        "nodes": node_list, "segments": out_segments, "edges": edges,
        "banned": sorted([list(x) for x in banned]),
    }


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    src = ap.add_mutually_exclusive_group(required=True)
    src.add_argument("--pbf", help="OSM PBF extract (needs pyosmium)")
    src.add_argument("--raw", help="Overpass JSON (input, or output with --fetch)")
    ap.add_argument("--out", required=True, help="output graph JSON")
    ap.add_argument("--bbox", help="south,west,north,east (default: Austin city limits for --pbf, downtown for --raw)")
    ap.add_argument("--fetch", action="store_true", help="with --raw: download fresh data from Overpass first")
    ap.add_argument("--city-arrows", help="City of Austin lane-use arrows GeoJSON (TRANSPORTATION_markings_specialty_point)")
    ap.add_argument("--city-signals", help="City of Austin traffic signals GeoJSON (tools/fetch_city_controls.py)")
    ap.add_argument("--city-signs", help="City of Austin STOP/YIELD sign inventory GeoJSON (tools/fetch_city_controls.py)")
    args = ap.parse_args()

    if args.bbox:
        bbox = tuple(float(x) for x in args.bbox.split(","))
    else:
        bbox = AUSTIN_BBOX if args.pbf else DOWNTOWN_BBOX
    t0 = time.time()
    if args.pbf:
        nodes, ways, restr, ts, controls = read_pbf(args.pbf, bbox)
    else:
        if args.fetch or not os.path.exists(args.raw):
            fetch_overpass(bbox, args.raw)
        nodes, ways, restr, ts, controls = read_overpass(args.raw)
    print(f"read {len(ways)} drivable ways, {len(nodes)} nodes, {len(restr)} restrictions, {len(controls)} "
          f"traffic-control nodes in {time.time() - t0:.1f}s", file=sys.stderr)
    graph = build(nodes, ways, restr, bbox, ts, controls)
    if args.city_arrows:
        from city_arrows import merge_city_arrows
        graph["meta"]["city"] = merge_city_arrows(graph, args.city_arrows)
    if args.city_signals or args.city_signs:
        from traffic_controls import merge_city_controls
        graph["meta"]["controls"] = merge_city_controls(graph, args.city_signals, args.city_signs)
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(graph, f, separators=(",", ":"))
    print(json.dumps({"stats": graph["meta"]["stats"], "city": graph["meta"].get("city"),
                      "controls": graph["meta"].get("controls")}, indent=2))
    print(f"Wrote {args.out} ({os.path.getsize(args.out) / 1e6:.1f} MB) in {time.time() - t0:.1f}s")


if __name__ == "__main__":
    main()
