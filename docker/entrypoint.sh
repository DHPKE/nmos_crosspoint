#!/bin/sh
# Starts the DNS-SD daemon the integrated registry uses for advertisement, then NMOS Crosspoint.
# nmos-cpp talks to Avahi through its Bonjour compatibility API, which needs dbus.
set -e

if [ "${NMOS_INTEGRATED_REGISTRY:-true}" != "false" ] && [ "${NMOS_DNSSD:-true}" != "false" ]; then
    mkdir -p /run/dbus /run/avahi-daemon
    rm -f /run/dbus/pid /run/avahi-daemon/pid
    dbus-daemon --system --fork || echo "entrypoint: dbus-daemon failed, DNS-SD advertisement disabled"
    avahi-daemon --daemonize --no-chroot --no-drop-root \
        || echo "entrypoint: avahi-daemon failed, DNS-SD advertisement disabled (devices need the registry address configured)"
fi

exec "$@"
