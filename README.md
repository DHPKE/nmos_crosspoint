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

This tool needs a working NMOS Registry running in the network. We test against [nmos-cpp](https://github.com/sony/nmos-cpp) in a docker container.

To get one up and running, you can use the one provided by rhastie: [https://github.com/rhastie/build-nmos-cpp](https://github.com/rhastie/build-nmos-cpp)

## Configuration

You can simply rename the `server/config_example` folder to `server/config` please see the config files for possible Settings, documentation has to be done.

At startup on some installations there are some warnings about missing files, the System will create these files as soon as there is something to store.
As there is no `state` folder on some installations these fiels are not created. Just create a state folder and the subfolders named in the warnings and you are fine. You do not need to create the files.

There is a Bug with Authentification which does not allow unauthentificated access. Will be fixed soon, but for now you have to crete a password (SHA256 in the `users.json` file)

## Installation

The simplest way to get NMOS Crosspoint up and running is to use Docker Compose.

Make sure to change `docker-compose.yml` for your environment.
```shell
docker-compose up
```
This will create and start one Docker Container with a node express server.
Just point your Browser to the IP of the created Docker Container at port 80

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
| `manifestTimeout` | 5000 | ms for fetching a sender's SDP |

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






