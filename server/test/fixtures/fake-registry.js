#!/usr/bin/env node
// Stand-in for nmos-cpp-registry in tests: reads the generated config file (argv[2]),
// answers the Query API resource lists and logs like nmos-cpp does.
const http = require("http");
const fs = require("fs");
const cfg = JSON.parse(fs.readFileSync(process.argv[2]));
const server = http.createServer((req, res) => {
    if (req.url.startsWith("/x-nmos/query/")) {
        res.setHeader("content-type", "application/json");
        res.end(req.url.includes("/nodes") ? JSON.stringify([{ id: "n1" }]) : "[]");
        return;
    }
    res.statusCode = 404;
    res.end();
});
server.listen(cfg.http_port, "127.0.0.1", () => {
    console.error(`info: fake registry ${cfg.seed_id} listening on ${cfg.http_port} ws ${cfg.query_ws_port}`);
    // label "dnssd-fail-once": simulate avahi not being ready on the first start only
    if (cfg.label === "dnssd-fail-once" && !fs.existsSync("./state/dnssd-failed-once")) {
        fs.writeFileSync("./state/dnssd-failed-once", "1");
        console.error("2026-01-01 00:00:00.000: error: 1: DNSServiceRegister reported error: -65537 while registering advertisement for: x._nmos-register._tcp");
    }
});
process.on("SIGTERM", () => process.exit(0));
