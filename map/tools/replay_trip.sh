#!/usr/bin/env bash
# Replay a recorded car trip into Lane Nav, as if the car were driving it now (no car, no root).
#
#   tools/replay_trip.sh <events.csv> [--from SECONDS] [--speedup N] [--to LON,LAT] [--name TEXT]
#
# Streams the log's sensor lines on 127.0.0.1:5290 in carplayd's format (so carplayd must not be
# running), makes sure the navigation server is up, sets the destination the way the app does
# (from the car: it waits while the car is parked and starts when it drives off), and prints the
# page to open. Ctrl-C stops the replay and clears the route.
set -euo pipefail
cd "$(dirname "$0")/.."
[ $# -ge 1 ] || { sed -n '2,10p' "$0"; exit 2; }
log=$1; shift
from=0 speedup=1 to="" name=""
while [ $# -gt 0 ]; do
    case $1 in
        --from) from=$2; shift 2 ;;
        --speedup) speedup=$2; shift 2 ;;
        --to) to=$2; shift 2 ;;
        --name) name=$2; shift 2 ;;
        --from=*) from=${1#*=}; shift ;;
        --speedup=*) speedup=${1#*=}; shift ;;
        --to=*) to=${1#*=}; shift ;;
        --name=*) name=${1#*=}; shift ;;
        *) echo "unknown option $1" >&2; exit 2 ;;
    esac
done
if ss -ltn 2>/dev/null | grep -q '127.0.0.1:5290 '; then
    echo "port 5290 is busy (carplayd or another replay): stop it first, e.g. python3 ~/Downloads/projects/carplay/scripts/carplayd.py stop" >&2
    exit 1
fi
node=$(command -v node || ls -d "$HOME"/.local/share/nvm/*/bin/node 2>/dev/null | tail -1)
if ! curl -fs -o /dev/null --max-time 1 http://127.0.0.1:8002/status; then
    PATH="$PWD/.venv/bin:$PATH" setsid nohup valhalla_service valhalla/valhalla.json 2 >> /tmp/lane-nav-valhalla.log 2>&1 < /dev/null &
fi
if ! curl -fs -o /dev/null --max-time 1 http://127.0.0.1:8765/api/meta; then
    echo "starting the navigation server…"
    setsid nohup "$node" server/server.js >> /tmp/lane-nav.log 2>&1 < /dev/null &
    until curl -fs -o /dev/null --max-time 1 http://127.0.0.1:8765/api/meta; do sleep 0.3; done
fi
"$node" tools/fake_carplay_events.js "$log" --from "$from" --speedup "$speedup" &
stream=$!
trap 'kill $stream 2>/dev/null; curl -fs -X DELETE http://127.0.0.1:8765/api/route > /dev/null; echo; echo "replay stopped, route cleared"' EXIT
sleep 4 # the server's bridge reconnects every 3 s
if [ -n "$to" ]; then
    lon=${to%,*} lat=${to#*,}
    body=$(python3 -c 'import json,sys; print(json.dumps({"from": "car", "to": [float(sys.argv[1]), float(sys.argv[2])], "name": sys.argv[3] or None}))' "$lon" "$lat" "$name")
    echo "destination: $(curl -fs -X POST http://127.0.0.1:8765/api/route -H 'Content-Type: application/json' -d "$body" | python3 -c 'import json,sys; d=json.load(sys.stdin); print("waiting for the car to reach a road" if d.get("pending") else "route %.1f km via %s" % (d["length"] / 1000, d["router"]))')"
fi
echo "open http://127.0.0.1:8765/car (car app) or http://127.0.0.1:8765/ (desktop) — Ctrl-C to stop"
wait $stream
