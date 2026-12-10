// Tests for the connection engine, presets and the SKAARHOJ Raw Panel integration.
// Run with: npm test   (compiles TypeScript first, then runs node --test)

const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { CrosspointAbstraction, mapLimit, KeyedSerialQueue } = require("../dist/lib/crosspointAbstraction");
const { PresetManager } = require("../dist/lib/presets");
const { RawPanelController, buildHwcText, displayText } = require("../dist/lib/rawPanel/rawPanelController");
const { parseTrigger } = require("../dist/lib/rawPanel/rawPanelConnection");

// ---------------------------------------------------------------- fixtures

function flow(id, num, type, extra = {}) {
    return { id, num, type, name: id, alias: "", connectedFlowId: "", available: true, ...extra };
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
                video: [flow("nmos_mon_v", 1, "video", { connectedFlowId: "nmos_cam1_v" })],
                audio: [flow("nmos_mon_a", 1, "audio", { connectedFlowId: "nmos_cam1_a" })],
                data: [flow("nmos_mon_d", 1, "data")],
            }),
        ],
    };
}
function engine(state) {
    let x = Object.create(CrosspointAbstraction.prototype);
    x.crosspointState = state;
    x.settings = {};
    x.deviceQueue = new KeyedSerialQueue(); // class field, normally set by the constructor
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
        state.devices[2].receivers.video[0].connectedFlowId = "nmos_cam2_v";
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

// ---------------------------------------------------------------- integrated registry

test("registry settings validation and nmos-cpp config generation", () => {
    const { validateRegistrySettings, buildNmosCppConfig, defaultRegistrySettings } = require("../dist/lib/registry/integratedRegistry");
    let s = validateRegistrySettings({ httpPort: "9000", hostAddresses: "10.0.0.5, 10.1.0.5", priority: 20, domain: "" });
    assert.equal(s.httpPort, 9000);
    assert.deepEqual(s.hostAddresses, ["10.0.0.5", "10.1.0.5"]);
    assert.equal(s.domain, "local");
    let cfg = buildNmosCppConfig(s, "seed-1");
    assert.equal(cfg.http_port, 9000);
    assert.equal(cfg.query_ws_port, 9001);
    assert.equal(cfg.host_address, "10.0.0.5");
    assert.equal(cfg.pri, 20);
    assert.equal(cfg.seed_id, "seed-1");
    assert.equal(cfg.server_address, undefined);
    assert.throws(() => validateRegistrySettings({ hostAddress: "10.0.0.300" }), /valid IPv4/);
    assert.throws(() => validateRegistrySettings({ httpPort: 9000, queryWsPort: 9000 }), /must differ/);
    assert.equal(defaultRegistrySettings().exclusive, true);
});

async function freePort() {
    return new Promise((res) => { let s = net.createServer(); s.listen(0, "127.0.0.1", () => { let p = s.address().port; s.close(() => res(p)); }); });
}
async function waitFor(fn, ms = 8000) {
    let t = Date.now();
    while (Date.now() - t < ms) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 100)); }
    throw new Error("condition not met in " + ms + " ms");
}

test("integrated registry is supervised: start, health, crash restart, settings change, stop", async () => {
    const { IntegratedRegistry } = require("../dist/lib/registry/integratedRegistry");
    IntegratedRegistry.HEALTH_INTERVAL_MS = 200;
    let old = process.cwd();
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), "xp-reg-"));
    process.chdir(dir);
    let binary = path.join(__dirname, "fixtures", "fake-registry.js");
    let port = await freePort();
    let reg = new IntegratedRegistry({ binary, httpPort: port, bindAddress: "" });
    try {
        reg.start();
        await waitFor(() => reg.getStatus().state === "running");
        let st = reg.getStatus();
        assert.equal(st.resources.nodes, 1);
        assert.equal(st.ports.queryWs, port + 1);
        assert.match(st.log.join("\n"), /fake registry/);
        let seed = JSON.parse(fs.readFileSync("./state/registry.json")).seedId;
        assert.ok(seed);

        // crash -> automatic restart with the same seed id
        let pid = st.pid;
        process.kill(pid, "SIGKILL");
        await waitFor(() => reg.getStatus().state === "running" && reg.getStatus().pid !== pid);
        assert.equal(JSON.parse(fs.readFileSync("./state/nmos-registry-config.json")).seed_id, seed);

        // settings change -> restart on the new port
        let port2 = await freePort();
        let changed = false;
        reg.on("settingsChanged", () => (changed = true));
        reg.update({ httpPort: port2 });
        assert.ok(changed);
        await waitFor(() => reg.getStatus().state === "running" && reg.getStatus().ports.http === port2);
        assert.deepEqual(reg.getLocalEndpoint(), { ip: "127.0.0.1", port: port2 });

        // invalid settings are rejected and do not touch the running registry
        assert.throws(() => reg.update({ bindAddress: "nope" }));
        assert.equal(reg.getSettings().httpPort, port2);
    } finally {
        await reg.stop();
        process.chdir(old);
    }
    assert.equal(reg.getStatus().state, "stopped");
});

