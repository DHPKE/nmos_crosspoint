/* 
    NMOS Crosspoint
    Copyright (C) 2021 Johannes Grieb
*/

import WebSocket from "ws";
import axios from "axios";
import { SyncObject } from "./SyncServer/syncObject";
import { Subject } from "rxjs";

import { setTimeout as sleep } from 'node:timers/promises'

import { LoggedError, SyncLog } from "./syncLog";

import {MdnsService} from "./mdnsService"

import * as jsonpatch from 'fast-json-patch';


import * as sdpTransform from 'sdp-transform';
import { CrosspointAbstraction, CrosspointConnectionSenderInfo } from "./crosspointAbstraction";
import { Topology } from "./topology";

const fs = require("fs");



export class NmosRegistryConnector {
    private logReset = true;
    static instance:null|NmosRegistryConnector = null;
    public syncNmos: SyncObject;
    public syncConnectionState: SyncObject;

    public static registerHook(type:"nodes"|"devices"|"flows"|"senders"|"receivers"|"sources"|"sendersManifestDetail", callback: (id:string, data:any) => any){
        this.hookCallbackList[type].push(callback);
        if(NmosRegistryConnector.instance){
            Object.keys(NmosRegistryConnector.instance.nmosState[type]).forEach((item)=>{
                if(NmosRegistryConnector.instance){
                    callback(item, NmosRegistryConnector.instance.nmosState[type][item]);
                }
            });
        }
    }

    public static registerModifier(type:"nodes"|"devices"|"flows"|"senders"|"receivers"|"sources"|"sendersManifestDetail", callback: (id:string, data:any) => any){
        this.modifierCallbackList[type].push(callback);
    }

    static hookCallbackList:any = {
        "nodes" : [],
        "devices" : [],
        "sources" : [],
        "senders" : [],
        "receivers" : [],
        "flows" : [],
        "sendersManifestDetail":[]
    }

    static modifierCallbackList:any = {
        "nodes" : [],
        "devices" : [],
        "sources" : [],
        "senders" : [],
        "receivers" : [],
        "flows" : [],
        "sendersManifestDetail":[]
    }

    settings:any = {};

    constructor(config:any, loaddev = false) {
        this.settings = config;
        NmosRegistryConnector.instance = this;
        this.syncNmos = new SyncObject("nmos", this.nmosState);
        this.syncConnectionState = new SyncObject("nmosConnectionState");

        this.registryVersionList = this.settings.nmos.registryVersions;
        this.connectVersionList = this.settings.nmos.connectVersions

        // TODO dev cleanup
        //if(loaddev){
        if(false){
            try {
                let rawFile = fs.readFileSync("./state/devnmosstate/devnmosstate.json");
                let nmosDev = JSON.parse(rawFile);

                for(let type in nmosDev){
                    for(let path in nmosDev[type]){
                        let postData = nmosDev[type][path];
                            NmosRegistryConnector.modifierCallbackList[type].forEach((f)=>{
                                postData = f(path, postData);
                            })
                            this.nmosState[type][path] = postData;
                            NmosRegistryConnector.hookCallbackList[type].forEach((f)=>{
                                f(path, postData);
                            })
                    }
                }

            } catch (e) {}
            this.syncNmos.setState(this.nmosState);
            this.updateCrosspoint();
        }
        // ----- dev cleanup

        
        // Static registries are added after the integrated registry had a chance to claim
        // exclusivity (see setIntegratedRegistry), so nothing is connected twice.
        setImmediate(()=>{
            if(!(this.integrated && this.integrated.exclusive)){
                this.addStaticRegistries();
            }
        });

        setTimeout(()=>{
            this.mdnsQuery();
        },5000);
        this.mdnsQueryInterval = setInterval(() => {
            this.mdnsQuery();
        }, 20000);

        MdnsService.registerHook((response) => {
            response.answers.forEach((answer) => {
                
                if (answer.name == "_nmos-registration._tcp.local") {
                    let registry: NmosRegistry = { ip: "0.0.0.0", port: 0, priority: 1000, source: "mdns", domain: "" };
                    response.additionals.forEach((element) => {
                        if (element.type == "A") {
                            registry.ip = element.data;
                        }
                        if (element.type == "SRV") {
                            registry.port = element.data.port;
                            registry.domain = element.data.target;
                        }
                    });
                    if (registry.port != 0 && registry.ip != "0.0.0.0") {
                        this.addRegistry(registry);
                    }
                }
            });
        });
    }

    private mdnsQuery() {
        if (this.integrated && this.integrated.exclusive) {
            return;
        }
        MdnsService.query({
            questions: [
                {
                    name: "_nmos-registration._tcp.local",
                    type: "PTR",
                    class: "IN",
                },
            ],
        });
    }
    // Integrated registry (child process of this server), connected on its local address.
    private integrated: { ip: string; port: number; exclusive: boolean } | null = null;

    /**
     * Point the crosspoint at the integrated registry. With exclusive=true every other registry
     * (static or mDNS discovered) is dropped and ignored, so the routing state comes from exactly
     * one source. Call with null to go back to static / mDNS registries.
     */
    setIntegratedRegistry(endpoint: { ip: string; port: number; exclusive: boolean } | null) {
        let prev = this.integrated;
        if (prev && endpoint && prev.ip == endpoint.ip && prev.port == endpoint.port && prev.exclusive == endpoint.exclusive) {
            return;
        }
        if (!prev && !endpoint) {
            return; // already using static / mDNS registries
        }
        if (prev) {
            this.removeRegistry(prev.ip, prev.port);
        }
        this.integrated = endpoint ? { ...endpoint } : null;
        if (endpoint) {
            if (endpoint.exclusive) {
                for (let r of [...this.nmosRegistryList]) {
                    this.removeRegistry(r.ip, r.port);
                }
            }
            this.addRegistry({ ip: endpoint.ip, port: endpoint.port, priority: -1, source: "integrated", domain: "" });
        } else {
            this.addStaticRegistries();
        }
        this.updateSyncConnectionState();
    }

    /** Close all subscriptions of a registry and drop the resources that came only from it. */
    removeRegistry(ip: string, port: number) {
        const url = "http://" + ip + ":" + port;
        this.nmosRegistryList = this.nmosRegistryList.filter((r) => !(r.ip == ip && r.port == port));
        this.stoppedRegistries.add(url);
        for (let key of Object.keys(this.connections)) {
            if (key.startsWith(url + "_")) {
                this.closeSubscription(key);
                delete this.connections[key];
            }
        }
        let removed = 0;
        for (let type of Object.keys(this.nmosState)) {
            let group = this.nmosState[type];
            for (let path of Object.keys(group)) {
                if (group[path] && group[path]["_sourceRegistry"] == url) {
                    delete group[path];
                    removed++;
                }
            }
        }
        for (let key of Object.keys(this.subscriptionPaths)) {
            if (key.startsWith(url + "_")) {
                delete this.subscriptionPaths[key];
            }
        }
        SyncLog.log("info", "NMOS Settings", "Removed Registry: " + ip + ":" + port + " (" + removed + " resources dropped)");
        this.syncNmos.setState(this.nmosState);
        this.updateCrosspoint();
        this.updateSyncConnectionState();
    }

