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
});
process.on("SIGTERM", () => process.exit(0));
