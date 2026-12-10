// End-to-end: route, check on the node itself (IS-05 /active), device route, preset save /
// disconnect / recall / recall again, registry restart + route afterwards.
// Env: XP_WS, NODE_API (default http://127.0.0.1:9010)
const http = require("http");
const { connect, sleep, until, testDevice } = require("./common");
const nodeApi = process.env.NODE_API || "http://127.0.0.1:9010";
const get = (url) => new Promise((res, rej) => http.get(url, { timeout: 5000 }, (r) => { let b = ""; r.on("data", (d) => (b += d)); r.on("end", () => { try { res(JSON.parse(b)); } catch (e) { res(b); } }); }).on("error", rej));
const active = (flowId) => get(`${nodeApi}/x-nmos/connection/v1.2/single/receivers/${flowId.replace(/^nmos_/, "")}/active`);
(async () => {
    const xp = connect(["crosspoint", "integratedRegistry", "nmosConnectionState"]);
    await xp.ready;
    await until(() => testDevice(xp.state) && xp.state.integratedRegistry, 15000, "test device");
    let dev = testDevice(xp.state);
    console.log("registry:", xp.state.integratedRegistry.status.state, JSON.stringify(xp.state.integratedRegistry.status.resources));
    const rtp = (list) => list.filter((f) => f.capabilities.transport === "rtp");
    const src = rtp(dev.senders.video)[1] || rtp(dev.senders.video)[0], dst = rtp(dev.receivers.video)[0];
    let r = await xp.req("makeconnection", { source: `${dev.num}.v${src.num}`, destination: `${dev.num}.v${dst.num}`, preview: false });
    console.log("route video:", JSON.stringify(r.data.connections.map((c) => c.status)));
    let act = await active(dst.id);
    console.log("node /active matches:", act.sender_id === src.id.replace("nmos_", "") && act.master_enable === true);
    r = await xp.req("makeconnection", { source: `${dev.num}`, destination: `${dev.num}`, preview: false });
    console.log("device route:", r.data.connections.filter((c) => c.status === "ok").length, "/", r.data.connections.length, "ok");
    await sleep(1500);
    const p = await xp.req("presetSave", { name: "E2E", type: "absolute" });
    await xp.req("makeconnection", { source: "__disconnect", destination: `${dev.num}`, preview: false });
    await sleep(1500);
    r = await xp.req("presetRecall", { id: p.data.id });
    console.log("preset recall:", r.data.connections.length, "changed,", r.data.unchanged, "unchanged, failed", r.data.connections.filter((c) => c.status === "failed").length);
    await sleep(1500);
    r = await xp.req("presetRecall", { id: p.data.id });
    console.log("recall again:", r.data.connections.length, "changed (expected 0)");
    await xp.req("presetDelete", { id: p.data.id });
    // After a registry restart nodes re-register resource by resource: wait until the registry
    // holds everything again, otherwise routes correctly fail with "Sender not available".
    const full = { ...xp.state.integratedRegistry.status.resources };
    const oldPid = xp.state.integratedRegistry.status.pid;
    await xp.req("registryRestart", {});
    const t0 = Date.now();
    await until(() => {
        const s = xp.state.integratedRegistry.status;
        return s.pid !== oldPid && s.state === "running" && s.resources.nodes === full.nodes &&
            s.resources.senders === full.senders && s.resources.receivers === full.receivers && testDevice(xp.state);
    }, 30000, "registry back with all resources");
    console.log("registry restart -> all resources back in", Date.now() - t0, "ms");
    await sleep(1000); // crosspoint model follows the registry within ~1 s
    dev = testDevice(xp.state);
    r = await xp.req("makeconnection", { source: `${dev.num}`, destination: `${dev.num}`, preview: false });
    console.log("after registry restart:", r.data.connections.filter((c) => c.status === "ok").length, "/", r.data.connections.length, "ok");
    process.exit(0);
})().catch((e) => { console.error("E2E FAILED", e.message); process.exit(1); });