test("integrated registry reports a missing binary instead of crashing", () => {
    const { IntegratedRegistry } = require("../dist/lib/registry/integratedRegistry");
    let old = process.cwd();
    process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "xp-reg-")));
    let saved = process.env.NMOS_REGISTRY_BINARY;
    delete process.env.NMOS_REGISTRY_BINARY;
    try {
        let reg = new IntegratedRegistry({ binary: "/nonexistent/nmos-cpp-registry" });
        reg.start();
        // only valid if no real registry is installed in a default location on this machine
        if (!fs.existsSync("/usr/local/bin/nmos-cpp-registry") && !fs.existsSync("/home/nmos-cpp-registry")) {
            assert.equal(reg.getStatus().state, "not_installed");
        }
    } finally {
        if (saved) process.env.NMOS_REGISTRY_BINARY = saved;
        process.chdir(old);
    }
});

test("registry resync removes stale resources of that subscription only", () => {
    const { NmosRegistryConnector } = require("../dist/lib/nmosConnector");
    let c = Object.create(NmosRegistryConnector.prototype);
    c.nmosState = { nodes: {}, devices: {}, sources: {}, senders: {}, receivers: {}, flows: {}, senderActiveData: {}, channelmapping: {}, sendersManifestDetail: {} };
    c.subscriptionPaths = {};
    c.registryVersionList = ["v1.3", "v1.2"];
    c.syncNmos = { setState() {} };
    c.updateCrosspoint = () => {};
    c.updateNewNmosItemTimer = null;
    let msg = (paths, removed = []) => ({
        grain: { topic: "/nodes/", data: [...paths.map((p) => ({ path: p, pre: {}, post: { id: p, version: "1" } })), ...removed.map((p) => ({ path: p, pre: {} }))] },
    });
    const A = "http://127.0.0.1:8010", B = "http://10.0.0.9:80";
    c.updateState(msg(["n1", "n2"]), "v1.3", A + "_/nodes_v1.3", A, true);
    c.updateState(msg(["n9"]), "v1.3", B + "_/nodes_v1.3", B, true);
    assert.deepEqual(Object.keys(c.nmosState.nodes).sort(), ["n1", "n2", "n9"]);
    // registry A restarted: its initial sync only contains n1 -> n2 is stale, n9 (other registry) stays
    c.updateState(msg(["n1"]), "v1.3", A + "_/nodes_v1.3", A, true);
    assert.deepEqual(Object.keys(c.nmosState.nodes).sort(), ["n1", "n9"]);
    assert.equal(c.nmosState.nodes.n1._sourceRegistry, A);
    // normal removal grain
    c.updateState(msg([], ["n1"]), "v1.3", A + "_/nodes_v1.3", A, false);
    assert.deepEqual(Object.keys(c.nmosState.nodes), ["n9"]);
});

test("presets skip offline endpoints with a warning and don't store offline receivers", () => {
    inTempDir(() => {
        PresetManager.instance = null;
        let pm = new PresetManager();
        let state = makeState();
        let off = device("nmos_old", 11, "OLD MON", {}, { video: [flow("nmos_old_v", 1, "video")] });
        off.available = false;
        state.devices.push(off);
        let p = pm.save("Show B", "absolute", state);
        assert.ok(!p.connections.some((c) => c.destinationId === "nmos_old_v"));
        // destination goes offline after saving
        state.devices[2].available = false;
        state.devices[2].receivers.video[0].connectedFlowId = "nmos_cam2_v";
        let r = pm.resolve(p.id, state, true);
        assert.equal(r.multiple.length, 0);
        assert.ok(r.warnings.every((w) => /offline/.test(w)));
        assert.equal(pm.diff(p.id, state).entries[0].reason, "destination offline");
    });
});