    private addStaticRegistries() {
        (this.settings.staticNmosRegistries || []).forEach((staticRegistry) => {
            try {
                this.addRegistry({
                    ip: staticRegistry.ip,
                    port: staticRegistry.port,
                    priority: staticRegistry.priority,
                    source: "static",
                    domain: staticRegistry.domain,
                });
            } catch (e) {
                SyncLog.log("error","NMOS Settings","Can not add Static Registry: "+ JSON.stringify(staticRegistry) );
            }
        });
    }

    private addRegistry(registry: NmosRegistry) {
        if (this.integrated && this.integrated.exclusive && registry.source != "integrated") {
            // Exclusive integrated registry: never mix in other registries.
            return;
        }
        this.stoppedRegistries.delete("http://" + registry.ip + ":" + registry.port);

        let addNew = true;
        let update = -1;

        for (let i = 0; i < this.nmosRegistryList.length; i++) {
            const el = this.nmosRegistryList[i];
            if (el.ip + ":" + el.port == registry.ip + ":" + registry.port) {
                addNew = false;
                if (el.source != "static" && el.source != "integrated") {
                    update = i;
                }
            }
        }

        if (addNew) {
            this.nmosRegistryList.push(registry);
            SyncLog.log("info","NMOS Settings","Adding Registry: "+registry.ip + ":"+registry.port );
            this.connectRegistry(registry);

        }

        if (update != -1) {
            this.nmosRegistryList[update] = registry;
        }

        this.updateSyncConnectionState();
    }
    connectRegistry(registry: NmosRegistry) {
        // TODO: disconnects and reconnects

        const url = "http://" + registry.ip + ":" + registry.port + "";
        this.getSubscription(url, "/nodes");
        this.getSubscription(url, "/devices");
        this.getSubscription(url, "/sources");
        this.getSubscription(url, "/senders");
        this.getSubscription(url, "/receivers");
        this.getSubscription(url, "/flows");
    }

    private mdnsQueryInterval:NodeJS.Timeout|null = null;
    private mdnsBrowser: any = null;
    private registryVersionList = ["v1.3","v1.2"];
    private connectVersionList = ["v1.1", "v1.0"];
    private channelmappingVersionList = ["v1.0"];
    private nmosRegistryList: NmosRegistry[] = [];


    updateCrosspointTimer:any = null;
    updateCrosspointLimit = 0;
    updateCrosspoint(){
        if(this.updateCrosspointTimer != null){
            if(this.updateCrosspointLimit < 10){
                this.updateCrosspointLimit++;
            }else{
                return;
            }
        }
        if(this.updateCrosspointTimer != null){
            clearTimeout(this.updateCrosspointTimer);
            this.updateCrosspointTimer = null;
        }
        this.updateCrosspointTimer = setTimeout(()=>{
            this.updateCrosspointLimit = 0;
            this.updateCrosspointTimer = null;
            if(CrosspointAbstraction.instance){
                CrosspointAbstraction.instance.updateFromNmos(this.nmosState);
                if(Topology.instance){   // topology module can be disabled in settings
                    Topology.instance.updateDevicesFromNmos(this.nmosState);
                }
            }
        },100);
    }

    private nmosState = {
        devices: {},
        sources: {},
        senders: {},
        receivers: {},
        flows: {},
        nodes: {},
        senderActiveData:{},
        channelmapping:{},
        sendersManifestDetail :{}
    };
    private connections = {};
    /** Registries that were removed: pending retries must not resurrect their subscriptions. */
    private stoppedRegistries = new Set<string>();
    /** Paths currently delivered by each subscription, for stale-resource cleanup on resync. */
    private subscriptionPaths: { [key: string]: Set<string> } = {};
    private retryDelay: { [key: string]: number } = {};


    private getSubscription(nmosRegistryUrl: string, resource: string) {
        this.registryVersionList.forEach((version)=>{
            this.getVersionSubscription(nmosRegistryUrl,resource,version );
        })
    }

    private closeSubscription(key: string) {
        let c = this.connections[key];
        if (!c) {
            return;
        }
        c.closedByUs = true;
        if (c.heartbeat) {
            clearInterval(c.heartbeat);
            c.heartbeat = null;
        }
        try {
            c.ws.onmessage = () => {};
            c.ws.terminate ? c.ws.terminate() : c.ws.close();
        } catch (e) {}
    }

    private retryTimers: { [key: string]: NodeJS.Timeout } = {};

    private isIntegratedUrl(url: string) {
        return !!this.integrated && url == "http://" + this.integrated.ip + ":" + this.integrated.port;
    }

    private retrySubscription(nmosRegistryUrl: string, resource: string, version: string) {
        if (this.stoppedRegistries.has(nmosRegistryUrl)) {
            return;
        }
        let key = nmosRegistryUrl + "_" + resource + "_" + version;
        if (this.retryTimers[key]) {
            return;
        }
        // Remote registries: 1 s, 2 s, 4 s ... 10 s. The integrated registry is local, retrying
        // costs nothing, and a late subscription leaves the model incomplete (e.g. senders known
        // but not their node): retry every 500 ms.
        let delay = this.retryDelay[key] || (this.isIntegratedUrl(nmosRegistryUrl) ? 500 : 1000);
        this.retryDelay[key] = this.isIntegratedUrl(nmosRegistryUrl) ? 500 : Math.min(delay * 2, 10000);
        this.retryTimers[key] = setTimeout(() => {
            delete this.retryTimers[key];
            if (!this.stoppedRegistries.has(nmosRegistryUrl)) {
                this.getVersionSubscription(nmosRegistryUrl, resource, version);
            }
        }, delay);
    }

    /**
     * Re-subscribe now to every subscription of a registry that is waiting for a retry
     * (called when the integrated registry is running again), instead of waiting for back-off.
     */
    reconnectNow(ip: string, port: number) {
        const url = "http://" + ip + ":" + port;
        for (let key of Object.keys(this.retryTimers)) {
            if (!key.startsWith(url + "_")) {
                continue;
            }
            clearTimeout(this.retryTimers[key]);
            delete this.retryTimers[key];
            this.retryDelay[key] = 0;
            let rest = key.slice(url.length + 1); // "/nodes_v1.3"
            let i = rest.lastIndexOf("_");
            this.getVersionSubscription(url, rest.slice(0, i), rest.slice(i + 1));
        }
    }

