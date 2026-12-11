# Findings cards

One card per problem found while hardening NMOS Crosspoint (Dec 2026, branch
`feature/raw-panel-presets-optimizations`). Every card says what was seen, why it happened, what
was changed and how it was proven, so the knowledge survives without the chat history.

Status: **fixed** (in the branch, tested) · **open** (known, not fixed) · **upstream** (bug outside this repo)

Test environment for all "verified" lines: integrated nmos-cpp registry + nmos-cpp example node
(22 senders / 22 receivers: RTP, IS-07 websocket, MXL), see [session-notes.md](session-notes.md).

---

## Routing / IS-05

### F-01 · Interleaved connections hang a device · fixed (+ upstream)
- **Symptom**: a whole-device route (20 receivers) hung the nmos-cpp example node for good: every
  later request timed out, the node stopped heartbeating and dropped out of the registry. A hung
  node even ignored SIGTERM (needs `kill -9`).
- **Not the cause** (each disproved by experiment): HTTP keep-alive, number of parallel sockets
  (1 socket per device still hung), background GET load (1348 parallel GETs fine), the request
  sequence itself (direct replay of constraints → PATCH → verify fine).
- **Root cause**: several *connections* to the same device interleaved (sender lookup,
  constraints, PATCH, verify of different receivers mixed). Run one after another: always fine.
  IS-05 says a device SHOULD block a PATCH during an activation; the example node deadlocks instead.
- **Fix**: `KeyedSerialQueue` in `crosspointAbstraction.ts`: connections to one device (IS-05
  control host) run strictly one after another, different devices in parallel. Shared by UI,
  presets, panels and concurrent operators.
- **Verified**: 10 whole-device routes with default settings, 200/200 ok, ~250 ms per route,
  node healthy. Unit test: no overlap per key, other keys parallel.
- **Cost**: many receivers on ONE device are now sequential → solved properly by IS-05 bulk, see
  [performance-plan.md](performance-plan.md) P1.
- **Upstream**: report the deadlock to sony/nmos-cpp (example node, concurrent activations incl.
  IS-07 websocket receivers).

### F-02 · Connection pile-up (154 idle sockets to one device) · fixed
- **Symptom**: after a while every request to one device timed out although `curl` got instant
  answers.
- **Root cause**: Node ≥ 19 keeps HTTP connections alive by default; bursts of parallel requests
  left 154 ESTABLISHED idle sockets to the node until its web server stopped serving them.
- **Fix**: `server.ts` sets axios agents `keepAlive: false`, `maxSockets` per host
  (`nmos.maxConnectionsPerDevice`, default 4).
- **Verified**: socket count to the device stays 0 between salvos (`/proc/<pid>/net/tcp`).

### F-03 · Fail fast on a dead device · fixed
- **Symptom**: a stuck device made a salvo take 30–40 s: every queued connection waited its own
  10 s timeout, and the fallback tried v1.2, v1.1, v1.0 on the same host (3 × timeout).
- **Fix**: per salvo, a receiver device whose control is unreachable fails its remaining
  connections immediately; after a network error only *other hosts* are tried, version fallback
  only on HTTP 409.
- **Pitfall found in review**: first version also matched "timeout" from a *sender* lookup and
  failed the healthy receiver device. Now only `Receiver Control unreachable` marks a device dead.
  Unit tests for both.

### F-04 · Connections reported "ok" without checking · fixed
- **Fix**: after every PATCH the receiver's IS-05 `/active` is read back (sender_id,
  master_enable), one retry, otherwise "did not activate". Devices without readable `/active`
  are accepted as "not verifiable". `nmos.verifyConnections` turns it off.
- **Note**: costs one extra request per receiver → plan P2 verifies from the PATCH response.

### F-05 · Websocket (IS-07), MQTT, MXL senders could not be routed · fixed
- **Root cause**: only RTP was handled (needs an SDP); other transports have no manifest.
- **Fix**: sender's IS-05 `/active` transport params, mapped to the keys in the receiver's
  `/constraints` (MQTT `destination_*` → `source_*`). Device routes pair by type AND transport.
  Disconnect sends `rtp_enabled:false` only to RTP receivers.
- **Verified**: rtp 60/60, websocket 20/20, mxl 60/60.

### F-06 · IS-05 v1.2 resources answered 409 · fixed
- MXL resources are v1.2-only; the crosspoint only knew v1.1 / v1.0 controls.
- **Fix**: prefer `sr-ctrl/v1.2`, fall back to v1.1 / v1.0; 409 "version conflict" moves on.

