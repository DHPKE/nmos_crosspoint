/*
    NMOS Crosspoint
    SKAARHOJ Raw Panel - transport layer (ASCII V1)

    Raw Panel can run in two directions:
      - "connect" (Raw Panel *server mode* on the panel, the preferred mode and the only one on
        Blue Pill panels): the panel listens on TCP 9923 (or another port) and we connect to it.
      - "listen"  (Raw Panel *client mode*, UniSketch only): the panel connects to us. The
        RawPanelManager owns the listening socket and hands accepted sockets to this class.

    Protocol notes (SKAARHOJ Raw Panel V2 manual, ASCII V1 encoding):
      - newline terminated ASCII lines in both directions
      - triggers from the panel:  HWC#<n>[.<edge>]=Down|Up|Press|Abs:<v>|Speed:<v>|Enc:<v>
      - panel info lines:         _model=..., _serial=..., _name=..., _version=..., map=<a>:<b>
      - keep alive:               panel sends "ping", we answer "ack"
      - client mode hello:        panel sends "list", we answer "\nActivePanel=1\n"
      - BSY / RDY flow control (UniSketch image transfers)
    Blue Pill panels must have their Raw Panel protocol mode set to ASCII or Auto.
*/

import * as net from "net";
import { EventEmitter } from "events";

export interface RawPanelTrigger {
    hwc: number;
    edge: number;          // 0 if no edge mask was given
    action: "Down" | "Up" | "Press" | "Abs" | "Speed" | "Enc" | "Unknown";
    value: number;         // for Abs/Speed/Enc
    raw: string;
}

export interface RawPanelInfo {
    model: string;
    serial: string;
    name: string;
    version: string;
}

const TRIGGER_RE = /^HWC#(\d+)(?:\.(\d+))?=(Down|Up|Press|Abs|Speed|Enc)(?::(-?\d+))?$/;

/** Parse one trigger line from a panel. Returns null for anything that is not a trigger. */
export function parseTrigger(line: string): RawPanelTrigger | null {
    let m = TRIGGER_RE.exec(line.trim());
    if (!m) {
        return null;
    }
    return {
        hwc: parseInt(m[1]),
        edge: m[2] ? parseInt(m[2]) : 0,
        action: m[3] as any,
        value: m[4] !== undefined ? parseInt(m[4]) : 0,
        raw: line.trim(),
    };
}

/**
 * Events:
 *  - "connected"           socket up (for "connect" mode: after TCP connect; for "listen": on attach)
 *  - "disconnected"        socket gone
 *  - "trigger" (t)         a parsed HWC trigger
 *  - "info" (info)         panel info changed (_model/_serial/_name/_version)
 *  - "mapChanged"          map= lines received (panel woke up / HWC availability changed) -> resend feedback
 *  - "line" (line)         every raw line (for debugging / "learn" in the UI)
 *  - "error" (message)     non fatal, human readable
 */
export class RawPanelConnection extends EventEmitter {
    private socket: net.Socket | null = null;
    private rxBuffer = "";
    private busy = false;
    private txQueue: string[] = [];
    private reconnectTimer: NodeJS.Timeout | null = null;
    private watchdogTimer: NodeJS.Timeout | null = null;
    private reconnectDelay = 1000;
    private stopped = false;
    private lastRx = 0;
    private mapTimer: NodeJS.Timeout | null = null;

    public info: RawPanelInfo = { model: "", serial: "", name: "", version: "" };
    public connected = false;

    /** Heartbeat requested from the panel in server mode, ms. The panel disconnects us if we don't answer. */
    static HEARTBEAT_MS = 3000;
    /** If nothing at all is received for this long, the connection is considered dead. */
    static RX_TIMEOUT_MS = 10000;

    constructor(
        public readonly mode: "connect" | "listen",
        private host: string,
        private port: number
    ) {
        super();
    }

    // ---------------------------------------------------------------- lifecycle

    start() {
        this.stopped = false;
        if (this.mode === "connect") {
            this.connect();
        }
    }

    stop() {
        this.stopped = true;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        this.dropSocket();
    }

    /** "listen" mode: the manager accepted a socket from this panel's IP. */
    attachSocket(socket: net.Socket) {
        this.dropSocket();
        this.setupSocket(socket);
        this.onConnected();
    }

    private connect() {
        if (this.stopped) {
            return;
        }
        let socket = new net.Socket();
        socket.setTimeout(5000);
        socket.once("timeout", () => {
            if (!this.connected) {
                socket.destroy(new Error("connect timeout"));
            }
        });
        this.setupSocket(socket);
        socket.connect(this.port, this.host, () => {
            socket.setTimeout(0);
            this.reconnectDelay = 1000;
            this.onConnected();
        });
    }

    private setupSocket(socket: net.Socket) {
        this.socket = socket;
        this.rxBuffer = "";
        this.busy = false;
        this.txQueue = [];
        socket.setNoDelay(true);
        socket.setKeepAlive(true, 5000);
        socket.setEncoding("utf8");
        socket.on("data", (chunk: string) => this.onData(chunk));
        socket.on("error", (e: Error) => {
            this.emit("error", e.message);
        });
        socket.on("close", () => {
            if (this.socket === socket) {
                this.socket = null;
                this.onDisconnected();
            }
        });
    }