// ---------------------------------------------------------------- per-device serialization

test("KeyedSerialQueue: never overlaps per key, keys run in parallel, errors don't block", async () => {
    const { KeyedSerialQueue } = require("../dist/lib/crosspointAbstraction");
    let q = new KeyedSerialQueue();
    let running = {}, peak = {}, order = [];
    let task = (key, name, ms, fail = false) => q.run(key, async () => {
        running[key] = (running[key] || 0) + 1; peak[key] = Math.max(peak[key] || 0, running[key]);
        order.push(name + ">");
        await new Promise((r) => setTimeout(r, ms));
        running[key]--; order.push("<" + name);
        if (fail) throw new Error("boom");
        return name;
    });
    let t0 = Date.now();
    let res = await Promise.allSettled([task("A", "a1", 40), task("A", "a2", 10, true), task("A", "a3", 10), task("B", "b1", 40)]);
    assert.equal(peak.A, 1);
    assert.equal(peak.B, 1);
    assert.deepEqual(res.map((r) => r.status), ["fulfilled", "rejected", "fulfilled", "fulfilled"]);
    assert.ok(order.indexOf("<a1") < order.indexOf("a2>") && order.indexOf("<a2") < order.indexOf("a3>"));
    assert.ok(order.indexOf("b1>") < order.indexOf("<a1"), "other key runs in parallel");
    assert.ok(Date.now() - t0 < 100);
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(q.size, 0, "queue cleans up");
});

test("connections to one device are serialized and fail fast once it stops answering", async () => {
    const { NmosRegistryConnector } = require("../dist/lib/nmosConnector");
    let e = engine(makeState());
    let saved = NmosRegistryConnector.instance;
    NmosRegistryConnector.instance = { getDeviceQueueKey: () => "host:10.0.0.1:80" };
    let inFlight = 0, peak = 0, calls = 0;
    e.executeConnectionNow = async (src, dst) => {
        calls++; inFlight++; peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 10));
        inFlight--;
        if (calls === 2) throw { src, dst, status: "failed", detail: { message: "Receiver Control unreachable." } };
        return { src, dst, status: "ok" };
    };
    try {
        let salvo = { dead: new Set() };
        let dsts = Array.from({ length: 5 }, (_, i) => ({ id: "nmos_r" + i }));
        let res = await Promise.allSettled(dsts.map((d) => e.executeConnection({ id: "nmos_s" }, d, undefined, salvo)));
        assert.equal(peak, 1, "never two connections to the same device at once");
        assert.equal(calls, 2, "after the device stopped answering, nothing else was sent to it");
        assert.equal(res[0].status, "fulfilled");
        assert.match(res[4].reason.detail.message, /not responding/);
    } finally {
        NmosRegistryConnector.instance = saved;
    }
});

test("integrated registry restarts once when its DNS-SD advertisement failed", async () => {
    const { IntegratedRegistry } = require("../dist/lib/registry/integratedRegistry");
    IntegratedRegistry.HEALTH_INTERVAL_MS = 200;
    IntegratedRegistry.ADVERTISEMENT_RETRY_DELAY_MS = 100;
    let old = process.cwd();
    process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "xp-reg-")));
    let reg = new IntegratedRegistry({ binary: path.join(__dirname, "fixtures", "fake-registry.js"), httpPort: await freePort(), label: "dnssd-fail-once" });
    try {
        reg.start();
        await waitFor(() => reg.getStatus().restarts === 1 && reg.getStatus().state === "running");
        await new Promise((r) => setTimeout(r, 600));
        assert.equal(reg.getStatus().restarts, 1, "second start advertised fine: no further restarts");
    } finally {
        await reg.stop();
        process.chdir(old);
    }
});

