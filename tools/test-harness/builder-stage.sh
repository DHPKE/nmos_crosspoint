#!/bin/sh
# Replays the Dockerfile's nmos-cpp builder stage in a clean Ubuntu 24.04 rootfs (no Docker needed).
# Usage (root, Linux): sh builder-stage.sh [/tmp/buildfs]
# Behind a TLS-intercepting proxy set GIT_SSL_CAINFO to its CA file inside the rootfs.
set -e
ROOT=${1:-/tmp/buildfs}
REF=$(grep -m1 '^ARG NMOS_CPP_REF=' "$(dirname "$0")/../../Dockerfile" | cut -d= -f2)
debootstrap --variant=minbase noble "$ROOT" http://archive.ubuntu.com/ubuntu
cp /etc/resolv.conf "$ROOT/etc/resolv.conf"
cat > "$ROOT/etc/apt/sources.list" <<SRC
deb http://archive.ubuntu.com/ubuntu noble main restricted universe multiverse
deb http://archive.ubuntu.com/ubuntu noble-updates main restricted universe multiverse
deb http://security.ubuntu.com/ubuntu noble-security main restricted universe multiverse
SRC
mount -t proc proc "$ROOT/proc"
trap 'umount "$ROOT/proc" 2>/dev/null || true' EXIT
chroot "$ROOT" /bin/sh -c 'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates git cmake make g++ libcpprest-dev libboost-all-dev libavahi-compat-libdnssd-dev libssl-dev'
chroot "$ROOT" /bin/sh -c "git clone -q https://github.com/sony/nmos-cpp /src/nmos-cpp && git -C /src/nmos-cpp checkout -q $REF"
chroot "$ROOT" /bin/sh -c 'mkdir -p /src/nmos-cpp/Development/build && cd /src/nmos-cpp/Development/build && cmake .. -DCMAKE_BUILD_TYPE=Release -DNMOS_CPP_BUILD_TESTS=OFF -DNMOS_CPP_USE_SUPPLIED_JSON_SCHEMA_VALIDATOR=ON -DNMOS_CPP_USE_SUPPLIED_JWT_CPP=ON -DNMOS_CPP_USE_AVAHI=ON && make -j"$(nproc)" nmos-cpp-registry && strip nmos-cpp-registry'
echo "OK: $ROOT/src/nmos-cpp/Development/build/nmos-cpp-registry"
