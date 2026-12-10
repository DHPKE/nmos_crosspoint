# NMOS Crosspoint with integrated NMOS registry (Sony nmos-cpp)
#
#   docker build -t nmos-crosspoint .
#
# The registry is started and supervised by NMOS Crosspoint itself; configure it on the
# Settings page. Build arg NMOS_CPP_REF pins the nmos-cpp version.

ARG NMOS_CPP_REF=4943ba4a34ef092007134773a0226afbc0efb873

# ------------------------------------------------------------ nmos-cpp registry
FROM ubuntu:24.04 AS nmos-cpp
ARG NMOS_CPP_REF
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        ca-certificates git cmake make g++ \
        libcpprest-dev libboost-all-dev libavahi-compat-libdnssd-dev libssl-dev \
    && rm -rf /var/lib/apt/lists/*
RUN git clone https://github.com/sony/nmos-cpp /src/nmos-cpp \
    && git -C /src/nmos-cpp checkout ${NMOS_CPP_REF}
WORKDIR /src/nmos-cpp/Development/build
RUN cmake .. -DCMAKE_BUILD_TYPE=Release -DNMOS_CPP_BUILD_TESTS=OFF \
        -DNMOS_CPP_USE_SUPPLIED_JSON_SCHEMA_VALIDATOR=ON -DNMOS_CPP_USE_SUPPLIED_JWT_CPP=ON \
        -DNMOS_CPP_USE_AVAHI=ON \
    && make -j"$(nproc)" nmos-cpp-registry \
    && strip nmos-cpp-registry

# ------------------------------------------------------------ NMOS Crosspoint (UI + server)
FROM node:24-bookworm AS app
COPY ./ui /nmos-crosspoint/ui
COPY ./server /nmos-crosspoint/server
WORKDIR /nmos-crosspoint/ui
RUN npm install && npm run build
WORKDIR /nmos-crosspoint/server
RUN npm install && npx tsc && npm prune --omit=dev

# ------------------------------------------------------------ runtime
FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        ca-certificates tini dbus avahi-daemon \
        libcpprest2.10 libboost-chrono1.83.0t64 libboost-thread1.83.0 libavahi-compat-libdnssd1 libssl3t64 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=node:24-bookworm-slim /usr/local/bin/node /usr/local/bin/node
COPY --from=nmos-cpp /src/nmos-cpp/Development/build/nmos-cpp-registry /usr/local/bin/nmos-cpp-registry
COPY --from=app /nmos-crosspoint /nmos-crosspoint
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY docker/avahi-daemon.conf /etc/avahi/avahi-daemon.conf
RUN chmod +x /usr/local/bin/entrypoint.sh

ENV NMOS_REGISTRY_BINARY=/usr/local/bin/nmos-cpp-registry
WORKDIR /nmos-crosspoint/server
# 80 = UI / websocket, 8010 / 8011 = integrated registry (defaults, configurable in the UI)
EXPOSE 80 8010 8011
ENTRYPOINT ["tini", "--", "/usr/local/bin/entrypoint.sh"]
CMD ["node", "./dist/server.js"]
