/*
    NMOS Crosspoint
    Preset / Snapshot management

    Design notes:
    - Presets are stored keyed by each flow's *id* (e.g. "nmos_<uuid>"), never by the
      device/flow "num" used in crosspoint addressing ("3.v2"-style). The `num` values are
      session/order-based and can be reassigned when a device drops out and rejoins or when
      the operator reorders the panel, whereas `id` is the stable NMOS (or local device)
      identity. Presets are resolved to a `num`-based address only at recall time.
    - ABSOLUTE preset: captures the connection state of every known receiver at save time,
      including receivers that were disconnected (stored with sourceId:""). Recalling an
      absolute preset re-asserts the entire routing state, including disconnecting things
      that were disconnected when it was captured.
    - RELATIVE preset: captures only the receivers explicitly passed in via `receiverIds`
      (a "scene" that changes just those destinations and leaves everything else alone).
    - Recall never throws or silently drops an endpoint that no longer exists: it returns
      the connections it *can* make plus a list of human-readable warnings for the ones it
      can't, so the caller can surface that to the operator instead of the request quietly
      doing less than expected.
*/

import { SyncObject } from "./SyncServer/syncObject";
import { SyncLog } from "./syncLog";
import { CrosspointState, FLOW_TYPE_TO_CHAR } from "./crosspointAbstraction";

const fs = require("fs");

export interface PresetConnection {
    destinationId: string;
    destinationLabel: string;
    sourceId: string;       // "" means "disconnected" at capture time
    sourceLabel: string;
}

export interface Preset {
    id: string;
    name: string;
    type: "absolute" | "relative";
    connections: PresetConnection[];
    createdAt: number;
    updatedAt: number;
}

interface PresetFileState {
    presets: { [id: string]: Preset };
}

interface ResolvedConnection {
    source: string;
    destination: string;
}

interface FlowIndexEntry {
    address: string;
    label: string;
    available: boolean;
}

export interface PresetDiffEntry {
    destinationId: string;
    destinationLabel: string;
    fromLabel: string;
    toLabel: string;
    status: "change" | "unchanged" | "missing";
    reason?: string;
}

export interface PresetStatus {
    /** ids of presets whose every connection matches the live routing right now */
    active: string[];
    lastRecalled: { id: string; name: string; at: number } | null;
}

export class PresetManager {
    public static instance: PresetManager | null = null;

    public syncPresets: SyncObject;
    public syncPresetStatus: SyncObject;

    private state: PresetFileState = { presets: {} };
    private status: PresetStatus = { active: [], lastRecalled: null };
    private lastCrosspointState: CrosspointState | null = null;

    // Listeners for status changes (used by control panels for preset tally).
    private statusListeners: ((status: PresetStatus) => void)[] = [];

    constructor() {
        if (PresetManager.instance == null) {
            PresetManager.instance = this;
        }
        this.load();
        this.syncPresets = new SyncObject("presets", this.list());
        this.syncPresetStatus = new SyncObject("presetStatus", this.status);
    }

    onStatusChange(listener: (status: PresetStatus) => void) {
        this.statusListeners.push(listener);
    }

    private listListeners: (() => void)[] = [];
    /** Called after any preset was saved, renamed, deleted or imported. */
    onListChange(listener: () => void) {
        this.listListeners.push(listener);
    }

    getStatus(): PresetStatus {
        return this.status;
    }

    /**
     * Recompute which presets are currently "active" (fully matching the live routing).
     * Called on every crosspoint state change; cost is O(receivers + stored connections).
     */
    updateStatus(crosspointState: CrosspointState | null = this.lastCrosspointState) {
        if (!crosspointState) {
            return;
        }
        this.lastCrosspointState = crosspointState;
        const { receiverIndex } = this.buildFlowIndex(crosspointState);
        let active: string[] = [];
        for (let p of this.list()) {
            if (p.connections.length == 0) {
                continue;
            }
            let match = true;
            for (let c of p.connections) {
                let r = receiverIndex[c.destinationId];
                if (!r || (r.connectedFlowId || "") !== (c.sourceId || "")) {
                    match = false;
                    break;
                }
            }
            if (match) {
                active.push(p.id);
            }
        }
        let changed = active.join(",") !== this.status.active.join(",");
        if (changed) {
            this.status = { ...this.status, active };
            this.publishStatus();
        }
    }