test("advertisement watchdog: visible -> ok; missing twice -> one restart", async () => {
    const { IntegratedRegistry } = require("../dist/lib/registry/integratedRegistry");
    IntegratedRegistry.HEALTH_INTERVAL_MS = 200;
    IntegratedRegistry.ADVERTISEMENT_RETRY_DELAY_MS = 50;
    IntegratedRegistry.ADVERTISEMENT_CHECK_DELAY_MS = 100;
    IntegratedRegistry.ADVERTISEMENT_RETRY_MS = 60000;
    let old = process.cwd();
    process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "xp-reg-")));
    let reg = new IntegratedRegistry({ binary: path.join(__dirname, "fixtures", "fake-registry.js"), httpPort: await freePort() });
    let visible = false, probes = 0;
    reg.advertisementProbe = async (port) => { probes++; assert.equal(port, reg.getSettings().httpPort); return visible; };
    try {
        reg.start();
        await waitFor(() => reg.getStatus().restarts === 1, 8000);
        assert.ok(probes >= 2);
        visible = true;
        await waitFor(() => reg.getStatus().advertised === true, 8000);
        await new Promise((r) => setTimeout(r, 400));
        assert.equal(reg.getStatus().restarts, 1, "visible again: no further restarts");
    } finally {
        await reg.stop();
        process.chdir(old);
    }
});

test("a slow sender device does not fail other connections to the receiver device", async () => {
    const { NmosRegistryConnector } = require("../dist/lib/nmosConnector");
    let e = engine(makeState());
    let saved = NmosRegistryConnector.instance;
    NmosRegistryConnector.instance = { getDeviceQueueKey: () => "host:monitor:80" };
    let calls = 0;
    e.executeConnectionNow = async (src, dst) => {
        calls++;
        if (calls === 1) throw { src, dst, status: "failed", detail: { message: "Can not read transport parameters of websocket sender: timeout of 5000ms exceeded" } };
        return { src, dst, status: "ok" };
    };
    try {
        let salvo = { dead: new Set() };
        let res = await Promise.allSettled([1, 2, 3].map((i) => e.executeConnection({ id: "nmos_s" + i }, { id: "nmos_r" + i }, undefined, salvo)));
        assert.deepEqual(res.map((r) => r.status), ["rejected", "fulfilled", "fulfilled"]);
        assert.equal(salvo.dead.size, 0);
    } finally {
        NmosRegistryConnector.instance = saved;
    }
});

test("advertisement watchdog gives up after the restart cap when advertising is impossible", async () => {
    const { IntegratedRegistry } = require("../dist/lib/registry/integratedRegistry");
    IntegratedRegistry.HEALTH_INTERVAL_MS = 100;
    IntegratedRegistry.ADVERTISEMENT_RETRY_DELAY_MS = 20;
    IntegratedRegistry.ADVERTISEMENT_CHECK_DELAY_MS = 60;
    IntegratedRegistry.ADVERTISEMENT_RETRY_MS = 0;
    IntegratedRegistry.ADVERTISEMENT_MAX_RESTARTS = 2;
    let old = process.cwd();
    process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "xp-reg-")));
    let reg = new IntegratedRegistry({ binary: path.join(__dirname, "fixtures", "fake-registry.js"), httpPort: await freePort() });
    reg.advertisementProbe = async () => false; // never visible
    try {
        reg.start();
        await waitFor(() => /not discoverable/.test(reg.getStatus().message), 15000);
        let restarts = reg.getStatus().restarts;
        assert.equal(restarts, 2);
        await new Promise((r) => setTimeout(r, 800));
        assert.equal(reg.getStatus().restarts, restarts, "no more restarts after giving up");
        assert.equal(reg.getStatus().state, "running", "registry keeps serving");
        assert.equal(reg.getStatus().advertised, false);
    } finally {
        await reg.stop();
        IntegratedRegistry.ADVERTISEMENT_MAX_RESTARTS = 3;
        IntegratedRegistry.ADVERTISEMENT_RETRY_MS = 60000;
        process.chdir(old);
    }
});

test("NMOS_DNSSD=false disables the advertisement watchdog", async () => {
    const { IntegratedRegistry } = require("../dist/lib/registry/integratedRegistry");
    IntegratedRegistry.HEALTH_INTERVAL_MS = 100;
    IntegratedRegistry.ADVERTISEMENT_CHECK_DELAY_MS = 50;
    let old = process.cwd();
    process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "xp-reg-")));
    process.env.NMOS_DNSSD = "false";
    let probes = 0;
    let reg = new IntegratedRegistry({ binary: path.join(__dirname, "fixtures", "fake-registry.js"), httpPort: await freePort() });
    reg.advertisementProbe = async () => { probes++; return false; };
    try {
        reg.start();
        await waitFor(() => reg.getStatus().state === "running");
        await new Promise((r) => setTimeout(r, 500));
        assert.equal(probes, 0);
        assert.equal(reg.getStatus().restarts, 0);
        assert.equal(reg.getStatus().advertised, null);
    } finally {
        delete process.env.NMOS_DNSSD;
        await reg.stop();
        process.chdir(old);
    }
});

