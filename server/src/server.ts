/* 
    NMOS Crosspoint
    Copyright (C) 2021 Johannes Grieb
*/


const fs = require("fs");

import {MdnsService} from "./lib/mdnsService"

import { SyncLog } from "./lib/syncLog";


import { NmosRegistryConnector } from "./lib/nmosConnector";
import { WebsocketClient } from "./lib/SyncServer/websocketClient";

import { WebsocketSyncServer } from "./lib/SyncServer/websocketSyncServer";
import { CrosspointAbstraction } from "./lib/crosspointAbstraction";
import { Topology } from "./lib/topology";
import { MediaDevices } from "./lib/mediaDevices";
import { SyncObject } from "./lib/SyncServer/syncObject";
import { parseSettings } from "./lib/parseSettings";
import { PresetManager } from "./lib/presets";
import { RawPanelManager } from "./lib/rawPanel/rawPanelManager";
import { IntegratedRegistry } from "./lib/registry/integratedRegistry";
import * as http from "http";
import * as https from "https";
import axios from "axios";




const uiConfig = {
    "disabledModules":{
        "core":[]
    }
};


// HTTP to NMOS devices and registries: no keep-alive, bounded sockets per host.
// Node >= 19 keeps every connection alive by default; bursts of parallel requests then left
// dozens of idle connections open per device (154 to one node in testing) until the device's
// small web server stopped answering. maxSockets (per host) additionally protects small
// embedded web servers from bursts; settings.nmos.maxConnectionsPerDevice (default 4).
// (Connections themselves are serialized per device in CrosspointAbstraction.)
function configureHttpAgents(perDevice:number){
    axios.defaults.httpAgent = new http.Agent({ keepAlive: false, maxSockets: perDevice });
    axios.defaults.httpsAgent = new https.Agent({ keepAlive: false, maxSockets: perDevice });
}
configureHttpAgents(4);

const log = new SyncLog();
SyncLog.log("info", "Process", "Server Startup.");

let settings: any = {};
try {
    let rawFile = fs.readFileSync("./config/settings.json");
    let tempSettings = JSON.parse(rawFile);
    settings = parseSettings(tempSettings);
} catch (e) {
    SyncLog.log("error", "Settings", "Error while reading file: ./config/settings.json", e);
    SyncLog.log("error", "Settings", "Can not run without Configuration...");
    process.exit();
}

if(settings.nmos && typeof settings.nmos.maxConnectionsPerDevice == "number" && settings.nmos.maxConnectionsPerDevice >= 1){
    configureHttpAgents(Math.floor(settings.nmos.maxConnectionsPerDevice));
}

if(settings.hasOwnProperty("logOutput")){
    log.setOutput(settings.logOutput);
}

let serverPort = 80;
let serverAddress = "0.0.0.0";

let modDisabled:string[]=[];

let mdns = new MdnsService(settings);
try{
    if(settings.hasOwnProperty("disabledModules") && settings.disabledModules.hasOwnProperty("core")){
        uiConfig.disabledModules.core = settings.disabledModules.core;
        settings.disabledModules.core.forEach((m)=>{
            let name = ""+m;
            modDisabled.push(name);
        });
    }
}catch(e){}

try{
    if(settings.hasOwnProperty('server') && settings.server.hasOwnProperty('port')){
        let serverPortTemp = parseInt(settings.server.port);
        if(serverPortTemp > 0 && serverPortTemp < 65536){
            serverPort = serverPortTemp;
        }else{
            throw new Error("Settings server port not a usable number.")
        }
    }else{
        throw new Error("Settings server port not a usable number.")
    }
}catch(e:any){
    SyncLog.log("error", "Settings", "Can not read Server Port from settings. Default to "+serverPort+".", e);
}

try{
    if(settings.hasOwnProperty('server') && settings.server.hasOwnProperty('address')){
        let serverAddressTemp = parseInt(settings.server.address);
    }else{
        throw new Error("Settings server address not a usable.");
    }
}catch(e:any){
    SyncLog.log("error", "Settings", "Can not read Server Address from settings. Default to "+serverAddress+".", e);
}

WebsocketSyncServer.init(serverAddress, serverPort);
let server = WebsocketSyncServer.getInstance();
let users:any = null;
try {
    let rawFile = fs.readFileSync("./config/users.json");
    users = JSON.parse(rawFile);
} catch (e) {
    SyncLog.log("error", "Server", "Error while reading file: ./config/users.json", e);
}
if(users){
    server?.relaodAuthData(users);
}





