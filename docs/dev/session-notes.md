# Session notes: start here

Context for continuing NMOS Crosspoint work from any machine (state: 11 Dec 2026).

- **Repo**: `DHPKE/nmos_crosspoint`, branch `master` (= all work below, plus upstream
  3dmedium/nmos_crosspoint merged: 0 commits behind upstream). Old branches
  `feature/raw-panel-presets-optimizations`, `dhpke/add-preset-functionality` are superseded.
- **Stack**: Node 24, TypeScript 6 (`strict: false`), Express 5, Svelte 5 (legacy syntax), Vite 8.
- **Related docs**: [findings-cards.md](findings-cards.md) (what was found and fixed),
  [performance-plan.md](performance-plan.md) (next steps), README sections *Integrated registry*,
  *Routing reliability*, *Presets*, *SKAARHOJ Raw Panel*.
- **Larger goal** (AVA-NMOS): unified NMOS platform (ESP32, Raspberry Pi, PC, Node-RED, Q-SYS),
  IS-12 control, Bitfocus Companion → IS-12 gateway. NMOS Crosspoint is the routing app in it.

## What master contains (commit by commit)

| Commit | Content |
|---|---|
| `8b7dda7` | SKAARHOJ Raw Panel control, preset extensions, connection engine optimizations, many bug fixes |
| `86c67a7` | Separate nmos-cpp registry container in docker-compose (superseded by `a87e975`) |
| `a87e975` | Registry integrated into the app (supervised child process, Settings page), routing hardening (IS-05 verify, websocket/MQTT/MXL, v1.2, resync, ping) |
| `c692362` | Connections serialized per device, fail fast on dead devices |
| `0e287b3` | Docker image verified stage by stage, cold-start DNS-SD fix, discoverability watchdog, .dockerignore |
| `3ebe1fa` | Watchdog restart cap, fallback without registry binary, precise fail-fast |
| `892ed49` | Dev docs (cards, notes, plan), test harness, instant resubscribe after registry restart, precise "missing node/device" errors, status counts reset |
| `4e0bfe8` | Session notes corrections; branch fast-forwarded into `master` |
| `cd98c8f` | Merge upstream 3dmedium/master (8 commits): Node 24, Express 5, Svelte 5, TS 6, per-leg IS-05 params, enable/disable senders + receivers; request-storm fix #16 (F-24, F-25) |
| `3db2819` | Menu navigation + blocked TAKE button fixed (F-26), notes |

## Architecture in one screen

```
 Browser UI (Svelte) ──websocket──┐
 SKAARHOJ Raw Panels ──TCP 9923───┤
                                  ▼
                     NMOS Crosspoint server (Node/TS)
                     ├─ CrosspointAbstraction  routing engine, presets resolve to it
                     │    └─ KeyedSerialQueue  one connection at a time per device
                     ├─ NmosRegistryConnector  IS-04 Query subscriptions + IS-05 control
                     ├─ PresetManager          state/presets.json, tally
                     ├─ RawPanelManager        state/rawpanels.json
                     └─ IntegratedRegistry     supervises nmos-cpp-registry (child process)
                           ├─ config from state/registry.json (Settings page)
                           ├─ health check 5 s, restart with back-off
                           └─ mDNS watchdog (advertisement visible?)
                                  │ 127.0.0.1:8010 (Query API / ws 8011)
                     nmos-cpp-registry ── DNS-SD via Avahi (dbus) ──► devices register
```

Key files: `server/src/lib/crosspointAbstraction.ts`, `nmosConnector.ts`, `presets.ts`,
`registry/integratedRegistry.ts`, `rawPanel/*`, `server.ts`; UI `ui/src/routes/setup.svelte`
(Settings), `crosspoint.svelte`, `panels.svelte`; Docker `Dockerfile`, `docker/entrypoint.sh`,
`docker/avahi-daemon.conf`.

## Settings that matter

| Where | Key | Default |
|---|---|---|
| Settings page / `state/registry.json` | ports, bind / advertised address, DNS-SD domain + priority, label, expiry, exclusive | 8010 / 8011, `local`, pri 10, exclusive on |
| `settings.json` → `nmos` | `connectConcurrency` (devices in parallel), `maxConnectionsPerDevice` (sockets), `patchTimeout`, `manifestTimeout`, `verifyConnections` | 16, 4, 10000, 5000, true |
| env | `NMOS_INTEGRATED_REGISTRY=false`, `NMOS_REGISTRY_BINARY`, `NMOS_DNSSD=false`, `NMOS_STATIC_REGISTRIES=host:port[:pri],...` | |

