#!/bin/sh
# Starts the DNS-SD daemon the integrated registry uses for advertisement, then NMOS Crosspoint.
# nmos-cpp talks to Avahi through its Bonjour compatibility API, which needs dbus.
set -e

if [ "${NMOS_INTEGRATED_REGISTRY:-true}" != "false" ] && [ "${NMOS_DNSSD:-true}" != "false" ]; then
    mkdir -p /run/dbus /run/avahi-daemon
    rm -f /run/dbus/pid /run/avahi-daemon/pid
    /usr/bin/dbus-daemon --system --fork || echo "entrypoint: dbus-daemon failed, DNS-SD advertisement disabled"
    # The registry registers its DNS-SD advertisement once at startup; a registration made
    # before avahi has claimed its host name (about 1 s after start) is silently lost. So run
    # avahi in the background and wait for its own "Server startup complete" message.
    /usr/sbin/avahi-daemon --no-chroot --no-drop-root > /run/avahi-daemon.log 2>&1 &
    i=0
    until grep -q "Server startup complete" /run/avahi-daemon.log 2>/dev/null; do
        i=$((i + 1))
        if [ "$i" -ge 100 ] || ! kill -0 $! 2>/dev/null; then
            echo "entrypoint: avahi-daemon not ready (see /run/avahi-daemon.log), continuing without guaranteed DNS-SD"
            break
        fi
        sleep 0.1
    done
fi

exec "$@"
