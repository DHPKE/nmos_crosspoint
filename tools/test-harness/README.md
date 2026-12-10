# Test harness

Scripts used to verify NMOS Crosspoint against a **real** nmos-cpp registry and node. Background
and results: [docs/dev/session-notes.md](../../docs/dev/session-notes.md),
[findings-cards.md](../../docs/dev/findings-cards.md).

## Setup (Linux)
1. Build nmos-cpp (`nmos-cpp-registry`, `nmos-cpp-node`), see session notes. Start dbus + avahi.
2. Run the crosspoint with the integrated registry:
   `cd server && NMOS_REGISTRY_BINARY=/path/nmos-cpp-registry node ./dist/server.js`
3. Start a test node (22 senders / 22 receivers: RTP, IS-07 websocket, MXL):
   `nmos-cpp-node tools/test-harness/node.json` (fixed `seed_id`, registry on 127.0.0.1:8010)

## Scripts
| Script | What it checks |
|---|---|
| `node e2e.js` | route + IS-05 `/active` on the node, device route, preset save / recall / recall again, registry restart |
| `node chaos.js` | registry SIGKILL → supervisor restart + resync; with `NODE_BIN`, `NODE_JSON` also node loss / return |
| `node device-route.js [n]` | n whole-device routes + node health after each (F-01 regression test) |
| `python3 ws-direct.py [gap] [c|v|cv]` | IS-05 PATCHes straight to the node, without the crosspoint |
| `sh builder-stage.sh` | Dockerfile nmos-cpp builder stage in a clean Ubuntu rootfs (root, debootstrap) |

Environment: `XP_WS` (default `ws://127.0.0.1:80`), `NODE_API` (`http://127.0.0.1:9010`),
`REGISTRY` (`http://127.0.0.1:8010`).

## Gotchas
- Kill test nodes with `pkill -9 -x nmos-cpp-node`; a hung node keeps its port.
- After killing a node wait > 12 s (registry expiry) before starting it again with the same `seed_id`.
