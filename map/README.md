# Lane-level navigation for Austin

A Google-Maps-style lane-level navigation system for the City of Austin:

- **Routing by Valhalla.** It runs locally from the pip package, with no container. The built-in A*
  remains available as a fallback.
- **Lane data from OpenStreetMap plus the City of Austin pavement-marking inventory.** The City's
  lane-use arrows are matched to lanes and fill approaches OSM doesn't cover. Where both sources
  have data, they are compared.
- **Traffic lights and signs.** Every controlled intersection approach is marked signal, STOP,
  all-way stop or yield, from OSM plus the City's signal and sign inventories. The map draws them
  at each approach with stop lines, and directions say "At the light, turn left…" with a "Stop sign
  in 300 ft" alert. The router adds a delay for each control.
- **A recommended lane on every road.** A lane-level route line changes lanes and curves through
  intersections. A Google-style banner shows lane strips. A table lists the lane to use on each road.
- **Live guidance from car GPS events.** The car sends a GPS fix over a WebSocket (about every
  30 ms). The server matches it to the route, tracks progress, detects off-route driving and
  reroutes. With sub-meter positioning, it also detects which lane the car is in. A car simulator
  is included.

## Quick start

```bash
# one-time setup
python3 -m venv .venv && .venv/bin/pip install pyvalhalla osmium   # Valhalla binaries + PBF reader
npm install                                                         # ws (WebSocket server)
npm run fetch-data       # Austin OSM extract (BBBike, 68 MB) + City lane-use arrows, signals, STOP/YIELD signs
npm run build-data       # -> data/graph/austin.json (200k segments, 364k directed edges)
npm run build-places     # -> data/graph/places.json: offline search index (371k addresses/places, ~20 s)
npm run valhalla:build   # Valhalla tiles for Austin (~10 s)

# run (two terminals)
npm run valhalla         # Valhalla on 127.0.0.1:8002
npm start                # web app + API + WebSockets on http://127.0.0.1:8765
```

Open http://127.0.0.1:8765. Click a start and a destination, or pick a demo route. Then press
**Simulate car**. The simulator streams GPS events into the server exactly like a car would, and
everything on the screen comes from the server's response to those events.

If Valhalla isn't running, the server falls back to the built-in router and says so in the UI.

## In-car app (carplay project integration)

`/car` is a touch UI for the car screen. It is the **Lane Nav** tile in the carplay project's Car
Home, opened as a Chrome `--app` window by `carplay/scripts/lane_nav.sh`, which first starts this
server and Valhalla if they are not running.

- **Position source:** the server connects to carplayd's live event stream (TCP
  `127.0.0.1:5290`, interface v1; set `CARPLAY_EVENTS=host:port`, or `off`). `location` and
  `speed` lines feed the navigation engine (`server/carbridge.js`), and the link state
  (idle / bluetooth / wifi / linked / sensors) is shown as a chip on the screen.
- **On screen:** a full-screen map that follows the car; free-drive mode (road name and lanes)
  with no route; **Where to?** search with as-you-type results; one-tap categories (Gas, Parking,
  Food, Coffee, EV charging, Grocery); a route preview card with **Start**; then lane guidance,
  traffic controls, ETA and rerouting.
- **Routes start at the car:** `POST /api/route {from: "car", to}` starts at the car's last fix,
  in its direction of travel.
- **Wide lanes, Gaode-style.** The car app draws lanes 1.8× their real width (`/car?lanes=1.8`)
  with a blue guide carpet inside the lane, and zooms to lane level near a turn. GPS is always
  matched against true-scale geometry. Each screen gets the route at its own lane scale over
  `/ws/display?xs=` with `smap`, which pairs route distances at every road's ends (stop line to stop
  line), so a car at the real stop line is drawn at the drawn one.
- **Light on the car's computer.** The car page loads only the 3×3 lane tiles around the car and
  hands them to the map at most every 300 ms. Traffic controls are drawn within 320 m of the car.
  Measured in the carplay session through the fake car: 60 distinct frames per second while
  driving, with no dropped frames.
- **Survives a server restart.** A named destination is saved (`data/state/destination.json`) and
  resumed when the server starts again; the route restarts from where the car is. Car pages reload
  themselves when they reconnect to a newer server.
