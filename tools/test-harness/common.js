// Shared helpers: talk to NMOS Crosspoint over its websocket API (same as the UI).
// Env: XP_WS (default ws://127.0.0.1:80)
const path = require("path");
const WebSocket = require(path.join(__dirname, "../../server/node_modules/ws"));
const jsonpatch = require(path.join(__dirname, "../../server/node_modules/fast-json-patch"));

function connect(channels = []) {
    const ws = new WebSocket(process.env.XP_WS || "ws://127.0.0.1:80");
    const state = {};
    const pending = {};
    let id = 1;
    ws.on("message", (m) => {
        const msg = JSON.parse(m.toString());
        if (msg.type === "sync") {
            if (msg.action === "patch") {
                try { state[msg.channel] = jsonpatch.applyPatch(state[msg.channel], msg.data).newDocument; } catch (e) {}
            } else {
                state[msg.channel] = msg.data;
            }
        } else if (msg.type === "response" && pending[msg.id]) {
            pending[msg.id](msg);
            delete pending[msg.id];
        }
    });
    const ready = new Promise((r) => ws.on("open", () => {
        for (const ch of channels) ws.send(JSON.stringify({ type: "sync", channel: ch, objectId: 0 }));
        r();
    }));
    const req = (route, data, method = "POST") => new Promise((r) => {
        const i = id++;
        pending[i] = r;
        ws.send(JSON.stringify({ type: "request", method, id: i, route, data }));
    });
    return { ws, state, ready, req };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, ms, label) {
    const t = Date.now();
    while (Date.now() - t < ms) {
        if (fn()) return Date.now() - t;
        await sleep(200);
    }
    throw new Error("timeout: " + label);
}

/** First available device that has video senders and receivers (the nmos-cpp example node). */
function testDevice(state) {
    const xp = state.crosspoint;
    if (!xp || !xp.devices) return null;
    return xp.devices.find((d) => d.available && (d.senders.video || []).length && (d.receivers.video || []).length);
}

module.exports = { connect, sleep, until, testDevice };
