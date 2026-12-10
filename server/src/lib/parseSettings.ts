/**
 * Parse "host:port[:priority], host:port[:priority]" (e.g. from NMOS_STATIC_REGISTRIES)
 * into staticNmosRegistries entries. Invalid entries are ignored.
 */
export function parseRegistryList(value:string){
    let list = [];
    for(let part of (value || "").split(",")){
        let p = part.trim();
        if(!p){
            continue;
        }
        let m = /^([^:\s]+):(\d{1,5})(?::(\d+))?$/.exec(p);
        if(!m){
            continue;
        }
        let port = parseInt(m[2]);
        if(port < 1 || port > 65535){
            continue;
        }
        list.push({ip:m[1], port:port, priority:m[3] ? parseInt(m[3]) : 10, domain:""});
    }
    return list;
}

export function parseSettings(settings:any){

    // Environment override, used by the bundled registry compose files.
    if(process.env.NMOS_STATIC_REGISTRIES){
        settings.staticNmosRegistries = parseRegistryList(process.env.NMOS_STATIC_REGISTRIES);
    }
    if(!Array.isArray(settings.staticNmosRegistries)){
        settings.staticNmosRegistries = [];
    }


    if(!settings.hasOwnProperty("reconnectOnSdpChanges")){
        settings.reconnectOnSdpChanges = false;
    }else{
        if(typeof settings.reconnectOnSdpChanges != "boolean"){
            settings.reconnectOnSdpChanges = false;
        }
    }


    if(!settings.hasOwnProperty("fixSdpBugs")){
        settings.fixSdpBugs = false;
    }else{
        if(typeof settings.fixSdpBugs != "boolean"){
            settings.fixSdpBugs = false;
        }
    }


    if(!settings.hasOwnProperty("autoMulticast")){
        settings.autoMulticast = false;
    }else{
        if(typeof settings.autoMulticast != "boolean"){
            settings.autoMulticast = false;
        }
    }


    if(!settings.hasOwnProperty("firstDynamicNumber")){
        settings.firstDynamicNumber = 1000;
    }else{
        if(typeof settings.firstDynamicNumber != "number"){
            settings.firstDynamicNumber = 1000;
        }else{
            settings.firstDynamicNumber = Number.parseInt(settings.firstDynamicNumber);
        }

        if(settings.firstDynamicNumber < 1){
            settings.firstDynamicNumber = 1000;
        }
    }




    return settings;
}