server?.addSyncObject("log","global",log);

server?.addRoute("POST", "log", "global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        log.getSearch(postData)
            .then((data) => resolve({message:200, data:data}))
            .catch((m) => reject(m));
    });
});



// TODO.... load dynamic....
const mediaDevices = new MediaDevices(settings);

const crosspoint = new CrosspointAbstraction(settings);
const nmosConnector = new NmosRegistryConnector(settings);
const presetManager = new PresetManager();

// ---------------------------------------------------------------- integrated NMOS registry
// nmos-cpp runs as a supervised child process; the crosspoint talks to it directly on its
// local address. Settings come from the Settings page (state/registry.json), first-run
// defaults from settings.json "integratedRegistry". NMOS_INTEGRATED_REGISTRY=false disables it.
const integratedRegistry = new IntegratedRegistry(settings.integratedRegistry);
if (process.env.NMOS_INTEGRATED_REGISTRY === "false") {
    integratedRegistry.update({ enabled: false });
}

function applyIntegratedRegistryTarget(){
    let s = integratedRegistry.getSettings();
    // Not installed (e.g. running without Docker): fall back to static / mDNS registries
    // instead of connecting to nothing.
    if (s.enabled && integratedRegistry.getStatus().state !== "not_installed") {
        let ep = integratedRegistry.getLocalEndpoint();
        // Must run in the same tick as the connector constructor, before static registries
        // are added, so an exclusive integrated registry is never mixed with others.
        nmosConnector.setIntegratedRegistry({ ip: ep.ip, port: ep.port, exclusive: s.exclusive });
    } else {
        nmosConnector.setIntegratedRegistry(null);
    }
}
applyIntegratedRegistryTarget();
integratedRegistry.on("settingsChanged", () => applyIntegratedRegistryTarget());

// mDNS check that devices can discover the integrated registry (see IntegratedRegistry).
let advertisementWaiters: { port: number; resolve: (seen: boolean) => void }[] = [];
MdnsService.registerHook((response:any) => {
    for (let rec of [...(response.answers || []), ...(response.additionals || [])]) {
        if (rec.type == "SRV" && /_nmos-register\._tcp/.test(rec.name) && rec.data) {
            for (let w of advertisementWaiters.filter((w) => w.port == rec.data.port)) {
                w.resolve(true);
            }
            advertisementWaiters = advertisementWaiters.filter((w) => w.port != rec.data.port);
        }
    }
});
integratedRegistry.advertisementProbe = (port:number) => new Promise((resolve) => {
    let waiter = { port, resolve };
    advertisementWaiters.push(waiter);
    setTimeout(() => {
        advertisementWaiters = advertisementWaiters.filter((w) => w !== waiter);
        resolve(false);
    }, 4000);
    try {
        MdnsService.query({ questions: [{ name: "_nmos-register._tcp.local", type: "PTR", class: "IN" }] });
    } catch (e) {
        resolve(false);
    }
});
// Follow registry state: e.g. "not_installed" falls back to static / mDNS registries.
integratedRegistry.on("state", () => applyIntegratedRegistryTarget());
// Registry (re)started and answering: re-subscribe immediately instead of waiting for back-off.
integratedRegistry.on("ready", () => {
    let ep = integratedRegistry.getLocalEndpoint();
    nmosConnector.reconnectNow(ep.ip, ep.port);
});
integratedRegistry.start();
applyIntegratedRegistryTarget();

let shuttingDown = false;
function shutdown(signal:string){
    if (shuttingDown) return;
    shuttingDown = true;
    SyncLog.log("info", "Process", "Shutting down (" + signal + ").");
    integratedRegistry.stop().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 4000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("exit", () => integratedRegistry.killNow());

// A routing server must not go down (taking the integrated registry with it) because one
// timer callback threw. Log loudly and keep serving.
process.on("uncaughtException", (e) => {
    SyncLog.log("error", "Process", "Uncaught exception: " + (e && e.message), { stack: e && e.stack });
});
process.on("unhandledRejection", (e:any) => {
    SyncLog.log("error", "Process", "Unhandled promise rejection: " + (e && e.message ? e.message : e), { stack: e && e.stack });
});




server.addSyncObject("nmos","global",nmosConnector.syncNmos);
server.addSyncObject("nmosConnectionState","global",nmosConnector.syncConnectionState);
server.addSyncObject("integratedRegistry","global",integratedRegistry.syncRegistry);

// postData: partial IntegratedRegistrySettings. Validated, persisted, registry restarted if needed.
server.addRoute("POST", "registrySettings","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        try{
            resolve({message:200, data:integratedRegistry.update(postData)});
        }catch(e){
            reject({message:e.message});
        }
    });
});