    private publishStatus() {
        this.syncPresetStatus.setState(this.status);
        for (let l of this.statusListeners) {
            try {
                l(this.status);
            } catch (e) {
                SyncLog.log("error", "Presets", "Preset status listener failed.", e);
            }
        }
    }

    markRecalled(id: string) {
        let p = this.get(id);
        if (!p) {
            return;
        }
        this.status = { ...this.status, lastRecalled: { id, name: p.name, at: Date.now() } };
        this.publishStatus();
    }

    private load() {
        try {
            let raw = fs.readFileSync("./state/presets.json");
            this.state = JSON.parse(raw);
            if (!this.state || typeof this.state.presets !== "object") {
                throw new Error("malformed presets.json");
            }
        } catch (e) {
            SyncLog.log(
                "warning",
                "Presets",
                "No usable ./state/presets.json found, starting with an empty preset list.",
                null
            );
            this.state = { presets: {} };
        }
    }

    private persist() {
        try {
            if (!fs.existsSync("./state")) {
                fs.mkdirSync("./state");
            }
            // Write to a temp file and rename, so a crash mid-write can never leave a
            // truncated presets.json behind.
            fs.writeFileSync("./state/presets.json.tmp", JSON.stringify(this.state, null, 2));
            fs.renameSync("./state/presets.json.tmp", "./state/presets.json");
        } catch (e) {
            // This one we do NOT swallow silently: a preset the operator thinks is saved
            // but isn't is exactly the kind of failure that erodes trust in the tool.
            SyncLog.log("error", "Presets", "Failed to write ./state/presets.json - preset NOT durably saved.", e);
            throw e;
        }
    }

    private pushSync() {
        this.syncPresets.setState(this.list());
        this.updateStatus();
        for (let l of this.listListeners) {
            try {
                l();
            } catch (e) {
                SyncLog.log("error", "Presets", "Preset list listener failed.", e);
            }
        }
    }

    list(): Preset[] {
        return Object.values(this.state.presets).sort((a, b) => a.name.localeCompare(b.name));
    }

    get(id: string): Preset | null {
        return this.state.presets[id] || null;
    }

    private buildFlowIndex(crosspointState: CrosspointState) {
        let senderIndex: { [id: string]: FlowIndexEntry } = {};
        let receiverIndex: { [id: string]: FlowIndexEntry & { connectedFlowId: string } } = {};

        for (let dev of crosspointState.devices) {
            for (let type of Object.keys(dev.senders)) {
                for (let flow of (dev.senders as any)[type]) {
                    senderIndex[flow.id] = {
                        address: `${dev.num}.${FLOW_TYPE_TO_CHAR[type] || "u"}${flow.num}`,
                        label: `${dev.alias || dev.name} / ${flow.alias || flow.name}`,
                        available: dev.available !== false && flow.available !== false,
                    };
                }
            }
            for (let type of Object.keys(dev.receivers)) {
                for (let flow of (dev.receivers as any)[type]) {
                    receiverIndex[flow.id] = {
                        address: `${dev.num}.${FLOW_TYPE_TO_CHAR[type] || "u"}${flow.num}`,
                        label: `${dev.alias || dev.name} / ${flow.alias || flow.name}`,
                        available: dev.available !== false && flow.available !== false,
                        connectedFlowId: flow.connectedFlowId,
                    };
                }
            }
        }
        return { senderIndex, receiverIndex };
    }

