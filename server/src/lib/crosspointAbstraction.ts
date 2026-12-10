import { SyncObject } from "./SyncServer/syncObject";
import { LoggedError, SyncLog } from "./syncLog";
import { error } from "console";
import { NmosRegistryConnector } from "./nmosConnector";

import { setTimeout as sleep } from 'node:timers/promises'


const { Worker } = require('worker_threads');

const crypto = require('crypto');


const fs = require("fs");
const md5 = data => crypto.createHash('md5').update(data).digest("hex")

/** Single character flow type codes used in crosspoint addresses ("3.v2", "12.a1", ...). */
export const FLOW_TYPE_TO_CHAR: { [key: string]: string } = {
    video: "v",
    audio: "a",
    data: "d",
    audiochannel: "c",
    websocket: "w",
    mqtt: "m",
    unknown: "u",
};
export const FLOW_TYPE_FROM_CHAR: { [key: string]: string } = Object.fromEntries(
    Object.entries(FLOW_TYPE_TO_CHAR).map(([k, v]) => [v, k])
);

/**
 * Runs tasks one after another per key, different keys in parallel. Used to serialize IS-05
 * connections per device: interleaving several connections on one device (sender lookup,
 * constraints, PATCH, verify of different receivers mixed) hung the nmos-cpp example node in
 * testing, while the same connections run one after another always worked. The queue is shared
 * by all callers (UI, presets, panels), so concurrent operators are serialized per device too.
 */
export class KeyedSerialQueue {
    private tails = new Map<string, Promise<any>>();
    run<T>(key:string, fn:()=>Promise<T>):Promise<T>{
        let prev = this.tails.get(key) || Promise.resolve();
        let p = prev.catch(()=>{}).then(fn);
        let tail = p.catch(()=>{});
        this.tails.set(key, tail);
        tail.then(()=>{
            if(this.tails.get(key) === tail){
                this.tails.delete(key);
            }
        });
        return p;
    }
    get size(){
        return this.tails.size;
    }
}

export interface SalvoContext {
    /** devices (queue keys) that did not answer during this salvo */
    dead: Set<string>;
}