server.addRoute("POST", "registryRestart","global", (client: WebsocketClient, query:string[], postData: any) => {
    return integratedRegistry.restart("requested from UI").then(()=>({message:200}));
});

server.addSyncObject("crosspoint","global",crosspoint.syncCrosspoint);

server.addSyncObject("presets","global",presetManager.syncPresets);
server.addSyncObject("presetStatus","global",presetManager.syncPresetStatus);

// Keep preset tally ("which presets match the live routing") up to date.
crosspoint.onStateChange((state)=>presetManager.updateStatus(state));

/**
 * Recall a preset. Shared by the UI route and control panels.
 * By default only destinations that actually change are PATCHed (force=true re-asserts all).
 */
function recallPreset(id:string, force:boolean=false):Promise<any>{
    return new Promise((resolve, reject) => {
        let resolved = presetManager.resolve(id, crosspoint.crosspointState, !force);
        if(resolved.presetName == null){
            reject({message:resolved.warnings.join(" ")});
            return;
        }
        if(resolved.multiple.length === 0){
            if(resolved.unchanged > 0){
                presetManager.markRecalled(id);
                resolve({message:200, data:{connections:[], unchanged:resolved.unchanged}, warnings:resolved.warnings});
                return;
            }
            reject({message:"Preset \""+resolved.presetName+"\" has no connections that still resolve against the current crosspoint state."});
            return;
        }
        crosspoint
            .makeConnection({multiple: resolved.multiple, preview:false})
            .then((data:any) => {
                presetManager.markRecalled(id);
                data.unchanged = resolved.unchanged;
                resolve({message:200, data:data, warnings:resolved.warnings});
            })
            .catch((m) => reject(m));
    });
}


let topology:Topology|null = null;
if(modDisabled.includes("topology")){
    SyncLog.info("server", "disabling module topology");
}else{
    topology = new Topology();
}


const uiConfigSync: SyncObject = new SyncObject("uiconfig", uiConfig);
server?.addSyncObject("uiconfig","public",uiConfigSync);





server?.addRoute("GET", "flowInfo","global" , (client: WebsocketClient, query:string[]) => {
    return new Promise((resolve, reject) => {
        let flowId = query[0];
        if(flowId){
            let flow = crosspoint.getFlowInfo(flowId);
            if(flow){
                resolve({message:200, data:flow});
            }else{
                reject("flow not found");
            }
        }else{
            reject("missing flow Id");
        }
        
    });
});

server?.addRoute("POST", "makeconnection","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        crosspoint
            .makeConnection(postData)
            .then((data) => resolve({message:200, data:data}))
            .catch((m) => reject(m));
    });
});

server?.addRoute("POST", "changealias","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        crosspoint
            .changeAlias(postData.id, postData.alias)
            .then((m) => resolve(m))
            .catch((m) => reject(m));
    });
});

server?.addRoute("POST", "enableFlow","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        crosspoint
            .enableFlow(postData.id, false)
            .then((m) => resolve(m))
            .catch((m) => reject(m));
    });
});

server?.addRoute("POST", "disableFlow","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        crosspoint
            .enableFlow(postData.id, true)
            .then((m) => resolve(m))
            .catch((m) => reject(m));
    });
});


server?.addRoute("POST", "setMulticast","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        crosspoint
            .setMulticast(postData.id, postData.data)
            .then((m) => resolve(m))
            .catch((m) => reject(m));
    });
});





server?.addRoute("POST", "togglehidden","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        crosspoint
            .toggleHidden(postData.id)
            .then((m) => resolve(m))
            .catch((m) => reject(m));
    });
});



// Crosspoint editor
server?.addRoute("POST", "crosspoint","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        crosspoint
            .crosspointApi(postData)
            .then((m) => resolve(m))
            .catch((m) => reject(m));
    });
});