    private getVersionSubscription(nmosRegistryUrl: string, resource: string, version:string){
        if (this.stoppedRegistries.has(nmosRegistryUrl)) {
            return;
        }
        let fullResource = nmosRegistryUrl + "_" + resource + "_" + version;
        axios.post(nmosRegistryUrl + "/x-nmos/query/" + version + "/subscriptions", {
            resource_path: resource,
            params: {},
            persist: false,
            max_update_rate_ms: 50,
        }, {timeout: this.getTimeout("queryTimeout", 5000)}).then((response: any) => {
            if (this.stoppedRegistries.has(nmosRegistryUrl)) {
                return;
            }
            this.logReset = true;
            let subscription = response.data;
            this.closeSubscription(fullResource);

            let ws = new WebSocket(subscription.ws_href);
            let conn: any = { version, subscription, ws, initialSync: true, alive: true, heartbeat: null, closedByUs: false };
            this.connections[fullResource] = conn;

            ws.on("error", (e: any) => {
                // "close" follows, which schedules the retry
                if (this.logReset) {
                    SyncLog.log("warning", "NMOS", "Registry websocket error: " + nmosRegistryUrl + ", " + resource + ", " + version + ": " + e.message);
                }
            });
            ws.on("pong", () => {
                conn.alive = true;
            });

            ws.onclose = () => {
                if (conn.heartbeat) {
                    clearInterval(conn.heartbeat);
                    conn.heartbeat = null;
                }
                ws.onmessage = () => {};
                this.updateSyncConnectionState();
                if (conn.closedByUs || this.connections[fullResource] !== conn) {
                    return;
                }
                SyncLog.log("error",  "NMOS","Closed subscription to Registry: " + nmosRegistryUrl + ", " + resource + ", " + version );
                this.retrySubscription(nmosRegistryUrl, resource, version);
            };
            ws.onopen = () => {
                this.retryDelay[fullResource] = 0; // next retry starts at the per-registry default
                // Detect half-open connections (registry host gone, cable pulled): without this
                // the socket can stay "open" forever while no updates arrive.
                conn.heartbeat = setInterval(() => {
                    if (!conn.alive) {
                        SyncLog.log("warning", "NMOS", "Registry websocket did not answer ping, reconnecting: " + nmosRegistryUrl + ", " + resource + ", " + version);
                        try { ws.terminate(); } catch (e) {}
                        return;
                    }
                    conn.alive = false;
                    try { ws.ping(); } catch (e) {}
                }, 10000);
                this.updateSyncConnectionState();
            };

            ws.onmessage = (message) => {
                conn.alive = true;
                let initial = conn.initialSync;
                conn.initialSync = false;
                try{
                    this.updateState(JSON.parse(message.data as string), version, fullResource, nmosRegistryUrl, initial);
                }catch(e){
                    SyncLog.log("error", "NMOS", "Can not process registry message: " + e.message);
                }
            };

            SyncLog.log("info",  "NMOS","Subscribed to Registry: " + nmosRegistryUrl + ", " + resource + ", " + version );
        }).catch((error) => {
            if(this.logReset){
                this.logReset = false;
                SyncLog.log("error",  "NMOS","Error While creating NMOS Subscription on Registry: " + nmosRegistryUrl + ", " + resource + ", " + version, {message:error.message});
            }
            this.retrySubscription(nmosRegistryUrl, resource, version);
        });
    }

    private versionIsPrefered(oldVersion:string, newVersion:string, registry=true){
        let list = this.registryVersionList;
        if(!registry){
            list = this.connectVersionList
        }
        let newIndex = list.indexOf(newVersion);
        let oldIndex = list.indexOf(oldVersion)
        if(newIndex <= oldIndex){
            return true;
        }
        return false;

    }

    updateNewNmosItemTimer:any|null = null;

    private pendingFetches = new Map<string, NodeJS.Timeout>();
    /** Run fn after delay; a newer request for the same key replaces the pending one. */
    private scheduleFetch(key:string, delay:number, fn:()=>any){
        let old = this.pendingFetches.get(key);
        if (old) {
            clearTimeout(old);
        }
        this.pendingFetches.set(key, setTimeout(() => {
            this.pendingFetches.delete(key);
            try {
                let p = fn();
                if (p && typeof p.catch == "function") {
                    p.catch(() => {});
                }
            } catch (e) {}
        }, delay));
    }

    private updateState(message: any, version:string, subKey:string = "", registryUrl:string = "", initialSync:boolean = false) {
        //console.log("updates from registry: " + message.type)
        let newItem = false;
        let type = "";
        let changes = false;
        let changesConnect = false;
        // paths whose content really changed (new, any diff incl. version, removed);
        // only these trigger SDP / active fetches (upstream issue #16: request storm)
        let touched = new Set<string>();
        try {
            type = (message.grain.topic as string).split("/").join("");
        } catch (e) {}
        //console.log("updates from registry: " +  (message.grain.topic as string) + " > " + type)
        if (this.nmosState[type] && subKey) {
            if (!this.subscriptionPaths[subKey]) {
                this.subscriptionPaths[subKey] = new Set<string>();
            }
            let held = this.subscriptionPaths[subKey];
            if (initialSync) {
                // First message of a (re)connected subscription is the full current set.
                // Anything this subscription delivered before but is not in it anymore was
                // removed while we were disconnected (e.g. registry restart, node expired).
                let current = new Set<string>();
                for (let g of message.grain.data || []) {
                    if (g && typeof g.path == "string" && g.hasOwnProperty("post")) {
                        current.add(g.path);
                    }
                }
                for (let path of held) {
                    if (!current.has(path)) {
                        let item = this.nmosState[type][path];
                        if (item && item["_sourceVersion"] == version && item["_sourceRegistry"] == registryUrl) {
                            delete this.nmosState[type][path];
                            changes = true;
                        }
                    }
                }
                held.clear();
                if (changes) {
                    SyncLog.log("info", "NMOS", "Resync with registry " + registryUrl + " removed stale " + type + ".");
                }
            }
            for (let g of message.grain.data || []) {
                if (g && typeof g.path == "string") {
                    if (g.hasOwnProperty("post")) {
                        held.add(g.path);
                    } else {
                        held.delete(g.path);
                    }
                }
            }
        }
        if (this.nmosState[type]) {
            //console.log(JSON.stringify(message,null, 2))
            message.grain.data.forEach((g: any) => {
                if (g.hasOwnProperty("path") && typeof g.path == "string") {
                    if (g.hasOwnProperty("post")) {
                        // add or update element
                        if (typeof g.post == "object") {
                            if(this.nmosState[type][g.path] && !this.versionIsPrefered(this.nmosState[type][g.path]["_sourceVersion"], version)){
                                // do not update
                            }else{
                                let postData = g.post;
                                NmosRegistryConnector.modifierCallbackList[type].forEach((f)=>{
                                    postData = f(g.path, postData);
                                })
                                if(this.nmosState[type].hasOwnProperty(g.path)){
                                    //Update
                                }else{
                                    newItem = true;
                                    changes = true;
                                    touched.add(g.path);
                                }

                                postData["_sourceVersion"] = version;
                                postData["_sourceRegistry"] = registryUrl;

                                NmosRegistryConnector.hookCallbackList[type].forEach((f)=>{
                                    f(g.path, postData);
                                })

                                if(!newItem){
                                    let diff = jsonpatch.compare(this.nmosState[type][g.path], postData);
                                    if(diff.length > 0){
                                        // a version bump alone can mean a new SDP behind manifest_href
                                        touched.add(g.path);
                                    }
                                    if(diff.length == 0){
                                        // nothing
                                    }else if(diff.length == 1 &&  diff[0].op == "replace" && diff[0].path == "/version"){
                                        // nothing... relevant
                                    }else if(diff.length == 2 && diff[1].op == "replace" && diff[1].path == "/subscription/sender_id" ){
                                        changesConnect = true;
                                        // TODO, isolate changes 
                                        changes = true;
                                    }else{
                                        changes = true;
                                    }
                                    
                                }

                                if(changes && type == "devices"){
                                    this.loadChannelMaping(postData);
                                }

                                this.nmosState[type][g.path] = postData;

                            }

                        }
                    } else {
                        // remove element
                        try {
                            if(this.nmosState[type][g.path]["_sourceVersion"] == version && (!registryUrl || this.nmosState[type][g.path]["_sourceRegistry"] == registryUrl)){
                                delete this.nmosState[type][g.path];
                                changes = true;
                                touched.add(g.path);
                            }
                        } catch (e) {}
                    }
                }
            });
        }
        if(!changes && touched.size == 0){
            // identical re-send (e.g. resync after reconnect): nothing to publish or fetch
            return;
        }
        this.syncNmos.setState(this.nmosState);
        if(newItem){
            if(this.updateNewNmosItemTimer){
                clearTimeout(this.updateNewNmosItemTimer);
            }
            this.updateNewNmosItemTimer = setTimeout(() => {
                this.updateNewNmosItemTimer = null;
                this.updateCrosspoint();
            }, 1000);
            
        }else{
            if(changes){
                if(this.updateNewNmosItemTimer){

                }else{
                    this.updateCrosspoint();
                }
            }
        }

        
        if (type == "senders" || type == "flows") {
            for (let g of message.grain.data || []) {
                if (!g || typeof g.path != "string" || !touched.has(g.path)) {
                    continue;
                }
                let key = type + "_" + g.path;
                // Debounced per resource: repeated grains within the delay collapse into one request.
                this.scheduleFetch(key + "_sdp", 200, () => this.getSenderManifestData(type, g));
                this.scheduleFetch(key + "_sdp_late", 5000, () => this.getSenderManifestData(type, g));
                if (type == "senders") {
                    this.scheduleFetch(key + "_active", 100, () => this.getSenderActive(type, g));
                }
            }
        }


        

    }

