// Tests for the connection engine, presets and the SKAARHOJ Raw Panel integration.
// Run with: npm test   (compiles TypeScript first, then runs node --test)

const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { CrosspointAbstraction, mapLimit } = require("../dist/lib/crosspointAbstraction");
const { PresetManager } = require("../dist/lib/presets");
const { RawPanelController, buildHwcText, displayText } = require("../dist/lib/rawPanel/rawPanelController");
const { parseTrigger } = require("../dist/lib/rawPanel/rawPanelConnection");

// ---------------------------------------------------------------- fixtures

function flow(id, num, type, extra = {}) {
    return { id, num, type, name: id, alias: "", connectedFlow: "", available: true, ...extra };
}
function emptyGroups() {
    return { audio: [], audiochannel: [], video: [], data: [], websocket: [], mqtt: [], unknown: [] };
}
function device(id, num, name, senders = {}, receivers = {}) {
    return {
        id, num, name, alias: "", available: true, hidden: false,
        senders: { ...emptyGroups(), ...senders },
        receivers: { ...emptyGroups(), ...receivers },
    };
}
function makeState() {
    return {
        devices: [
            device("nmos_cam1", 1, "CAM 1", {
                video: [flow("nmos_cam1_v", 1, "video")],
                audio: [flow("nmos_cam1_a", 1, "audio")],
            }),
            device("nmos_cam2", 2, "CAM 2", {
                video: [flow("nmos_cam2_v", 1, "video")],
                audio: [flow("nmos_cam2_a", 1, "audio")],
            }),
            device("nmos_mon", 10, "MON Bühne", {}, {
                video: [flow("nmos_mon_v", 1, "video", { connectedFlow: "nmos_cam1_v" })],
                audio: [flow("nmos_mon_a", 1, "audio", { connectedFlow: "nmos_cam1_a" })],
                data: [flow("nmos_mon_d", 1, "data")],
            }),
        ],
    };
}
function engine(state) {
    let x = Object.create(CrosspointAbstraction.prototype);
    x.crosspointState = state;
    x.settings = {};
    return x;
}

// ---------------------------------------------------------------- connection engine

test("device to device routing pairs flows by type and leaves unmatched receivers alone", () => {
    let r = engine(makeState()).resolveConnections([{ source: "2", destination: "10" }]);
    let pairs = r.connections.map((c) => `${c.src.id}>${c.dst.id}`).sort();
    assert.deepEqual(pairs, ["nmos_cam2_a>nmos_mon_a", "nmos_cam2_v>nmos_mon_v"]);
    // data receiver has no data source: skipped, NOT disconnected
    assert.equal(r.skipped.length, 1);
    assert.equal(r.skipped[0].dst, "nmos_mon_d");
});

test("routing level filter restricts device routing to one type", () => {
    let r = engine(makeState()).resolveConnections([{ source: "2", destination: "10" }], ["video"]);
    assert.deepEqual(r.connections.map((c) => c.dst.id), ["nmos_mon_v"]);
});

test("flow addresses and disconnects resolve", () => {
    let e = engine(makeState());
    let r = e.resolveConnections([{ source: "2.v1", destination: "10.v1" }]);
    assert.equal(r.connections.length, 1);
    assert.equal(r.connections[0].src.id, "nmos_cam2_v");
    let d = e.resolveConnections([{ source: "__disconnect", destination: "10" }]);
    assert.equal(d.connections.length, 3);
    assert.ok(d.connections.every((c) => c.src === null));
});

test("all flow type characters are understood (c, w, m)", () => {
    assert.equal(CrosspointAbstraction.parseAddress("3.c2").type, "audiochannel");
    assert.equal(CrosspointAbstraction.parseAddress("3.w1").type, "websocket");
    assert.equal(CrosspointAbstraction.parseAddress("3.m1").type, "mqtt");
    assert.equal(CrosspointAbstraction.parseAddress("3").deviceOnly, true);
});

