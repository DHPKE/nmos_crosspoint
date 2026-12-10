// Repeated whole-device routes (device N -> device N) and a node health check after each.
// Usage: node device-route.js [count]   Env: XP_WS, NODE_API (default http://127.0.0.1:9010)
const http = require("http");
const { connect, until, testDevice } = require("./common");
const nodeApi = process.env.NODE_API || "http://127.0.0.1:9010";
const health = () => new Promise((r) => {
    http.get(nodeApi + "/x-nmos/connection/v1.2/single/receivers/", { timeout: 3000 }, (res) => { res.resume(); r("ok"); })
        .on("error", () => r("DOWN")).on("timeout", function () { this.destroy(); r("HUNG"); });
});
(async () => {
    const xp = connect(["crosspoint"]);
    await xp.ready;
    await until(() => testDevice(xp.state), 15000, "test device");
    const dev = testDevice(xp.state);
    const count = parseInt(process.argv[2] || "10");
    for (let i = 0; i < count; i++) {
        const t0 = Date.now();
        const r = await xp.req("makeconnection", { source: `${dev.num}`, destination: `${dev.num}`, preview: false });
        const c = {};
        for (const x of r.data.connections) { const k = x.status + (x.status === "ok" ? "" : " " + x.detail.message); c[k] = (c[k] || 0) + 1; }
        console.log(`#${i + 1} ${Date.now() - t0} ms ${JSON.stringify(c)} node: ${await health()}`);
    }
    process.exit(0);
})().catch((e) => { console.error("FAILED", e.message); process.exit(1); });
