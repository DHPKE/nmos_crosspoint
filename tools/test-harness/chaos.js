// Faults: registry SIGKILL (supervisor must restart, crosspoint resync), node stop / start.
// Env: XP_WS, NODE_BIN (nmos-cpp-node), NODE_JSON (config with fixed seed_id), NODE_CWD
const { execSync, spawn } = require("child_process");
const { connect, until } = require("./common");
(async () => {
    const xp = connect(["crosspoint", "integratedRegistry"]);
    await xp.ready;
    const devs = () => ((xp.state.crosspoint && xp.state.crosspoint.devices) || []).filter((d) => d.available).length;
    const reg = () => xp.state.integratedRegistry.status;
    await until(() => devs() > 0 && reg().state === "running", 15000, "initial");
    const before = devs();
    const pid = reg().pid;
    const full = { ...reg().resources };
    execSync("kill -9 " + pid);
    let t = await until(() => reg().state === "running" && reg().pid !== pid, 20000, "registry back");
    console.log("registry SIGKILL -> restarted in", t, "ms");
    // The crosspoint keeps devices listed while the fresh registry is still empty, so wait until the
    // registry has every resource again (node re-registration, ~5 s) and the model followed (1 s).
    t = await until(() => {
        const s = reg();
        return s.state === "running" && s.pid !== pid && s.resources.nodes === full.nodes &&
            s.resources.senders === full.senders && s.resources.receivers === full.receivers && devs() === before;
    }, 30000, "resynced");
    await new Promise((r) => setTimeout(r, 1000));
    console.log("all resources back + resynced in", t, "ms");
    const dev = xp.state.crosspoint.devices.find((d) => d.available);
    const r = await xp.req("makeconnection", { source: `${dev.num}`, destination: `${dev.num}`, preview: false });
    console.log("device route after crash:", r.data.connections.filter((c) => c.status === "ok").length, "/", r.data.connections.length, "ok");
    const bad = r.data.connections.filter((c) => c.status !== "ok");
    if (bad.length) console.log("  failures:", JSON.stringify([...new Set(bad.map((c) => (c.detail && c.detail.message) || c.status))]));
    if (process.env.NODE_BIN && process.env.NODE_JSON) {
        execSync("pkill -9 -x nmos-cpp-node || true");
        t = await until(() => devs() === before - 1, 30000, "node gone");
        console.log("node killed -> removed after", t, "ms");
        await new Promise((r) => setTimeout(r, 15000)); // let the old registration expire (see notes)
        spawn(process.env.NODE_BIN, [process.env.NODE_JSON], { cwd: process.env.NODE_CWD || process.cwd(), detached: true, stdio: "ignore" }).unref();
        t = await until(() => devs() === before, 30000, "node back");
        console.log("node started -> back after", t, "ms");
    }
    process.exit(0);
})().catch((e) => { console.error("CHAOS FAILED", e.message); process.exit(1); });
