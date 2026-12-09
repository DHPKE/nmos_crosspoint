/*
    NMOS Crosspoint
    SKAARHOJ Raw Panel - manager

    Owns the panel configuration (./state/rawpanels.json), one RawPanelController per enabled
    panel, the optional TCP listener for Raw Panel client mode panels, and the "rawPanels"
    sync object the UI uses for configuration and live status.
*/

import * as net from "net";
import { SyncObject } from "../SyncServer/syncObject";
import { SyncLog } from "../syncLog";
import { RawPanelController, RawPanelConfig, RawPanelHost, RawPanelStatus, defaultRawPanelConfig } from "./rawPanelController";

const fs = require("fs");

export interface RawPanelFileConfig {
    /** TCP port for panels in "listen" mode (UniSketch Raw Panel client mode). 0 = off. */
    listenPort: number;
    panels: RawPanelConfig[];
}

const FILE = "./state/rawpanels.json";

function toInt(v: any, def = 0) {
    let n = parseInt(v);
    return Number.isFinite(n) ? n : def;
}

function toHwcList(v: any): number[] {
    if (typeof v === "string") {
        v = v.split(/[\s,;]+/);
    }
    if (!Array.isArray(v)) {
        return [];
    }
    return v.map((x: any) => toInt(x, 0)).filter((n: number) => n > 0);
}

/** Validate and normalise one panel config coming from the UI or the file. */
export function sanitizePanelConfig(p: any, fallbackId: string): RawPanelConfig {
    let d = defaultRawPanelConfig(typeof p?.id === "string" && p.id ? p.id : fallbackId);
    let bank = (b: any) => ({
        buttons: toHwcList(b?.buttons),
        ids: Array.isArray(b?.ids) ? b.ids.filter((x: any) => typeof x === "string" && x.length > 0) : [],
        pageUp: toInt(b?.pageUp),
        pageDown: toInt(b?.pageDown),
    });
    return {
        id: d.id,
        name: typeof p?.name === "string" && p.name.trim() ? p.name.trim() : d.name,
        enabled: p?.enabled === true,
        mode: p?.mode === "listen" ? "listen" : "connect",
        host: typeof p?.host === "string" ? p.host.trim() : "",
        port: Math.min(65535, Math.max(1, toInt(p?.port, 9923))),
        takeMode: p?.takeMode === "take" ? "take" : "direct",
        level: ["all", "video", "audio", "data"].includes(p?.level) ? p.level : "all",
        destinations: bank(p?.destinations),
        sources: bank(p?.sources),
        presets: Array.isArray(p?.presets)
            ? p.presets
                  .map((x: any) => ({ hwc: toInt(x?.hwc), presetId: typeof x?.presetId === "string" ? x.presetId : "" }))
                  .filter((x: any) => x.hwc > 0)
            : [],
        take: toInt(p?.take),
        clear: toInt(p?.clear),
        disconnect: toInt(p?.disconnect),
        brightness: Math.min(8, Math.max(0, toInt(p?.brightness))),
    };
}

export class RawPanelManager {
    public syncRawPanels: SyncObject;

    private config: RawPanelFileConfig = { listenPort: 0, panels: [] };
    private controllers = new Map<string, RawPanelController>();
    private status: { [id: string]: RawPanelStatus } = {};
    private listener: net.Server | null = null;
    private listenerPort = 0;
    private syncTimer: NodeJS.Timeout | null = null;

    constructor(private host: RawPanelHost) {
        this.load();
        this.syncRawPanels = new SyncObject("rawPanels", this.syncState());
        this.apply();
    }

    private load() {
        try {
            let raw = fs.readFileSync(FILE);
            let data = JSON.parse(raw);
            this.config = this.sanitize(data);
        } catch (e) {
            this.config = { listenPort: 0, panels: [] };
        }
    }

    private sanitize(data: any): RawPanelFileConfig {
        let panels = Array.isArray(data?.panels) ? data.panels : [];
        let seen = new Set<string>();
        let list: RawPanelConfig[] = [];
        panels.forEach((p: any, i: number) => {
            let c = sanitizePanelConfig(p, "panel_" + Date.now().toString(36) + "_" + i);
            if (seen.has(c.id)) {
                c.id = c.id + "_" + i;
            }
            seen.add(c.id);
            list.push(c);
        });
        let listenPort = toInt(data?.listenPort, 0);
        return { listenPort: listenPort > 0 && listenPort < 65536 ? listenPort : 0, panels: list };
    }

    private persist() {
        if (!fs.existsSync("./state")) {
            fs.mkdirSync("./state");
        }
        fs.writeFileSync(FILE + ".tmp", JSON.stringify(this.config, null, 2));
        fs.renameSync(FILE + ".tmp", FILE);
    }

    getConfig(): RawPanelFileConfig {
        return this.config;
    }