/** Promise.allSettled with a bounded number of tasks in flight. Results keep input order. */
export async function mapLimit<T, R>(items:T[], limit:number, fn:(item:T)=>Promise<R>):Promise<PromiseSettledResult<R>[]>{
    let results:PromiseSettledResult<R>[] = new Array(items.length);
    let next = 0;
    let workers = [];
    for(let w = 0; w < Math.min(limit, items.length); w++){
        workers.push((async()=>{
            while(next < items.length){
                let i = next++;
                try{
                    results[i] = {status:"fulfilled", value: await fn(items[i])};
                }catch(e){
                    results[i] = {status:"rejected", reason:e};
                }
            }
        })());
    }
    await Promise.all(workers);
    return results;
}

 export class CrosspointAbstraction {
    public static instance: CrosspointAbstraction | null;

    public syncCrosspoint: SyncObject;
    crosspointState: CrosspointState = {devices:[]};

    worker;

    startWorker(){
        SyncLog.info("crosspoint", "Starting Worker thread.");
        this.worker = new Worker(__dirname + '/crosspointUpdateThread.js');
        this.worker.on('message', (message)=>{
            let data = JSON.parse(message);
            this.updateReturn(data);
        });
        this.worker.on('error', (error)=>{
            SyncLog.error("crosspoint", "Error in Worker Thread: "+ error.message, error);
            // TODO crash on remote system "Error in Worker Thread: Cannot read properties of null (reading 'devices')" Analyze
        });

        this.worker.on('exit', (code)=>{
            if(code == 0){
                SyncLog.info("crosspoint", "Worker Thread exit with code: "+ code);
            }else{
                SyncLog.error("crosspoint", "Worker Thread exit with code: "+ code);
                setTimeout(()=>{this.startWorker()},1000);
            }
        });
    }
    settings:any = {};
    constructor(config:any){
        this.settings = config;

        this.startWorker();




        if(CrosspointAbstraction.instance == null){
            CrosspointAbstraction.instance = this;
        }
        this.syncCrosspoint = new SyncObject("crosspoint", this.crosspointState);
        this.update();
    }

    nmosState : any = null;

    // In-process consumers (presets tally, control panels) that want every new crosspoint state.
    private stateListeners: ((state:CrosspointState)=>void)[] = [];
    onStateChange(listener:(state:CrosspointState)=>void){
        this.stateListeners.push(listener);
    }

    getFlowInfo(flowId:string){
        try{
            let manifest:any = null;
            if(flowId.startsWith("nmos_")){
                let id = flowId.slice(5);
                manifest = this.nmosState.sendersManifestDetail[id];
            }
            for(let dev of this.crosspointState.devices){
                for(let type of Object.keys(dev.senders)){
                    for( let flow of dev.senders[type]){
                        if(flow.id == flowId){
                            return {
                                flow: flow,
                                manifest: manifest
                            };
                        }
                    }
                }
            }
        }catch(e){}
        return null;
    }


    enableFlow(id:string, disable=false){
        return new Promise((resolve, reject) => {
            if(!NmosRegistryConnector.instance){
                reject();
            }else{
                if(id.startsWith("nmos_")){
                    let nmosId = id.slice(5);
                    NmosRegistryConnector.instance.enableFlow(nmosId,disable);
                }
                resolve({});
            }
        });
    }

    enableReceiver(id:string, disable=false){
        return new Promise((resolve, reject) => {
            if(!NmosRegistryConnector.instance){
                reject();
            }else{
                if(id.startsWith("nmos_")){
                    let nmosId = id.slice(5);
                    NmosRegistryConnector.instance.enableReceiver(nmosId, disable);
                }
                resolve({});
            }
        });
    }

    setMulticast(id:string, data:any){
        return new Promise((resolve, reject) => {
            if(!NmosRegistryConnector.instance){
                reject();
            }else{
                if(id.startsWith("nmos_")){
                    let nmosId = id.slice(5);
                    NmosRegistryConnector.instance.setFlowMulticast(nmosId,data);
                }
                resolve({});
            }
        });
    }

    
    crosspointApi(data:any){
        return new Promise((resolve, reject) => {
            this.worker.postMessage(JSON.stringify({
                crosspointChanges:data
            }));
            // TODO feedback.....
            resolve({});
        });
    }


    changeAlias(id:string, alias:string){
        return new Promise((resolve, reject) => {
            this.worker.postMessage(JSON.stringify({
                changeAlias:{id:id, alias:alias}
            }));
            resolve({});
        });
    }

    toggleHidden(id:string){
        return new Promise((resolve, reject) => {
            this.worker.postMessage(JSON.stringify({
                toggleHidden:{id:id}
            }));
            resolve({});
        });
    }

    /**
     * Parse a crosspoint address like "3" (whole device) or "3.v2" (flow 2 of type video on device 3).
     * The type characters are shared with the UI and presets (see FLOW_TYPE_FROM_CHAR).
     */
    static parseAddress(address:string){
        let parts = (address+"").split(".");
        let dev = parts[0];
        if(parts.length >= 2 && parts[1].length > 0){
            let type = FLOW_TYPE_FROM_CHAR[parts[1][0]] || "unknown";
            return {dev:dev, type:type, flowNum:parts[1].slice(1), deviceOnly:false};
        }
        return {dev:dev, type:"", flowNum:null, deviceOnly:true};
    }

    private selectFlows(dev:CrosspointDevice|undefined, direction:"senders"|"receivers", addr:any):CrosspointFlow[]{
        let list:CrosspointFlow[] = [];
        if(!dev){
            return list;
        }
        let group = dev[direction];
        for(let type in group){
            if(!addr.deviceOnly && type != addr.type){
                continue;
            }
            for(let flow of group[type]){
                if(addr.deviceOnly || (""+flow.num) === addr.flowNum){
                    list.push(flow);
                }
            }
        }
        return list;
    }

    /**
     * Resolve a list of {source, destination} addresses into concrete flow pairs.
     *
     * Matching rules (device level routing):
     *  - every destination flow gets the lowest numbered, not yet used source flow of the same type
     *  - a destination without a compatible source is left untouched (it is NOT disconnected)
     *  - source "" or "__disconnect" disconnects all addressed destinations
     *  - typeFilter (optional) restricts device level routing to these flow types ("routing level")
     */
    resolveConnections(list:{source:string, destination:string}[], typeFilter:string[]|null = null){
        let deviceIndex = new Map<string, CrosspointDevice>();
        for(let dev of this.crosspointState.devices){
            deviceIndex.set(""+dev.num, dev);
        }

        let connections:{src:CrosspointFlow|null, srcDev:CrosspointDevice|null, dst:CrosspointFlow, dstDev:CrosspointDevice}[] = [];
        let skipped:{source:string, destination:string, dst:string, reason:string}[] = [];

        for(let c of list){
            let source = (c.source === undefined || c.source === null) ? "" : c.source+"";
            let destination = c.destination+"";
            let disconnect = (source == "" || source == "__disconnect");

            let dstAddr = CrosspointAbstraction.parseAddress(destination);
            let dstDev = deviceIndex.get(dstAddr.dev);
            let dstFlows = this.selectFlows(dstDev, "receivers", dstAddr);
            if(typeFilter && dstAddr.deviceOnly){
                dstFlows = dstFlows.filter((f)=>typeFilter.includes(f.type));
            }
            if(dstFlows.length == 0){
                skipped.push({source, destination, dst:"", reason:"destination not found"});
                continue;
            }

            if(disconnect){
                for(let dstFlow of dstFlows){
                    connections.push({src:null, srcDev:null, dst:dstFlow, dstDev:dstDev});
                }
                continue;
            }

            let srcAddr = CrosspointAbstraction.parseAddress(source);
            let srcDev = deviceIndex.get(srcAddr.dev);
            let srcFlows = this.selectFlows(srcDev, "senders", srcAddr);
            if(srcFlows.length == 0){
                skipped.push({source, destination, dst:"", reason:"source not found"});
                continue;
            }

            // Sorted once, so "lowest num first" is a simple scan.
            srcFlows.sort((a,b)=>a.num - b.num);
            let usedSources = new Set<string>();
            let single = srcFlows.length == 1 && dstFlows.length == 1;

            for(let dstFlow of dstFlows){
                let match:CrosspointFlow|null = null;
                for(let srcFlow of srcFlows){
                    if(usedSources.has(srcFlow.id)){
                        continue;
                    }
                    // A single explicit flow to flow route is always honoured; device level
                    // matching only pairs flows of the same type.
                    let srcT = srcFlow.capabilities ? srcFlow.capabilities.transport : "";
                    let dstT = dstFlow.capabilities ? dstFlow.capabilities.transport : "";
                    let transportOk = !srcT || !dstT || srcT == dstT;
                    if(single || (srcFlow.type == dstFlow.type && transportOk)){
                        match = srcFlow;
                        break;
                    }
                }
                if(match){
                    usedSources.add(match.id);
                    connections.push({src:match, srcDev:srcDev, dst:dstFlow, dstDev:dstDev});
                }else{
                    skipped.push({source, destination, dst:dstFlow.id, reason:"no compatible source flow"});
                }
            }
        }

        // If the same destination is addressed more than once, the last one wins.
        let byDst = new Map<string, any>();
        for(let c of connections){
            byDst.set(c.dst.id, c);
        }
        return {connections:Array.from(byDst.values()), skipped};
    }

    makeConnection(data:any){
        return new Promise(async(resolve, reject) => {
            try{
                let preview = true;
                let prepare = false;
                let skipUnchanged = data && data.skipUnchanged === true;
                let list = [];
                if(data.hasOwnProperty("multiple") && Array.isArray(data.multiple)){
                    list = data.multiple;
                }else if(data.hasOwnProperty("source") && data.hasOwnProperty('destination')){
                    list = [{source:data.source+"", destination:data.destination+""}];
                }

                if(data.hasOwnProperty("preview") && data.preview === false){
                    preview = false;
                }
                if(data.hasOwnProperty("prepare") && data.prepare === true){
                    prepare = true;
                    preview = false;
                }

                let typeFilter = Array.isArray(data.types) && data.types.length > 0 ? data.types.map((t)=>""+t) : null;
                let {connections, skipped} = this.resolveConnections(list, typeFilter);

                let unchanged = 0;
                if(skipUnchanged){
                    connections = connections.filter((c)=>{
                        let target = c.src ? c.src.id : "";
                        let current = c.dst.connectedFlowId || "";
                        if(target == current){
                            unchanged++;
                            return false;
                        }
                        return true;
                    });
                }

                if(preview){
                    resolve({
                        connections: connections.map((c)=>({src:(c.src?c.src.id:null), dst:c.dst.id, status:"preview"})),
                        skipped, unchanged
                    });
                    return;
                }
                if(prepare){
                    resolve({
                        connections: connections.map((c)=>({src:c.src, dst:c.dst, srcDev:(c.src ? c.srcDev : null), dstDev:c.dstDev, status:"prepare"})),
                        skipped, unchanged
                    });
                    return;
                }

                // Sender info (incl. SDP download) is fetched once per sender for the whole batch,
                // not once per receiver, and the number of parallel IS-05 PATCHes is bounded so a
                // large salvo does not flood the network or the devices.
                let senderInfoCache = new Map<string, Promise<CrosspointConnectionSenderInfo>>();
                let salvo:SalvoContext = { dead: new Set<string>() };
                let limit = this.getConnectConcurrency();
                let connectionResponses = [];

                let connects = connections.filter((c)=>c.src);
                let disconnects = connections.filter((c)=>!c.src);

                for(let group of [connects, disconnects]){
                    let results = await mapLimit(group, limit, (c)=>this.executeConnection(c.src, c.dst, senderInfoCache, salvo));
                    for(let r of results){
                        connectionResponses.push(r.status == "fulfilled" ? r.value : r.reason);
                    }
                }

                resolve({connections:connectionResponses, skipped, unchanged});
            }catch(e){
                SyncLog.error("crosspoint", "makeConnection failed: "+e.message, e);
                reject({message:e.message});
            }
        });
    }

    private getConnectConcurrency(){
        let v = 16;
        try{
            if(this.settings && this.settings.nmos && typeof this.settings.nmos.connectConcurrency == "number"){
                v = Math.max(1, Math.floor(this.settings.nmos.connectConcurrency));
            }
        }catch(e){}
        return v;
    }

    private getSenderInfo(src:CrosspointFlow, cache?:Map<string, Promise<CrosspointConnectionSenderInfo>>){
        if(!src.id.startsWith("nmos_")){
            return Promise.resolve(null);
        }
        let nmosId = src.id.slice(5);
        if(cache && cache.has(nmosId)){
            return cache.get(nmosId);
        }
        let p = NmosRegistryConnector.instance.connectionGetSenderInfo(nmosId);
        if(cache){
            cache.set(nmosId, p);
        }
        return p;
    }

    private deviceQueue = new KeyedSerialQueue();

    /** Queue key of the device behind a receiver: its IS-05 control host, else its own id. */
    private deviceKeyOf(dst:CrosspointFlow){
        if(dst && dst.id && dst.id.startsWith("nmos_") && NmosRegistryConnector.instance){
            let key = NmosRegistryConnector.instance.getDeviceQueueKey(dst.id.slice(5));
            if(key){
                return key;
            }
        }
        return dst ? "flow:" + dst.id : "none";
    }

    /**
     * Connect one receiver. Connections to the same device run strictly one after another
     * (see KeyedSerialQueue); different devices in parallel. Within a salvo, once a device
     * did not answer, its remaining connections fail immediately instead of each waiting for
     * its own timeout.
     */
    executeConnection(src:CrosspointFlow, dst:CrosspointFlow, senderInfoCache?:Map<string, Promise<CrosspointConnectionSenderInfo>>, salvo?:SalvoContext){
        let key = this.deviceKeyOf(dst);
        let deadResult = () => ({src:src, dst:dst, status:"failed", detail:{message:"Device not responding (an earlier request to it in this salvo failed), skipped.", log:""}});
        if(salvo && salvo.dead.has(key)){
            return Promise.reject(deadResult());
        }
        return this.deviceQueue.run(key, () => {
            if(salvo && salvo.dead.has(key)){
                return Promise.reject(deadResult());
            }
            return this.executeConnectionNow(src, dst, senderInfoCache).catch((e:any) => {
                // Only the receiver's own control endpoint being unreachable marks this device dead.
                // A timeout while reading a *sender* (another device) must not fail it.
                if(salvo && e && e.detail && /^Receiver Control unreachable/.test(e.detail.message || "")){
                    salvo.dead.add(key);
                }
                throw e;
            });
        });
    }

    private executeConnectionNow(src:CrosspointFlow, dst:CrosspointFlow, senderInfoCache?:Map<string, Promise<CrosspointConnectionSenderInfo>>){
        return new Promise(async(resolve, reject) => {
            if(!dst){
                let id = SyncLog.log("warning", "connect_crosspoint", "Connect command without destination.")
                reject({src:src,dst:dst,status:"nc", detail:{message:"Destination missing",log:id}});
                return;
            }
            if(!dst.id.startsWith("nmos_")){
                let id = SyncLog.log("warning", "connect_crosspoint", "Destination "+dst.id+" is not an NMOS receiver, can not connect.");
                reject({src:src,dst:dst,status:"nc", detail:{message:"Destination is not controllable",log:id}});
                return;
            }

            let senderInfo:CrosspointConnectionSenderInfo|null = null;
            if(src){
                SyncLog.log("info", "connect_crosspoint", "Make Connect: Receiver "+ dst.id + "    <   Sender " + src.id)
                try{
                    senderInfo = await this.getSenderInfo(src, senderInfoCache);
                }catch(e){
                    senderInfo = null;
                }
                if(!senderInfo){
                    reject({src:src,dst:dst,status:"failed", detail:{message:"Failed to get sender info", log:""}});
                    return;
                }
            }else{
                SyncLog.log("info", "connect_crosspoint", "Make Connect: Receiver "+ dst.id + "    <   Disconnect")
                senderInfo = {
                    senderId: "disconnect",
                    interfaces:[],
                    manifestFile:"",
                    active:false,
                    error:"",
                    transport:""
                }
            }

            try{
                let nmosId = dst.id.slice(5);
                let log = await NmosRegistryConnector.instance.makeConnection(nmosId,senderInfo);
                if(senderInfo.senderId == "disconnect"){
                    resolve({src:src,dst:dst,status:"ok_dis", detail:{message:"Success",log:""+log}});
                }else{
                    resolve({src:src,dst:dst,status:"ok", detail:{message:"Success",log:""+log}});
                }
            }catch(e){
                if(e instanceof LoggedError){
                    reject({src:src,dst:dst,status:"failed", detail:{message:e.message, log:e.logId}});
                }else{
                    reject({src:src,dst:dst,status:"failed", detail:{message:e.message, log:""}});
                }
            }
        });
    }


    /**
     * Find every receiver currently connected to the given sender and
     * re-execute the connection. Used whenever the sender's multicast
     * (or any other SDP-relevant field) changes — without this, receivers
     * would keep listening to the old destination IP / port.
     *
     * Always runs (no settings gate). Caller is responsible for triggering
     * only when an actual change happened.
     */
    public reconnectReceiversOfSender( senderId:string, triggerSource = "unknown"){
        let nmos_senderId = "nmos_"+senderId
        let src:CrosspointFlow = null;
        let dsts:CrosspointFlow[] = [];
        for(let dev of this.crosspointState.devices){
            for(let type of Object.keys(dev.senders)){
                for( let flow of dev.senders[type]){
                    if(flow.id == nmos_senderId){
                       src = flow;
                    }
                }
            }
            for(let type of Object.keys(dev.receivers)){
                for( let flow of dev.receivers[type]){
                    if(flow.connectedFlowId == nmos_senderId){
                        dsts.push(flow);
                    }
                }
            }
        }
        if(!src) return;

        if(src && dsts.length > 0){
            let cache = new Map<string, Promise<CrosspointConnectionSenderInfo>>();
            let salvo:SalvoContext = { dead: new Set<string>() };
            mapLimit(dsts, this.getConnectConcurrency(), (dst)=>this.executeConnection(src, dst, cache, salvo)).then(()=>{}).catch(()=>{});
            for(let dst of dsts){
                SyncLog.info("crosspoint","Reconnecting receiver " + dst.id + " because sender " + src.id + " transport params changed, trigger source: " + triggerSource);
            }
        }
    }

    /**
     * Called when the SDP of a sender changed (detected by manifest re-fetch
     * in nmosConnector — covers anything: multicast IP, port, channel count,
     * video format, colorimetry, transfer characteristic, …).
     *
     * Gated by `settings.reconnectOnSdpChanges`
     */
    reconnectOnChangesFromSdp( senderId:string ){
        if(!this.settings.reconnectOnSdpChanges){
            return;
        }
        this.reconnectReceiversOfSender(senderId, "sdp");
    }

    updateFromNmos(state:any){
        this.nmosState = state;
        this.update();
    }

    update(){
        this.worker.postMessage(JSON.stringify({
            nmosState:this.nmosState,
        }))
    }

    updateReturn(data:any){
        if(data.hasOwnProperty("crosspointState")){
            this.crosspointState = data.crosspointState;
            // The state was just JSON.parsed from the worker message, nobody else holds a
            // reference, so the sync object can take it over without a deep copy.
            this.syncCrosspoint.setState(this.crosspointState, 0, false, true);
            for(let l of this.stateListeners){
                try{ l(this.crosspointState); }catch(e){ SyncLog.error("crosspoint", "State listener failed: "+e.message, e); }
            }
        }

        if(data.hasOwnProperty("log")){
            SyncLog.log(data.log.severity, data.log.topic, data.log.text, data.log.raw);
        }

        if(data.hasOwnProperty("nmosSetMulticast")){
            if(NmosRegistryConnector.instance){
                NmosRegistryConnector.instance.setFlowMulticast(data.nmosSetMulticast.nmosId,data.nmosSetMulticast.multicast);
            }
        }
    }



}


