<script lang="ts">
    import type { Source } from "postcss";
    import ServerConnector from "../lib/ServerConnector/ServerConnectorService"
      import type { Subject } from "rxjs";
      import { onDestroy, onMount } from "svelte";
      import { createEventDispatcher } from 'svelte';

      import { Icon, ChevronRight, VideoCamera, Microphone, CodeBracketSquare, MagnifyingGlass,  SpeakerWave, Tv,Pencil, Eye, EyeSlash, Link, InformationCircle, Camera, ArrowUturnLeft } from "svelte-hero-icons";
    import { getSearchTokens, tokenSearch } from "../lib/functions";
    import OverlayMenuService from "../lib/OverlayMenu/OverlayMenuService";

    interface PresetConnection {
      destinationId: string;
      destinationLabel: string;
      sourceId: string;
      sourceLabel: string;
    }
    interface Preset {
      id: string;
      name: string;
      type: "absolute" | "relative";
      connections: PresetConnection[];
      createdAt: number;
      updatedAt: number;
    }
    
      interface CrosspointConnect {
        source:string,
        destination:string
      };
  
    let senders:any[] = [];
    let receivers:any[] = [];
    let sourceState:any = {}

    let trigerUpdate = "";

    export let autoTake = true;
    const dispatch = createEventDispatcher();
    


    let filter:any = {
      version:11338,
      showUnavailable:false,
      showHidden: false,
      searchReceivers:"",
      searchSenders:"",
      showAudioChannels:false,
      expanded: { senders :[], receivers :[]}
    };

    let searchExpandedReceivers:string[] = [];
    let searchExpandedSenders:string[] = [];
  
    let sync:Subject<any> ;

    // Preset state - list is kept live via the "presets" server sync object (see onMount),
    // so it updates immediately across every open browser tab/client, not just this one.
    let presets: Preset[] = [];
    let presetSync:Subject<any>;
    let snapshotName: string = "";
    let presetType: "absolute" | "relative" = "absolute";
    let saveSnapshotModal: any;
    let recallSnapshotModal: any;
    let diffModal: any;
    let overwritePresetId: string = "";   // "" = save as new preset
    let presetStatus: { active: string[], lastRecalled: { id: string, name: string, at: number } | null } = { active: [], lastRecalled: null };
    let presetStatusSync: Subject<any>;
    let presetDiff: { presetId: string, presetName: string, entries: any[] } | null = null;
    let presetFilter = "";
    let importInput: HTMLInputElement;
    $: filteredPresets = presetFilter.trim() == ""
      ? presets
      : presets.filter((p) => p.name.toLowerCase().includes(presetFilter.trim().toLowerCase()));

    let flowTypes = ["video", "audio", "data", "mqtt", "websocket", "audiochannel", "unknown"];


    function getFlowTypeIcon(type:any, source=true){
      if(source){
        switch(type){
          case "video":
            return VideoCamera;
            break;
          case "audio":
          case "audiochannel":
            return Microphone;
            break;
          case "data":
          case "mqtt":
          case "websocket":
            return CodeBracketSquare;
            break;
          default:
              return "";
              break;
        }
      }else{
        switch(type){
          case "video":
            return Tv;
            break;
          case "audio":
          case "audiochannel":
            return SpeakerWave;
            break;
          case "data":
          case "mqtt":
          case "websocket":
            return CodeBracketSquare;
            break;
          default:
              return "";
              break;
        }
      }
    }
  
    onMount(async () => {
      try{
        let f = localStorage.getItem("nmos_crosspoint_filter");
        if(f){
          let tempFilter = JSON.parse(f);
          if(tempFilter.version == filter.version){
            filter = tempFilter;
          }else{
            console.log("Resetting crosspoint filter localstorage.");
            saveFilter();
          }
        }
      }catch(e){}

      // Presets are pushed live from the server (same JSON-patch sync mechanism as the
      // crosspoint state itself), so this stays current across saves/deletes/renames from
      // any client without an explicit reload call.
      presetSync = ServerConnector.sync("presets");
      presetSync.subscribe((list:any)=>{
        presets = Array.isArray(list) ? list : [];
      });
      // Which presets match the live routing right now (tally) and which one was recalled last.
      presetStatusSync = ServerConnector.sync("presetStatus");
      presetStatusSync.subscribe((st:any)=>{
        if(st && Array.isArray(st.active)){
          presetStatus = st;
        }
      });

      sync = ServerConnector.sync("crosspoint");
      sync.subscribe((obj:any)=>{
        sourceState = obj;
        scheduleDoFilter();
      });
    });

    // Bursts of incoming patches (a big multi-connection Take, a registry resync touching
    // many devices) previously each triggered their own full doFilter() pass - including a
    // structuredClone() of every device - even when several patches land in the same frame.
    // Coalescing to one recompute per animation frame keeps updates just as responsive to the
    // eye while collapsing N redundant passes into 1 during a burst.
    let doFilterScheduled = false;
    function scheduleDoFilter(){
      if(doFilterScheduled){
        return;
      }
      doFilterScheduled = true;
      requestAnimationFrame(()=>{
        doFilterScheduled = false;
        doFilter();
      });
    }

    function changeFilter(){
      setTimeout(()=>{
      doFilter();

      saveFilter();
    },10)
    }

    function doFilter (){
      senders = [];
      receivers = [];
      searchExpandedReceivers = [];
      searchExpandedSenders = [];

      if(sourceState.devices){
        sourceState.devices.forEach((dev:any)=>{
          let senderCount = 0;
          let receiverCount = 0;
          flowTypes.forEach((type)=>{
            senderCount += dev.senders[type].length;
            receiverCount += dev.receivers[type].length;
          })
          if(senderCount == 0 && receiverCount == 0){
            return;
          }
          // One structuredClone() per device instead of two (previously cloned once while
          // building `senders` and again, separately, while building `receivers`, for every
          // device on every recompute). The senders-list and receivers-list entries end up
          // exposing disjoint branches (receivers:undefined vs senders:undefined respectively)
          // of the same clone, so they stay fully independent of each other and of the live
          // sourceState - just built from one deep copy instead of two.
          let clone = structuredClone(dev);
          if(senderCount > 0){
            let d:any = {...clone, receivers: undefined};
            senders.push(d);
          }
          if(receiverCount > 0){
            let d:any = {...clone, senders: undefined};
            receivers.push(d);
          }
        })

        if(!filter.showUnavailable){
          receivers = receivers.filter((dev)=>{
            flowTypes.forEach((type)=>{
              dev.receivers[type] = dev.receivers[type].filter((flow:any)=>{
                if(flow.available){
                  return true;
                }
                return false;
              });
            });

            let count = 0;
            flowTypes.forEach((type)=>{
              count+= dev.receivers[type].length;
            })
            if(count > 0){
              return true;
            }
            return false;
          });

          senders = senders.filter((dev)=>{
            flowTypes.forEach((type)=>{
              dev.senders[type] = dev.senders[type].filter((flow:any)=>{
                if(flow.available){
                  return true;
                }
                return false;
              });
            });

            let count = 0;
            flowTypes.forEach((type)=>{
              count+= dev.senders[type].length;
            })
            if(count > 0){
              return true;
            }
            return false;
          });
        }

        if(!filter.showHidden){
          receivers = receivers.filter((dev)=>{
            if(dev.hidden){
              return false;
            }
            flowTypes.forEach((type)=>{
              dev.receivers[type] = dev.receivers[type].filter((flow:any)=>{
                if(flow.hidden){
                  return false;
                }
                return true;
              });
            });
            return true
          });

          senders = senders.filter((dev)=>{
            if(dev.hidden){
              return false;
            }
            flowTypes.forEach((type)=>{
              dev.senders[type] = dev.senders[type].filter((flow:any)=>{
                if(flow.hidden){
                  return false;
                }
                return true;
              });
            });
            return true;
          });
        }

        // Search
        if(filter.searchReceivers != ""){
          let searchTokens = getSearchTokens(filter.searchReceivers);
          receivers = receivers.filter((dev:any)=>{
            let flowFound = false;
            for(let type in dev.receivers){
              
              // TODO mybe add original Name to search fields?
              dev.receivers[type].filter((recv:any)=>{
                let found = tokenSearch(recv, searchTokens, ["alias", "name"]);
                if(found){
                  flowFound = true;
                }
                return found;
              });

              
            }
            let self = tokenSearch(dev, searchTokens, ["alias", "name"]);
            if(flowFound && !self){
              searchExpandedReceivers.push(dev.id);
            }

            
            if(flowFound || self ){
              return true;
            }
            return false;
          }); 
        }

        if(filter.searchSenders != ""){
          let searchTokens = getSearchTokens(filter.searchSenders);
          senders = senders.filter((dev:any)=>{
            let flowFound = false;
            for(let type in dev.senders){
              
              // TODO mybe add original Name to search fields?
              dev.senders[type].filter((send:any)=>{
                let found = tokenSearch(send, searchTokens, ["alias", "name"]);
                if(found){
                  flowFound = true;
                }
                return found;
              });

              
            }
            let self = tokenSearch(dev, searchTokens, ["alias", "name"]);
            if(flowFound && !self){
              searchExpandedSenders.push(dev.id);
            }

            
            if(flowFound || self ){
              return true;
            }
            return false;
          }); 
        }

        // Precompute O(1) membership sets once per device, per doFilter() run, instead of
        // scanning senderIds/receiverIds/connectedFlows arrays inside getConnectClass() for
        // every single grid cell. With N devices this is O(N) here vs. the previous
        // O(rows x cols x list length) cost paid on every render.
        receivers.forEach((dev:any)=>{
          dev.receiverIdSet = new Set(dev.receiverIds);
          dev.connectedFlowSet = new Set(dev.connectedFlows);
        });
        senders.forEach((dev:any)=>{
          dev.senderIdSet = new Set(dev.senderIds);
        });
    }
      
    }
    function isSenderExpanded(id:string){
      if(searchExpandedSenders.includes(id)){
        return true;
      }
      if(filter.expanded.senders.includes(id)){
        return true;
      }
      return false;
    }
    function isReceiverExpanded(id:string){
      if(searchExpandedReceivers.includes(id)){
        return true;
      }
      if(filter.expanded.receivers.includes(id)){
        return true;
      }
      return false;
    }

    function toggleExpandSender(id:string){
      let index = searchExpandedSenders.indexOf(id);
      if(index != -1){
        searchExpandedSenders.splice(index,1);
      }
      index = filter.expanded.senders.indexOf(id);
      if(index == -1){
        filter.expanded.senders.push(id);
      }else{
        filter.expanded.senders.splice(index,1);
      }
      
      saveFilter();
      senders = [...senders]
    }

    function toggleExpandReceiver(id:string){

      let index = searchExpandedReceivers.indexOf(id);
      if(index != -1){
        searchExpandedReceivers.splice(index,1);
      }
      index = filter.expanded.receivers.indexOf(id);
      if(index == -1){
        filter.expanded.receivers.push(id);
      }else{
        filter.expanded.receivers.splice(index,1);
      }
      saveFilter();
      receivers = [...receivers]
      
    }


    function saveFilter(){
      localStorage.setItem("nmos_crosspoint_filter", JSON.stringify(filter));
    }
  
    onDestroy(() => {
      sync.unsubscribe();
      ServerConnector.unsync("crosspoint");
      if(presetSync){
        presetSync.unsubscribe();
        ServerConnector.unsync("presets");
      }
      if(presetStatusSync){
        presetStatusSync.unsubscribe();
        ServerConnector.unsync("presetStatus");
      }
    });

 


    function receiverCapable(dest:any, src:any){
      if(dest.type == src.type){
        return true;
      }
      return false;
    }

    // Derived once whenever preparedConnectList / workingConnectList actually change (Svelte
    // reactivity), not once per grid cell. getConnectClass() below does O(1) lookups against
    // these instead of scanning + nested-looping the source lists for every cell in the matrix.
    function buildPairSet(list:any[]){
      let s = new Set<string>();
      for(let c of list){
        if(c.src && c.dst){
          s.add(c.src.id+"|"+c.dst.id);
        }
      }
      return s;
    }
    $: preparedPairSet = buildPairSet(preparedConnectList);
    $: workingPairSet = buildPairSet(workingConnectList);


    function connect (srcDev:any,src:any,dstDev:any, dst:any, force = false) {
     


        if(src && dst){
          // Flow to Flow connection can be directly added
          let newList = [];
          newList.push({
              srcDev:srcDev,
              src:src,
              dstDev:dstDev,
              dst:dst
          })
          cleanPreparedConnections(newList);
          receivers = [... receivers]
          if(autoTake){
              takeConnect();
          }else{
            // TODO Toggle (remove prepared) if is selected
          }
        }else{
          // Device connection, flow list needs to be generated by server
          let srcString = getDevcieNameString(srcDev,src);
          let dstString = getDevcieNameString(dstDev,dst);
      
          ServerConnector.post("makeconnection", {
            prepare:true,
            source:srcString,
            destination:dstString
          }).then((response)=>{
            let newList = []
            response.data.connections.forEach((c)=>{
              newList.push({
                srcDev:c.srcDev,
                src:c.src,
                dstDev:c.dstDev,
                dst:c.dst
              })
            })
              cleanPreparedConnections(newList);
            receivers = [...receivers]
            if(autoTake){
              takeConnect();
            }else{
              // TODO Toggle (remove prepared) if is selected
            }
          }).catch((e)=>{
            // TODO, error handling
            ServerConnector.addFeedback({
              message:"Can not connect: "+e.message,
              level:"error"
            })
            console.log(e)
          })
        }
    }


    export function takeConnect(){
      doConnect(preparedConnectList);
      workingConnectList = preparedConnectList;
      preparedConnectList = [];
      receivers = [...receivers]
      updateGlobalTake();
    }




    let preparedModal:any;
    export function openPreparedConnectModal(){
      preparedModal.showModal();
    }

    export function clearConnect( dstId : string = ""){
      if(dstId == ""){
        preparedConnectList = [];
        receivers = [...receivers];
      }else{
        preparedConnectList = preparedConnectList.filter((c)=>{
          if(dstId == c.dst.id){
            return false
          }else{
            return true
          }
        });
        receivers = [...receivers];
      }
      updateGlobalTake();
    }

    function cleanPreparedConnections(newList){
      preparedConnectList = preparedConnectList.filter((c)=>{
        for(let n of newList){
          if(n.dst.id == c.dst.id){
            return false;
          }else{

          }
        }
        return true;

      })
      newList.forEach((n)=>{
        preparedConnectList.push(n);
      })

      updateGlobalTake();
    }

    let previewTimer:any = null;
    
    function getDeviceConnectionPreview(srcDev:any,src:any,dstDev:any, dst:any){
      
      previewTimer = setTimeout(()=>{
        previewTimer = null;
        previewConnect(srcDev,src,dstDev,dst);
      },200)

    }
    function clearDeviceConnectionPreview(){
      if(previewTimer){
        clearTimeout(previewTimer);
        previewTimer = null;
        previewConnectList = []
        
      }else{
        if(previewConnectList.length > 0){
          previewConnectList = []
          receivers = [...receivers]
        }else{
          previewConnectList = []
        }
      }
      updateGlobalTake();
    }

    function getDevcieNameString(dev:any,flow:any){
      let ret = "";

      if(dev){
        ret+=dev.num
        if(flow){
          ret+= "."+renderFlowTypeShort(flow.type) + "" +flow.num
        }
      }
      return ret;
    }

    function previewConnect(srcDev:any,src:any,dstDev:any, dst:any) {
      let srcString = getDevcieNameString(srcDev,src);
      let dstString = getDevcieNameString(dstDev,dst);
      
      ServerConnector.post("makeconnection", {
        preview:true,
        source:srcString,
        destination:dstString
      }).then((response)=>{
        previewConnectList = [];
        response.data.connections.forEach((c)=>{
          previewConnectList.push({src:c.src, dst:c.dst})

        })
        receivers = [...receivers]
        updateGlobalTake();
      }).catch((e)=>{
        console.log(e)
      })
    }

    
    function doConnect(list:any[]) {
      let reducedList:any[] = [];
      list.forEach((l)=>{
        let srcString = getDevcieNameString(l.srcDev,l.src);
        let dstString = getDevcieNameString(l.dstDev,l.dst);
        reducedList.push({
          source:srcString,
          destination:dstString
        })
      });
      
      // TODO Activating....
      ServerConnector.post("makeconnection", {multiple:reducedList,preview:false}).then((response:any)=>{
        showConnectResponse(response.data);
        workingConnectList = [];
        receivers = [...receivers];
      }).catch((e)=>{
        workingConnectList = [];
        receivers = [...receivers];
      });
      // TODO error
    }

    let preparedConnectList :any[] = [];
    let previewConnectList:any[] = [];
    let workingConnectList:any[] = [];

    function updateGlobalTake(){
      dispatch("updateGlobalTake",{prepared:preparedConnectList, preview:previewConnectList});
    }

    function renderFlowTypeShort(type:string){
      switch(type){
          case "video":
            return "v";
            break;
          case "audio":
            return "a";
            break;
          case "data":
            return "d";
            break;
          // Must match FLOW_TYPE_TO_CHAR on the server, otherwise these flows can not be routed.
          case "audiochannel":
            return "c";
          case "websocket":
            return "w";
          case "mqtt":
            return "m";
          default:
            return "u";
        }
    }
    
    function getDisconnectClass(dev:any,flow:any){
      for(let c of preparedConnectList){
        if(!c.src && c.dst){
            if( flow.id == c.dst?.id ){ return "prepareddisconnect" }
        }
      }
      for(let c of workingConnectList){
        if(!c.src && c.dst){
            if( flow.id == c.dst?.id ){ return "workingdisconnect" }
        }
      }
      for(let c of previewConnectList){
        if(!c.src && c.dst){
            if( flow.id == c.dst?.id ){ return "previewdisconnect" }
        }
      }
      return false
    }

    function getConnectClass(srcDev:any,src:any,dstDev:any, dst:any){
      if(src && dst){
        let key = src.id+"|"+dst.id;
        if(preparedPairSet.has(key)){
          return "prepared";
        }
        if(workingPairSet.has(key)){
          return "working";
        }
      }else{
        // Device-header cell (collapsed row/column): is there any individual prepared/working
        // connection whose destination belongs to dstDev and whose source belongs to srcDev.
        // preparedConnectList/workingConnectList are the small "currently staged" lists, so
        // this stays O(list length) - the expensive part (id membership) is now O(1) via the
        // precomputed Sets attached in doFilter(), instead of the previous nested loop over
        // every receiverId x senderId combination of both devices.
        for(let c of preparedConnectList){
          if(c.src && c.dst && dstDev.receiverIdSet.has(c.dst.id) && srcDev.senderIdSet.has(c.src.id)){
            return "prepared";
          }
        }
        for(let c of workingConnectList){
          if(c.src && c.dst && dstDev.receiverIdSet.has(c.dst.id) && srcDev.senderIdSet.has(c.src.id)){
            return "working";
          }
        }
      }

      for(let c of previewConnectList){
        if(src && dst && c.src && c.dst){
            if( src.id == c.src && dst.id == c.dst ){
              return "preview"
            }
        }
      }

      if(src && dst){
        if(src.id == dst.connectedFlowId){
          return "active"
        }
      }else{
        for(let type in srcDev.senders){
          for(let flow of srcDev.senders[type]){
            if(dstDev.connectedFlowSet.has(flow.id)){
              return "active"
            }
          }
        }
      }

      return "";
    }

    function gotoLog(log:string){   // TODO, fix click on feedback does not work
      log = log.slice(5);
      let params = new URLSearchParams({filterIds: log});
      document.location.href = "/logging?" + params.toString();
    }

    
    function showConnectResponse(data:any){
      let result:any = {success:0, disconnect:0, failed:0, reasons:[], log:"ids"}
      data.connections.forEach((c:any)=>{
        if(c.status == "ok"){
          result.success ++;
        }else if(c.status == "ok_dis"){
          result.disconnect ++;
        }else{
          result.failed ++;

          if(!result.reasons.includes(c.detail.message)){
            result.reasons.push(c.detail.message);
          }

          if(c.detail.log != ""){
            result.log += "||" + c.detail.log
          }

        }
        
      })
      let feedback:any ={ level:"neutral",
        time:7000,
        message:"Connection Feedback",
        data:{
          type:"connection",
          result:result
        }
      }
      if(result.failed > 0 ){

        feedback.time = 15000
      }
      if(result.failed > 0 && result.success == 0){

        feedback.time = 15000
      }
      if(result.log != "ids"){
        feedback["click"] = ()=>{gotoLog(result.log);}
      }
      ServerConnector.addFeedback(feedback)
    }

    function activate(dev:any, flow:any, active:boolean){
      ServerConnector.post((active?"disableFlow":"enableFlow"), {
        id:flow.id,
      }).finally(()=>{})
    }

    function toggleHidden(id:string){
      ServerConnector.post("togglehidden", {
        id:id
      }).finally(()=>{})
    }

    function shortCaps(caps){
      return "Limits: Unknown";
    }

    function shortFormat(format:any){
      return format;
    }


    function editFlowLabel(flow:any){
      openLabelEditor(flow.id, flow.name, flow.alias)
    }

    function editDevLabel(dev:any){
      openLabelEditor(dev.id, dev.name, dev.alias)
    }


    let labelModal;
    let labelModalInput;
    let labelModalId:string = "";
    let labelModalName:string = "";
    let labelModalAlias:string = "";
    let labelModalValue:string = "";
    function openLabelEditor(id:string, name:string, alias:string){
      labelModalId = id;
      labelModalName = name;
      labelModalAlias = alias;
      labelModalValue = alias;
      labelModal.showModal();
      labelModalInput.focus();
      setTimeout(()=>{
        labelModalInput.select();
      })
      
    }
    function changeLabelSend(){
      ServerConnector.post("changealias",{id:labelModalId, alias:labelModalValue})
      labelModal.close()
    }

      // Preset functions - all state lives on the server (./state/presets.json), so presets
      // survive a page reload, are shared across every operator's browser, and recall is
      // resolved server-side against live device ids rather than replayed as a sequence of
      // separate client requests.
      function openSaveSnapshotDialog() {
        if (presetType === "relative" && preparedConnectList.length === 0) {
          ServerConnector.addFeedback({
            message: "No connections staged. Prepare connections first, or switch to Absolute to save the full current routing state.",
            level: "warning"
          });
          return;
        }
        const now = new Date();
        snapshotName = `Preset ${now.toLocaleDateString()} ${now.toLocaleTimeString()}`;
        overwritePresetId = "";
        saveSnapshotModal.showModal();
      }

      function saveCurrentSnapshot() {
        if (snapshotName.trim() === "") {
          ServerConnector.addFeedback({
            message: "Please enter a preset name",
            level: "warning"
          });
          return;
        }

        let payload:any = { name: snapshotName, type: presetType };
        if (overwritePresetId != "") {
          payload.id = overwritePresetId;
        }
        if (presetType === "relative") {
          payload.receiverIds = preparedConnectList
            .filter((c:any) => c.dst)
            .map((c:any) => c.dst.id);
          if (payload.receiverIds.length === 0) {
            ServerConnector.addFeedback({
              message: "No staged connections have a resolved destination to save.",
              level: "warning"
            });
            return;
          }
        }

        ServerConnector.post("presetSave", payload).then(() => {
          saveSnapshotModal.close();
          ServerConnector.addFeedback({
            message: `Preset "${snapshotName}" saved (${presetType}).`,
            level: "success"
          });
          snapshotName = "";
        }).catch((e:any) => {
          ServerConnector.addFeedback({
            message: "Can not save preset: " + (e && e.message ? e.message : e),
            level: "error"
          });
        });
      }

      function openRecallDialog() {
        recallSnapshotModal.showModal();
      }

      function recallSnapshot(presetId: string, force: boolean = false) {
        ServerConnector.post("presetRecall", { id: presetId, force: force }).then((response:any) => {
          let data = response.data || {};
          let warnings = data.warnings || [];
          let changed = Array.isArray(data.connections) ? data.connections.length : 0;
          let failed = Array.isArray(data.connections) ? data.connections.filter((c:any) => c && c.status == "failed").length : 0;
          let summary = `${changed} changed, ${data.unchanged || 0} already correct` + (failed > 0 ? `, ${failed} failed` : "");
          if (warnings.length > 0 || failed > 0) {
            ServerConnector.addFeedback({
              message: `Preset recalled with warnings (${summary}). ` + warnings.join(" "),
              level: "warning"
            });
          } else {
            ServerConnector.addFeedback({
              message: `Preset recalled (${summary}).`,
              level: "success"
            });
          }
          if (Array.isArray(data.connections) && data.connections.length > 0) {
            showConnectResponse(data);
          }
          recallSnapshotModal.close();
          if (diffModal) diffModal.close();
        }).catch((e:any) => {
          ServerConnector.addFeedback({
            message: "Can not recall preset: " + (e && e.message ? e.message : e),
            level: "error"
          });
        });
      }

      function showPresetDiff(presetId: string) {
        ServerConnector.post("presetDiff", { id: presetId }).then((response:any) => {
          presetDiff = { presetId, presetName: response.data.presetName, entries: response.data.entries };
          diffModal.showModal();
        }).catch((e:any) => {
          ServerConnector.addFeedback({ message: "Can not preview preset: " + (e && e.message ? e.message : e), level: "error" });
        });
      }

      function overwritePreset(preset: Preset) {
        if (preset.type === "relative" && preparedConnectList.length === 0) {
          ServerConnector.addFeedback({
            message: "Relative preset: prepare the connections to store first (they are not taken).",
            level: "warning"
          });
          return;
        }
        presetType = preset.type;
        snapshotName = preset.name;
        overwritePresetId = preset.id;
        recallSnapshotModal.close();
        saveSnapshotModal.showModal();
      }

      function duplicatePreset(preset: Preset) {
        ServerConnector.post("presetDuplicate", { id: preset.id }).catch((e:any) => {
          ServerConnector.addFeedback({ message: "Can not duplicate preset: " + (e && e.message ? e.message : e), level: "error" });
        });
      }

      function renamePreset(preset: Preset) {
        let name = prompt("New name for preset", preset.name);
        if (name && name.trim() && name.trim() != preset.name) {
          ServerConnector.post("presetRename", { id: preset.id, name: name.trim() }).catch((e:any) => {
            ServerConnector.addFeedback({ message: "Can not rename preset: " + (e && e.message ? e.message : e), level: "error" });
          });
        }
      }

      function exportPresets() {
        ServerConnector.get("presetExport").then((response:any) => {
          let blob = new Blob([JSON.stringify(response.data, null, 2)], { type: "application/json" });
          let a = document.createElement("a");
          a.href = URL.createObjectURL(blob);
          a.download = "nmos-crosspoint-presets-" + new Date().toISOString().slice(0, 10) + ".json";
          a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        }).catch((e:any) => {
          ServerConnector.addFeedback({ message: "Can not export presets: " + (e && e.message ? e.message : e), level: "error" });
        });
      }

      function importPresets(ev: Event) {
        let input = ev.target as HTMLInputElement;
        let file = input.files && input.files[0];
        if (!file) return;
        file.text().then((text) => {
          let data = JSON.parse(text);
          let replace = confirm("Replace ALL existing presets with the imported ones?\n\nOK = replace, Cancel = merge (same ids are overwritten).");
          return ServerConnector.post("presetImport", { data, mode: replace ? "replace" : "merge" });
        }).then((response:any) => {
          let r = response.data;
          ServerConnector.addFeedback({
            message: `Imported ${r.imported} preset(s)` + (r.skipped.length ? `, skipped ${r.skipped.length} invalid: ${r.skipped.join(", ")}` : "."),
            level: r.skipped.length ? "warning" : "success"
          });
        }).catch((e:any) => {
          ServerConnector.addFeedback({ message: "Can not import presets: " + (e && e.message ? e.message : e), level: "error" });
        }).finally(() => {
          input.value = "";
        });
      }

      function deleteSnapshot(presetId: string, presetName: string) {
        if (confirm(`Delete preset "${presetName}"?`)) {
          ServerConnector.post("presetDelete", { id: presetId }).catch((e:any) => {
            ServerConnector.addFeedback({
              message: "Can not delete preset: " + (e && e.message ? e.message : e),
              level: "error"
            });
          });
        }
      }

      export function openSnapshotManager() {
        openRecallDialog();
      }



    
  </script>
  <div class="content-container crosspoint">
    <ul class="menu bg-base-200 menu-horizontal rounded-box filter-nav">
      <li>
        <label class="input input-ghost flex gap-2">
          <input bind:value={filter.searchReceivers} on:input={()=>changeFilter()} type="text" class="grow" placeholder="Search Receivers" />
          <Icon src={MagnifyingGlass}></Icon>
        </label>
      </li> 

      <li>
        <label class="input input-ghost flex gap-2">
          <input bind:value={filter.searchSenders} on:input={()=>changeFilter()} type="text" class="grow" placeholder="Search Senders" />
          <Icon src={MagnifyingGlass}></Icon>
        </label>
      </li> 


      <li>
        <label class="label cursor-pointer gap-2">
          <span class="label-text">Show unavailable</span>
          <input on:input={()=>changeFilter()} bind:checked={filter.showUnavailable} type="checkbox" class="toggle toggle-info" />
        </label>
      </li>

      <li>
        <label class="label cursor-pointer gap-2">
          <span class="label-text">Show hidden</span>
          <input on:input={()=>changeFilter()} bind:checked={filter.showHidden} type="checkbox" class="toggle toggle-info" />
        </label>
      </li>

      <li>
        <label class="label cursor-pointer gap-2">
          <span class="label-text">Show Audio Channels</span> 
          <input on:input={()=>changeFilter()} bind:checked={filter.showAudioChannels} type="checkbox" class="toggle toggle-info" />
        </label>
      </li>
    </ul>


    <div class="cp-container" style="padding-bottom: 5rem;">
      <div class="cp-limit-container">
      
      <div class="cp-header-cross"></div>
