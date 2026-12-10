/*
    NMOS Crosspoint
    Integrated NMOS registry

    Runs the Sony nmos-cpp registry (IS-04 Registration + Query API, DNS-SD advertisement) as a
    child process of NMOS Crosspoint and keeps it alive:

      - its configuration lives in NMOS Crosspoint (./state/registry.json), editable from the
        Settings page; the nmos-cpp config file is generated from it on every start
      - the process is supervised: health checked over HTTP, restarted with back-off when it
        exits or stops answering, stopped together with NMOS Crosspoint
      - a stable registry id (seed_id) is kept across restarts
      - output is kept in a ring buffer for the UI, errors are forwarded to the log

    The crosspoint connects to it directly on 127.0.0.1 (see NmosRegistryConnector), so routing
    never depends on DNS-SD discovery of its own registry.
*/

import { ChildProcess, spawn } from "child_process";
import { EventEmitter } from "events";
import * as crypto from "crypto";
import * as os from "os";
import axios from "axios";
import { SyncObject } from "../SyncServer/syncObject";
import { SyncLog } from "../syncLog";

const fs = require("fs");

export interface IntegratedRegistrySettings {
    /** run the integrated registry */
    enabled: boolean;
    /** crosspoint uses only the integrated registry (ignores static and mDNS discovered ones) */
    exclusive: boolean;
    /** path to nmos-cpp-registry, empty = auto detect */
    binary: string;
    /** port for Registration, Query, Admin, Settings and Logging APIs */
    httpPort: number;
    /** Query API websocket port, 0 = httpPort + 1 */
    queryWsPort: number;
    /** address to bind the APIs to, empty = all interfaces */
    bindAddress: string;
    /** address advertised in DNS-SD and in API hrefs, empty = first non-loopback address */
    hostAddress: string;
    /** addresses to advertise on, empty = all non-loopback addresses */
    hostAddresses: string[];
    /** host name, empty = system host name */
    hostName: string;
    /** DNS-SD domain, "local" = mDNS */
    domain: string;
    /** DNS-SD priority, 0-99 = production, 100+ = development */
    priority: number;
    label: string;
    /** seconds after which a node without heartbeat expires */
    expiryInterval: number;
    /** nmos-cpp logging level (-40 verbose ... 0 info ... 40 severe) */
    loggingLevel: number;
    /** IS-04 Query API paging limit */
    pagingLimit: number;
}

export type RegistryRunState = "disabled" | "starting" | "running" | "unhealthy" | "restarting" | "stopped" | "error" | "not_installed";

export interface IntegratedRegistryStatus {
    state: RegistryRunState;
    message: string;
    pid: number;
    binary: string;
    startedAt: number;
    restarts: number;
    lastExit: string;
    queryUrl: string;
    advertisedAddress: string;
    ports: { http: number; queryWs: number };
    resources: { nodes: number; devices: number; senders: number; receivers: number };
    /** DNS-SD advertisement seen on the network (mDNS), null = not checked (yet / not mDNS) */
    advertised: boolean | null;
    log: string[];
}

/** Looks for this registry's _nmos-register._tcp advertisement on the network. */
export type AdvertisementProbe = (port: number) => Promise<boolean>;

const SETTINGS_FILE = "./state/registry.json";
const GENERATED_CONFIG = "./state/nmos-registry-config.json";

/** Places where the nmos-cpp registry is installed by the Dockerfile / common builds. */
const BINARY_CANDIDATES = [
    "/usr/local/bin/nmos-cpp-registry",
    "/usr/bin/nmos-cpp-registry",
    "/home/nmos-cpp-registry", // rhastie/nmos-cpp image
    "./bin/nmos-cpp-registry",
];