    /** Replace the whole configuration (from the UI), persist and restart changed panels. */
    saveConfig(data: any): RawPanelFileConfig {
        this.config = this.sanitize(data);
        this.persist();
        this.apply();
        SyncLog.log("info", "RawPanel", `Raw Panel configuration saved (${this.config.panels.length} panel(s)).`, null);
        return this.config;
    }

    identify(id: string) {
        let c = this.controllers.get(id);
        if (!c) {
            throw new Error("Panel is not running (enabled and connected?).");
        }
        c.identify();
    }

    /** Crosspoint state or preset tally changed: let every panel update its feedback. */
    stateChanged() {
        for (let c of this.controllers.values()) {
            c.stateChanged();
        }
    }

    private apply() {
        // Restart a controller only if its config changed, so saving one panel does not
        // drop the connection of every other panel.
        let wanted = new Map(this.config.panels.filter((p) => p.enabled).map((p) => [p.id, p]));
        for (let [id, ctrl] of this.controllers) {
            let next = wanted.get(id);
            if (!next || JSON.stringify(next) !== JSON.stringify(ctrl.config)) {
                ctrl.stop();
                this.controllers.delete(id);
            }
        }
        for (let [id, cfg] of wanted) {
            if (this.controllers.has(id)) {
                continue;
            }
            if (cfg.mode === "connect" && !cfg.host) {
                this.status[id] = this.offlineStatus(id, "No IP address configured.");
                continue;
            }
            let ctrl = new RawPanelController(cfg, this.host);
            ctrl.on("status", (st: RawPanelStatus) => {
                this.status[id] = st;
                this.scheduleSync();
            });
            this.controllers.set(id, ctrl);
            ctrl.start();
            this.status[id] = ctrl.getStatus();
        }
        for (let id of Object.keys(this.status)) {
            if (!this.config.panels.find((p) => p.id === id)) {
                delete this.status[id];
            } else if (!wanted.has(id)) {
                this.status[id] = this.offlineStatus(id, "Disabled.");
            }
        }
        this.updateListener();
        this.scheduleSync();
    }

    private offlineStatus(id: string, msg: string): RawPanelStatus {
        return {
            id,
            connected: false,
            info: { model: "", serial: "", name: "", version: "" },
            selectedDestination: "",
            armedSource: "",
            destinationPage: 1,
            destinationPages: 1,
            sourcePage: 1,
            sourcePages: 1,
            lastTrigger: "",
            lastError: msg,
        };
    }

    // ------------------------------------------------- listener for Raw Panel client mode panels

    private updateListener() {
        let needed = this.config.listenPort > 0 && this.config.panels.some((p) => p.enabled && p.mode === "listen");
        if (this.listener && (!needed || this.listenerPort !== this.config.listenPort)) {
            this.listener.close();
            this.listener = null;
            this.listenerPort = 0;
        }
        if (!needed || this.listener) {
            return;
        }
        let server = net.createServer((socket) => this.accept(socket));
        server.on("error", (e: any) => {
            SyncLog.log("error", "RawPanel", `Can not listen for Raw Panel client mode panels on port ${this.config.listenPort}: ${e.message}`, e);
            if (this.listener === server) {
                this.listener = null;
                this.listenerPort = 0;
            }
        });
        server.listen(this.config.listenPort, "0.0.0.0", () => {
            SyncLog.log("info", "RawPanel", `Listening for Raw Panel client mode panels on TCP ${this.config.listenPort}.`, null);
        });
        this.listener = server;
        this.listenerPort = this.config.listenPort;
    }

    private accept(socket: net.Socket) {
        let ip = (socket.remoteAddress || "").replace(/^::ffff:/, "");
        // Prefer a panel configured for exactly this IP; a listen-mode panel without IP takes
        // the first otherwise unclaimed connection.
        let match: RawPanelController | null = null;
        for (let c of this.controllers.values()) {
            if (c.config.mode === "listen" && c.config.host === ip) {
                match = c;
                break;
            }
        }
        if (!match) {
            for (let c of this.controllers.values()) {
                if (c.config.mode === "listen" && !c.config.host && !c.connection.connected) {
                    match = c;
                    break;
                }
            }
        }
        if (!match) {
            SyncLog.log("warning", "RawPanel", `Rejected Raw Panel connection from ${ip}: no enabled listen-mode panel configured for this IP.`, null);
            socket.destroy();
            return;
        }
        match.connection.attachSocket(socket);
    }

    // ------------------------------------------------- sync to UI

    private syncState() {
        return { config: this.config, status: this.status };
    }

    private scheduleSync() {
        if (this.syncTimer) {
            return;
        }
        this.syncTimer = setTimeout(() => {
            this.syncTimer = null;
            this.syncRawPanels.setState(this.syncState());
        }, 200);
    }
}