    async loadChannelMaping(postData:any){
        let cmLoaded = false;
        for(let c of postData.controls){
            // TODO: other versions
            if(c.type=="urn:x-nmos:control:cm-ctrl/v1.0"){
                try{
                    let io = await axios.get(c.href + "/io", {timeout: 5000});
                    let map = await axios.get(c.href + "/map/active", {timeout: 5000});

                    for(let k in io.data.outputs){

                        let data = io.data.outputs[k];
                        if(data.source_id == null){
                            data["receivers"] = [];

                            
                            for(let inId of io.data.outputs[k].caps.routable_inputs){
                                try{
                                    if(io.data.inputs[inId].parent.type = "receiver"){
                                        data["receivers"].push(io.data.inputs[inId].parent.id)
                                    }
                                }catch(e){}
                            }
                            
                            if(data.receivers.length > 0){
                                this.nmosState.channelmapping[k] = data;
                            }
                        }
                    }

                
                    cmLoaded = true;
                    

                }catch(e:any){
                    //console.log(e);
                }
            }
        }

        this.syncNmos.setState(this.nmosState);
        this.updateCrosspoint();

    }



    getSenderManifestData(type:string, g:any){
        if (g.hasOwnProperty("path") && typeof g.path == "string") {
            if (g.hasOwnProperty("post")) {
                // add or update element
                if (typeof g.post == "object") {

                    let manifest_href = "";
                    let active = false;
                    let senderId = "";
                    let label = "";

                    let source:any = null;
                    try{

                        if (type == "senders") {
                            source = g.post;
                            senderId = g.path;
                        }
                        if (type == "flows") {
                            source = this.nmosState.senders[g.post.source_id];
                            senderId = g.post.source_id;
                        }

                    
                        if(source && source.hasOwnProperty("manifest_href")){
                            manifest_href = source.manifest_href;
                            active = source.subscription?.active;
                            senderId = g.path;
                            label = g.post.label
                        }
                        
                    }catch(e){}

                    
                    // request all SDP files, from inactive senders too
                    // If inactive, ignore errors.
                    if (manifest_href && senderId) {
                        axios.get(g.post.manifest_href, {timeout: this.getTimeout("manifestTimeout", 5000)}).then(response => {
                            if(response.data.length > 10){
                                // TODO Check for BAD SDP Files, is this already enough, more than 10 chars and more than 0 flows
                                let sdp = sdpTransform.parse(response.data);
                                sdp["_RAWSDP"] = response.data;

                                // Check if reconnect is needed, basically only if SDP file has changed, not for new SDP files without data.
                                let previous = this.nmosState["sendersManifestDetail"][senderId];
                                if(sdp.media.length > 0 && active && previous && previous._RAWSDP && previous._RAWSDP.length > 10){
                                    if(previous._RAWSDP != sdp["_RAWSDP"]){
                                        this.reconnectOnChangesFromSdp(senderId);
                                    }
                                }
                                
                                // log debug info when a active sender reports 
                                if(sdp.media.length < 1 && active){
                                    SyncLog.log("warn", "NMOS", "Got BAD SDP File (no media info) for Flow: " + label + " ( ID: " + senderId +" )")
                                }
                                // write new Data to state
                                this.nmosState["sendersManifestDetail"][senderId] = sdp;
                                this.syncNmos.setState(this.nmosState);
                                this.updateCrosspoint();
                            }else{
                                //SDP files with less than 10 characters are always bad
                                if(active){
                                    SyncLog.log("warn", "NMOS", "Got BAD SDP File (file too small) for Flow: " + label + " ( ID: " + senderId +" )")
                                }
                                try{
                                    delete this.nmosState["sendersManifestDetail"][senderId];
                                }catch(e){}
                            }
                        }).catch(e=>{
                            SyncLog.log("warn", "NMOS", "Can not get SDP File for Flow: " + label + " ( ID: " + senderId +" )")
                        });
                    }
                }
            } else {
                if (type == "senders") {
                    // remove element
                    try {
                        delete this.nmosState["sendersManifestDetail"][g.path];
                        this.syncNmos.setState(this.nmosState);
                        this.updateCrosspoint();
                    } catch (e) {}
                    
                }
            }
        }
    }


    async getSenderActive(type:string, g:any){
        if (g.hasOwnProperty("path") && typeof g.path == "string") {
            if (g.hasOwnProperty("post")) {
                // add or update element
                if (typeof g.post == "object") {

                    let active_href:string[] = [];
                    let senderId = "";
                    let sender:any|null = null;
                    let device:any|null = null;


                    try{
                        senderId = g.path;
                        sender = g.post;
                        if(sender && sender.device_id ){
                            device = this.nmosState.devices[sender.device_id];
                        }else{
                            SyncLog.log("warn", "NMOS", "Can not get active configuration of sender, device ID not provided")
                            return;
                        }

                        // Every advertised IS-05 control, newest first (v1.2-only resources such as
                        // MXL senders answer 409 on older versions); the next is tried on failure.
                        for(let ctrl of this.connectionHrefs(device)){
                            let href = ctrl.href;
                            if(href[href.length-1] !== "/"){
                                href += "/";
                            }
                            active_href.push(href + "single/senders/"+senderId+"/active/");
                        }
                        
                        
                    }catch(e){}

                    if(active_href.length == 0){
                        SyncLog.log("warn", "NMOS", "Can not get active configuration of sender, no controls available.")
                    }

                    for(let href of active_href){
                        try{
                            let response = await axios.get(href, {timeout: this.getTimeout("manifestTimeout", 5000)});
                            this.nmosState.senderActiveData[senderId] = response.data;
                            return;
                        }catch(e:any){
                            SyncLog.log("warn", "NMOS", "Can not get active configuration of sender:",{error: e.message, href : href});
                        }
                    }

                    this.syncNmos.setState(this.nmosState);
                    this.updateCrosspoint();
                }
            } else {
                if (type == "senders") {
                    // remove element
                    try {
                        delete this.nmosState.senderActiveData[g.path];
                        this.syncNmos.setState(this.nmosState);
                        this.updateCrosspoint();
                    } catch (e) {}
                    
                }
            }
        }
    }

    private connectionStateTimer: NodeJS.Timeout | null = null;
    private connectionStateDirty = false;