test("skipUnchanged drops receivers that already carry the source", async () => {
    let e = engine(makeState());
    let r = await e.makeConnection({ multiple: [{ source: "1", destination: "10" }], preview: true, skipUnchanged: true });
    assert.equal(r.connections.length, 0);
    assert.equal(r.unchanged, 2);
});

test("mapLimit never runs more than the limit in parallel and keeps order", async () => {
    let running = 0, peak = 0;
    let res = await mapLimit([1, 2, 3, 4, 5, 6, 7], 3, async (i) => {
        running++; peak = Math.max(peak, running);
        await new Promise((r) => setTimeout(r, 5));
        running--;
        if (i === 4) throw new Error("x");
        return i * 2;
    });
    assert.equal(peak, 3);
    assert.deepEqual(res.map((r) => r.status === "fulfilled" ? r.value : "err"), [2, 4, 6, "err", 10, 12, 14]);
});

// ---------------------------------------------------------------- presets

function inTempDir(fn) {
    let old = process.cwd();
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), "xp-"));
    process.chdir(dir);
    try { return fn(dir); } finally { process.chdir(old); }
}

test("presets: save, tally, smart recall, diff, duplicate, export/import", () => {
    inTempDir(() => {
        PresetManager.instance = null;
        let pm = new PresetManager();
        let state = makeState();
        let p = pm.save("Show A", "absolute", state);
        assert.equal(p.connections.length, 3);
        assert.equal(p.connections.find((c) => c.destinationId === "nmos_mon_v").sourceLabel, "CAM 1 / nmos_cam1_v");

        pm.updateStatus(state);
        assert.deepEqual(pm.getStatus().active, [p.id]);

        // routing changes -> preset no longer active, recall only touches what differs
        state.devices[2].receivers.video[0].connectedFlow = "nmos_cam2_v";
        pm.updateStatus(state);
        assert.deepEqual(pm.getStatus().active, []);
        let r = pm.resolve(p.id, state, true);
        assert.deepEqual(r.multiple, [{ source: "1.v1", destination: "10.v1" }]);
        assert.equal(r.unchanged, 2);

        let d = pm.diff(p.id, state);
        assert.equal(d.entries.filter((e) => e.status === "change").length, 1);

        let copy = pm.duplicate(p.id);
        assert.equal(pm.list().length, 2);
        let exp = pm.exportAll();
        pm.delete(copy.id);
        let res = pm.import(exp, "merge");
        assert.equal(res.imported, 2);
        assert.equal(pm.list().length, 2);
        assert.ok(fs.existsSync("./state/presets.json"));
        assert.throws(() => pm.import({ nope: 1 }));
    });
});

// ---------------------------------------------------------------- raw panel helpers

test("raw panel trigger parsing", () => {
    assert.deepEqual(parseTrigger("HWC#35.4=Down"), { hwc: 35, edge: 4, action: "Down", value: 0, raw: "HWC#35.4=Down" });
    assert.equal(parseTrigger("HWC#38=Enc:-2").value, -2);
    assert.equal(parseTrigger("HWC#25=Abs:768").action, "Abs");
    assert.equal(parseTrigger("map=1:1"), null);
});

test("display text is sanitized and fits the 63 char limit", () => {
    assert.equal(displayText("MON Bühne|x\n", 25), "MON Buhne x");
    let t = buildHwcText("VERY LONG TITLE", "a".repeat(40), "b".repeat(40));
    assert.ok(t.length <= 63, t);
    assert.ok(t.startsWith("|||VERY LONG |1|"));
});

// ---------------------------------------------------------------- raw panel end to end