export function defaultRegistrySettings(): IntegratedRegistrySettings {
    return {
        enabled: true,
        exclusive: true,
        binary: "",
        httpPort: 8010,
        queryWsPort: 0,
        bindAddress: "",
        hostAddress: "",
        hostAddresses: [],
        hostName: "",
        domain: "local",
        priority: 10,
        label: "nmos-crosspoint-registry",
        expiryInterval: 12,
        loggingLevel: 0,
        pagingLimit: 1000,
    };
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

function int(v: any, def: number, min: number, max: number) {
    let n = parseInt(v);
    if (!Number.isFinite(n)) {
        return def;
    }
    return Math.min(max, Math.max(min, n));
}

/**
 * Validate settings coming from the UI or the file. Throws with a readable message for values
 * that would make the registry fail to start, instead of silently "fixing" them.
 */
export function validateRegistrySettings(input: any, base: IntegratedRegistrySettings = defaultRegistrySettings()): IntegratedRegistrySettings {
    let s: IntegratedRegistrySettings = { ...base };
    if (!input || typeof input !== "object") {
        return s;
    }
    let str = (v: any) => (typeof v === "string" ? v.trim() : "");
    if ("enabled" in input) s.enabled = input.enabled === true;
    if ("exclusive" in input) s.exclusive = input.exclusive === true;
    if ("binary" in input) s.binary = str(input.binary);
    if ("httpPort" in input) s.httpPort = int(input.httpPort, base.httpPort, 1, 65535);
    if ("queryWsPort" in input) s.queryWsPort = int(input.queryWsPort, 0, 0, 65535);
    if ("bindAddress" in input) s.bindAddress = str(input.bindAddress);
    if ("hostAddress" in input) s.hostAddress = str(input.hostAddress);
    if ("hostAddresses" in input) {
        let list = Array.isArray(input.hostAddresses) ? input.hostAddresses : str(input.hostAddresses).split(/[\s,;]+/);
        s.hostAddresses = list.map((x: any) => str(x)).filter((x: string) => x.length > 0);
    }
    if ("hostName" in input) s.hostName = str(input.hostName);
    if ("domain" in input) s.domain = str(input.domain) || "local";
    if ("priority" in input) s.priority = int(input.priority, base.priority, 0, 255);
    if ("label" in input) s.label = str(input.label) || base.label;
    if ("expiryInterval" in input) s.expiryInterval = int(input.expiryInterval, 12, 1, 3600);
    if ("loggingLevel" in input) s.loggingLevel = int(input.loggingLevel, 0, -40, 40);
    if ("pagingLimit" in input) s.pagingLimit = int(input.pagingLimit, 1000, 10, 100000);

    for (let a of [s.bindAddress, s.hostAddress, ...s.hostAddresses]) {
        if (a && !IPV4.test(a)) {
            throw new Error(`"${a}" is not a valid IPv4 address.`);
        }
    }
    let ws = s.queryWsPort || s.httpPort + 1;
    if (ws === s.httpPort) {
        throw new Error("Query websocket port must differ from the HTTP port.");
    }
    if (ws > 65535) {
        throw new Error("HTTP port 65535 leaves no room for the websocket port, set it explicitly.");
    }
    if (s.hostName && !/^[A-Za-z0-9-]{1,63}$/.test(s.hostName)) {
        throw new Error("Host name may only contain letters, digits and '-'.");
    }
    return s;
}

/** Non-loopback IPv4 addresses of this machine (for the UI and auto host_address). */
export function localIPv4Addresses(): { name: string; address: string }[] {
    let list: { name: string; address: string }[] = [];
    let ifs = os.networkInterfaces();
    for (let name of Object.keys(ifs)) {
        for (let i of ifs[name] || []) {
            if (i.family === "IPv4" && !i.internal) {
                list.push({ name, address: i.address });
            }
        }
    }
    return list;
}

/** Build the nmos-cpp registry settings JSON from our settings. Exported for tests. */
export function buildNmosCppConfig(s: IntegratedRegistrySettings, seedId: string): any {
    let cfg: any = {
        seed_id: seedId,
        label: s.label,
        pri: s.priority,
        domain: s.domain,
        http_port: s.httpPort,
        query_ws_port: s.queryWsPort || s.httpPort + 1,
        registration_expiry_interval: s.expiryInterval,
        logging_level: s.loggingLevel,
        query_paging_limit: s.pagingLimit,
        query_paging_default: Math.min(s.pagingLimit, 100),
    };
    if (s.bindAddress) {
        cfg.server_address = s.bindAddress;
    }
    let hostAddresses = s.hostAddresses.length > 0 ? s.hostAddresses : localIPv4Addresses().map((a) => a.address);
    if (hostAddresses.length > 0) {
        cfg.host_addresses = hostAddresses;
    }
    let hostAddress = s.hostAddress || hostAddresses[0] || "";
    if (hostAddress) {
        cfg.host_address = hostAddress;
    }
    if (s.hostName) {
        cfg.host_name = s.hostName;
    }
    return cfg;
}

export class IntegratedRegistry extends EventEmitter {
    public syncRegistry: SyncObject;

    private settings: IntegratedRegistrySettings;
    private seedId = "";
    private child: ChildProcess | null = null;
    private stopping = false;
    private restartTimer: NodeJS.Timeout | null = null;
    private healthTimer: NodeJS.Timeout | null = null;
    private syncTimer: NodeJS.Timeout | null = null;
    private backoff = 1000;
    private healthFailures = 0;
    private logLines: string[] = [];
    private generation = 0;

    private status: IntegratedRegistryStatus = {
        state: "stopped",
        message: "",
        pid: 0,
        binary: "",
        startedAt: 0,
        restarts: 0,
        lastExit: "",
        queryUrl: "",
        advertisedAddress: "",
        ports: { http: 0, queryWs: 0 },
        resources: { nodes: 0, devices: 0, senders: 0, receivers: 0 },
        advertised: null,
        log: [],
    };

    /** Set by the server: mDNS check that the registry is really discoverable. */
    public advertisementProbe: AdvertisementProbe | null = null;
    private advertisementCheckTimer: NodeJS.Timeout | null = null;
    private advertisementMisses = 0;

    /** Health probe interval and how many failed probes in a row trigger a restart. */
    static HEALTH_INTERVAL_MS = 5000;
    static HEALTH_FAILURES = 3;
    /** Delay before restarting after a failed DNS-SD advertisement, and minimum interval. */
    static ADVERTISEMENT_RETRY_DELAY_MS = 3000;
    static ADVERTISEMENT_RETRY_MS = 60000;
    /** Re-advertising restarts without the advertisement being seen in between. */
    static ADVERTISEMENT_MAX_RESTARTS = 3;
    /** First advertisement check after the registry is running, then the interval. */
    static ADVERTISEMENT_CHECK_DELAY_MS = 5000;
    static ADVERTISEMENT_CHECK_INTERVAL_MS = 60000;

    constructor(initial?: any) {
        super();
        this.settings = this.load(initial);
        this.syncRegistry = new SyncObject("integratedRegistry", this.publicState());
    }

    // ------------------------------------------------------------ settings

    private load(initial?: any): IntegratedRegistrySettings {
        let base = defaultRegistrySettings();
        try {
            // settings.json "integratedRegistry" provides first-run defaults
            if (initial) {
                base = validateRegistrySettings(initial, base);
            }
        } catch (e) {
            SyncLog.log("error", "Registry", "Invalid integratedRegistry entry in settings.json: " + e.message, null);
        }
        try {
            let raw = JSON.parse(fs.readFileSync(SETTINGS_FILE));
            this.seedId = typeof raw.seedId === "string" ? raw.seedId : "";
            return validateRegistrySettings(raw.settings, base);
        } catch (e) {
            return base;
        }
    }

    private persist() {
        if (!fs.existsSync("./state")) {
            fs.mkdirSync("./state");
        }
        fs.writeFileSync(SETTINGS_FILE + ".tmp", JSON.stringify({ seedId: this.seedId, settings: this.settings }, null, 2));
        fs.renameSync(SETTINGS_FILE + ".tmp", SETTINGS_FILE);
    }

    getSettings(): IntegratedRegistrySettings {
        return { ...this.settings, hostAddresses: [...this.settings.hostAddresses] };
    }

    /** Address the crosspoint uses to reach the integrated registry. */
    getLocalEndpoint() {
        let ip = this.settings.bindAddress || "127.0.0.1";
        return { ip, port: this.settings.httpPort };
    }

    /**
     * Apply new settings from the UI: validate, persist, restart the process if anything
     * that affects it changed. Emits "settingsChanged" so the connector can re-target.
     */
    update(input: any): IntegratedRegistrySettings {
        let next = validateRegistrySettings(input, this.settings);
        let before = JSON.stringify(this.settings);
        this.settings = next;
        this.persist();
        if (JSON.stringify(next) !== before) {
            SyncLog.log("info", "Registry", "Integrated registry settings changed.", next);
            this.emit("settingsChanged", this.getSettings());
            this.restart("settings changed");
        }
        return this.getSettings();
    }

    // ------------------------------------------------------------ lifecycle

    start() {
        this.stopping = false;
        if (!this.settings.enabled) {
            this.setState("disabled", "Integrated registry is disabled.");
            return;
        }
        let binary = this.findBinary();
        if (!binary) {
            this.setState(
                "not_installed",
                "nmos-cpp-registry not found (use the NMOS Crosspoint Docker image, install nmos-cpp or set the path). Using static and mDNS discovered registries instead."
            );
            return;
        }
        if (!this.seedId) {
            this.seedId = crypto.randomUUID();
            this.persist();
        }

        let config = buildNmosCppConfig(this.settings, this.seedId);
        try {
            if (!fs.existsSync("./state")) {
                fs.mkdirSync("./state");
            }
            fs.writeFileSync(GENERATED_CONFIG, JSON.stringify(config, null, 2));
        } catch (e) {
            this.setState("error", "Can not write registry config: " + e.message);
            return;
        }

        this.status.binary = binary;
        this.status.ports = { http: config.http_port, queryWs: config.query_ws_port };
        this.status.advertisedAddress = config.host_address || "";
        let ep = this.getLocalEndpoint();
        this.status.queryUrl = `http://${ep.ip}:${ep.port}/x-nmos/query/`;
        this.healthFailures = 0;
        // fresh process: counts from the previous one would be stale until the first probe
        this.status.resources = { nodes: 0, devices: 0, senders: 0, receivers: 0 };
        this.status.advertised = null;
        this.advertisementMisses = 0;
        let gen = ++this.generation;

        let child: ChildProcess;
        try {
            child = spawn(binary, [GENERATED_CONFIG], { stdio: ["ignore", "pipe", "pipe"] });
        } catch (e) {
            this.setState("error", "Can not start registry: " + e.message);
            this.scheduleRestart();
            return;
        }
        this.child = child;
        this.status.pid = child.pid || 0;
        this.status.startedAt = Date.now();
        this.setState("starting", `Starting nmos-cpp registry on port ${config.http_port}.`);
        SyncLog.log("info", "Registry", `Started integrated registry (pid ${child.pid}, port ${config.http_port}/${config.query_ws_port}).`, null);

        let onData = (chunk: Buffer) => this.onOutput(chunk.toString("utf8"));
        child.stdout?.on("data", onData);
        child.stderr?.on("data", onData);
        child.on("error", (e: any) => {
            // e.g. ENOENT / EACCES; "exit" may not follow
            if (gen !== this.generation) return;
            this.setState("error", "Registry process error: " + e.message);
            this.child = null;
            this.scheduleRestart();
        });
        child.on("exit", (code, signal) => {
            if (gen !== this.generation) return;
            this.child = null;
            this.status.pid = 0;
            this.status.lastExit = `${new Date().toISOString()} code=${code} signal=${signal}`;
            this.stopHealth();
            if (this.stopping) {
                this.setState("stopped", "Stopped.");
                return;
            }
            let hint = this.lastErrorHint();
            this.setState("error", `Registry exited (code ${code}${signal ? ", " + signal : ""}).` + (hint ? " " + hint : ""));
            SyncLog.log("error", "Registry", "Integrated registry exited unexpectedly: " + this.status.message, { log: this.logLines.slice(-20) });
            this.scheduleRestart();
        });

        this.startHealth();
    }

    stop(): Promise<void> {
        this.stopping = true;
        if (this.advertisementCheckTimer) {
            clearTimeout(this.advertisementCheckTimer);
            this.advertisementCheckTimer = null;
        }
        if (this.advertisementTimer) {
            clearTimeout(this.advertisementTimer);
            this.advertisementTimer = null;
        }
        if (this.restartTimer) {
            clearTimeout(this.restartTimer);
            this.restartTimer = null;
        }
        this.stopHealth();
        let child = this.child;
        if (!child) {
            if (this.status.state !== "disabled" && this.status.state !== "not_installed") {
                this.setState("stopped", "Stopped.");
            }
            return Promise.resolve();
        }
        return new Promise((resolve) => {
            let killTimer = setTimeout(() => {
                try {
                    child.kill("SIGKILL");
                } catch (e) {}
            }, 3000);
            child.once("exit", () => {
                clearTimeout(killTimer);
                resolve();
            });
            try {
                child.kill("SIGTERM");
            } catch (e) {
                clearTimeout(killTimer);
                resolve();
            }
        });
    }

    async restart(reason: string) {
        if (reason !== "DNS-SD advertisement failed") {
            this.advertisementRestarts = 0;
            this.advertisementGaveUp = false;
        }
        SyncLog.log("info", "Registry", "Restarting integrated registry: " + reason, null);
        this.setState("restarting", "Restarting: " + reason);
        await this.stop();
        this.status.restarts++;
        this.backoff = 1000;
        this.start();
    }

    /** Synchronous kill for process exit handlers. */
    killNow() {
        this.stopping = true;
        if (this.child) {
            try {
                this.child.kill("SIGTERM");
            } catch (e) {}
        }
    }

    private scheduleRestart() {
        if (this.stopping || this.restartTimer) {
            return;
        }
        let delay = this.backoff;
        this.backoff = Math.min(this.backoff * 2, 30000);
        this.status.message += ` Restarting in ${Math.round(delay / 1000)} s.`;
        this.scheduleSync();
        this.restartTimer = setTimeout(() => {
            this.restartTimer = null;
            this.status.restarts++;
            this.start();
        }, delay);
    }

    private findBinary(): string {
        let list = [this.settings.binary, process.env.NMOS_REGISTRY_BINARY || "", ...BINARY_CANDIDATES].filter((x) => x);
        for (let p of list) {
            try {
                fs.accessSync(p, fs.constants.X_OK);
                return p;
            } catch (e) {}
        }
        return "";
    }

    // ------------------------------------------------------------ health

    private startHealth() {
        this.stopHealth();
        this.healthTimer = setInterval(() => this.probe(), IntegratedRegistry.HEALTH_INTERVAL_MS);
        // first probe soon, so "running" shows up quickly
        setTimeout(() => this.probe(), 500);
    }

    private stopHealth() {
        if (this.healthTimer) {
            clearInterval(this.healthTimer);
            this.healthTimer = null;
        }
    }

    private async probe() {
        if (!this.child) {
            return;
        }
        let ep = this.getLocalEndpoint();
        let base = `http://${ep.ip}:${ep.port}/x-nmos/query/v1.3`;
        try {
            let counts = await Promise.all(
                ["nodes", "devices", "senders", "receivers"].map((r) =>
                    axios
                        .get(`${base}/${r}?paging.limit=${this.settings.pagingLimit}`, { timeout: 2000 })
                        .then((res) => (Array.isArray(res.data) ? res.data.length : 0))
                )
            );
            this.status.resources = { nodes: counts[0], devices: counts[1], senders: counts[2], receivers: counts[3] };
            this.healthFailures = 0;
            if (this.status.state !== "running") {
                this.backoff = 1000;
                this.setState("running", "Running.");
                this.emit("ready");
                this.scheduleAdvertisementCheck(IntegratedRegistry.ADVERTISEMENT_CHECK_DELAY_MS);
            } else {
                this.scheduleSync();
            }
        } catch (e) {
            this.healthFailures++;
            // A freshly started process gets a grace period before probes count.
            let starting = Date.now() - this.status.startedAt < 10000;
            if (starting) {
                return;
            }
            if (this.healthFailures >= IntegratedRegistry.HEALTH_FAILURES) {
                SyncLog.log("error", "Registry", `Integrated registry does not answer (${e.message}), restarting.`, null);
                this.restart("not responding");
            } else {
                this.setState("unhealthy", `No answer from registry (${e.message}).`);
            }
        }
    }

    // ------------------------------------------------------------ output / status

    private partial = "";
    private onOutput(text: string) {
        this.partial += text;
        let lines = this.partial.split(/\r?\n/);
        this.partial = lines.pop() || "";
        for (let l of lines) {
            if (!l.trim()) continue;
            this.logLines.push(l.length > 400 ? l.slice(0, 400) + "…" : l);
            if (/DNSServiceRegister reported error/.test(l)) {
                this.onAdvertisementFailed();
            }
            if (/\b(severe|fatal|error)\b/i.test(l) && !/\b(info|more info|debug)\b:/i.test(l)) {
                SyncLog.log("warning", "Registry", l.slice(0, 300), null);
            }
        }
        if (this.logLines.length > 200) {
            this.logLines.splice(0, this.logLines.length - 200);
        }
        this.scheduleSync();
    }

    private lastAdvertisementRestart = 0;
    private advertisementTimer: NodeJS.Timeout | null = null;
    /** Restarts made to re-advertise since the advertisement was last seen. */
    private advertisementRestarts = 0;
    private advertisementGaveUp = false;

    /**
     * nmos-cpp registers its DNS-SD advertisement once at startup and does not retry. If the
     * mDNS responder (avahi) was not ready or restarted, devices can no longer discover the
     * registry. Restart the registry once to advertise again (at most once a minute).
     */
    private onAdvertisementFailed() {
        if (this.advertisementTimer || this.stopping || !this.advertisementEnabled()) {
            return;
        }
        if (this.advertisementRestarts >= IntegratedRegistry.ADVERTISEMENT_MAX_RESTARTS) {
            // Advertising is apparently impossible (no mDNS responder, multicast blocked).
            // Restarting again would only drop every registration once a minute.
            if (!this.advertisementGaveUp) {
                this.advertisementGaveUp = true;
                this.status.advertised = false;
                this.status.message = "Running, but not discoverable via mDNS: is an mDNS responder (Avahi) running and multicast allowed? Devices need the registry address configured.";
                SyncLog.log("error", "Registry", "Integrated registry still not discoverable after " + this.advertisementRestarts + " restarts, giving up re-advertising until it becomes visible again.", null);
                this.scheduleSync();
            }
            return;
        }
        if (Date.now() - this.lastAdvertisementRestart < IntegratedRegistry.ADVERTISEMENT_RETRY_MS) {
            return;
        }
        this.advertisementTimer = setTimeout(() => {
            this.advertisementTimer = null;
            this.lastAdvertisementRestart = Date.now();
            this.advertisementRestarts++;
            SyncLog.log("warning", "Registry", "DNS-SD advertisement of the integrated registry failed, restarting it to advertise again (" + this.advertisementRestarts + "/" + IntegratedRegistry.ADVERTISEMENT_MAX_RESTARTS + ").", null);
            this.restart("DNS-SD advertisement failed");
        }, IntegratedRegistry.ADVERTISEMENT_RETRY_DELAY_MS);
    }

    /** DNS-SD can be turned off (NMOS_DNSSD=false): then nothing is checked or re-advertised. */
    private advertisementEnabled() {
        return process.env.NMOS_DNSSD !== "false";
    }

    private scheduleAdvertisementCheck(delay: number) {
        if (this.advertisementCheckTimer) {
            clearTimeout(this.advertisementCheckTimer);
        }
        if (!this.advertisementProbe || this.settings.domain !== "local" || !this.advertisementEnabled()) {
            this.status.advertised = null; // unicast DNS-SD or no probe: not checkable here
            return;
        }
        this.advertisementCheckTimer = setTimeout(() => this.checkAdvertisement(), delay);
    }

    /**
     * End-to-end check that devices can discover the registry: query mDNS for its
     * _nmos-register._tcp service. Two misses in a row restart the registry (rate limited),
     * which makes it advertise again (e.g. after avahi restarted or was not ready).
     */
    private async checkAdvertisement() {
        this.advertisementCheckTimer = null;
        if (!this.child || this.stopping || !this.advertisementProbe) {
            return;
        }
        let seen = false;
        try {
            seen = await this.advertisementProbe(this.settings.httpPort);
        } catch (e) {
            seen = false;
        }
        if (!this.child || this.stopping) {
            return;
        }
        if (seen) {
            this.advertisementMisses = 0;
            this.advertisementRestarts = 0;
            if (this.advertisementGaveUp) {
                this.advertisementGaveUp = false;
                this.status.message = "Running.";
            }
            if (this.status.advertised !== true) {
                this.status.advertised = true;
                this.scheduleSync();
            }
        } else {
            this.advertisementMisses++;
            this.status.advertised = false;
            this.scheduleSync();
            if (this.advertisementMisses >= 2) {
                this.advertisementMisses = 0;
                SyncLog.log("warning", "Registry", "Integrated registry is not visible via mDNS (_nmos-register._tcp).", null);
                this.onAdvertisementFailed();
            }
        }
        // a miss is re-checked soon, a hit only once a minute
        this.scheduleAdvertisementCheck(seen ? IntegratedRegistry.ADVERTISEMENT_CHECK_INTERVAL_MS : IntegratedRegistry.ADVERTISEMENT_CHECK_DELAY_MS);
    }

    private lastErrorHint(): string {
        let text = this.logLines.slice(-30).join("\n");
        if (/address already in use|bind/i.test(text)) {
            return "A port is already in use, choose other ports.";
        }
        if (/Bad command-line settings|validat/i.test(text)) {
            return "The registry rejected its configuration.";
        }
        if (/Cannot assign requested address/i.test(text)) {
            return "Bind address does not exist on this machine.";
        }
        return "";
    }

    getStatus(): IntegratedRegistryStatus {
        return { ...this.status, log: this.logLines.slice(-50) };
    }

    private setState(state: RegistryRunState, message: string) {
        let changed = this.status.state !== state;
        this.status.state = state;
        this.status.message = message;
        this.scheduleSync();
        if (changed) {
            this.emit("state", state);
        }
    }

    private publicState() {
        return {
            settings: this.getSettings(),
            status: this.getStatus(),
            interfaces: localIPv4Addresses(),
        };
    }

    private scheduleSync() {
        if (this.syncTimer) {
            return;
        }
        this.syncTimer = setTimeout(() => {
            this.syncTimer = null;
            this.syncRegistry.setState(this.publicState());
        }, 250);
    }
}