- **Never rejected because of where the car is.** If the car isn't on a road yet (inside a
  building or garage, parked between parking aisles, or no GPS fix), the server answers *202
  pending* and keeps the destination. The car app shows "Waiting for a road · 3.1 mi away".
  The route is planned the moment the car is clearly on a road: moving on one, or stopped with a
  fix of ≤ 8 m right on it. Parking aisles and driveways count as roads: public `highway=service`
  ways are in the lane graph (low speeds, a penalty for entering them from a street, no lane
  markings). On them, off-route detection uses distance only, with a 40 m tolerance.
- **Destinations near unreachable roads still get a route.** Destinations snap to the connected
  road network: the largest strongly connected component, 97.7% of edges. Streets behind private
  gates, one-way stubs and roads connecting outside the map are skipped, so a destination there
  is routed to the nearest reachable road.
- **Testing without the car:** `node tools/fake_carplay_events.js <events.csv> --speedup 2 --loop`
  serves a recorded drive on port 5290 in carplayd's format. carplayd itself can do this through
  the whole Android Auto pipeline with `start --fake-car --replay EVENTS_CSV`.

## Location search (place → coordinate)

`GET /api/search?q=…&near=lon,lat` searches an **offline** index built from the same OSM extract:
330,978 street addresses, 20,866 named places (with category, address and importance), 18,661
streets and 396 neighborhoods (`tools/build_places.py`, `server/places.js`).

- **Matching:** token search where the last word is matched as a prefix (as you type). Street
  words are unified (st/street, n/north, blvd/boulevard…) and category words work ("gas",
  "coffee", "airport").
- **Ranking:** name match, importance (place type, area size, a Wikipedia/Wikidata link) and
  distance from the car.
- **House numbers:** a query starting with a number favors addresses. An unmapped number returns
  the nearest mapped one on that street, marked *approx.*
- **Speed:** results in 0.1–3 ms.
- **Online fallback:** with `&online=1` (the app sends it when you press Enter and nothing matched
  offline), OSM Nominatim is asked, at most once per second, inside the Austin area. Set
  `OFFLINE_ONLY=1` to disable it.
- **Nearby categories:** `GET /api/nearby?cat=gas|parking|food|coffee|ev|grocery` returns the
  nearest places of that kind.

## Connecting a car

Your car (or any client) connects to `ws://<host>:8765/ws/car` and sends one JSON message per fix:

```json
{"type":"gps","t":1795884729123,"seq":42,"lat":30.27153,"lon":-97.74262,"speed":13.4,"heading":181.5,"accuracy":3.0}
```

| field | unit | notes |
|---|---|---|
| `t` | epoch ms | Used for the time step. Any rate works; the demo uses 33 Hz (every 30 ms). |
| `lat`, `lon` | WGS84 degrees | |
| `speed` | m/s | Optional, but improves progress tracking. |
| `heading` | degrees, 0 = north | Optional. Used to detect wrong-way driving and to pick the road direction when rerouting. |
| `accuracy` | meters | Lane detection turns on when this is ≤ 1 m (RTK / HD positioning). |

Optionally also send the vehicle speed whenever the car reports it (it's more reliable than GPS
speed): `{"type":"speed","t":…,"speed":13.2}`. **1 Hz GPS is fine.** Real cars send location once
per second (the CarPlay logs do). The server dead-reckons along the route between fixes and pushes
about 30 guidance updates per second to displays.

The server sends the car `{"type":"route", "reason": "new" | "reroute", "route": {...}}` whenever the
active route changes. Displays (the browser) connect to `ws://<host>:8765/ws/display` and receive
`route` messages plus one `nav` state message per GPS event: matched position, maneuver,
distance, current and target lane, detected lane, off-route and rerouting flags, and ETA.

The stand-alone simulator is a separate process that behaves like a car:

```bash
node tools/car_sim.js --from=-97.7046,30.2984 --to=-97.7726,30.2669 --gps phone --speedup 3
node tools/car_sim.js --gps rtk --driver late     # precise GPS + a driver who changes lanes late
node tools/car_sim.js --detour                    # skips one turn -> the server reroutes
```

Use `=` for coordinates, because they start with `-`.

## Testing with real car logs

The CarPlay/head-unit logger writes `events.csv` files (`wall_time,kind,values`; `location` =
`lat lon accuracy altitude speed bearing`, plus `speed`, `gyroscope`, `satellites` …).

