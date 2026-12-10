/*
    NMOS Crosspoint
    SKAARHOJ Raw Panel - routing panel logic

    Turns any SKAARHOJ panel (or anything speaking Raw Panel: Stream Deck / X-keys via a
    SKAARHOJ bridge, the Raw Panel emulator, ...) into a Videohub style XY router panel:

      destination buttons  select the destination (with paging)
      source buttons       route to the selected destination (direct) or arm a source (take mode)
      take / clear         commit / drop an armed source in take mode
      disconnect           disconnect the selected destination (armed in take mode)
      preset buttons       recall a stored preset; lit while the preset matches the live routing

    Buttons reference *stable* ids (NMOS device or flow ids), never the session based crosspoint
    numbers, so a panel keeps working when devices are renumbered. If a bank has no ids it is
    filled automatically with all visible devices (sorted by crosspoint number) and paged.

    Feedback is diffed per HWC: only lines that actually change are sent to the panel, and the
    whole panel is repainted on (re)connect and when it wakes up from sleep (map= burst).
*/

import { EventEmitter } from "events";
import { RawPanelConnection, RawPanelTrigger, RawPanelInfo } from "./rawPanelConnection";
import { CrosspointState, CrosspointDevice, CrosspointFlow, FLOW_TYPE_TO_CHAR } from "../crosspointAbstraction";

export interface RawPanelBank {
    /** HWC numbers of the buttons in this bank, in order */
    buttons: number[];
    /** Device or flow ids, in order. Empty = all visible devices, automatically. */
    ids: string[];
    pageUp: number;
    pageDown: number;
}

export interface RawPanelPresetButton {
    hwc: number;
    presetId: string;
}

export interface RawPanelConfig {
    id: string;
    name: string;
    enabled: boolean;
    /** "connect": we connect to the panel (Raw Panel server mode, Blue Pill + UniSketch).
     *  "listen":  the panel connects to us (UniSketch Raw Panel client mode). */
    mode: "connect" | "listen";
    host: string;
    port: number;
    takeMode: "direct" | "take";
    /** routing level for device to device routes */
    level: "all" | "video" | "audio" | "data";
    destinations: RawPanelBank;
    sources: RawPanelBank;
    presets: RawPanelPresetButton[];
    take: number;
    clear: number;
    disconnect: number;
    /** 0 = leave panel default, 1..8 */
    brightness: number;
}

export interface RawPanelHost {
    getState(): CrosspointState;
    route(source: string, destination: string, types: string[] | null): Promise<any>;
    recallPreset(id: string): Promise<any>;
    getPresetName(id: string): string | null;
    getActivePresets(): string[];
    log(level: "info" | "warning" | "error", text: string): void;
}

export interface RawPanelStatus {
    id: string;
    connected: boolean;
    info: RawPanelInfo;
    selectedDestination: string;
    armedSource: string;
    destinationPage: number;
    destinationPages: number;
    sourcePage: number;
    sourcePages: number;
    lastTrigger: string;
    lastError: string;
}

interface Entry {
    id: string;              // stable device / flow id from the config or auto list
    address: string;         // crosspoint address at the moment of resolution ("3" or "3.v1")
    title: string;           // short, for display title
    label: string;           // device / flow name
    flowIds: Set<string>;    // flows of this entry considered for tally (filtered by level)
    receivers: CrosspointFlow[];
}

// LED state values (Raw Panel HWC#xx=yy)
const LED_OFF = 0;
const LED_ON = 4 | 32;             // on, with output bit
const LED_DIM = 5;
const BLINK_FAST = 1 << 8;         // ~4 Hz
const BLINK_SLOW = 2 << 8;         // ~2 Hz pattern

// Colors (Raw Panel HWCc#xx=yy, 128 + color index)
const C_WHITE = 130;
const C_RED = 132;
const C_AMBER = 136;
const C_YELLOW = 137;
const C_BLUE = 139;
const C_CYAN = 141;
const C_GREEN = 143;

const ALL_TYPES = ["video", "audio", "data", "websocket", "mqtt"];

interface HwcFeedback {
    state: number;
    color: number;
    text: string | null;
}