export interface CrosspointEndpoint {
    type: "flow" | "device" | "channel",
    id: string
};

export interface CrosspointCapabilities {
    mediaTypes:string[],
    transport:string,
    dash7:boolean
};

export interface CrosspointFlowBitrate {
    v:number,
    hint:string
}

export interface CrosspointFlowLeg {
    index:number,
    dstIp:string,
    dstPort:string|number,
    srcIp:string
}


export interface CrosspointFlow {
    id:string,
    order : number,
    available:boolean,
    active:boolean,
    num:number,
    dynamic:boolean,
    name:string,

    alias:string,
    hidden:boolean,

    connectedFlowId:string,
    connectedFlowLabel:string,
    connectedFlowFormat:string,

    type:"video" | "audio" | "data" | "mqtt" | "websocket" | "audiochannel" | "unknown",
    format: string,
    manifestOk:boolean,
    capabilities:CrosspointCapabilities,
    capLimits:string,
    channelNumber: number,
    sourceNumber: number,
    bitrate:CrosspointFlowBitrate,
    legs:CrosspointFlowLeg[]
};



export interface CrosspointDevice {
    id:string,
    order:number,
    available:boolean,
    num:number,
    dynamic:boolean,
    name:string,
    ip:string,
    alias:string,
    hidden:boolean,
    senderIds:string[],
    receiverIds:string[],
    connectedFlows:string[],