```bash
node tests/replay_logs.js <session>/events.csv [...]   # offline: split into trips, rebuild the driven path,
                                                       # replay through the nav engine, report
node tools/gps_accuracy.js <session>/events.csv [...]  # how accurate is the feed, can it tell lanes apart?
node tools/replay_log.js <session>/events.csv --speedup 3 [--from 1036]   # stream into the running
                                                       # server as a live car; watch in the browser
```

Results on the October 2026 sessions (7 trips, about 9 km of driving in north and central Austin):

- **Feed:** 1 Hz location, about 3 Hz vehicle speed, 10 Hz gyroscope, 11 satellites in use.
- **Navigation on the driven route:** 0–1 off-route fixes per trip, 0 false reroutes, arrival
  detected every time. The matched position is typically 1–2 m from the route line, and the
  prediction between 1 Hz fixes is off by 0.2–0.3 m when the next fix arrives.
- **Lane determination: no.** The feed reports about 1 m accuracy, but its lateral error is about
  1.6 m rms. On two-way, single-lane roads, 28% of fixes fall on the oncoming side. The same road
  driven in different sessions differs by up to 1.4 m. On multi-lane roads, positions within the
  lane are spread flat (no clustering at lane centers). Picking a lane reliably needs about
  0.7 m rms.

  The engine checks this itself: it compares the spread of fixes around lane centers (needs
  < 0.5 m to switch on, switches off above 0.7 m) and otherwise shows the *recommended* lane. The
  HUD says which mode is active.
- **Lane-level positioning options:** RTK or PPP GNSS (≤ 0.1 m); a dual-frequency receiver
  together with camera lane detection; or relative lane tracking (count lane changes from GPS
  sideways motion plus the gyro, starting from a known lane such as after a right turn). The gyro
  in these logs is genuine: its z-axis follows the GPS turn rate. Validating that approach needs
  drives recorded with video.

## Lessons from the first real drive (2026-11-28)

- **Smooth display at 1 Hz.** The app animates at the display's frame rate (`web/js/live.js`). The
  car glides along the route line between fixes and eases into each new one; the camera turns with
  a 0.18 s time constant and looks 10–30 m ahead along the route, so it swings into a turn as the car
  enters it; zoom widens with speed. Server-side predictions now run for carplayd's stream too (they
  only ran for WebSocket cars). Measured in headless Chrome with real 1 Hz fixes: the marker moves
  every frame, with ≤ 0.4 m corrections at 40 mph; the camera turns at the car's rate (25 °/s
  through a right turn).
- **Valhalla detours.** At some Airport Blvd interchanges, Valhalla's car costing refuses a legal
  move. On E Koenig Ln it won't go straight through at Airport Blvd (bicycles do) and sends cars
  round a ramp loop instead. `repairDetours()` (`server/planner.js`) finds stretches of a route that
  travel ≥ 1.6× the straight-line distance between their ends, re-routes them locally without
  parking aisles or driveways, and splices the fix in only if it saves > 10 s. Route notes and the
  log say when this happens.
- **City sign directions are inconsistent.** `DIRECTION_FACING` is usually the travel direction of
  the controlled traffic, but sometimes the way the sign face points (the STOP at Reinli St / I-35
  frontage is recorded "E" for westbound traffic). Signs are now matched by geometry: right kerb,
  just before the stop line, about one kerb away. The direction field is only a tie-breaker, with
  either reading accepted. 98% of signs now match (was 86%), and controls are drawn on short
  approach pieces too.
- **Forced turns are announced.** A street ending at a one-way frontage road has no alternative,
  but the turn is still announced: "At the stop sign, turn right onto N I-35".
- **Alerts look ahead.** The traffic-control chip no longer reports the intersection just passed.
  Heading-based off-route detection is off near junctions, where GPS heading lags the curve.

## Missed turns at 1 Hz

With one fix a second, a car that goes straight where the route turns used to be drawn going round
the turn for 2–3 s: fixes were matched to the nearest point of the route and the prediction followed
the route line. The camera swung through 180°, and then the car jumped back. Now:

- **Off route on the first clear fix.** At each junction the engine checks whether the fix is on
  another road out of it: clearly past the junction, much nearer that road's lanes than the
  route's, and with a GPS heading along it. GPS can be off by more than it reports (7 m with ±3 m
  in the real logs), so a heading that leaves no doubt also accepts a fix a few metres from the lanes.