export function defaultRawPanelConfig(id: string): RawPanelConfig {
    return {
        id,
        name: "New panel",
        enabled: false,
        mode: "connect",
        host: "",
        port: 9923,
        takeMode: "direct",
        level: "all",
        destinations: { buttons: [], ids: [], pageUp: 0, pageDown: 0 },
        sources: { buttons: [], ids: [], pageUp: 0, pageDown: 0 },
        presets: [],
        take: 0,
        clear: 0,
        disconnect: 0,
        brightness: 0,
    };
}

/** Make a string safe for an HWCt field: no pipes/newlines, ASCII only, limited length. */
export function displayText(s: string, max: number): string {
    let t = (s || "")
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "")
        .replace(/ß/g, "ss")
        .replace(/[|\r\n]/g, " ")
        .replace(/[^\x20-\x7E]/g, "")
        .trim();
    return t.length > max ? t.slice(0, max) : t;
}

/** Build an HWCt string: [value]|[format]|[fine]|[Title]|[isLabel]|[label 1]|[label 2] (max 63 chars). */
export function buildHwcText(title: string, label1: string, label2: string): string {
    let t = displayText(title, 10);
    let l1 = displayText(label1, 25);
    let l2 = displayText(label2, 25);
    if (!t && !l1 && !l2) {
        return ""; // nothing to show: blank the display tile
    }
    let text = `|||${t}|1|${l1}|${l2}`;
    if (text.length > 63) {
        l2 = l2.slice(0, Math.max(0, l2.length - (text.length - 63)));
        text = `|||${t}|1|${l1}|${l2}`;
    }
    return text;
}

export class RawPanelController extends EventEmitter {
    private conn: RawPanelConnection;
    private sent = new Map<number, { state?: number; color?: number; text?: string }>();
    private refreshTimer: NodeJS.Timeout | null = null;
    private identifyUntil = 0;

    private selectedDst: string | null = null;
    private armedSrc: string | null = null;   // entry id or "__disconnect"
    private dstPage = 0;
    private srcPage = 0;
    private lastTrigger = "";
    private lastError = "";

    // Cached resolution of banks against the current crosspoint state
    private dstEntries: Entry[] = [];
    private srcEntries: Entry[] = [];

    constructor(public config: RawPanelConfig, private host: RawPanelHost) {
        super();
        this.conn = new RawPanelConnection(config.mode, config.host, config.port || 9923);
        this.conn.on("connected", () => {
            this.lastError = "";
            this.host.log("info", `Raw Panel "${this.config.name}" connected (${this.endpoint()}).`);
            if (this.config.brightness > 0) {
                this.conn.sendLine("PanelBrightness=" + Math.min(8, Math.max(1, Math.floor(this.config.brightness))));
            }
            this.repaint();
            this.emitStatus();
        });
        this.conn.on("disconnected", () => {
            this.host.log("warning", `Raw Panel "${this.config.name}" disconnected (${this.endpoint()}).`);
            this.emitStatus();
        });
        this.conn.on("mapChanged", () => this.repaint());
        this.conn.on("info", () => this.emitStatus());
        this.conn.on("error", (msg: string) => {
            this.lastError = msg;
            this.emitStatus();
        });
        this.conn.on("trigger", (t: RawPanelTrigger) => this.onTrigger(t));
    }

    private endpoint() {
        return this.config.mode === "connect" ? `${this.config.host}:${this.config.port || 9923}` : `from ${this.config.host || "any"}`;
    }

    get connection() {
        return this.conn;
    }

    start() {
        this.recalcEntries();
        this.conn.start();
    }

    stop() {
        if (this.refreshTimer) {
            clearTimeout(this.refreshTimer);
            this.refreshTimer = null;
        }
        if (this.repaintTimer) {
            clearTimeout(this.repaintTimer);
            this.repaintTimer = null;
        }
        if (this.conn.connected) {
            this.conn.sendLine("Clear");
        }
        this.conn.stop();
        this.conn.removeAllListeners();
    }

    // ---------------------------------------------------------------- status