// Presets / Snapshots
//
// postData for presetSave:
//   { name: string, type: "absolute" | "relative", receiverIds?: string[], id?: string (to overwrite) }
// "absolute" captures every receiver's current source (including disconnected ones).
// "relative" captures only the receivers listed in receiverIds - recalling it leaves
// every other destination untouched.
server.addRoute("POST", "presetSave","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        try{
            let type: "absolute" | "relative" = postData.type === "relative" ? "relative" : "absolute";
            let preset = presetManager.save(postData.name, type, crosspoint.crosspointState, postData.receiverIds, postData.id);
            resolve({message:200, data:preset});
        }catch(e){
            SyncLog.log("error", "Presets", "presetSave failed: " + e.message, e);
            reject({message:e.message});
        }
    });
});

// postData for presetRecall: { id: string, force?: boolean }
// Applies whatever part of the preset still resolves against the live crosspoint state,
// and always reports back which parts (if any) could not be applied instead of failing
// silently or partially applying with no indication to the operator.
// Note: the websocket response only carries `data`, so warnings are folded into it.
server.addRoute("POST", "presetRecall","global", (client: WebsocketClient, query:string[], postData: any) => {
    return recallPreset(postData.id, postData.force === true).then((r)=>{
        r.data.warnings = r.warnings || [];
        return r;
    });
});

// postData: { id } -> { presetName, entries:[{destinationLabel, fromLabel, toLabel, status}] }
server.addRoute("POST", "presetDiff","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        let d = presetManager.diff(postData.id, crosspoint.crosspointState);
        if(d){
            resolve({message:200, data:d});
        }else{
            reject({message:"Preset not found"});
        }
    });
});

server.addRoute("POST", "presetDuplicate","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        try{
            resolve({message:200, data:presetManager.duplicate(postData.id, postData.name)});
        }catch(e){
            reject({message:e.message});
        }
    });
});

server.addRoute("GET", "presetExport","global", (client: WebsocketClient, query:string[]) => {
    return Promise.resolve({message:200, data:presetManager.exportAll()});
});

// postData: { data: <export object or array>, mode?: "merge" | "replace" }
server.addRoute("POST", "presetImport","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        try{
            let mode: "replace" | "merge" = postData.mode === "replace" ? "replace" : "merge";
            resolve({message:200, data:presetManager.import(postData.data, mode)});
        }catch(e){
            reject({message:e.message});
        }
    });
});

// SKAARHOJ Raw Panel control panels
const rawPanels = new RawPanelManager({
    getState: () => crosspoint.crosspointState,
    route: (source, destination, types) =>
        crosspoint.makeConnection({
            multiple: [{ source, destination }],
            types: types,
            preview: false,
            skipUnchanged: true,
        }),
    recallPreset: (id) => recallPreset(id),
    getPresetName: (id) => {
        let p = presetManager.get(id);
        return p ? p.name : null;
    },
    getActivePresets: () => presetManager.getStatus().active,
    log: (level, text) => SyncLog.log(level, "RawPanel", text, null),
});
server.addSyncObject("rawPanels","global",rawPanels.syncRawPanels);
crosspoint.onStateChange(()=>rawPanels.stateChanged());
presetManager.onStatusChange(()=>rawPanels.stateChanged());
presetManager.onListChange(()=>rawPanels.stateChanged());   // renamed / deleted presets change panel labels

// postData: { listenPort, panels:[...] } - replaces the whole Raw Panel configuration
server.addRoute("POST", "rawPanelSave","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        try{
            resolve({message:200, data:rawPanels.saveConfig(postData)});
        }catch(e){
            reject({message:e.message});
        }
    });
});

// postData: { id } - blink every mapped button of a panel for 3 s
server.addRoute("POST", "rawPanelIdentify","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        try{
            rawPanels.identify(postData.id);
            resolve({message:200});
        }catch(e){
            reject({message:e.message});
        }
    });
});

server.addRoute("POST", "presetRename","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        try{
            presetManager.rename(postData.id, postData.name);
            resolve({message:200});
        }catch(e){
            reject({message:e.message});
        }
    });
});

server.addRoute("POST", "presetDelete","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        presetManager.delete(postData.id);
        resolve({message:200});
    });
});