</div>
      <table class="cp-table">
        <thead>
                <tr>
                    <th class=""></th>
                    {#each senders as dev}
                      <th class="cp-device" class:expanded={isSenderExpanded(dev.id)} on:click={()=>toggleExpandSender(dev.id)}><!--
                        --><span class="cp-expand"><Icon src={ChevronRight}></Icon></span><!--
                        --><span class="cp-label {(dev.hidden?"hidden":"")}">{dev.alias}<!--
                        --><span class="cp-edit">
                          <span on:click={(e)=>{e.stopPropagation(); editDevLabel(dev);}} class="cp-button cp-button-edit" use:OverlayMenuService.tooltip data-tooltip="change alias"><Icon src={Pencil}></Icon></span>
                          <span on:click={(e)=>{e.stopPropagation(); toggleHidden(dev.id);}} class="cp-button cp-button-visible" use:OverlayMenuService.tooltip data-tooltip="toggle hidden"><Icon src={(dev.hidden ? Eye : EyeSlash)}></Icon></span>
                          
                        </span></span><!--
                        --><span class="cp-type-spacer"></span><!--
                      --></th>
                      {#if isSenderExpanded(dev.id)}
                        {#each flowTypes as type}
                          {#each dev.senders[type] as flow}
                            <th class="cp-flow"><!--
                              --><span class="cp-expand"></span><!--
                              --><span class="cp-label {(flow.hidden?"hidden":"")}">{flow.alias}<!--
                                --><span class="cp-edit">
                                  <span on:click={()=>editFlowLabel(flow)} class="cp-button cp-button-edit" use:OverlayMenuService.tooltip data-tooltip="change alias"><Icon src={Pencil}></Icon></span>
                                  <span on:click={()=>toggleHidden(flow.id)} class="cp-button cp-button-visible" use:OverlayMenuService.tooltip data-tooltip="toggle hidden"><Icon src={(flow.hidden ? Eye : EyeSlash)}></Icon></span>
                                  <span on:click={()=>activate(dev,flow, flow.active)} class="cp-button cp-button-disconnect" use:OverlayMenuService.tooltip data-tooltip="toggle activate"><Icon src={Link}></Icon></span>
                                </span><!--
                                --></span><!--
                              --><span class={"cp-type cp-type-"+flow.type + " " + (flow.active ? "active" : "") }><Icon src={getFlowTypeIcon(flow.type)}></Icon><!--
                                --><span class="cp-detail">{flow.format ? shortFormat(flow.format) : (flow.available ? "Unknown format": "Unavailable")}</span><!--
                              --></span><!--
                              
                            --></th>
                          {/each}
                        {/each}
                      {/if}
                    {/each}
                </tr>
            </thead>
            <tbody>
              {#each receivers as dev}
                <tr class="cp-device" class:expanded={isReceiverExpanded(dev.id)}>
                  <td class="cp-line-stick" on:click={()=>toggleExpandReceiver(dev.id)}><!--
                    --><span class="cp-expand"><Icon src={ChevronRight}></Icon></span><!--
                    --><span class="cp-label {(dev.hidden?"hidden":"")}">{dev.alias}<!--
                        --><span class="cp-edit">
                          <span on:click={(e)=>{e.stopPropagation(); editDevLabel(dev);}} class="cp-button cp-button-edit" use:OverlayMenuService.tooltip  data-tooltip="change alias"><Icon src={Pencil}></Icon></span>
                          <span on:click={(e)=>{e.stopPropagation(); toggleHidden(dev.id);}} class="cp-button cp-button-visible" use:OverlayMenuService.tooltip data-tooltip="toggle hidden"><Icon src={(dev.hidden ? Eye : EyeSlash)}></Icon></span>
                          <span on:click={(e)=>{e.stopPropagation(); connect(null, null, dev,null);}} class="cp-button cp-button-disconnect" use:OverlayMenuService.tooltip data-tooltip="disconnect"><Icon src={Link}></Icon></span>
                        </span><!--
                    --></span><!--
                  --></td>

                  {#each senders as sourceDev}
                      <td class="cp-connect-device"><div><span class="{ getConnectClass(sourceDev, null, dev, null)}"
                                  on:click={()=>connect( sourceDev, null, dev, null)}
                                  on:mouseover={()=>getDeviceConnectionPreview(sourceDev, null, dev, null)} 
                                  on:mouseleave={()=>clearDeviceConnectionPreview()} ></span></div></td>
                      {#if isSenderExpanded(sourceDev.id)}
                        {#each flowTypes as type}
                          {#if !(filter.showAudioChannels && type == "audio") && !(!filter.showAudioChannels && type == "audiochannel") }
                            {#each sourceDev.senders[type] as sourceFlow}
                              <td class="cp-connect-device"><div><span 
                                    on:click={()=>connect( sourceDev, sourceFlow, dev, null)}
                                    on:mouseover={()=>getDeviceConnectionPreview(sourceDev, sourceFlow, dev, null)}
                                    on:mouseleave={()=>clearDeviceConnectionPreview()}></span></div></td>
                            {/each}
                          {/if}
                        {/each}
                      {/if}
                    {/each}


                </tr>
                {#if isReceiverExpanded(dev.id)}

                {#each flowTypes as type}
                  {#each dev.receivers[type] as flow}
                    <tr class="cp-flow">
                      <td class="cp-line-stick">
                        <span class="cp-expand"></span><!--
                        --><span class="cp-label {(flow.hidden?"hidden":"")}">{flow.alias}<!--
                        --><span class="cp-edit">
                          <span on:click={()=>editFlowLabel(flow)} class="cp-button cp-button-edit" use:OverlayMenuService.tooltip  data-tooltip="change alias"><Icon src={Pencil}></Icon></span>
                          <span on:click={()=>toggleHidden(flow.id)} class="cp-button cp-button-visible" use:OverlayMenuService.tooltip  data-tooltip="toggle hidden"><Icon src={(flow.hidden ? Eye : EyeSlash)}></Icon></span>
                          <span on:click={()=>connect(null, null, dev,flow)} class="cp-button cp-button-disconnect" use:OverlayMenuService.tooltip  data-tooltip="disconnect"><Icon src={Link}></Icon></span>
                        </span><!--
                        --></span><!--
                        --><span class={"cp-type cp-type-"+flow.type + " " + getDisconnectClass(dev,flow) + " " + (flow.active ? "active" : "")}><Icon src={getFlowTypeIcon(flow.type, false)}></Icon><!--
                          --><span class="cp-detail">{shortCaps(flow.capLimits)}</span><!--
                        --></span><!--
                      --></td>



                      {#each senders as sourceDev}
                      <td class="cp-connect-device"><div><span 
                              on:click={()=>connect( sourceDev, null, dev, flow) } 
                              on:mouseover={()=>getDeviceConnectionPreview(sourceDev, null, dev, flow) } 
                              on:mouseleave={()=>clearDeviceConnectionPreview()} ></span></div></td>
                      {#if isSenderExpanded(sourceDev.id)}
                        {#each flowTypes as type}
                          {#if !(filter.showAudioChannels && type == "audio") && !(!filter.showAudioChannels && type == "audiochannel") }
                            {#each sourceDev.senders[type] as sourceFlow}
                              {#if receiverCapable(flow, sourceFlow) }
                              <td class="cp-connect-flow"><div><span class="{ getConnectClass(sourceDev, sourceFlow, dev, flow)}" 
                                on:click={()=>connect( sourceDev, sourceFlow, dev, flow) }></span></div></td>
                              {:else}
                              <td class="cp-connect-mismatch"><div></div></td>
                              {/if}
                            {/each}
                          {/if}
                        {/each}
                      {/if}
                    {/each}




                    </tr>
                  {/each}
                {/each}
                {/if}
              {/each}
            </tbody>
    </table>
    
    </div>

    </div>

    <!-- Preset Controls Bottom Bar -->
    <!-- pointer-events: the bar spans the full width (also under the menu with TAKE); only its buttons take clicks -->
    <div class="snapshot-controls" style="position: fixed; bottom: 0; left: 0; right: 0; z-index: 10; background-color: hsl(var(--b2)); padding: 1rem; display: flex; justify-content: center; gap: 1rem; box-shadow: 0 -2px 10px rgba(0,0,0,0.1); pointer-events: none;">
      <button on:click={openSaveSnapshotDialog} class="btn btn-primary gap-2" style="pointer-events: auto;">
        <Icon src={Camera} size="20"></Icon>
        <span>Save Preset</span>
      </button>
      <button on:click={openRecallDialog} class="btn btn-primary gap-2" style="pointer-events: auto;">
        <Icon src={ArrowUturnLeft} size="20"></Icon>
        <span>Recall Preset</span>
      </button>
    </div>

    <dialog bind:this={labelModal} class="modal">
      <div class="modal-box">
        <form method="dialog">
          <button class="btn btn-sm btn-circle btn-ghost absolute right-2 top-2">✕</button>
        </form>
        <h3 class="font-bold text-lg">Change Alias</h3>
        <span>Source Name: {labelModalName}</span><br/>
        <span>Alias: {labelModalAlias}</span>
          <input on:keypress={(e)=>{if(e.keyCode == 13) changeLabelSend()}} bind:this={labelModalInput} bind:value={labelModalValue} type="text" placeholder="Type here" class="input input-bordered w-full max-w-xs" />
        <div class="modal-action">
          <form method="dialog">
            <!-- if there is a button in form, it will close the modal -->
            <button on:click={()=>{labelModalValue = ""; changeLabelSend()}} class="btn" >Remove</button>
            <button on:click={()=>{changeLabelSend()}} class="btn" >Save</button>
            <button class="btn">Close</button>
          </form>
        </div>
      </div>
    </dialog>

    <dialog bind:this={preparedModal} class="modal">
      <div class="modal-box" style="max-width:80%;">
        <form method="dialog">
          <button class="btn btn-sm btn-circle btn-ghost absolute right-2 top-2">✕</button>
        </form>
        <h3 class="font-bold text-lg">Prepared Connections</h3>
        
        <table>

          <thead>
            <tr>
              <td>Destination</td>
              <td></td>

              <td></td>

              <td>Source</td>
              <td></td>

              <td></td>
            </tr>
          </thead>

          <tbody>
            {#each preparedConnectList as prep}
              <tr>
                <td>{prep.dstDev?.alias}</td>
                <td>{prep.dst?.alias}</td>
                <td style="padding:0px 10px">{"<"}</td>
                <td>{(prep.srcDev ? prep.srcDev.alias:"Disconnect")}</td>
                <td>{(prep.src ? prep.src.alias:"")}</td>

                <td>
                  <button on:click={()=>{ clearConnect(prep.dst.id) }} class="btn" >Clear</button>
                </td>
              </tr>
            {/each}
          </tbody>

        </table>

        <div class="modal-action">
          <form method="dialog">
            <!-- if there is a button in form, it will close the modal -->
            <button class="btn bg-red-600 text-white" on:click={()=>{takeConnect()}} >Take</button>
            <button on:click={()=>{clearConnect()}} class="btn" >Clear All</button>
            <button class="btn">Close</button>
          </form>
        </div>
      </div>
    </dialog>

    <!-- Save Preset Dialog -->
    <dialog bind:this={saveSnapshotModal} class="modal">
      <div class="modal-box">
        <form method="dialog">
          <button class="btn btn-sm btn-circle btn-ghost absolute right-2 top-2">✕</button>
        </form>
        <h3 class="font-bold text-lg">{overwritePresetId ? "Update Preset" : "Save Preset"}</h3>
        {#if overwritePresetId}
          <p class="text-sm opacity-70">The stored routing of this preset will be replaced with the current state.</p>
        {/if}

        <div class="form-control py-2">
          <label class="label cursor-pointer justify-start gap-2">
            <input type="radio" name="presetType" class="radio radio-primary" value="absolute" bind:group={presetType} />
            <span class="label-text">Absolute - the full current state of every receiver</span>
          </label>
          <label class="label cursor-pointer justify-start gap-2">
            <input type="radio" name="presetType" class="radio radio-primary" value="relative" bind:group={presetType} />
            <span class="label-text">Relative - only the receivers currently staged below (prepared, not yet taken)</span>
          </label>
        </div>

        {#if presetType === "relative"}
          <p class="py-2">Staged connections to include: {preparedConnectList.length}</p>
        {:else}
          <p class="py-2">Every receiver's current source will be captured, including disconnected ones.</p>
        {/if}

        <div class="form-control">
          <label class="label">
            <span class="label-text">Preset Name</span>
          </label>
          <input 
            bind:value={snapshotName} 
            type="text" 
            placeholder="Enter preset name" 
            class="input input-bordered w-full" 
            on:keypress={(e)=>{if(e.keyCode == 13) saveCurrentSnapshot()}}
          />
        </div>
        <div class="modal-action">
          <form method="dialog">
            <button on:click={saveCurrentSnapshot} class="btn btn-primary">Save</button>
            <button class="btn">Cancel</button>
          </form>
        </div>
      </div>
    </dialog>

    <!-- Recall Preset Dialog -->
    <dialog bind:this={recallSnapshotModal} class="modal">
      <div class="modal-box" style="max-width:80%;">
        <form method="dialog">
          <button class="btn btn-sm btn-circle btn-ghost absolute right-2 top-2">✕</button>
        </form>
        <h3 class="font-bold text-lg">Recall Preset</h3>
        
        <div class="flex gap-2 py-2 items-center">
          <input bind:value={presetFilter} type="text" placeholder="Filter presets" class="input input-bordered input-sm w-64" />
          <div class="flex-1"></div>
          <button on:click={exportPresets} class="btn btn-sm">Export</button>
          <button on:click={() => importInput.click()} class="btn btn-sm">Import</button>
          <input bind:this={importInput} on:change={importPresets} type="file" accept="application/json,.json" style="display:none" />
        </div>

        {#if presets.length === 0}
          <p class="py-4">No presets saved yet.</p>
        {:else}
          <div class="overflow-x-auto">
            <table class="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Type</th>
                  <th>State</th>
                  <th>Updated</th>
                  <th>Connections</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {#each filteredPresets as preset (preset.id)}
                  <tr>
                    <td>{preset.name}</td>
                    <td><span class="badge {(preset.type === 'absolute' ? 'badge-primary' : 'badge-secondary')}">{preset.type}</span></td>
                    <td>
                      {#if presetStatus.active.includes(preset.id)}
                        <span class="badge badge-success" title="The live routing matches this preset">active</span>
                      {/if}
                      {#if presetStatus.lastRecalled && presetStatus.lastRecalled.id == preset.id}
                        <span class="badge badge-ghost" title={new Date(presetStatus.lastRecalled.at).toLocaleString()}>last recalled</span>
                      {/if}
                    </td>
                    <td>{new Date(preset.updatedAt).toLocaleString()}</td>
                    <td>{preset.connections.length}</td>
                    <td class="whitespace-nowrap">
                      <button on:click={() => recallSnapshot(preset.id)} class="btn btn-sm btn-primary" title="Only receivers that differ are switched">Recall</button>
                      <button on:click={() => showPresetDiff(preset.id)} class="btn btn-sm" title="Show what a recall would change">Preview</button>
                      <button on:click={() => overwritePreset(preset)} class="btn btn-sm" title="Store the current routing into this preset">Update</button>
                      <button on:click={() => renamePreset(preset)} class="btn btn-sm">Rename</button>
                      <button on:click={() => duplicatePreset(preset)} class="btn btn-sm">Duplicate</button>
                      <button on:click={() => deleteSnapshot(preset.id, preset.name)} class="btn btn-sm btn-error">Delete</button>
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}

        <div class="modal-action">
          <form method="dialog">
            <button class="btn">Close</button>
          </form>
        </div>
      </div>
    </dialog>

    <!-- Preset Preview (diff) Dialog -->
    <dialog bind:this={diffModal} class="modal">
      <div class="modal-box" style="max-width:80%;">
        <form method="dialog">
          <button class="btn btn-sm btn-circle btn-ghost absolute right-2 top-2">✕</button>
        </form>
        {#if presetDiff}
          <h3 class="font-bold text-lg">Preview: {presetDiff.presetName}</h3>
          <p class="py-2">
            {presetDiff.entries.filter((e) => e.status == "change").length} change(s),
            {presetDiff.entries.filter((e) => e.status == "unchanged").length} already correct,
            {presetDiff.entries.filter((e) => e.status == "missing").length} not resolvable.
          </p>
          <div class="overflow-x-auto" style="max-height:60vh;">
            <table class="table table-sm">
              <thead>
                <tr><th>Destination</th><th>Now</th><th></th><th>After recall</th><th>Status</th></tr>
              </thead>
              <tbody>
                {#each presetDiff.entries.filter((e) => e.status != "unchanged") as e}
                  <tr>
                    <td>{e.destinationLabel}</td>
                    <td>{e.fromLabel}</td>
                    <td>→</td>
                    <td>{e.toLabel}</td>
                    <td>
                      {#if e.status == "change"}<span class="badge badge-warning">change</span>{/if}
                      {#if e.status == "missing"}<span class="badge badge-error" title={e.reason}>missing</span>{/if}
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
          <div class="modal-action">
            <button on:click={() => presetDiff && recallSnapshot(presetDiff.presetId)} class="btn btn-primary">Recall changes</button>
            <button on:click={() => presetDiff && recallSnapshot(presetDiff.presetId, true)} class="btn" title="Re-send every connection of the preset, even unchanged ones">Force recall all</button>
            <form method="dialog"><button class="btn">Close</button></form>
          </div>
        {/if}
      </div>
    </dialog>