## How to test (reproducible anywhere with Linux)

1. **Unit tests**: `cd server && npm test` (29 tests, incl. a simulated Raw Panel over TCP and a
   fake registry binary for the supervisor).
2. **Real nmos-cpp** (Ubuntu 24.04; ~25 min compile on 2 cores):
   ```sh
   apt-get install -y cmake g++ make libcpprest-dev libboost-all-dev \
       libavahi-compat-libdnssd-dev avahi-daemon libssl-dev
   git clone https://github.com/sony/nmos-cpp && cd nmos-cpp && git checkout 4943ba4a
   cd Development && mkdir build && cd build
   cmake .. -DCMAKE_BUILD_TYPE=Release -DNMOS_CPP_BUILD_TESTS=OFF \
       -DNMOS_CPP_USE_SUPPLIED_JSON_SCHEMA_VALIDATOR=ON -DNMOS_CPP_USE_SUPPLIED_JWT_CPP=ON \
       -DNMOS_CPP_USE_AVAHI=ON
   make -j"$(nproc)" nmos-cpp-registry nmos-cpp-node
   ```
   Start dbus + avahi (`dbus-daemon --system --fork; avahi-daemon -D --no-chroot`), run the
   crosspoint with `NMOS_REGISTRY_BINARY=<build>/nmos-cpp-registry`, start a test node with
   `tools/test-harness/node.json` (fixed `seed_id`!).
3. **Harness** (`tools/test-harness/`, see its README): `e2e.js` (route, verify on the node,
   presets, registry restart), `chaos.js` (registry SIGKILL, node loss / return),
   `device-route.js` (repeated whole-device routes + node health),
   `ws-direct.py` (IS-05 straight to the node, without the crosspoint).
   UI: headless Chromium via Playwright (`/opt/pw-browsers` in the sandbox) for click-through.
4. **Docker without Docker** (sandbox has no Docker Hub): debootstrap noble, install the
   Dockerfile's runtime packages, copy node + registry + app, run
   `tini -- entrypoint.sh node ./dist/server.js` in a chroot. Builder stage: `builder-stage.sh`.

## Measured baseline (current branch, example node, 2-core VM)

| Case | Result |
|---|---|
| Single route RTP / websocket / MXL | ~10–25 ms incl. verify |
| Whole-device route, 20 receivers on one device | ~250 ms (serialized), 200/200 ok |
| Registry SIGKILL → running again | 1.8 s; node re-registered + resynced < 5 s |
| Registry restart → all node resources back in registry | ~5.4 s (node heartbeat / re-registration); crosspoint model follows within ~1 s |
| Node gone → removed from crosspoint | ~11–12 s (registry expiry 12 s) |
| Avahi restart → advertisement back | ~50 s (watchdog) |

## Open items
- [ ] Real `docker build` on a machine with Docker (stages verified separately only)
- [ ] Report the example-node deadlocks to sony/nmos-cpp (F-01 concurrent activations, F-21 activation during re-registration)
- [x] Merged into `master`; upstream 3dmedium fixes merged (branch `dhpke/add-preset-functionality` superseded: its own preset commit is not used)
- [ ] Upstream issue #16 branch: compare with our F-25 fix once they merge it
- [ ] Existing installs: devices pointed at the old registry 10.1.1.201 must use the crosspoint IP:8010 (or mDNS)
- [ ] Performance plan, see [performance-plan.md](performance-plan.md)

## Working agreements learned
- Prove fixes against real nmos-cpp (registry + node), not only mocks.
- Assert every scripted code edit (one silent no-op slipped through once, F-16).
- Kill hung test nodes with `-9`, use fixed `seed_id`, wait > expiry before re-registering.
- Commit + push after each verified step. On the Mac, `git pull` on `master` (checked out
  there; it is a plain fast-forward). Leftovers from remote sessions: `_to_delete/` and
  `.git/stale-maintenance-lock*` can be deleted.