test("missing registry binary falls back to static / mDNS registries", () => {
    const { NmosRegistryConnector } = require("../dist/lib/nmosConnector");
    let c = Object.create(NmosRegistryConnector.prototype);
    let added = [];
    c.integrated = { ip: "127.0.0.1", port: 8010, exclusive: true };
    c.settings = { staticNmosRegistries: [{ ip: "10.1.1.201", port: 80, priority: 10, domain: "" }] };
    c.removeRegistry = () => {};
    c.addRegistry = (r) => added.push(r.ip + ":" + r.port);
    c.updateSyncConnectionState = () => {};
    c.setIntegratedRegistry(null);
    assert.deepEqual(added, ["10.1.1.201:80"]);
    c.setIntegratedRegistry(null); // repeated state events: no churn
    assert.deepEqual(added, ["10.1.1.201:80"]);
});

// ---------------------------------------------------------------- upstream merge (Dec 2026)

test("SDP legs: multicast, source filter, unicast and 2022-7", () => {
    const { sdpTransportLegs } = require("../dist/lib/nmosConnector");
    const sdp = [
        "v=0", "o=- 1 1 IN IP4 10.0.0.5", "s=x", "t=0 0",
        "m=video 5004 RTP/AVP 96", "c=IN IP4 239.1.1.1/32",
        "a=source-filter: incl IN IP4 239.1.1.1 10.0.0.5", "a=rtpmap:96 raw/90000",
        "m=video 5006 RTP/AVP 96", "c=IN IP4 239.2.1.1/32", "a=rtpmap:96 raw/90000",
        "",
    ].join("\r\n");
    assert.deepEqual(sdpTransportLegs(sdp), [
        { multicast_ip: "239.1.1.1", destination_port: 5004, source_ip: "10.0.0.5" },
        { multicast_ip: "239.2.1.1", destination_port: 5006, source_ip: "" },
    ]);
    const uni = ["v=0", "o=- 1 1 IN IP4 10.0.0.5", "s=x", "c=IN IP4 10.0.0.7", "t=0 0", "m=audio 5004 RTP/AVP 97", ""].join("\r\n");
    assert.deepEqual(sdpTransportLegs(uni), [{ multicast_ip: "", destination_port: 5004, source_ip: "" }]);
    assert.deepEqual(sdpTransportLegs(""), []);
});

test("identical registry grains do not refetch SDP / active (request storm, upstream #16)", async () => {
    const { NmosRegistryConnector } = require("../dist/lib/nmosConnector");
    let c = Object.create(NmosRegistryConnector.prototype);
    c.nmosState = { nodes: {}, devices: {}, sources: {}, senders: {}, receivers: {}, flows: {}, senderActiveData: {}, channelmapping: {}, sendersManifestDetail: {} };
    c.subscriptionPaths = {};
    c.registryVersionList = ["v1.3", "v1.2"];
    c.syncNmos = { setState() {} };
    c.updateCrosspoint = () => {};
    c.updateNewNmosItemTimer = null;
    c.pendingFetches = new Map();
    let fetches = { sdp: 0, active: 0 };
    c.getSenderManifestData = () => { fetches.sdp++; };
    c.getSenderActive = () => { fetches.active++; };
    let msg = (version, n = 50) => ({
        grain: { topic: "/senders/", data: Array.from({ length: n }, (_, i) => ({ path: "s" + i, post: { id: "s" + i, version } })) },
    });
    const A = "http://127.0.0.1:8010";
    c.updateState(msg("1"), "v1.3", A + "_/senders_v1.3", A, true);
    c.updateState(msg("1"), "v1.3", A + "_/senders_v1.3", A, false); // same grain again: debounced
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fetches.sdp, 50);
    assert.equal(fetches.active, 50);
    c.updateState(msg("1"), "v1.3", A + "_/senders_v1.3", A, true); // identical resync: nothing
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fetches.sdp, 50);
    c.updateState({ grain: { topic: "/senders/", data: [{ path: "s3", post: { id: "s3", version: "2" } }] } }, "v1.3", A + "_/senders_v1.3", A, false);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fetches.sdp, 51); // version bump = possibly new SDP
    assert.equal(fetches.active, 51);
    for (let t of c.pendingFetches.values()) clearTimeout(t); // drop the 5 s late fetches
});