- **No racing round corners.** Between fixes the car advances along the route at the car's
  speed, but takes the turns at junctions no faster than 4.5 m/s² sideways. A car that cannot brake
  enough for the turn is drawn going straight on (`leaving`) until the next fix decides. Speed
  follows the car's speed within about a second. It used to lag by about 6 s at 1 Hz, so the car
  was drawn running past stop lines.
- **Drawn where it is.** While off the route, states carry `actual`, the car's position on the road
  it is really on. The new route starts from that road, not from a parking aisle that GPS error
  puts nearer.
- `node tests/divergence_tests.js` covers this. A car that skips the left onto Airport Blvd is off
  route 10–22 m past the junction and drawn at most 9 m from where it is (128 m before). Cars that
  follow the route are never off route.

## HTTP API

| Endpoint | |
|---|---|
| `POST /api/route {from:[lon,lat], to:[lon,lat], router:"valhalla"\|"builtin"}` | Plan a route and make it the active route. Returns legs, the lane-level line, maneuvers with lane strips, the per-road lane plan and Valhalla's own maneuvers. |
| `DELETE /api/route` | Clear the active route. |
| `GET /api/lanes/15/{x}/{y}.json` | Lane-level road rendering (asphalt, markings, arrows) for one z15 tile. |
| `GET /api/coverage` | Lane-data source per road, for the coverage overlay. |
| `POST /api/sim/start {gps, driver, detour, speedup, hz}`, `POST /api/sim/stop` | Built-in car simulator. |
| `GET /api/meta` | Area, data statistics, Valhalla status. |

## Data

| Source | Used for | Numbers (Nov 2026) |
|---|---|---|
| OSM (BBBike Austin extract), clipped to the Austin city limits | Roads, lane counts, `turn:lanes`, turn restrictions, Valhalla tiles | 5,466 approaches with lane arrows |
| City of Austin `TRANSPORTATION_markings_specialty_point` (data.austintexas.gov `53jy-y8pj`), type 2 = Arrow, subtypes 1–8 | Lane-use arrows painted on city streets | 6,125 active arrows; 89% matched to a lane; **+1,396 approaches with no OSM arrows** |
| Both sources on the same approach | Cross-check | 1,183 approaches; the arrow pattern agrees on 87%. Disagreements are shown in the UI. |
| OSM `highway=traffic_signals / stop / give_way` (with `direction`, `stop=all/minor`) | Traffic controls | 2,830 signals, 5,444 stop signs, 327 yield signs |
| City of Austin traffic signals (data.austintexas.gov `p53x-x73x`) | Signals | 1,108 active; 93% already in OSM, 40 new |
| City of Austin sign inventory (ArcGIS `Sign_Assets_Maint_Public_View`: MUTCD R1-1 STOP, R1-2 YIELD, R1-3 ALL-WAY) | STOP / YIELD / all-way per approach | 16,370 signs, 86% matched to an approach |
| Result | Controlled approaches | 5,793 signal · 12,318 stop · 1,851 all-way stop · 943 yield. Sources: 3,554 OSM only, 4,227 both, **13,124 City only** |

**How traffic controls are assigned** (`tools/build_graph.py`, `tools/traffic_controls.py`): each
directed edge stores the control at its end, `tc` = signal / allstop / stop / yield.

- **OSM signs mid-road:** `direction=forward/backward` is used when present; otherwise the sign
  controls traffic heading toward the nearer intersection.
- **OSM signs on an intersection node:** a signal or `stop=all` controls every approach; a
  two-way stop controls the minor roads.
- **City signals:** matched to the intersection nodes within 30 m (a divided-road intersection is
  several nodes).
- **City signs:** the inventory's `DIRECTION_FACING` is the **travel direction of the traffic the
  sign controls**. I checked this on the data: 85% of signs match an approach on its right-hand
  side under this reading, versus 19% under the opposite one. An ALL-WAY plaque on the same pole
  turns a STOP into an all-way stop.

**How City arrows are matched** (`tools/city_arrows.py`):

1. Each arrow must lie inside a carriageway, using the OSM lane model with one extra lane of slack
   for turn bays. This also tells which travel direction it belongs to; the City rarely records
   direction.
2. Its position across the road gives the lane.
3. Arrows are carried forward to the intersection approach they belong to, and grouped by lane.
   Arrows side by side mean separate lanes; the same arrow repeated further back means the same lane.
4. Turn bays missing from the OSM lane count are added as extra lanes.
5. US lane-order rules are applied: left-only lanes go leftmost, right-only lanes rightmost.