    getStatus(): RawPanelStatus {
        let dst = this.findEntry(this.dstEntries, this.selectedDst);
        let src = this.armedSrc === "__disconnect" ? null : this.findEntry(this.srcEntries, this.armedSrc);
        return {
            id: this.config.id,
            connected: this.conn.connected,
            info: { ...this.conn.info },
            selectedDestination: dst ? dst.label : "",
            armedSource: this.armedSrc === "__disconnect" ? "(disconnect)" : src ? src.label : "",
            destinationPage: this.dstPage + 1,
            destinationPages: this.pageCount(this.config.destinations, this.dstEntries),
            sourcePage: this.srcPage + 1,
            sourcePages: this.pageCount(this.config.sources, this.srcEntries),
            lastTrigger: this.lastTrigger,
            lastError: this.lastError,
        };
    }

    private emitStatus() {
        this.emit("status", this.getStatus());
    }

    // ---------------------------------------------------------------- state input

    /** Called by the manager when the crosspoint state or preset tally changed. */
    stateChanged() {
        this.recalcEntries();
        this.scheduleRefresh();
    }

    identify(ms = 3000) {
        this.identifyUntil = Date.now() + ms;
        this.scheduleRefresh(0);
        setTimeout(() => this.scheduleRefresh(0), ms + 20);
    }

    private levelTypes(): string[] | null {
        switch (this.config.level) {
            case "video":
                return ["video"];
            case "audio":
                return ["audio"];
            case "data":
                return ["data"];
            default:
                return null;
        }
    }

    private recalcEntries() {
        let state = this.host.getState();
        let types = this.levelTypes() || ALL_TYPES;
        this.dstEntries = this.resolveBank(state, this.config.destinations, "receivers", types);
        this.srcEntries = this.resolveBank(state, this.config.sources, "senders", types);
        // Keep the page in range when the device list shrinks
        this.dstPage = Math.min(this.dstPage, this.pageCount(this.config.destinations, this.dstEntries) - 1);
        this.srcPage = Math.min(this.srcPage, this.pageCount(this.config.sources, this.srcEntries) - 1);
    }

    private resolveBank(
        state: CrosspointState,
        bank: RawPanelBank,
        direction: "senders" | "receivers",
        types: string[]
    ): Entry[] {
        let byDevice = new Map<string, CrosspointDevice>();
        let byFlow = new Map<string, { dev: CrosspointDevice; flow: CrosspointFlow }>();
        for (let dev of state.devices || []) {
            byDevice.set(dev.id, dev);
            for (let type of Object.keys(dev[direction])) {
                for (let flow of (dev[direction] as any)[type] as CrosspointFlow[]) {
                    byFlow.set(flow.id, { dev, flow });
                }
            }
        }

        let flowsOf = (dev: CrosspointDevice) => {
            let list: CrosspointFlow[] = [];
            for (let t of types) {
                for (let f of ((dev[direction] as any)[t] || []) as CrosspointFlow[]) {
                    list.push(f);
                }
            }
            return list;
        };

        let deviceEntry = (dev: CrosspointDevice): Entry => {
            let flows = flowsOf(dev);
            return {
                id: dev.id,
                address: "" + dev.num,
                title: "" + dev.num,
                label: dev.alias || dev.name,
                flowIds: new Set(flows.map((f) => f.id)),
                receivers: direction === "receivers" ? flows : [],
            };
        };

        let ids = bank.ids && bank.ids.length > 0 ? bank.ids : null;
        if (!ids) {
            return (state.devices || [])
                .filter((d) => d.available && !d.hidden && flowsOf(d).length > 0)
                .sort((a, b) => a.num - b.num)
                .map(deviceEntry);
        }

        let entries: Entry[] = [];
        for (let id of ids) {
            let dev = byDevice.get(id);
            if (dev) {
                entries.push(deviceEntry(dev));
                continue;
            }
            let ff = byFlow.get(id);
            if (ff) {
                let char = FLOW_TYPE_TO_CHAR[ff.flow.type] || "u";
                entries.push({
                    id,
                    address: `${ff.dev.num}.${char}${ff.flow.num}`,
                    title: `${ff.dev.num}.${char}${ff.flow.num}`,
                    label: `${ff.dev.alias || ff.dev.name} ${ff.flow.alias || ff.flow.name}`,
                    flowIds: new Set([ff.flow.id]),
                    receivers: direction === "receivers" ? [ff.flow] : [],
                });
                continue;
            }
            // Configured but currently not present: keep the slot so button positions stay stable.
            entries.push({ id, address: "", title: "--", label: "(offline)", flowIds: new Set(), receivers: [] });
        }
        return entries;
    }