/** A minimal Raw Panel in server mode: records lines and lets the test inject triggers. */
function fakePanel() {
    return new Promise((resolve) => {
        let lines = [];
        let socket = null;
        let waiters = [];
        let server = net.createServer((s) => {
            socket = s;
            s.setEncoding("utf8");
            let buf = "";
            s.on("data", (d) => {
                buf += d;
                let i;
                while ((i = buf.indexOf("\n")) >= 0) {
                    let l = buf.slice(0, i); buf = buf.slice(i + 1);
                    if (!l) continue;
                    lines.push(l);
                    if (l === "list") s.write("_model=SK_TEST\n_serial=123\n");
                    if (l === "map") s.write("map=1:1\nmap=2:2\n");
                    waiters = waiters.filter((w) => !w());
                }
            });
        });
        server.listen(0, "127.0.0.1", () => {
            resolve({
                port: server.address().port,
                lines,
                send: (l) => socket.write(l + "\n"),
                waitFor: (pred, ms = 2000) => new Promise((res, rej) => {
                    let check = () => { let m = lines.find(pred); if (m) { res(m); return true; } return false; };
                    if (check()) return;
                    waiters.push(check);
                    setTimeout(() => rej(new Error("timeout waiting for line; got:\n" + lines.join("\n"))), ms);
                }),
                close: () => { if (socket) socket.destroy(); server.close(); },
            });
        });
    });
}

function panelConfig(port, extra = {}) {
    return {
        id: "p1", name: "Test", enabled: true, mode: "connect", host: "127.0.0.1", port,
        takeMode: "direct", level: "all",
        destinations: { buttons: [1, 2], ids: [], pageUp: 0, pageDown: 0 },
        sources: { buttons: [11, 12], ids: [], pageUp: 0, pageDown: 0 },
        presets: [{ hwc: 21, presetId: "preset_x" }],
        take: 30, clear: 31, disconnect: 0, brightness: 5,
        ...extra,
    };
}

function hostMock(state) {
    let calls = [];
    return {
        calls,
        host: {
            getState: () => state,
            route: async (s, d, t) => { calls.push(["route", s, d, t]); return { connections: [] }; },
            recallPreset: async (id) => { calls.push(["preset", id]); return {}; },
            getPresetName: (id) => (id === "preset_x" ? "Show A" : null),
            getActivePresets: () => ["preset_x"],
            log: () => {},
        },
    };
}

test("raw panel: handshake, feedback, direct routing, ping/ack, presets", async () => {
    let panel = await fakePanel();
    let { host, calls } = hostMock(makeState());
    let ctrl = new RawPanelController(panelConfig(panel.port), host);
    ctrl.start();
    try {
        await panel.waitFor((l) => l === "list");
        await panel.waitFor((l) => l === "HeartBeatTimer=3000");
        await panel.waitFor((l) => l === "PanelBrightness=5");
        // Destination button 1 = MON (only device with receivers), shows current source CAM 1
        await panel.waitFor((l) => l === "HWCt#1=|||DST 10|1|MON Buhne|CAM 1");
        await panel.waitFor((l) => l === "HWC#21=36");          // preset is active -> on
        await panel.waitFor((l) => l === "HWCt#11=|||SRC 1|1|CAM 1|");

        panel.send("ping");
        await panel.waitFor((l) => l === "ack");

        panel.send("HWC#1=Down");                               // select destination MON
        await panel.waitFor((l) => l === "HWC#1=36");
        await panel.waitFor((l) => l === "HWC#11=36");          // tally: CAM 1 is routed to MON
        panel.send("HWC#12.4=Down");                            // route CAM 2 (with edge mask)
        await new Promise((r) => setTimeout(r, 50));
        assert.deepEqual(calls[0], ["route", "2", "10", null]);

        panel.send("HWC#21=Down");
        await new Promise((r) => setTimeout(r, 50));
        assert.deepEqual(calls[1], ["preset", "preset_x"]);
        assert.equal(ctrl.getStatus().info.model, "SK_TEST");
        assert.equal(ctrl.getStatus().lastTrigger, "HWC#21=Down");
    } finally {
        ctrl.stop();
        panel.close();
    }
});