    save(
        name: string,
        type: "absolute" | "relative",
        crosspointState: CrosspointState,
        receiverIds?: string[],
        existingId?: string
    ): Preset {
        if (!name || !name.trim()) {
            throw new Error("Preset name must not be empty.");
        }
        const { senderIndex, receiverIndex } = this.buildFlowIndex(crosspointState);

        let targetIds: string[];
        if (type === "absolute") {
            // Offline receivers have no meaningful routing; storing them would disconnect
            // them on recall once they come back.
            targetIds = Object.keys(receiverIndex).filter((id) => receiverIndex[id].available);
        } else {
            targetIds = (receiverIds || []).filter((id) => receiverIndex.hasOwnProperty(id));
            if (targetIds.length === 0) {
                throw new Error("Relative preset needs at least one selected receiver.");
            }
        }

        let connections: PresetConnection[] = targetIds.map((id) => {
            let r = receiverIndex[id];
            return {
                destinationId: id,
                destinationLabel: r.label,
                sourceId: r.connectedFlowId || "",
                sourceLabel: !r.connectedFlowId
                    ? "(disconnected)"
                    : senderIndex[r.connectedFlowId]
                    ? senderIndex[r.connectedFlowId].label
                    : r.connectedFlowId,
            };
        });

        let id = existingId && this.state.presets[existingId] ? existingId : this.generateId();
        let now = Date.now();
        let preset: Preset = {
            id,
            name: name.trim(),
            type,
            connections,
            createdAt: this.state.presets[id] ? this.state.presets[id].createdAt : now,
            updatedAt: now,
        };

        this.state.presets[id] = preset;
        this.persist();
        this.pushSync();
        SyncLog.log(
            "info",
            "Presets",
            `Saved ${type} preset "${preset.name}" (${connections.length} connection${connections.length === 1 ? "" : "s"}).`,
            null
        );
        return preset;
    }

    delete(id: string) {
        if (this.state.presets[id]) {
            let name = this.state.presets[id].name;
            delete this.state.presets[id];
            this.persist();
            this.pushSync();
            SyncLog.log("info", "Presets", `Deleted preset "${name}".`, null);
        }
    }

    rename(id: string, name: string) {
        if (this.state.presets[id] && name && name.trim()) {
            this.state.presets[id].name = name.trim();
            this.state.presets[id].updatedAt = Date.now();
            this.persist();
            this.pushSync();
        }
    }

    /**
     * Resolve a stored preset against the *current* crosspoint state.
     * Never throws for missing endpoints - returns what it can apply plus warnings
     * for anything it can't, so callers can decide how to surface partial application.
     *
     * With skipUnchanged (default for recall), destinations that already carry the stored
     * source are left out, so a recall only PATCHes receivers that actually change. This
     * avoids needless re-activation glitches on receivers that are already correct.
     */
    resolve(
        id: string,
        crosspointState: CrosspointState,
        skipUnchanged: boolean = false
    ): { multiple: ResolvedConnection[]; warnings: string[]; presetName: string | null; unchanged: number } {
        let preset = this.get(id);
        if (!preset) {
            return { multiple: [], warnings: [`Preset with id "${id}" does not exist.`], presetName: null, unchanged: 0 };
        }

        const { senderIndex, receiverIndex } = this.buildFlowIndex(crosspointState);
        let multiple: ResolvedConnection[] = [];
        let warnings: string[] = [];
        let unchanged = 0;

        for (let c of preset.connections) {
            let dst = receiverIndex[c.destinationId];
            if (!dst) {
                warnings.push(`Destination "${c.destinationLabel}" is no longer present, skipped.`);
                continue;
            }
            if (!dst.available) {
                warnings.push(`Destination "${c.destinationLabel}" is offline, skipped.`);
                continue;
            }
            if (skipUnchanged && (dst.connectedFlowId || "") === (c.sourceId || "")) {
                unchanged++;
                continue;
            }
            if (!c.sourceId) {
                multiple.push({ source: "__disconnect", destination: dst.address });
                continue;
            }
            let src = senderIndex[c.sourceId];
            if (src && !src.available) {
                warnings.push(`Source "${c.sourceLabel}" for destination "${c.destinationLabel}" is offline, skipped.`);
                continue;
            }
            if (!src) {
                warnings.push(
                    `Source "${c.sourceLabel}" for destination "${c.destinationLabel}" is no longer present, skipped.`
                );
                continue;
            }
            multiple.push({ source: src.address, destination: dst.address });
        }

        return { multiple, warnings, presetName: preset.name, unchanged };
    }

