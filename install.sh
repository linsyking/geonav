#!/bin/sh
# carplay_nmea.py for geoclue: the script, carplay-nmea.socket and its
# service, geoclue's drop-in naming the socket, and the SELinux rule that lets
# geoclue connect to it. --uninstall removes them all again. Needs root.
#
#   sudo ./install.sh [--uninstall]
set -eu
here=$(cd "$(dirname "$0")" && pwd)
SCRIPT=/usr/local/libexec/carplay-nmea
UNITS=/etc/systemd/system
DROP_IN=/etc/geoclue/conf.d/90-carplay-nmea.conf

if [ "${1:-}" = --uninstall ]; then
    systemctl disable --now carplay-nmea.socket 2> /dev/null || true
    rm -f "$SCRIPT" "$UNITS/carplay-nmea.socket" "$UNITS/carplay-nmea@.service" "$DROP_IN"
    semodule -l | grep -qx carplay_nmea && semodule -r carplay_nmea
    systemctl daemon-reload
    systemctl try-restart geoclue.service
    echo "carplay-nmea removed"
    exit 0
fi

install -D -m 0755 "$here/carplay_nmea.py" "$SCRIPT"
install -m 0644 "$here/systemd/carplay-nmea.socket" "$here/systemd/carplay-nmea@.service" "$UNITS/"
install -D -m 0644 "$here/geoclue/90-carplay-nmea.conf" "$DROP_IN"
# each copy the SELinux label its path calls for, not one from where it came
restorecon "$SCRIPT" "$UNITS/carplay-nmea.socket" "$UNITS/carplay-nmea@.service" "$DROP_IN"
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
checkmodule -M -m -o "$build/carplay_nmea.mod" "$here/selinux/carplay_nmea.te"
semodule_package -o "$build/carplay_nmea.pp" -m "$build/carplay_nmea.mod"
semodule -i "$build/carplay_nmea.pp"
systemctl daemon-reload
systemctl enable --now carplay-nmea.socket
# geoclue reads its configuration as it starts
systemctl try-restart geoclue.service
echo "carplay-nmea installed: geoclue reads carplayd's location from $(systemctl show -P Listen carplay-nmea.socket)"