    /**
     * Publish registry connection state. Coalesced: previously every call started another
     * endless 2 s loop, so the number of loops grew with every websocket open/close.
     */
    updateSyncConnectionState() {
        this.connectionStateDirty = true;
        if (this.connectionStateTimer) {
            return;
        }
        this.connectionStateTimer = setTimeout(() => {
            this.connectionStateTimer = null;
            this.publishConnectionState();
        }, 200);
    }

    private publishConnectionState() {
        this.connectionStateDirty = false;
        let list = [];
        this.nmosRegistryList.forEach((registry) => {
            let entry:any = structuredClone(registry);
            entry.connected = [];
            try {
                const url = "http://" + registry.ip + ":" + registry.port + "";
                let endpoints = ["nodes", "devices", "sources", "senders", "receivers", "flows"];
                endpoints.forEach((e) => {
                    Object.keys(this.connections).forEach((c)=>{
                        if(c.startsWith(url + "_/" + e + "_")){
                            let open = this.connections[c].ws && this.connections[c].ws.readyState == WebSocket.OPEN;
                            entry.connected.push({endpoint:e, version:this.connections[c].version, connected:!!open});
                        }
                    })
                });
            } catch (e) {}
            list.push(entry);
        });
        this.syncConnectionState.setState({ registries: list, integrated: this.integrated ? { ...this.integrated } : null });
    }

    /** True if every subscription to the given registry has an open websocket. */
    isRegistryConnected(ip:string, port:number){
        const url = "http://" + ip + ":" + port;
        let subs = Object.keys(this.connections).filter((c)=>c.startsWith(url + "_"));
        if(subs.length == 0){
            return false;
        }
        return subs.every((c)=>this.connections[c].ws && this.connections[c].ws.readyState == WebSocket.OPEN);
    }

    reconnectOnChangesFromSdp(senderId:string){
        if(CrosspointAbstraction.instance){
            CrosspointAbstraction.instance.reconnectOnChangesFromSdp(senderId);
        }
    }

    /** Read a timeout (ms) from settings.nmos, falling back to a sane default. */
    private getTimeout(name:string, def:number){
        try{
            let v = this.settings && this.settings.nmos ? this.settings.nmos[name] : undefined;
            if(typeof v == "number" && v > 0){
                return v;
            }
        }catch(e){}
        return def;
    }

    /** IS-05 Connection API hrefs of a device, preferred version first. */
    /**
     * GET with one retry on network level failures (timeout, reset, refused). Devices are
     * briefly unresponsive e.g. while re-registering after a registry restart; HTTP error
     * answers are returned immediately.
     */
    private async getWithRetry(url:string, timeout:number){
        try{
            return await axios.get(url, {timeout});
        }catch(e){
            if(axios.isAxiosError(e) && !e.response){
                await sleep(500);
                return await axios.get(url, {timeout});
            }
            throw e;
        }
    }

    /**
     * Key identifying the device (web server) behind a receiver for per-device serialization:
     * host:port of its IS-05 control, else the device id. Several NMOS devices of one node
     * share a web server and therefore a key.
     */
    getDeviceQueueKey(receiverId:string):string{
        try{
            let receiver = this.nmosState.receivers[receiverId];
            let device = this.nmosState.devices[receiver.device_id];
            let hrefs = this.connectionHrefs(device);
            if(hrefs.length > 0){
                return "host:" + new URL(hrefs[0].href).host;
            }
            return "device:" + receiver.device_id;
        }catch(e){
            return "";
        }
    }

    private connectionHrefs(device:any){
        // Every advertised IS-05 control, newest version first. Resources of a newer version
        // (e.g. MXL senders are v1.2-only) answer 409 on older API versions, so all versions are
        // kept as fallbacks instead of stopping at the first version found.
        let hrefs = [];
        for(let type of [
            {type:"urn:x-nmos:control:sr-ctrl/v1.2",version:"v1.2"},
            {type:"urn:x-nmos:control:sr-ctrl/v1.1",version:"v1.1"},
            {type:"urn:x-nmos:control:sr-ctrl/v1.0",version:"v1.0"},
        ]){
            for(let control of (device && device.controls) || []){
                if(control.type == type.type){
                    hrefs.push({href:control.href, version:type.version});
                }
            }
        }
        return hrefs;
    }

    private async getSenderActiveTransportParams(device:any, senderId:string):Promise<any[]>{
        let lastError = "no IS-05 control";
        for(let h of this.connectionHrefs(device)){
            let url = h.href + (h.href.endsWith("/") ? "" : "/") + "single/senders/" + senderId + "/active";
            try{
                let r = await this.getWithRetry(url, this.getTimeout("manifestTimeout", 5000));
                if(r.data && Array.isArray(r.data.transport_params)){
                    return r.data.transport_params;
                }
                lastError = "no transport_params in /active";
            }catch(e){
                lastError = e.message;
            }
        }
        throw new Error(lastError);
    }

    async connectionGetSenderInfo(senderId:string){
        let info:CrosspointConnectionSenderInfo = {
            senderId: senderId,
            interfaces:[],
            manifestFile:"",
            active:false,
            error:"",
            transport:""
        }
        let deviceId
        let device 
        let nodeId 
        let node 
        let flowId
        let sender
        let flow 
        let manifest
        sender = this.nmosState.senders[senderId];
        device = sender ? this.nmosState.devices[sender.device_id] : null;
        node = device ? this.nmosState.nodes[device.node_id] : null;
        if(!sender || !device || !node){
            // Say which part is missing: right after a registry restart nodes re-register
            // resource by resource, so a sender can be known before its device or node.
            info.error = !sender ? "Sender not available in NMOS" : !device ? "Device of sender not (yet) in NMOS" : "Node of sender not (yet) in NMOS";
            return info;
        }
        flowId = sender.flow_id;
        deviceId = sender.device_id;
        nodeId = device.node_id;

        let transport = shortTransport(sender.transport);
        info.transport = transport;

        if(transport == "rtp" || transport == "rtp.mcast"){
            if(!sender.manifest_href){
                info.error = "Sender has no manifest (SDP) URL.";
                return info;
            }
            try{
                let sdp = await this.getWithRetry(sender.manifest_href, this.getTimeout("manifestTimeout", 5000));
                info.manifestFile = sdp.data;
            }catch(e){
                info.error = "Can not load Manifest from sender: " + (e.code || e.message);
                return info;
            }
        }else{
            // No SDP for websocket (IS-07), MQTT, MXL ...: the receiver needs the sender's
            // active transport parameters (connection_uri, broker, ...) from IS-05.
            try{
                info.transportParams = await this.getSenderActiveTransportParams(device, senderId);
            }catch(e){
                info.error = "Can not read transport parameters of " + transport + " sender: " + e.message;
                return info;
            }
        }

        sender.interface_bindings.forEach((name:any)=>{
            node.interfaces.forEach((inter:any)=>{
                if(inter.name == name){
                    info.interfaces.push({name:name,mac:inter.port_id});
                }
            })
        });

        info.active = sender.subscription.active;

        return info
    }