    /** Dry run: what would a recall change right now? */
    diff(id: string, crosspointState: CrosspointState): { presetName: string; entries: PresetDiffEntry[] } | null {
        let preset = this.get(id);
        if (!preset) {
            return null;
        }
        const { senderIndex, receiverIndex } = this.buildFlowIndex(crosspointState);
        let labelOf = (flowId: string) =>
            !flowId ? "(disconnected)" : senderIndex[flowId] ? senderIndex[flowId].label : flowId;

        let entries: PresetDiffEntry[] = preset.connections.map((c) => {
            let dst = receiverIndex[c.destinationId];
            if (!dst) {
                return {
                    destinationId: c.destinationId,
                    destinationLabel: c.destinationLabel,
                    fromLabel: "",
                    toLabel: c.sourceLabel,
                    status: "missing",
                    reason: "destination not present",
                };
            }
            if (!dst.available) {
                return {
                    destinationId: c.destinationId,
                    destinationLabel: dst.label,
                    fromLabel: "",
                    toLabel: c.sourceLabel,
                    status: "missing",
                    reason: "destination offline",
                };
            }
            if (c.sourceId && (!senderIndex[c.sourceId] || !senderIndex[c.sourceId].available)) {
                return {
                    destinationId: c.destinationId,
                    destinationLabel: dst.label,
                    fromLabel: labelOf(dst.connectedFlowId),
                    toLabel: c.sourceLabel,
                    status: "missing",
                    reason: senderIndex[c.sourceId] ? "source offline" : "source not present",
                };
            }
            let same = (dst.connectedFlowId || "") === (c.sourceId || "");
            return {
                destinationId: c.destinationId,
                destinationLabel: dst.label,
                fromLabel: labelOf(dst.connectedFlowId),
                toLabel: labelOf(c.sourceId),
                status: same ? "unchanged" : "change",
            };
        });
        return { presetName: preset.name, entries };
    }

    duplicate(id: string, name?: string): Preset {
        let src = this.get(id);
        if (!src) {
            throw new Error(`Preset with id "${id}" does not exist.`);
        }
        let now = Date.now();
        let copy: Preset = {
            ...JSON.parse(JSON.stringify(src)),
            id: this.generateId(),
            name: (name && name.trim()) || src.name + " (copy)",
            createdAt: now,
            updatedAt: now,
        };
        this.state.presets[copy.id] = copy;
        this.persist();
        this.pushSync();
        return copy;
    }

    exportAll(): { version: number; exportedAt: number; presets: Preset[] } {
        return { version: 1, exportedAt: Date.now(), presets: this.list() };
    }

    /**
     * Import presets from an export. mode "merge" keeps existing presets and overwrites
     * ones with the same id; "replace" drops everything first. Invalid entries are skipped
     * and reported, never half-imported.
     */
    import(data: any, mode: "merge" | "replace" = "merge"): { imported: number; skipped: string[] } {
        let list: any[] = Array.isArray(data) ? data : data && Array.isArray(data.presets) ? data.presets : null;
        if (!list) {
            throw new Error("Import data must be an export object or an array of presets.");
        }
        let skipped: string[] = [];
        let valid: Preset[] = [];
        for (let p of list) {
            if (
                !p ||
                typeof p.name !== "string" ||
                (p.type !== "absolute" && p.type !== "relative") ||
                !Array.isArray(p.connections) ||
                p.connections.some((c: any) => !c || typeof c.destinationId !== "string")
            ) {
                skipped.push(p && p.name ? String(p.name) : "(unnamed)");
                continue;
            }
            let now = Date.now();
            valid.push({
                id: typeof p.id === "string" && p.id ? p.id : this.generateId(),
                name: p.name,
                type: p.type,
                connections: p.connections.map((c: any) => ({
                    destinationId: c.destinationId,
                    destinationLabel: String(c.destinationLabel || c.destinationId),
                    sourceId: String(c.sourceId || ""),
                    sourceLabel: String(c.sourceLabel || c.sourceId || "(disconnected)"),
                })),
                createdAt: typeof p.createdAt === "number" ? p.createdAt : now,
                updatedAt: typeof p.updatedAt === "number" ? p.updatedAt : now,
            });
        }
        if (mode === "replace") {
            this.state.presets = {};
        }
        for (let p of valid) {
            this.state.presets[p.id] = p;
        }
        this.persist();
        this.pushSync();
        SyncLog.log("info", "Presets", `Imported ${valid.length} preset(s) (${mode}), skipped ${skipped.length}.`, null);
        return { imported: valid.length, skipped };
    }

    private generateId(): string {
        return "preset_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8);
    }
}