Where OSM has lane arrows, OSM is kept and the City version is recorded for comparison.

## How the pieces fit

```
car ──GPS/30ms──▶ /ws/car ─▶ NavEngine ── route matching, along-route filter, off-route ─▶ reroute ─┐
                                 │        lane detection (accuracy ≤ 1 m)                          │
browser ◀─ nav state ─ /ws/display                                                                 │
browser ── click A/B ─▶ /api/route ─▶ Planner: Valhalla /route (+ /trace_attributes way ids) ◀─────┘
                                       └▶ A* on the lane graph, following Valhalla's path
                                       └▶ lane planner (lanes.js) ─▶ lane-level geometry (routegeom.js)
```

| File | Role |
|---|---|
| `tools/build_graph.py` | PBF (pyosmium) or Overpass → lane graph. Splits ways at intersections, works out lane counts per direction, attaches `turn:lanes` to the segment reaching the junction, carries them across way splits, resolves turn restrictions. |
| `tools/city_arrows.py` | City of Austin arrows → lanes; filling gaps; comparison with OSM. |
| `server/valhalla.js` | Valhalla client. Maps a Valhalla route onto the lane graph using the same OSM ways, closeness to the route shape and direction, then runs A* with every other edge made expensive. Mapped lengths match Valhalla's to within 0.2%. |
| `server/planner.js` | Valhalla or built-in routing → lane plan → lane-level geometry → JSON. |
| `server/navengine.js` | GPS → guidance: windowed route projection, along-route filter, off-route detection (distance or heading for 1.5 s) and rerouting from the car's position and heading, lane detection, arrival. |
| `server/carsim.js` | Car motion and GPS error model (phone: drifting bias plus noise; RTK: ±0.1 m). Late-lane-change and missed-turn drivers. WebSocket transport. |
| `web/js/lanes.js` | Movement classification, valid lanes from arrows (or US defaults), lane connectivity, and a dynamic program that picks the lane on every road with look-ahead. |
| `web/js/*.js` | Shared geometry, graph and router code, plus the MapLibre client (lane tiles, banner, live view). |

## Tests

```bash
node tests/run_tests.js     # lane-semantics unit checks + 300 random routes across Austin
node tests/places_tests.js  # location search quality (addresses, landmarks, categories)
node tests/carbridge_test.js  # carplayd event stream (interface v1) -> nav engine
node tests/nav_tests.js     # Valhalla vs built-in; phone, RTK and detour drives through the nav engine
node tests/divergence_tests.js # 1 Hz: off route on the first clear fix past a missed turn; never when following
node tests/pending_tests.js # destinations picked off-road wait for the road; island destinations still route
                            # (part A replays a real carplayd log: CARPLAY_LOG=/path/to/events.csv)
node tests/eval_routes.js   # rank candidate demo routes by lane-data coverage
node tests/screenshot.js "http://127.0.0.1:8765/?shot=1&preset=0&sim=1" out.png 1500 950 10000   # set NOIDLE=1 for live views
```

Current results:
- **Routing:** 294/300 random trips are routed, and 66% of turns have real lane arrows.
- **Valhalla paths on the lane graph:** mapped lengths are within 0.2% of Valhalla's.
- **Phone GPS:** the matched position is on average 2.2 m from the true one, with no false reroutes.
- **RTK GPS:** the lane is detected correctly 99.7% of the time.
- **Missed turn:** exactly 1 reroute, and the car still arrives.

## Known limitations

- **Lane connectivity is inferred.** OSM has almost no `connectivity` relations, and lane geometry
  is placed around the OSM centerline. Unusual intersections can be wrong.
- **City arrow matching is heuristic.** It depends on the OSM lane model being roughly right. 13%
  of approaches that have both OSM and City arrows disagree; check them before trusting either.
- **Phone-grade GPS (±3–5 m) cannot tell lanes apart.** The system then shows the *recommended*
  lane. Lane detection needs ≤ 1 m accuracy (RTK, or GNSS fused with IMU and camera lane-keeping).
- **Single shared navigation session.** Every browser shows the same active route; it's a demo
  server.
- **No live traffic,** and Valhalla's time-of-day restrictions aren't used (no timezone database
  was built).

Data © OpenStreetMap contributors (ODbL); City of Austin Open Data. Basemap © OpenFreeMap / OpenMapTiles.