    async makeConnection(receiverId:string, senderInfo: CrosspointConnectionSenderInfo){

        let disconnect = senderInfo.senderId == "disconnect";
        if(senderInfo.error != ""){
            SyncLog.log("warning", "NMOS Connect", "No valid sender Info: " + senderInfo.error);
            throw new Error(senderInfo.error);
        }

        // IS-05 v1.x: `requested_time` MUST NOT be supplied for
        // `activate_immediate` activations. Sending `null` works on most
        // devices but strict implementations (Merging Anubis) reject the
        // whole PATCH with HTTP 500. So we leave it absent.
        let patch: any = {
            activation: {
                mode: "activate_immediate",
             },
            transport_params: [],
            master_enable: !disconnect,
        };



        if(!disconnect){
            patch.sender_id = senderInfo.senderId;
        }

        let deviceId
        let device
        let nodeId
        let node
        let receiver
        try{
            receiver = this.nmosState.receivers[receiverId]
            deviceId = receiver.device_id;
            device = this.nmosState.devices[deviceId];
            nodeId = device.node_id;
            node = this.nmosState.nodes[nodeId];
        }catch(e:any){
            SyncLog.log("warning", "NMOS Connect", "Receiver with ID: "+receiverId+" is not available in NMOS");
            throw new Error("NMOS: Receiver not available. (Offline?)");
        }

        let receiverTransport = shortTransport(receiver.transport);
        let receiverIsRtp = receiverTransport == "rtp" || receiverTransport == "rtp.mcast";
        let senderIsRtp = senderInfo.transport == "rtp" || senderInfo.transport == "rtp.mcast";
        let legs = Math.max(1, (receiver.interface_bindings || []).length);

        if(senderInfo.senderId != "disconnect" && senderIsRtp != receiverIsRtp){
            let id = SyncLog.log("warning", "NMOS Connect", "Transport mismatch: sender " + senderInfo.transport + " -> receiver " + receiverTransport);
            throw new LoggedError("Transport mismatch: " + senderInfo.transport + " sender can not feed a " + receiverTransport + " receiver.", id);
        }

        if(senderInfo.senderId == "disconnect"){
            // master_enable=false disconnects; rtp_enabled only exists on RTP receivers
            for(let i = 0; i < legs; i++){
                patch.transport_params.push(receiverIsRtp ? { rtp_enabled: false } : {});
            }
        }else if(senderIsRtp){
            // Explicit transport_params per leg from the SDP (upstream fix for strict receivers,
            // e.g. Merging Anubis): receiver legs without a matching m= block are disabled
            // instead of left on "auto". If the SDP can not be parsed, fall back to "auto".
            let sdpLegs = sdpTransportLegs(senderInfo.manifestFile);
            let interfaceCount = Math.min(senderInfo.interfaces.length, legs);
            for(let i = 0; i < legs; i++){
                if(sdpLegs.length > 0){
                    if(i < sdpLegs.length){
                        let leg:any = { destination_port: sdpLegs[i].destination_port, rtp_enabled: true };
                        if(sdpLegs[i].multicast_ip){ leg.multicast_ip = sdpLegs[i].multicast_ip; }
                        if(sdpLegs[i].source_ip){ leg.source_ip = sdpLegs[i].source_ip; }
                        patch.transport_params.push(leg);
                    }else{
                        patch.transport_params.push({ rtp_enabled: false });
                    }
                }else{
                    // legs the sender does not have (ST 2022-7 receiver, single leg sender) are left alone
                    patch.transport_params.push(i < Math.max(1, interfaceCount) ? {interface_ip:"auto", rtp_enabled:true} : {});
                }
            }
            let manifest = senderInfo.manifestFile;
            if(this.settings.fixSdpBugs){
                // UNSPECIFIED is valid in newer NMOS Specifications. Still some devices reject patch when receiving this
                manifest = manifest.replace("colorimetry=UNSPECIFIED;", "colorimetry=BT709;");
                manifest = manifest.replace("TCS=UNSPECIFIED;", "TCS=SDR;");
            }
            patch.transport_file = {
                type: "application/sdp",
                data: manifest,
            };
        }else{
            // filled per control endpoint below, from the receiver's /constraints
            patch.transport_params = null;
        }



        let controlHrefs = this.connectionHrefs(device);

        // Try every control endpoint (devices often expose one per interface). A network level
        // failure (timeout, refused, unreachable) moves on to the next one; an HTTP error answer
        // from the receiver is final. After a successful PATCH the receiver's /active state is
        // read back, so "ok" means the receiver really switched, not just that it accepted the
        // request. One automatic retry covers receivers that drop a staged change.
        let expectedSender = senderInfo.senderId == "disconnect" ? null : senderInfo.senderId;
        let verify = !(this.settings.nmos && this.settings.nmos.verifyConnections === false);
        let networkErrors = [];

        // After a network failure, other API versions on the same host would fail the same way
        // (and each costs a full timeout); only endpoints on other hosts/interfaces are tried.
        let deadOrigins = new Set<string>();
        let originOf = (u:string) => { try { return new URL(u).host; } catch (e) { return u; } };

        for(let href of controlHrefs){
            if(deadOrigins.has(originOf(href.href))){
                continue;
            }
            let base = href.href + (href.href[href.href.length-1] == "/" ? "" : "/") + "single/receivers/" + receiverId;
            let patchHref = base + "/staged";
            if(patch.transport_params === null){
                try{
                    patch.transport_params = await this.buildNonRtpParams(base, senderInfo, legs);
                }catch(e){
                    networkErrors.push({href:base + "/constraints", message:e.message, code:e.code});
                    continue;
                }
            }
            for(let attempt = 1; attempt <= 2; attempt++){
                try{
                    await axios.patch(patchHref, patch, {timeout:this.getTimeout("patchTimeout", 10000)});
                }catch(e){
                    if (axios.isAxiosError(e) && e.response && e.response.status == 409) {
                        // resource version does not match this API version: try the next control
                        networkErrors.push({href:patchHref, message:"409 version conflict"});
                        break;
                    }
                    if (axios.isAxiosError(e) && e.response) {
                        let data:any = e.response.data || {};
                        let id = SyncLog.log("error", "nmos_connect", "Receiver "+receiverId+" rejected the connection: HTTP "+e.response.status,{controlHrefs,failedControl:patchHref,patch, error:data});
                        throw new LoggedError("Patch failed: " + (data.error || ("HTTP " + e.response.status)) + (data.debug ? " / " + data.debug : ""), id);
                    }
                    networkErrors.push({href:patchHref, message:e.message, code:e.code});
                    deadOrigins.add(originOf(href.href));
                    SyncLog.log("info", "nmos_connect", "Patch on "+patchHref+" failed ("+(e.code || e.message)+"), trying next control endpoint.");
                    break; // next href
                }

                if(!verify){
                    return SyncLog.log("success", "nmos_connect", "Successfully patched: "+receiverId, {href:patchHref, data:patch});
                }

                let check = await this.verifyActive(base, expectedSender, patch.master_enable);
                if(check.ok){
                    return SyncLog.log("success", "nmos_connect", "Connected and verified: "+receiverId + (attempt > 1 ? " (after retry)" : ""), {href:patchHref, data:patch, active:check.active});
                }
                if(check.unverifiable){
                    // Could not read /active (old or partial implementations): accept the PATCH result.
                    return SyncLog.log("success", "nmos_connect", "Successfully patched (not verifiable): "+receiverId, {href:patchHref, data:patch, reason:check.reason});
                }
                if(attempt == 1){
                    SyncLog.log("warning", "nmos_connect", "Receiver "+receiverId+" did not activate ("+check.reason+"), retrying once.", {active:check.active});
                    await sleep(300);
                    continue;
                }
                let id = SyncLog.log("error", "nmos_connect", "Receiver "+receiverId+" did not activate the connection: "+check.reason, {href:patchHref, patch, active:check.active});
                throw new LoggedError("Receiver did not activate: " + check.reason, id);
            }
        }
        let id = SyncLog.log("error", "nmos_connect", "Receiver Control unreachable.",{controlHrefs,patch,networkErrors});
        throw new LoggedError("Receiver Control unreachable.", id);
    }