    senders:  {
        audio: CrosspointFlow[],
        audiochannel:CrosspointFlow[],
        video: CrosspointFlow[],
        data: CrosspointFlow[],
        websocket:CrosspointFlow[],
        mqtt: CrosspointFlow[],
        unknown: CrosspointFlow[],
    },
    receivers:  {
        audio: CrosspointFlow[],
        audiochannel:CrosspointFlow[],
        video: CrosspointFlow[],
        data: CrosspointFlow[],
        websocket:CrosspointFlow[],
        mqtt: CrosspointFlow[],
        unknown: CrosspointFlow[],
    },

    clockSourceId:string,
    clockLocked:boolean,
  }

export interface CrosspointState {
    devices: CrosspointDevice[]
}


export interface CrosspointShadowFlow {
    id:string,
    num:number,
    order : number,
    name:string,
    type:"video" | "audio" | "data" | "mqtt" | "websocket" | "audiochannel" | "unknown",
    channelNumber: number,
};

export interface CrosspointConnectionSenderInfo {
    senderId:string,
    manifestFile:string,
    interfaces:any[],
    active:boolean,
    error:string,
    transport:string,
    /** IS-05 active transport_params of the sender (non-RTP transports) */
    transportParams?:any[]
}

export interface CrosspointShadowDevice {
    id:string,
    num:number,
    order:number,
    name:string,
    available:boolean,
    senders:  {
        audio: { [name: string]: CrosspointShadowFlow },
        audiochannel: { [name: string]: CrosspointShadowFlow },
        video: { [name: string]: CrosspointShadowFlow },
        data: { [name: string]: CrosspointShadowFlow },
        websocket: { [name: string]: CrosspointShadowFlow },
        mqtt: { [name: string]: CrosspointShadowFlow },
        unknown: { [name: string]: CrosspointShadowFlow },
    },
    receivers:  {
        audio: { [name: string]: CrosspointShadowFlow },
        audiochannel: { [name: string]: CrosspointShadowFlow },
        video: { [name: string]: CrosspointShadowFlow },
        data: { [name: string]: CrosspointShadowFlow },
        websocket: { [name: string]: CrosspointShadowFlow },
        mqtt: { [name: string]: CrosspointShadowFlow },
        unknown: { [name: string]: CrosspointShadowFlow },
    },
    
  }
export interface CrosspointShadowState {
    devices: {
        [name: string]: CrosspointShadowDevice
    }

}