### F-07 · Type characters c / w / m unknown · fixed
- audiochannel / websocket / mqtt flows could not be addressed (`3.c2` parsed as unknown).
  Shared `FLOW_TYPE_TO_CHAR` map for server, UI and presets.

### F-08 · Device route disconnected receivers without a matching source · fixed
- Routing camera → monitor used to cut the monitor's data receiver. Unmatched receivers are now
  left alone (`skipped` in the result). Also fixed the "lowest number source" matching bug.

### F-09 · Sender lookups without timeout / retry · fixed
- SDP download had no timeout; devices are briefly busy (e.g. while re-registering).
  One retry on network errors, `nmos.manifestTimeout`, per-salvo SDP cache.

### F-21 · Example node hangs when switched while it re-registers · open (upstream)
- **Symptom**: right after a registry restart (node re-registering all resources), a whole-device
  route hangs the nmos-cpp example node in ~1 of 3 runs, although connections are serialized per
  device (F-01). The node's log stops in the middle of "Requesting registration update for
  receiver …" (each activation makes it update its receiver in the registry).
- **Reproduce**: `tools/test-harness/e2e.js` 3× in a row (it restarts the registry and routes
  right after all resources are back).
- **Assessment**: deadlock inside the example node between its registration thread and activations
  (same class as F-01). The crosspoint behaves correctly: the hung receiver is reported as
  "Receiver Control unreachable", the rest of the salvo fails fast.
- **Also seen** after the upstream merge (11 Dec): a node freshly (re)started by `chaos.js`
  hung when routed ~3 s after it registered. Routes to a node that had settled for 20+ s were
  20/20 in every run, so the merge did not make it worse; the trigger is "routing while the node
  is (re-)registering", not a registry restart as such.
- **Next**: report upstream together with F-01; test against real devices; consider a short
  "settling" delay per device while its resources are still being re-registered (plan P6).

### F-24 · Upstream merge: explicit transport params per leg · ported, fixed on the way
- Upstream (3dmedium, 8 commits, Dec 2026) sends `multicast_ip`, `destination_port`,
  `source_ip` per leg from the sender SDP (strict receivers such as Merging Anubis) and disables
  receiver legs the SDP has no media for. Kept, with fixes: unicast destinations are not sent as
  `multicast_ip`; if the SDP can not be parsed the old `interface_ip: "auto"` is used instead of
  disabling every leg; `requested_time: null` dropped for immediate activations.
- `enableFlow` upstream always used 1 leg (`legCount` never assigned) -> 2nd leg of ST 2022-7
  senders never switched; `rtp_enabled` only sent to RTP senders.
- Verified from the UI: crosspoint cell + TAKE -> node `/active` has both legs with group and
  source from the SDP.

### F-25 · SDP / active request storm (upstream issue #16) · fixed
- Every registry grain re-fetched SDP (twice) and `/active` for every sender in it, even when
  nothing changed (resync after reconnect, re-sends). With many senders this pegs the CPU and
  makes the HTTP server unreachable (upstream issue #16, their fix not merged there yet).
- **Fix**: fetches only for resources that are new, changed (any diff incl. version: a new SDP
  bumps the sender version) or removed; one debounced fetch per resource and kind; timeouts on
  SDP, `/active` and channel-mapping requests. Upstream's first-SDP crash
  (`_RAWSDP` of undefined) fixed too.
- **Test**: unit test "identical registry grains do not refetch".

### F-26 · Menu links navigated while drawing; preset bar blocked TAKE · fixed
- Upstream's router-free menu had `on:click={set_url(link)}` (called during render, not on
  click); now a real link with pushState, browser back / forward work, open in new tab works.
- The Save / Recall Preset bar (commit `fc7880a`, already on master) spans the full width over
  the menu column and swallowed clicks on TAKE. The bar now only catches clicks on its buttons.
- **Test**: headless Chromium click-through (navigation, back, cell select, TAKE -> node).

---

## Registry client (IS-04)

### F-10 · Ghost devices after a registry restart · fixed
- The first message of a (re)connected Query API subscription is the full set; removals while
  disconnected were never applied. **Fix**: resources are tagged with `_sourceRegistry`; on resync
  everything this subscription delivered before but not now is removed.
- **Verified**: registry SIGKILL → node back and crosspoint resynced, no stale devices.

### F-11 · Half-open websockets never noticed · fixed
- ws ping every 10 s, terminate without pong, re-subscribe with 1 s → 10 s back-off
  (was: fixed 20 s, and `ws.error` instead of an error handler).