test("raw panel: take mode arms, blinks and commits; level filter is passed through", async () => {
    let panel = await fakePanel();
    let { host, calls } = hostMock(makeState());
    let ctrl = new RawPanelController(panelConfig(panel.port, { takeMode: "take", level: "video" }), host);
    ctrl.start();
    try {
        await panel.waitFor((l) => l.startsWith("HWCt#1="));
        panel.send("HWC#1=Down");
        panel.send("HWC#12=Down");
        await panel.waitFor((l) => l === "HWC#12=" + (4 | 32 | 256)); // armed source blinks
        await panel.waitFor((l) => l === "HWC#30=" + (4 | 32 | 256)); // take button blinks
        assert.equal(calls.length, 0);
        panel.send("HWC#30=Down");
        await new Promise((r) => setTimeout(r, 50));
        assert.deepEqual(calls[0], ["route", "2", "10", ["video"]]);
    } finally {
        ctrl.stop();
        panel.close();
    }
});

test("raw panel: only changed feedback is resent", async () => {
    let panel = await fakePanel();
    let { host } = hostMock(makeState());
    let ctrl = new RawPanelController(panelConfig(panel.port), host);
    ctrl.start();
    try {
        await panel.waitFor((l) => l.startsWith("HWCt#21="));
        await new Promise((r) => setTimeout(r, 150));
        let before = panel.lines.length;
        ctrl.stateChanged();                     // nothing actually changed
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(panel.lines.length, before);
    } finally {
        ctrl.stop();
        panel.close();
    }
});

test("raw panel manager: client mode panel (UniSketch) connects to us and gets activated", async () => {
    const { RawPanelManager } = require("../dist/lib/rawPanel/rawPanelManager");
    let port = await new Promise((res) => { let s = net.createServer(); s.listen(0, () => { let p = s.address().port; s.close(() => res(p)); }); });
    let old = process.cwd();
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), "xp-"));
    process.chdir(dir);
    let { host } = hostMock(makeState());
    let mgr = new RawPanelManager(host);
    try {
        mgr.saveConfig({ listenPort: port, panels: [panelConfig(0, { mode: "listen", host: "127.0.0.1" })] });
        assert.ok(fs.existsSync("./state/rawpanels.json"));
        await new Promise((r) => setTimeout(r, 100));
        let got = "";
        let sock = net.connect(port, "127.0.0.1");
        sock.setEncoding("utf8");
        sock.on("data", (d) => { got += d; });
        await new Promise((r) => sock.once("connect", r));
        sock.write("list\n");
        await new Promise((r) => setTimeout(r, 300));
        assert.match(got, /\nActivePanel=1\n/);
        assert.match(got, /HWCt#1=\|\|\|DST 10\|1\|MON Buhne\|CAM 1/);
        sock.destroy();
    } finally {
        mgr.saveConfig({ listenPort: 0, panels: [] });
        process.chdir(old);
    }
});

test("NMOS_STATIC_REGISTRIES parsing", () => {
    const { parseRegistryList, parseSettings } = require("../dist/lib/parseSettings");
    assert.deepEqual(parseRegistryList("127.0.0.1:8010, nmos-registry:80:5, bad, x:99999"), [
        { ip: "127.0.0.1", port: 8010, priority: 10, domain: "" },
        { ip: "nmos-registry", port: 80, priority: 5, domain: "" },
    ]);
    process.env.NMOS_STATIC_REGISTRIES = "10.0.0.5:8010";
    try {
        let s = parseSettings({ staticNmosRegistries: [{ ip: "1.2.3.4", port: 80, priority: 1, domain: "" }] });
        assert.deepEqual(s.staticNmosRegistries, [{ ip: "10.0.0.5", port: 8010, priority: 10, domain: "" }]);
    } finally {
        delete process.env.NMOS_STATIC_REGISTRIES;
    }
});