    private pageCount(bank: RawPanelBank, entries: Entry[]) {
        let size = bank.buttons.length;
        if (size === 0) {
            return 1;
        }
        return Math.max(1, Math.ceil(entries.length / size));
    }

    private entryOnButton(bank: RawPanelBank, entries: Entry[], page: number, hwc: number): Entry | null {
        let idx = bank.buttons.indexOf(hwc);
        if (idx < 0) {
            return null;
        }
        return entries[page * bank.buttons.length + idx] || null;
    }

    private findEntry(entries: Entry[], id: string | null) {
        if (!id) {
            return null;
        }
        return entries.find((e) => e.id === id) || null;
    }

    /** Source entry ids currently feeding the destination entry (tally). */
    private routedSources(dst: Entry | null): Set<string> {
        let result = new Set<string>();
        if (!dst) {
            return result;
        }
        let connected = new Set<string>();
        for (let r of dst.receivers) {
            if (r.connectedFlowId) {
                connected.add(r.connectedFlowId);
            }
        }
        if (connected.size === 0) {
            return result;
        }
        for (let s of this.srcEntries) {
            for (let f of s.flowIds) {
                if (connected.has(f)) {
                    result.add(s.id);
                    break;
                }
            }
        }
        return result;
    }

    /** Label of what is currently routed to a destination entry (for its display). */
    private currentSourceLabel(dst: Entry): string {
        let routed = this.routedSources(dst);
        if (routed.size > 0) {
            let first = this.srcEntries.find((e) => routed.has(e.id));
            return first ? first.label : "";
        }
        if (dst.receivers.some((r) => r.connectedFlowId)) {
            return "(other)";
        }
        return dst.receivers.length > 0 ? "(none)" : "";
    }

    // ---------------------------------------------------------------- input

    private onTrigger(t: RawPanelTrigger) {
        this.lastTrigger = t.raw;
        this.emitStatus();
        if (t.action !== "Down" && t.action !== "Press") {
            return;
        }
        let c = this.config;
        let hwc = t.hwc;

        if (hwc && hwc === c.destinations.pageUp) {
            return this.changePage("dst", +1);
        }
        if (hwc && hwc === c.destinations.pageDown) {
            return this.changePage("dst", -1);
        }
        if (hwc && hwc === c.sources.pageUp) {
            return this.changePage("src", +1);
        }
        if (hwc && hwc === c.sources.pageDown) {
            return this.changePage("src", -1);
        }

        let dst = this.entryOnButton(c.destinations, this.dstEntries, this.dstPage, hwc);
        if (dst) {
            this.selectedDst = dst.id;
            this.armedSrc = null;
            this.scheduleRefresh(0);
            this.emitStatus();
            return;
        }

        let src = this.entryOnButton(c.sources, this.srcEntries, this.srcPage, hwc);
        if (src) {
            if (!this.selectedDst) {
                this.lastError = "Select a destination first.";
                this.emitStatus();
                return;
            }
            if (c.takeMode === "take") {
                // Pressing the armed source a second time commits, like a take.
                if (this.armedSrc === src.id) {
                    this.commit();
                } else {
                    this.armedSrc = src.id;
                    this.scheduleRefresh(0);
                    this.emitStatus();
                }
            } else {
                this.armedSrc = src.id;
                this.commit();
            }
            return;
        }

        if (hwc && hwc === c.take) {
            return this.commit();
        }
        if (hwc && hwc === c.clear) {
            this.armedSrc = null;
            this.scheduleRefresh(0);
            this.emitStatus();
            return;
        }
        if (hwc && hwc === c.disconnect) {
            if (!this.selectedDst) {
                return;
            }
            this.armedSrc = "__disconnect";
            if (c.takeMode !== "take") {
                this.commit();
            } else {
                this.scheduleRefresh(0);
                this.emitStatus();
            }
            return;
        }

        let preset = c.presets.find((p) => p.hwc === hwc);
        if (preset && preset.presetId) {
            this.host
                .recallPreset(preset.presetId)
                .then(() => {
                    this.lastError = "";
                    this.emitStatus();
                })
                .catch((e: any) => {
                    this.lastError = "Preset recall failed: " + (e && e.message ? e.message : e);
                    this.host.log("error", `Raw Panel "${c.name}": ${this.lastError}`);
                    this.emitStatus();
                });
        }
    }