    /**
     * Map a non-RTP sender's active transport params onto what the receiver accepts.
     * The receiver's /constraints list the parameter names per leg; MQTT sender
     * destination_host/port become receiver source_host/port.
     */
    private async buildNonRtpParams(receiverBase:string, senderInfo:CrosspointConnectionSenderInfo, legs:number){
        let constraints:any[] = [];
        let r = await axios.get(receiverBase + "/constraints", {timeout: this.getTimeout("verifyTimeout", 3000)});
        if(Array.isArray(r.data)){
            constraints = r.data;
        }
        let senderParams = senderInfo.transportParams || [];
        let rename:any = { destination_host: "source_host", destination_port: "source_port" };
        let result = [];
        for(let i = 0; i < Math.max(legs, constraints.length, 1); i++){
            let allowed = constraints[i] ? Object.keys(constraints[i]) : null;
            let src = senderParams[i] || senderParams[0] || {};
            let leg:any = {};
            for(let key of Object.keys(src)){
                let target = rename[key] && senderInfo.transport == "mqtt" ? rename[key] : key;
                if(allowed && !allowed.includes(target)){
                    continue;
                }
                leg[target] = src[key];
            }
            result.push(leg);
        }
        return result.slice(0, Math.max(legs, constraints.length, 1));
    }

    /** Read back /active of an IS-05 receiver and compare it with what was requested. */
    private async verifyActive(base:string, expectedSender:string|null, masterEnable:boolean){
        let active:any = null;
        // activate_immediate should be applied when the PATCH returns, some devices need a moment
        for(let i = 0; i < 3; i++){
            try{
                let r = await axios.get(base + "/active", {timeout:this.getTimeout("verifyTimeout", 3000)});
                active = r.data;
            }catch(e){
                if (axios.isAxiosError(e) && e.response && e.response.status == 404) {
                    return {ok:false, unverifiable:true, reason:"no /active endpoint", active:null};
                }
                if(i == 2){
                    return {ok:false, unverifiable:true, reason:"/active not readable: " + e.message, active:null};
                }
            }
            if(active){
                let senderOk = expectedSender === null || active.sender_id == expectedSender;
                let enableOk = active.master_enable === masterEnable;
                if(senderOk && enableOk){
                    return {ok:true, unverifiable:false, reason:"", active};
                }
            }
            await sleep(150 * (i + 1));
        }
        let reason = !active ? "no active state" :
            (expectedSender !== null && active.sender_id != expectedSender) ? "active sender is " + active.sender_id :
            "master_enable is " + active.master_enable;
        return {ok:false, unverifiable:false, reason, active};
    }



    async enableFlow(senderId:string, disable=false){

        try{
            let sender = this.nmosState.senders[senderId];
            let device = this.nmosState.devices[sender.device_id];
            let controlHrefs = this.connectionHrefs(device);



            let legCount = 1;
            if(Array.isArray(sender.interface_bindings) && sender.interface_bindings.length > 0){
                legCount = sender.interface_bindings.length;
            }
            let senderIsRtp = shortTransport(sender.transport).startsWith("rtp");

            // requested_time is left out for activate_immediate (strict devices reject null)
            let patch:any = {
                "receiver_id": null,
                "master_enable": !disable,
                "activation": {
                    "mode": "activate_immediate",
                },
                // rtp_enabled only exists on RTP senders
                transport_params: Array.from(
                    { length: legCount },
                    () => (senderIsRtp ? { rtp_enabled: !disable } : {})
                )
            };



            for(let href of controlHrefs){
                // TODO, version specific things
                let fixSlash = "/"
                if(href.href.endsWith("/")){
                    fixSlash = ""
                }
                let patchHref = href.href + fixSlash + "single/senders/" + senderId + "/staged";
                try{
                    await axios.patch(patchHref, patch, {timeout:this.getTimeout("patchTimeout", 10000)});
                    SyncLog.log("success", "nmos", "Successfully "+ (disable?"disabled":"enabled") + ": "+senderId, {href:patchHref, data:patch})
                    return;
                }catch(e:any){
                    if (axios.isAxiosError(e)) {
                        if(e.code == "ETIMEDOUT"){
                            // NEXT
                            SyncLog.log("info", "nmos", "Toggle Flow Active: Patch on "+senderId+" timed out, trying next.");
                        }else{
                            // TODO....
                            if(e.code == "ERR_BAD_REQUEST"){
                                SyncLog.log("error", "nmos", "Toggle Flow Active: Sender "+senderId+" returned Error: "+e.code,{controlHrefs,failedControl:patchHref,patch, error:e.response?.data,});
                            }else{
                                SyncLog.log("error", "nmos", "Toggle Flow Active: Sender "+senderId+" returned Error: "+e.code,{controlHrefs,failedControl:patchHref,patch, message:e.message});
                            }
                            return;
                        }
                    }else{
                        return;
                    }
                }
            }
        }catch(e:any){

        }

    }


    /**
     * Toggle a receiver's master_enable flag. Used by the Details page
     * to activate / deactivate a receiver without changing its current
     * sender subscription (sender_id and transport_file stay in place).
     */
    async enableReceiver(receiverId:string, disable=false){
        try{
            let receiver = this.nmosState.receivers[receiverId];
            if(!receiver){
                SyncLog.log("warning", "NMOS", "Cannot toggle receiver, unknown id: " + receiverId);
                return;
            }
            let device = this.nmosState.devices[receiver.device_id];
            let controlHrefs = this.connectionHrefs(device);

            let patch:any = {
                master_enable: !disable,
                activation: {
                    mode: "activate_immediate",
                }
            };

            for(let href of controlHrefs){
                let fixSlash = "/"
                if(href.href.endsWith("/")){
                    fixSlash = ""
                }
                let patchHref = href.href + fixSlash + "single/receivers/" + receiverId + "/staged";
                try{
                    await axios.patch(patchHref, patch, {timeout:30000});
                    SyncLog.log("success", "nmos", "Successfully " + (disable?"disabled":"enabled") + " receiver: " + receiverId, {href:patchHref, data:patch});
                    return;
                }catch(e:any){
                    if(axios.isAxiosError(e)){
                        if(e.code == "ETIMEDOUT"){
                            SyncLog.log("info", "nmos", "Toggle Receiver Active: Patch on " + receiverId + " timed out, trying next.");
                        }else{
                            if(e.code == "ERR_BAD_REQUEST"){
                                SyncLog.log("error", "nmos", "Toggle Flow Active: Sender "+receiverId+" returned Error: "+e.code,{controlHrefs,failedControl:patchHref,patch, error:e.response?.data,});
                            }else{
                                SyncLog.log("error", "nmos", "Toggle Flow Active: Sender "+receiverId+" returned Error: "+e.code,{controlHrefs,failedControl:patchHref,patch, message:e.message});
                            }
                            return;
                        }
                    }else{
                        return;
                    }
                }
            }
        }catch(e){}
    }


