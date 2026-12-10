# Changelog


### Version 2.1.0 ( no release yet )
- Bundled NMOS registry (nmos-cpp, `rhastie/nmos-cpp` like Easy-NMOS) in `docker-compose.yml` (macvlan) and new `docker-compose.host.yml` (host networking quick start), with embedded MQTT broker
- `NMOS_STATIC_REGISTRIES` environment variable overrides `staticNmosRegistries`
- SKAARHOJ Raw Panel integration (ASCII V1, server and client mode): XY routing with paging, direct / take mode, routing level, preset buttons with tally, display labels, Panels configuration page
- Presets: recall only switches receivers that differ (force option), preview (diff), active preset tally, update, duplicate, rename, import / export, atomic save, readable source labels
- Connection engine: devices indexed once per request, SDP fetched once per sender per salvo, bounded parallel PATCHes, configurable timeouts (`nmos.connectConcurrency`, `nmos.patchTimeout`, `nmos.manifestTimeout`)
- Fix: audiochannel / websocket / mqtt flows could not be addressed (type characters c / w / m were unknown)
- Fix: device to device routing disconnected receivers that had no matching source flow, they are now left untouched
- Fix: lowest-number source matching bug in device routing
- Fix: a connect to a non NMOS destination never answered; a failed sender lookup still tried to PATCH
- Fix: closed websocket clients stayed subscribed forever (memory leak, wasted CPU); sync messages are serialized once per broadcast instead of once per client; `ws.OPEN` misuse
- Fix: `disabledModules.core` in settings was never applied
- Fix: each registry query href was requested twice
- adding multicast management
- fixing problem without auth (needs manual fix in config/users.json)
- reconnect when flow settings changes (all changes in SDP file)
- update logic for crosspoint numbers
- ui for updateing crosspoint numbers
- ui for multicast addresses

## Version 2.0.0
- Complete redesign of the server core for supporting more features
- Multithreaded Server
- Complete redesign of the UI. (Switched from Angular to Svelte due to performance)
- Added basics for implementation of device abstractions
- bug fixing