    private changePage(which: "dst" | "src", delta: number) {
        if (which === "dst") {
            let n = this.pageCount(this.config.destinations, this.dstEntries);
            this.dstPage = (this.dstPage + delta + n) % n;
        } else {
            let n = this.pageCount(this.config.sources, this.srcEntries);
            this.srcPage = (this.srcPage + delta + n) % n;
        }
        this.scheduleRefresh(0);
        this.emitStatus();
    }

    private commit() {
        let dst = this.findEntry(this.dstEntries, this.selectedDst);
        if (!dst || !this.armedSrc) {
            return;
        }
        if (!dst.address) {
            this.lastError = "Destination is offline.";
            this.emitStatus();
            return;
        }
        let source = "__disconnect";
        if (this.armedSrc !== "__disconnect") {
            let src = this.findEntry(this.srcEntries, this.armedSrc);
            if (!src || !src.address) {
                this.lastError = "Source is offline.";
                this.emitStatus();
                return;
            }
            source = src.address;
        }
        this.armedSrc = null;
        this.scheduleRefresh(0);
        let label = `${source} > ${dst.address}`;
        this.host
            .route(source, dst.address, this.levelTypes())
            .then((result: any) => {
                let failed = (result && Array.isArray(result.connections) ? result.connections : []).filter(
                    (c: any) => c && c.status === "failed"
                );
                if (failed.length > 0) {
                    this.lastError = `Route ${label}: ${failed.length} connection(s) failed.`;
                    this.host.log("error", `Raw Panel "${this.config.name}": ${this.lastError}`);
                } else {
                    this.lastError = "";
                }
                this.emitStatus();
            })
            .catch((e: any) => {
                this.lastError = `Route ${label} failed: ` + (e && e.message ? e.message : e);
                this.host.log("error", `Raw Panel "${this.config.name}": ${this.lastError}`);
                this.emitStatus();
            });
    }

    // ---------------------------------------------------------------- feedback

    private scheduleRefresh(delay = 50) {
        if (this.refreshTimer) {
            if (delay > 0) {
                return;
            }
            clearTimeout(this.refreshTimer);
        }
        this.refreshTimer = setTimeout(() => {
            this.refreshTimer = null;
            this.refresh();
        }, delay);
    }

    private repaintTimer: NodeJS.Timeout | null = null;

    /**
     * Forget what we think the panel shows and paint everything again. Coalesced, because a
     * connect is usually followed by a burst of map= lines that would trigger a second repaint.
     */
    repaint() {
        if (this.repaintTimer) {
            return;
        }
        this.repaintTimer = setTimeout(() => {
            this.repaintTimer = null;
            this.doRepaint();
        }, 150);
    }

    private doRepaint() {
        this.sent.clear();
        if (this.conn.connected) {
            this.conn.sendLine("Clear");
        }
        this.recalcEntries();
        this.scheduleRefresh(0);
    }