    async setFlowMulticast(senderId:string, data:any){

        try{
            let sender = this.nmosState.senders[senderId];
            let device = this.nmosState.devices[sender.device_id];
            let controlHrefs = this.connectionHrefs(device);

            // Determine number of legs the sender actually advertises.
            let legCount = 1;

            try{
                if(Array.isArray(sender.interface_bindings) && sender.interface_bindings.length > 0){
                    legCount = sender.interface_bindings.length;
                }
                // When present, the cached senderActive Data is used
                let activeData = this.nmosState.senderActiveData[senderId];
                if(activeData && Array.isArray(activeData.transport_params) && activeData.transport_params.length > 0){
                    legCount = activeData.transport_params.length;
                }
            }catch(e){}

            // Also stretch the array if the requested index demands it
            if(Array.isArray(data.legs)){
                data.legs.forEach((l:any)=>{
                    if(typeof l.index === "number" && l.index + 1 > legCount){
                        legCount = l.index + 1;
                    }
                });
            }

            let transportParams:any[] = [];
            for(let i=0;i<legCount;i++){
                transportParams.push({});
            }

            // Preserve the sender's current master_enable across the PATCH.
            // Per IS-05 a missing field means "leave unchanged", but some
            // firmwares (notably Merging Anubis) misread the omission and
            // deactivate the sender when only transport_params change. By
            // echoing back whatever subscription.active is right now we
            // make the behaviour deterministic across vendors.

            // Fallback, If current master enabled can not be determined, omit value.

            let patch:any = {
                "receiver_id": null,
                "activation": {
                    "mode": "activate_immediate",
                },
                "transport_params": transportParams
            };

            try{
                let s:any = this.nmosState.senders[senderId];
                if(s && s.subscription){
                    patch["master_enable"] =  s.subscription.active;
                }

                
                // Also consult the cached IS-05 active snapshot — its
                // master_enable is authoritative when present.
                let active:any = this.nmosState.senderActiveData[senderId];
                if(active && typeof active.master_enable === "boolean"){
                    patch["master_enable"] = active.master_enable;
                }
            }catch(e){}

            

            let meaningfulChange = false;
            data.legs.forEach((l)=>{

                let leg:any = {source_ip:"auto"};
                if(l.multicast !== undefined && l.multicast !== null && l.multicast !== ""){
                    leg.destination_ip = l.multicast;
                    meaningfulChange = true;
                }
                if(l.port !== undefined && l.port !== null && l.port !== ""){
                    let p = parseInt(""+l.port);
                    if(!isNaN(p) && p > 0 && p < 65536){
                        leg.destination_port = p;
                        meaningfulChange = true;
                    }
                }
                patch.transport_params[l.index] = leg;
            });

            // Last-line-of-defence: never send a PATCH that would only set
            // `source_ip: "auto"` on every leg. Such a no-op PATCH causes the
            // reconcile loop to fire forever because nothing on the device
            // changes.
            if(!meaningfulChange){
                SyncLog.log("warn", "nmos", "Refusing to send empty setFlowMulticast PATCH for " + senderId + " (no destination_ip / destination_port).");
                return;
            }

            

            for(let href of controlHrefs){
                // TODO, version specific things
                let fixSlash = ""
                if(href.href[href.href.length-1] == "/"){
                    fixSlash = ""
                }else{
                    fixSlash = "/"
                }
                let patchHref = href.href + fixSlash + "single/senders/" + senderId + "/staged";
                try{
                    await axios.patch(patchHref, patch, {timeout:this.getTimeout("patchTimeout", 10000)});
                    SyncLog.log("success", "nmos", "Successfully set multicast: "+senderId, {href:patchHref, data:patch});


                    setTimeout(()=>{
                        this.getSenderActive("senders", {path:senderId, post:sender});
                        this.getSenderManifestData("senders", {path:senderId, post:sender});
                    },1000);

                    // TODO optional: force follow of receivers on changed multicasts

                    return;
                }catch(e:any){
                    if (axios.isAxiosError(e)) {
                        if(e.code == "ETIMEDOUT"){
                            // NEXT
                            SyncLog.log("info", "nmos", "Patch on "+senderId+" timed out, trying next.");
                        }else{
                            // TODO....
                            if(e.code == "ERR_BAD_REQUEST"){
                                SyncLog.log("error", "nmos", "Sender "+senderId+" returned Error: "+e.code,{controlHrefs,failedControl:patchHref,patch, error:e?.response?.data,});
                            }else{
                                SyncLog.log("error", "nmos", "Sender "+senderId+" returned Error: "+e.code,{controlHrefs,failedControl:patchHref,patch, message:e.message});
                            }
                            return;
                        }
                    }else{
                        return;
                    }
                }
            }
        }catch(e:any){

        }

    }


    private getOne(hrefList: string[]) {
        return new Promise((resolve, reject) => {
            let promises:Promise<any>[] = [];
            hrefList.forEach((href) => {
                // One request per href (previously every href was requested twice).
                let p = axios.get(href, {timeout: this.getTimeout("queryTimeout", 5000)});
                p.catch(()=>{});
                promises.push(p);
            });
            
            Promise.any(promises)
                .then((response) => {
                    resolve(response);
                })
                .catch((error) => {
                    // TODO: Logging
                    //console.log(error);
                    reject(error);
                });
        });
    }
}

interface Connection {
    subscription: any;
    ws: WebSocket;
}

interface NmosRegistry {
    ip: string;
    port: number;
    domain: string;
    priority: number;
    source: "mdns" | "static" | "integrated";
}

interface ConnectionList {
    [name: string]: Connection;
}

interface CrosspointList {
    [name: string]: any;
}
export interface CrosspointState {
    [name: string]: CrosspointList;
}



interface CrosspointSender {
    name:string;
    type:string;
    resolution:string;
}


/** "urn:x-nmos:transport:rtp.mcast" -> "rtp.mcast", "urn:x-nmos:transport:websocket" -> "websocket" */
export function shortTransport(urn:string){
    if(typeof urn != "string" || urn == ""){
        return "";
    }
    let t = urn.startsWith("urn:x-nmos:transport:") ? urn.slice("urn:x-nmos:transport:".length) : urn;
    // urn:x-nmos:transport:rtp.ucast etc.
    if(t.startsWith("rtp")){
        return t == "rtp.mcast" ? "rtp.mcast" : "rtp";
    }
    return t;
}


/**
 * Transport parameters per media block (= leg) of an SDP file: multicast group (only when the
 * address really is multicast), destination port and source filter. Empty list when the SDP can
 * not be parsed or has no media.
 */
export function sdpTransportLegs(manifest:string){
    let legs:{multicast_ip:string, destination_port:number, source_ip:string}[] = [];
    try{
        let parsed:any = sdpTransform.parse(manifest || "");
        if(!parsed || !Array.isArray(parsed.media)){
            return legs;
        }
        for(let m of parsed.media){
            let destIp = "";
            let srcIp = "";
            if(m.sourceFilter && m.sourceFilter.destAddress){
                destIp = "" + m.sourceFilter.destAddress;
                srcIp = ("" + (m.sourceFilter.srcList || "")).split(" ")[0];
            }else if(m.connection && m.connection.ip){
                destIp = ("" + m.connection.ip).split("/")[0];
            }else if(parsed.connection && parsed.connection.ip){
                destIp = ("" + parsed.connection.ip).split("/")[0];
            }
            let multicast = /^(22[4-9]|23\d)\./.test(destIp) || /^ff/i.test(destIp);
            legs.push({
                multicast_ip: multicast ? destIp : "",
                destination_port: (typeof m.port === "number" && m.port > 0) ? m.port : 5004,
                source_ip: srcIp,
            });
        }
    }catch(e){
        return [];
    }
    return legs;
}
