# NMOS Crosspoint

This tool is intended as a simple Orchestration layer for NMOS and ST2110 based Media Networks. 

![preview.jpg](preview.jpg)

This tool is tested against a lot of devices and now stable and performant with more than 2000 Flows.

## Features

- List of all NMOS Devices and Flows in the Network
- Connecting Flows to Receivers (Crosspoint style)
- Integration for prorietary device overview and control
- Connection to Companion (Beta)
- Managing of all Multicast adresses (Beta)
- Reconnect on flow changes
- Presets (absolute / relative) with live tally, preview (diff), smart recall, import / export
- SKAARHOJ Raw Panel integration: use any SKAARHOJ panel as an XY router panel

## Planned features

- Virtual senders and receivers
- Network topology view
- Active, network aware routing (SDN Like)
- IS-07 ( Connecting WebSocket Data Streams is already working with easy-nmos-node )
- IS-08 ( Work in progress)

## TODO

- Documentation !

## Changes from Version 1.0

- Complete redesign of the server core for supporting more features
- Multithreaded Server
- Complete redesign of the UI. (Switched from Angular to Svelte due to performance)
- Added basics for implementation of device abstractions
- Lot of Bug fixing

## Dependencies

NMOS Crosspoint **includes an NMOS registry**: the Sony [nmos-cpp](https://github.com/sony/nmos-cpp) registry (IS-04 Registration + Query API, DNS-SD advertisement) is built into the Docker image and started, supervised and configured by NMOS Crosspoint itself. An existing registry in the network can be used instead (see *Integrated registry*).

## Configuration

You can simply rename the `server/config_example` folder to `server/config` please see the config files for possible Settings, documentation has to be done.

At startup on some installations there are some warnings about missing files, the System will create these files as soon as there is something to store.
As there is no `state` folder on some installations these fiels are not created. Just create a state folder and the subfolders named in the warnings and you are fine. You do not need to create the files.

There is a Bug with Authentification which does not allow unauthentificated access. Will be fixed soon, but for now you have to crete a password (SHA256 in the `users.json` file)

## Installation

The simplest way to get NMOS Crosspoint up and running is Docker Compose. First create the configuration:

```shell
cp -r server/config_example server/config
mkdir -p server/state
```

### Media network (macvlan, production)

`docker-compose.yml` gives NMOS Crosspoint its own IP address in the media network (macvlan). Change the parent interface, subnet and IP for your environment.

```shell
docker compose up -d
```

On the container IP (default `10.1.1.120`): UI on port 80, integrated registry on 8010 (Registration / Query API) and 8011 (Query websocket). Devices discover the registry via mDNS, or set `10.1.1.120:8010` as registry in the device.

### Quick start on one Linux host (host networking)

```shell
docker compose -f docker-compose.host.yml up -d
```

UI on `http://<host>`, registry on `http://<host>:8010`. Host networking only works properly on Linux; on Docker Desktop (macOS / Windows) mDNS does not reach the LAN, so set the registry address in the devices manually.

The first image build compiles nmos-cpp (pinned with the build arg `NMOS_CPP_REF`) and takes a while; later builds are cached.

## Integrated registry

The registry is a child process of NMOS Crosspoint. Everything is set on the **Settings** page and applied immediately (the registry restarts, the crosspoint reconnects):

| Setting | Default | |
|---|---|---|
| Run integrated registry | on | off: use static / mDNS discovered registries only (`NMOS_INTEGRATED_REGISTRY=false` also disables it) |
| Use only this registry | on | the crosspoint ignores all other registries, so the routing state has exactly one source |
| HTTP port | 8010 | Registration, Query, Admin, Settings and Logging API |
| Query websocket port | HTTP + 1 | |
| Bind address | all interfaces | |
| Advertised address | first interface | address used in DNS-SD and API hrefs |
| Advertise on addresses | all | interfaces the registry is announced on |
| DNS-SD domain / priority | `local` / 10 | priority 0-99 = production, 100+ = development |
| Label, registration expiry, paging limit, logging level | | |

- **Supervision**: the registry is health-checked every 5 s and restarted automatically (with back-off) when it exits or stops answering. It keeps a stable registry id across restarts. Its output is shown on the Settings page.
- **Discoverability watchdog**: NMOS Crosspoint checks over mDNS that the registry's `_nmos-register._tcp` advertisement is really visible on the network (shown on the Settings page). nmos-cpp advertises only once at startup, so if the mDNS responder was not ready or restarted, the registry is restarted to advertise again (at most once a minute, at most 3 times until it is seen again; then the Settings page says it is not discoverable). Off with `NMOS_DNSSD=false`. In the Docker image the entrypoint also waits until Avahi is fully started before NMOS Crosspoint starts the registry.
- **Direct connection**: the crosspoint connects to the integrated registry on its local address, never through DNS-SD discovery of itself.
- Settings are stored in `state/registry.json`; `settings.json` → `integratedRegistry` only provides first-run defaults.
- Without Docker, install nmos-cpp and set the path of `nmos-cpp-registry` on the Settings page (or `NMOS_REGISTRY_BINARY`). DNS-SD needs an mDNS responder (Avahi on Linux, Bonjour on macOS). If the binary is not found, NMOS Crosspoint falls back to the static and mDNS discovered registries.

## Routing reliability

- **Verified connections**: after every IS-05 PATCH the receiver's `/active` state is read back. A connection only reports *ok* when the receiver really switched; otherwise it is retried once and then reported as failed.
- **Every transport**: RTP uses the sender's SDP; websocket (IS-07), MQTT, MXL and other transports use the sender's active transport parameters, mapped to what the receiver accepts. Device routes pair flows by type *and* transport.
- **IS-05 v1.2, v1.1, v1.0**: the newest advertised version is used, older ones are fallbacks (version conflicts move on to the next). After a network failure only endpoints on other hosts / interfaces are tried, so a dead receiver costs one timeout, not three.
- **Registry resync**: after a reconnect (registry restart, network drop) the crosspoint compares the full state with what it had and removes devices that disappeared meanwhile. No ghost devices.
- **Dead connection detection**: registry websockets are pinged every 10 s; half-open connections are dropped and re-subscribed (1 s → 10 s back-off).
- Sender SDP / parameter fetches are retried once on network errors (devices are briefly busy e.g. while re-registering).
- **One connection per device at a time**: connections to the same device (IS-05 control host) run strictly one after another, different devices in parallel. This holds across salvos, presets, panels and concurrent operators. Interleaving several connections on one device hung the nmos-cpp example node in testing; serialized, 200 of 200 connections succeeded at about 12 ms each.
- **Fail fast**: once a receiver device's control endpoint does not answer during a salvo, its remaining connections in that salvo fail immediately ("device not responding") instead of each waiting for its own timeout.
- **No connection pile-up**: HTTP to devices uses no keep-alive and at most `maxConnectionsPerDevice` (4) sockets per device. With Node's default keep-alive, testing left 154 idle connections open to a single device until it stopped answering.

## Just run it !

If you have a NMOS Registry in the network (Easy-NMOS for example) you can just start this tool on any computer.
You will need an Installation of Node.js Version 20, change to the `server`folder and just run: `node ./dist/server.js`.

## Network

NMOS Crosspoint can find and use multiple Registries, over all attached networks. Usually I test in an environment with the following networks:
- OOB (Out of Band Management network)
- Amber (Main Media network)
- Blue (Backup Media network)

NMOS Crosspoint can be connected to even more networks and will try to reach devices over multiple interfaces if they provide multiple endpoints to the registry.
In theory, one should be able to get a complete failover. 

At this time, NMOS Crosspoint does not handle the multiple "Legs" (network interfaces) presented by NMOS in a inteligent way. So there is no mapping for subnets or any desicion which Legs can connect.
Leg 1 of a sender is always connected to Leg 1 of a receiver, the SDP Manifest files are not modified in any way. 
There are plans to see the whole network topology and handle lots of these things.

Unfortunately, some devices do not present their NMOS API on all interfaces. So for best compatibility, NMOS Crosspoint and the API should be present in all networks. If the NMOS Registry is configured manually in the devices, one can also use routing.

## Presets

Presets are stored on the server (`state/presets.json`) and shared by every operator.

- **Absolute** presets capture the source of *every* receiver (including disconnected ones). Recalling re-asserts the whole routing.
- **Relative** presets capture only the receivers that are currently *prepared* (staged, not taken). Recalling changes just those.
- Presets reference stable NMOS ids, not crosspoint numbers, so they survive renumbering. Anything that no longer exists is reported, never silently dropped.
- **Recall only switches what differs.** Receivers that already carry the stored source are not PATCHed again (no needless re-activation). *Force recall all* in the preview re-sends everything.
- **Preview** shows exactly what a recall would change: now -> after, and what can not be resolved.
- **Active tally**: a preset is marked *active* while the live routing matches it completely. The same tally lights the preset buttons on Raw Panels.
- **Update** stores the current routing into an existing preset, **Duplicate**, **Rename**, **Export / Import** (JSON, merge or replace).

## SKAARHOJ Raw Panel

Any panel that speaks the [SKAARHOJ Raw Panel](https://www.skaarhoj.com/raw-panel) protocol (ASCII V1) can be used as a Videohub style XY router panel: SKAARHOJ panels, Stream Deck / X-keys behind a SKAARHOJ Blue Pill, or the free Raw Panel emulator. Configure panels on the **Panels** page.

| Button | Function |
|---|---|
| Destination buttons | select the destination. Display: destination name and what is routed to it |
| Source buttons | *Direct*: route to the selected destination. *Take*: arm the source (blinks), press again or TAKE to commit. Green = currently routed to the selected destination (tally) |
| Page up / down | page through destinations / sources if there are more than buttons |
| Take / Clear | commit / drop an armed source (take mode) |
| Disconnect | disconnect the selected destination (armed in take mode) |
| Preset buttons | recall a preset; lit while the preset is active |

- **Connection**: *Connect to panel* (Raw Panel server mode, the default on Blue Pill and recommended on UniSketch, TCP 9923) or *Panel connects here* (UniSketch Raw Panel client mode; set a listen port, the panel is matched by IP).
- Blue Pill panels must have their Raw Panel protocol mode set to **ASCII** or **Auto**.
- **Level**: route whole devices (all flows, paired by type) or only video / audio / data.
- Source and destination banks are filled **automatically** with all visible devices (by crosspoint number), or with an explicit ordered list of devices.
- Find HWC numbers by pressing buttons on the connected panel and watching *Last trigger*. *Identify* blinks every mapped button.
- Feedback is diffed per button, only changed LEDs / displays are sent; the panel is repainted on reconnect and when it wakes from sleep. The link is supervised with `HeartBeatTimer` and `ping` / `ack`.
- Configuration is stored in `state/rawpanels.json`.

## Connection tuning

Optional values in `config/settings.json` under `nmos`:

| Key | Default | |
|---|---|---|
| `connectConcurrency` | 16 | max. parallel IS-05 PATCHes for one salvo / preset |
| `patchTimeout` | 10000 | ms per IS-05 PATCH (was a fixed 30 s) |
| `manifestTimeout` | 5000 | ms for fetching a sender's SDP / transport parameters |
| `verifyConnections` | true | read back the receiver's IS-05 `/active` after every PATCH |
| `maxConnectionsPerDevice` | 4 | max. HTTP sockets to one device (no keep-alive); connections are serialized per device regardless |

## How it works

```mermaid
flowchart TD
    server[NMOS Crosspoint\nServer] <-- WebSocket\nUpdates, Commands --> client[Web UI]
    node1["NMOS Node\n(Device)"]
    node2["NMOS Node\n(Device)"]

    registry[NMOS\nRegistry] -- WebSocket\nDevices, Sender, Receivers, Updates\nmultiple Connections --> server
    node1 -- Updates --> registry
    node2 -- Updates --> registry

    server -- "Rest\nGET SDP File\nConnect (PATCH, activate_immediate)" --> node1
    server -- "Rest\nGET SDP File\nConnect (PATCH, activate_immediate)" --> node2


```


## Development

```
docker-compose up nmos-crosspoint-dev
```
Will start one Docker Container with a live updating Node Server.
For both folders, `/ui` and `/server` you could also run `npm install` and `npm run dev` for a local development session. 

In development mode it is extremely usefull for debugging as you can nearly live modify patch commands and the interpretation of NMOS data. under `http://<ip:port>/debug` you can see the full live updating crosspoint and NMOS data. Under `http://<ip:port>/log` there is lots of usefull data while making connections.

## Developer docs

Start here when picking the project up: [docs/dev/session-notes.md](docs/dev/session-notes.md)
(architecture, settings, how to test, open items), [docs/dev/findings-cards.md](docs/dev/findings-cards.md)
(every problem found and fixed, with evidence), [docs/dev/performance-plan.md](docs/dev/performance-plan.md)
(roadmap to fast, snappy, reliable routing), [tools/test-harness](tools/test-harness) (real nmos-cpp tests).

## Tests

```shell
cd ./server
npm test     # compiles and runs the connection engine, preset and Raw Panel tests (incl. a simulated panel over TCP)
```

## Standalone

It is possible to run this tool without docker. Still there is need for a NMOS Registry, nmos-cpp can be built and operated without Docker.

```shell
# build the angular app
cd ./ui
npm install --force         # force is required for ace (json rendering, to be fixed or replaced)
npm run build                
cd ..

# build the server (typescript has to be globally available)

cd ./server
npm install
# optional:    npm install -g typescript@latest
tsc
node ./dist/server.js
```

Check the `Dockerfile.dev` for information on how to start live development servers.






