# Changelog


### Version 2.1.0 ( no release yet )
- Merged upstream 3dmedium/nmos_crosspoint (Node 24, Express 5, Svelte 5, TypeScript 6, explicit IS-05 transport params per leg from the SDP, enable / disable of senders and receivers, log fixes, router-free navigation)
- Fix: SDP / active request storm (upstream issue #16): only changed resources are fetched, debounced, with timeouts
- Fix: enabling / disabling a ST 2022-7 sender only switched the first leg
- Fix: menu links, browser back / forward; Save / Recall Preset bar blocked the TAKE button
- Integrated NMOS registry: nmos-cpp built into the Docker image, started / health-checked / restarted by NMOS Crosspoint, configured on the Settings page (ports, bind and advertised addresses, DNS-SD domain and priority, label, expiry, logging), crosspoint connected directly and exclusively by default
- Settings page rewritten: integrated registry configuration and status, registry connection overview
- Routing: IS-05 `/active` read-back verification with one retry, websocket / MQTT / MXL transports (sender transport params mapped via receiver constraints), IS-05 v1.2 support with version fallback, transport aware device routing, disconnect of non-RTP receivers fixed
- Registry client: resync removes stale resources after reconnects, websocket ping / pong, retry back-off, registries can be removed at runtime
- Fix: every websocket event started another endless 2 s connection-state loop
- Fix: server crashed on registry data when the topology module was disabled; uncaught errors are logged instead of killing the server (and the registry)
- Device HTTP: no keep-alive (connections piled up per device), max. 4 sockets per device (`nmos.maxConnectionsPerDevice`), one retry for SDP / parameter fetches
- Integrated registry DNS-SD: entrypoint waits for Avahi "Server startup complete" (a registration before that was silently lost, so devices could not discover the registry after a cold start), mDNS discoverability watchdog re-advertises when the advertisement is missing or failed, shown on the Settings page
- Docker: `.dockerignore` excludes host `node_modules` / build output (macOS binaries broke the Linux image build), entrypoint uses absolute daemon paths
- Watchdog re-advertises at most 3 times until the advertisement is seen again (no endless restarts without an mDNS responder), off with `NMOS_DNSSD=false`
- Without the nmos-cpp binary the crosspoint falls back to static / mDNS registries
- Fail-fast per salvo only for an unreachable receiver control (a slow sender device no longer fails the receiver device)
- After a registry restart all subscriptions to the integrated registry reconnect immediately (500 ms retry instead of 1 → 10 s back-off); errors say whether a sender, its device or its node is missing; status counts reset on restart
- Developer docs (`docs/dev`: findings cards, session notes, performance plan) and test harness (`tools/test-harness`)
- Fix: `mdns.listen` setting was never applied
- Connections are serialized per device (interleaved connections hung devices), different devices still in parallel; a device that stops answering fails the rest of its salvo immediately
- Presets skip offline sources / destinations with a warning; absolute presets store online receivers only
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