    private dropSocket() {
        if (this.socket) {
            let s = this.socket;
            this.socket = null;
            s.removeAllListeners("data");
            s.destroy();
            this.onDisconnected();
        }
    }

    private onConnected() {
        this.connected = true;
        this.lastRx = Date.now();
        // Ask the panel who it is and which HWCs it has. In server mode also request a heart
        // beat so a dead link is noticed by both sides.
        this.sendLine("list");
        this.sendLine("map");
        if (this.mode === "connect") {
            this.sendLine("HeartBeatTimer=" + RawPanelConnection.HEARTBEAT_MS);
        }
        this.startWatchdog();
        this.emit("connected");
    }

    private onDisconnected() {
        let was = this.connected;
        this.connected = false;
        this.stopWatchdog();
        if (was) {
            this.emit("disconnected");
        }
        if (this.mode === "connect" && !this.stopped && !this.reconnectTimer) {
            this.reconnectTimer = setTimeout(() => {
                this.reconnectTimer = null;
                this.connect();
            }, this.reconnectDelay);
            this.reconnectDelay = Math.min(this.reconnectDelay * 2, 10000);
        }
    }

    private startWatchdog() {
        this.stopWatchdog();
        this.watchdogTimer = setInterval(() => {
            let idle = Date.now() - this.lastRx;
            if (idle > RawPanelConnection.RX_TIMEOUT_MS) {
                this.emit("error", "No data from panel for " + RawPanelConnection.RX_TIMEOUT_MS / 1000 + "s, reconnecting.");
                if (this.socket) {
                    this.socket.destroy();
                }
            } else if (idle > 4000) {
                // The panel answers "ping" with "ack". This keeps the link verified even if the
                // panel does not support or ignores HeartBeatTimer (older UniSketch firmware).
                this.sendLine("ping");
            }
        }, 2000);
    }

    private stopWatchdog() {
        if (this.watchdogTimer) {
            clearInterval(this.watchdogTimer);
            this.watchdogTimer = null;
        }
    }

    // ---------------------------------------------------------------- receive

    private onData(chunk: string) {
        this.lastRx = Date.now();
        this.rxBuffer += chunk;
        if (this.rxBuffer.length > 1024 * 1024) {
            // Something is badly wrong (binary protocol mode?). Don't grow forever.
            this.emit("error", "Receive buffer overflow - is the panel set to ASCII protocol mode?");
            this.rxBuffer = "";
            return;
        }
        let idx: number;
        while ((idx = this.rxBuffer.indexOf("\n")) >= 0) {
            let line = this.rxBuffer.slice(0, idx).replace(/\r$/, "");
            this.rxBuffer = this.rxBuffer.slice(idx + 1);
            if (line.length > 0) {
                this.onLine(line);
            }
        }
    }

    private onLine(line: string) {
        this.emit("line", line);

        if (line === "ping") {
            this.sendLine("ack");
            return;
        }
        if (line === "ack" || line === "nack") {
            return;
        }
        if (line === "list") {
            // Client mode hello (UniSketch). The leading newline is recommended by SKAARHOJ.
            this.writeRaw("\nActivePanel=1\n");
            return;
        }
        if (line === "BSY") {
            this.busy = true;
            return;
        }
        if (line === "RDY") {
            this.busy = false;
            this.flush();
            return;
        }
        if (line.startsWith("map=")) {
            // A burst of map lines arrives on connect and on wake-up from sleep; react once.
            if (this.mapTimer) {
                clearTimeout(this.mapTimer);
            }
            this.mapTimer = setTimeout(() => {
                this.mapTimer = null;
                this.emit("mapChanged");
            }, 100);
            return;
        }
        if (line.startsWith("_")) {
            let eq = line.indexOf("=");
            if (eq > 0) {
                let key = line.slice(1, eq);
                let value = line.slice(eq + 1);
                if (key === "model" || key === "serial" || key === "name" || key === "version") {
                    if ((this.info as any)[key] !== value) {
                        (this.info as any)[key] = value;
                        this.emit("info", this.info);
                    }
                }
                if (key === "isSleeping" && value === "0") {
                    this.emit("mapChanged");
                }
            }
            return;
        }
        let t = parseTrigger(line);
        if (t) {
            this.emit("trigger", t);
        }
    }

    // ---------------------------------------------------------------- send

    sendLine(line: string) {
        this.txQueue.push(line + "\n");
        this.flush();
    }

    sendLines(lines: string[]) {
        for (let l of lines) {
            this.txQueue.push(l + "\n");
        }
        this.flush();
    }

    private writeRaw(text: string) {
        if (this.socket && !this.socket.destroyed) {
            this.socket.write(text);
        }
    }

    private flush() {
        if (this.busy || !this.socket || this.socket.destroyed || this.txQueue.length === 0) {
            if (!this.socket) {
                this.txQueue = [];
            }
            return;
        }
        // One write for the whole batch keeps the number of TCP segments low.
        let text = this.txQueue.join("");
        this.txQueue = [];
        this.socket.write(text);
    }
}