### F-22 · Model lagged several seconds after a registry restart · fixed
- **Symptom**: routes right after a registry restart failed with "Sender not available" although
  the registry already had all senders. The precise error (now reported) was "Node of sender not
  (yet) in NMOS": each of the 12 subscriptions retried on its own 1 → 2 → 4 s back-off, the
  `nodes` one came back seconds later than the others.
- **Fix**: when the integrated registry is running again the supervisor triggers
  `reconnectNow()` for all its subscriptions; retry back-off for the (local) integrated registry is
  500 ms; error messages say whether the sender, its device or its node is missing.
- **Verified**: crosspoint model consistent ~1.6 s after the registry restart; node
  re-registration itself takes ~4–5 s (registry side, by design of the node's heartbeat).

### F-23 · Settings page showed stale resource counts after a restart · fixed
- The supervisor kept the previous process's counts until the first probe; a script waiting for
  "all resources back" passed instantly and routed into an empty registry. Counts reset on start.

### F-12 · Status loops multiplied · fixed
- `updateSyncConnectionState()` started another endless 2 s loop on every websocket open/close.
  Now coalesced into one timer.

### F-13 · Crash when the topology module is disabled · fixed (regression of an earlier fix)
- Fixing `disabledModules.core` made the example config really disable topology; the connector
  still called `Topology.instance` → crash on the first registry data. Guarded; uncaught errors are
  logged instead of killing server + registry.

---

## Integrated registry / Docker

### F-14 · Registry not discoverable after a cold start · fixed
- **Symptom** (found only in a clean Ubuntu rootfs replay of the image): devices could never
  discover the registry; after a manual registry restart they could.
- **Root cause**: nmos-cpp registers its DNS-SD advertisement once at startup. Avahi's socket
  exists after ~0.1 s, but it only accepts registrations after "Server startup complete"
  (~0.9 s). The registry started in between → registration silently lost.
- **Fix**: `docker/entrypoint.sh` waits for Avahi's "Server startup complete".
- **Verified**: cold start → advertised immediately, 0 restarts.

### F-15 · Advertisement lost when Avahi restarts · fixed
- **Fix**: mDNS watchdog in `IntegratedRegistry`: query `_nmos-register._tcp`; 2 misses (or a
  `DNSServiceRegister reported error` line) → restart the registry to advertise again; at most
  3 restarts until seen again, then "not discoverable" on the Settings page instead of restarting
  every minute. `NMOS_DNSSD=false` disables it.
- **Verified**: Avahi restarted → advertisement back after ~50 s.

### F-16 · No registry at all without the nmos-cpp binary · fixed
- Exclusive integrated registry + binary missing = nothing connected. Now falls back to static /
  mDNS registries. The first fix silently did not land (python replace without assert) — caught
  by running it for real against a separate registry. **Lesson**: assert every scripted edit.

### F-17 · Image build from a Mac checkout · fixed
- `.dockerignore` only excluded `.git`; local macOS `node_modules` (esbuild / rollup binaries)
  would be copied into the Linux build. Now excludes node_modules and build output.

### F-18 · Docker image verification without Docker · done
- Docker Hub is not reachable from the build sandbox. Verified instead: app stage in a clean
  checkout; runtime stage in a debootstrapped Ubuntu 24.04 with only the Dockerfile's packages
  (tini → entrypoint → node, UI 200, registry, DNS-SD, full e2e); builder stage (clone at
  `NMOS_CPP_REF`, cmake, make) in a second clean rootfs; the clean-built registry runs in the
  runtime rootfs. **Still to do**: one real `docker build` on a machine with Docker.

---

## Server / UI (earlier commits)

### F-19 · Websocket clients never unsubscribed · fixed
- Closed browser tabs stayed subscribed forever (leak); every broadcast was serialized once per
  client. Now unsubscribed on close, serialized once per broadcast, `readyState` instead of the
  constant `ws.OPEN`.

### F-20 · Presets touched offline devices · fixed
- Recall now skips offline sources / destinations with a warning; absolute presets store online
  receivers only; recall only switches receivers that differ (force option).

---

## Test environment gotchas (not product bugs, cost time)
- The build sandbox proxies HTTPS (`https_proxy`), plain HTTP is direct; git inside a chroot needs
  the proxy CA.
- nmos-cpp-node without `seed_id` gets new IDs on every start → new crosspoint device numbers.
- Restarting a node with the same `seed_id` within the 12 s expiry → "Registration out of sync"
  and long discovery back-off; wait for expiry or `kill -9` + 15 s.
- A hung example node keeps port 9010; the next instance logs "Address already in use" and
  requests reach the hung one. Always `pkill -9 -x nmos-cpp-node`.
- A shell loop waiting for `MAKE_OK` also matches `CMAKE_OK`. Anchor patterns.
