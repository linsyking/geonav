# geonav

The car's GPS for navigation on the laptop that the carplay project turns into an
Android Auto phone. carplayd streams the car's location as events on TCP 127.0.0.1:5290
(interface v1). This repository holds two consumers of that stream:

- **[`map/`](map/README.md): lane-level navigation for Austin.** A Google-Maps/Gaode-style web app
  with a recommended lane on every road. It runs on Valhalla routing, OpenStreetMap lanes, the City
  of Austin's lane-use arrows and its signal and sign inventories. It has an in-car view for the
  head unit (wide lanes, guide carpet, lane-level zoom at turns), offline place search, and live
  guidance from the car's 1 Hz GPS.
- **`carplay_nmea.py`: the car's location for geoclue.** It converts carplayd's location events
  into NMEA on a systemd socket that geoclue reads, so any geoclue application (Pure Maps, CoMaps)
  gets the car's position. Install with `sudo ./install.sh`; remove with `sudo ./install.sh --uninstall`.
  The files it installs are in `systemd/`, `geoclue/` and `selinux/`.

Map data, Valhalla tiles and the search index are not in the repository. `map/README.md`
describes how to download and build them.
