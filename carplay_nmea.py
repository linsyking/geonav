#!/usr/bin/env python3
"""carplayd's location, as NMEA for geoclue.

geoclue reads NMEA from the socket its [network-nmea] nmea-socket names
(geoclue/90-carplay-nmea.conf): carplay-nmea.socket's, where systemd runs this
for each connection, with the connection as stdin and stdout. It reads
carplayd's events (TCP 127.0.0.1:5290, interface v1) and writes a GGA and an
RMC sentence for each location line, the pair geoclue makes one fix of. Any
application that asks geoclue for a location, such as Pure Maps or CoMaps,
then gets the car's.

carplayd runs only while the car is wanted: until it does, and after it
stops, this waits for it and writes nothing, while geoclue stays connected
and goes back to its other sources 30 seconds after the last fix. It ends when
geoclue hangs up, once no application wants a location.

  carplay_nmea.py [--events HOST:PORT]
"""
import argparse
import os
import select
import socket
import sys
import time

EVENTS = "127.0.0.1:5290"
RETRY_SECONDS = 2
# a fix older than this, such as the last one carplayd hands a new viewer
# after the car has gone, is not one to navigate by
STALE_SECONDS = 10
# geoclue makes a fix's accuracy from its HDOP, in steps of 1, 3, 50, 100 and
# 300 m (gclue-location.c, get_accuracy_from_hdop): for a fix this accurate,
# in metres, the HDOP of its step. one geoclue would prefer to Wi-Fi (under
# 20 m) stays a 3 m one rather than becoming a 50 m one
HDOP_FOR_ACCURACY = ((2, 2.0), (20, 5.0), (75, 10.0), (200, 20.0), (float("inf"), 99.0))
# what geoclue assumes of a fix that says nothing of its accuracy
UNKNOWN_ACCURACY = 5
METRES_PER_SECOND_IN_KNOTS = 0.514444


def log(*words):
    print("carplay_nmea:", *words, file=sys.stderr, flush=True)


def reading(token):
    """a value of behead's, or None for one the car left out (-)"""
    return None if token == "-" else float(token)


def sentence(body):
    checksum = 0
    for byte in body.encode():
        checksum ^= byte
    return f"${body}*{checksum:02X}\r\n"


def angle(degrees, width, positive, negative):
    """degrees as NMEA's dddmm.mmmmm, and the hemisphere"""
    whole, minutes = divmod(round(abs(degrees) * 60 * 100000), 60 * 100000)
    return f"{whole:0{width}d}{minutes / 100000:08.5f}", positive if degrees >= 0 else negative


def fix(wall, values, satellites):
    """the GGA and RMC sentences of a location line's values (latitude,
    longitude, accuracy, altitude, speed, bearing), or None for a line
    without a position"""
    latitude, longitude, accuracy, altitude, speed, bearing = map(reading, values[:6])
    if latitude is None or longitude is None:
        return None
    seconds, hundredths = divmod(round(wall * 100), 100)
    utc = time.gmtime(seconds)
    clock = f"{time.strftime('%H%M%S', utc)}.{hundredths:02d}"
    position = ",".join(angle(latitude, 2, "N", "S") + angle(longitude, 3, "E", "W"))
    metres = UNKNOWN_ACCURACY if accuracy is None else accuracy
    hdop = next(hdop for limit, hdop in HDOP_FOR_ACCURACY if metres < limit)
    used = "" if satellites is None else f"{satellites:02d}"
    height = "," if altitude is None else f"{altitude:.1f},M"
    knots = "" if speed is None else f"{speed / METRES_PER_SECOND_IN_KNOTS:.2f}"
    course = "" if bearing is None else f"{bearing:.1f}"
    gga = sentence(f"GPGGA,{clock},{position},1,{used},{hdop:.1f},{height},,M,,")
    rmc = sentence(f"GPRMC,{clock},A,{position},{knots},{course},{time.strftime('%d%m%y', utc)},,,A")
    return gga + rmc


class HungUp(Exception):
    """geoclue has closed its connection"""


def check_geoclue(timeout):
    """raises HungUp if geoclue hangs up within timeout seconds: it sends
    nothing, so a connection with something to read has ended"""
    readable, _, _ = select.select([0], [], [], timeout)
    if not readable:
        return
    try:
        if os.read(0, 4096):
            return
    except OSError:
        pass
    raise HungUp


def write(data):
    try:
        while data:
            data = data[os.write(1, data):]
    except OSError as error:
        raise HungUp from error


def follow(events, satellites):
    """passes events' location lines on until carplayd goes, and returns the
    satellites in use then, for the next connection"""
    buffer = b""
    while True:
        readable, _, _ = select.select([events, 0], [], [])
        if 0 in readable:
            check_geoclue(0)
        if events not in readable:
            continue
        try:
            data = events.recv(65536)
        except OSError:
            data = b""
        if not data:
            return satellites
        *lines, buffer = (buffer + data).split(b"\n")
        for line in lines:
            # <wall> <kind> <values>
            words = line.decode(errors="replace").split()
            if len(words) < 3:
                continue
            try:
                wall = float(words[0])
                if words[1] == "satellites":
                    satellites = None if words[2] == "-" else int(words[2])
                elif words[1] == "location" and len(words) >= 8 and time.time() - wall < STALE_SECONDS:
                    sentences = fix(wall, words[2:], satellites)
                    if sentences:
                        write(sentences.encode())
            except ValueError:
                continue


def main(args):
    host, _, port = args.events.rpartition(":")
    satellites, waiting = None, False
    while True:
        try:
            events = socket.create_connection((host, int(port)), timeout=RETRY_SECONDS)
        except OSError:
            if not waiting:
                log(f"waiting for carplayd on {args.events}")
                waiting = True
            check_geoclue(RETRY_SECONDS)
            continue
        log(f"reading carplayd's events on {args.events}")
        waiting = False
        with events:
            events.settimeout(None)
            satellites = follow(events, satellites)
        log("carplayd is gone")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--events", default=EVENTS, help="where carplayd serves its events (default %(default)s)")
    try:
        main(parser.parse_args())
    except (HungUp, KeyboardInterrupt):
        pass