    /** Compute the desired feedback for every managed HWC. Exposed for tests. */
    computeFeedback(): Map<number, HwcFeedback> {
        let c = this.config;
        let out = new Map<number, HwcFeedback>();
        let identify = Date.now() < this.identifyUntil;

        let dst = this.findEntry(this.dstEntries, this.selectedDst);
        let routed = this.routedSources(dst);

        // Destinations
        c.destinations.buttons.forEach((hwc, i) => {
            let e = this.dstEntries[this.dstPage * c.destinations.buttons.length + i];
            if (!e) {
                out.set(hwc, { state: LED_OFF, color: C_WHITE, text: buildHwcText("", "", "") });
                return;
            }
            let selected = e.id === this.selectedDst;
            out.set(hwc, {
                state: !e.address ? LED_OFF : selected ? LED_ON : LED_DIM,
                color: C_AMBER,
                text: buildHwcText("DST " + e.title, e.label, e.address ? this.currentSourceLabel(e) : ""),
            });
        });

        // Sources
        c.sources.buttons.forEach((hwc, i) => {
            let e = this.srcEntries[this.srcPage * c.sources.buttons.length + i];
            if (!e) {
                out.set(hwc, { state: LED_OFF, color: C_WHITE, text: buildHwcText("", "", "") });
                return;
            }
            let state = !e.address ? LED_OFF : LED_DIM;
            let color = C_WHITE;
            if (e.address && routed.has(e.id)) {
                state = LED_ON;
                color = C_GREEN;
            }
            if (e.address && this.armedSrc === e.id) {
                state = LED_ON | BLINK_FAST;
                color = C_YELLOW;
            }
            out.set(hwc, { state, color, text: buildHwcText("SRC " + e.title, e.label, "") });
        });

        // Paging
        let pageBtn = (hwc: number, pages: number, label: string) => {
            if (hwc) {
                out.set(hwc, { state: pages > 1 ? LED_DIM : LED_OFF, color: C_WHITE, text: buildHwcText(label, "", "") });
            }
        };
        let dstPages = this.pageCount(c.destinations, this.dstEntries);
        let srcPages = this.pageCount(c.sources, this.srcEntries);
        pageBtn(c.destinations.pageUp, dstPages, `DST ${this.dstPage + 1}/${dstPages}`);
        pageBtn(c.destinations.pageDown, dstPages, `DST ${this.dstPage + 1}/${dstPages}`);
        pageBtn(c.sources.pageUp, srcPages, `SRC ${this.srcPage + 1}/${srcPages}`);
        pageBtn(c.sources.pageDown, srcPages, `SRC ${this.srcPage + 1}/${srcPages}`);

        // Take / clear / disconnect
        let armed = !!this.armedSrc && !!dst;
        if (c.take) {
            out.set(c.take, {
                state: armed ? LED_ON | BLINK_FAST : LED_DIM,
                color: C_RED,
                text: buildHwcText("TAKE", armed ? "armed" : "", ""),
            });
        }
        if (c.clear) {
            out.set(c.clear, { state: armed ? LED_ON : LED_DIM, color: C_WHITE, text: buildHwcText("CLEAR", "", "") });
        }
        if (c.disconnect) {
            out.set(c.disconnect, {
                state: this.armedSrc === "__disconnect" ? LED_ON | BLINK_FAST : dst ? LED_DIM : LED_OFF,
                color: C_RED,
                text: buildHwcText("DISCONNECT", "", ""),
            });
        }

        // Presets
        let active = new Set(this.host.getActivePresets());
        for (let p of c.presets) {
            if (!p.hwc) {
                continue;
            }
            let name = p.presetId ? this.host.getPresetName(p.presetId) : null;
            out.set(p.hwc, {
                state: !name ? LED_OFF : active.has(p.presetId) ? LED_ON : LED_DIM,
                color: C_BLUE,
                text: buildHwcText("PRESET", name || "(missing)", active.has(p.presetId) ? "active" : ""),
            });
        }

        if (identify) {
            for (let [hwc, f] of out) {
                out.set(hwc, { state: LED_ON | BLINK_SLOW, color: C_CYAN, text: f.text });
            }
        }
        return out;
    }

    private refresh() {
        if (!this.conn.connected) {
            return;
        }
        let lines: string[] = [];
        for (let [hwc, f] of this.computeFeedback()) {
            let prev = this.sent.get(hwc) || {};
            if (prev.state !== f.state) {
                lines.push(`HWC#${hwc}=${f.state}`);
            }
            if (prev.color !== f.color || prev.state !== f.state) {
                // Colors only apply while the state is On/Dimmed, so resend after state changes.
                lines.push(`HWCc#${hwc}=${f.color}`);
            }
            if (f.text !== null && prev.text !== f.text) {
                lines.push(`HWCt#${hwc}=${f.text}`);
            }
            this.sent.set(hwc, { state: f.state, color: f.color, text: f.text === null ? prev.text : f.text });
        }
        if (lines.length > 0) {
            this.conn.sendLines(lines);
        }
    }
}
