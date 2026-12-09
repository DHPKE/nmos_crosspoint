<script lang="ts">
  // SKAARHOJ Raw Panel configuration and live status.
  // The whole configuration is edited locally and sent to the server with "Save"
  // (route rawPanelSave). Live status arrives through the "rawPanels" sync object.
  import ServerConnector from "../lib/ServerConnector/ServerConnectorService";
  import type { Subject } from "rxjs";
  import { onDestroy, onMount } from "svelte";

  interface Bank { buttons: number[]; ids: string[]; pageUp: number; pageDown: number; }
  interface PanelConfig {
    id: string; name: string; enabled: boolean; mode: "connect" | "listen";
    host: string; port: number; takeMode: "direct" | "take"; level: "all" | "video" | "audio" | "data";
    destinations: Bank; sources: Bank; presets: { hwc: number; presetId: string }[];
    take: number; clear: number; disconnect: number; brightness: number;
  }

  let config: { listenPort: number; panels: PanelConfig[] } = { listenPort: 0, panels: [] };
  let status: any = {};
  let dirty = false;
  let devices: any[] = [];
  let presets: any[] = [];

  // HWC lists are edited as text ("1, 2, 3")
  let buttonText: { [id: string]: { [key: string]: string } } = {};

  let syncPanels: Subject<any>;
  let syncCrosspoint: Subject<any>;
  let syncPresets: Subject<any>;

  function loadText() {
    buttonText = {};
    for (let p of config.panels) {
      buttonText[p.id] = { dst: p.destinations.buttons.join(", "), src: p.sources.buttons.join(", ") };
    }
  }

  onMount(() => {
    syncPanels = ServerConnector.sync("rawPanels");
    syncPanels.subscribe((obj: any) => {
      if (!obj || !obj.config) return;
      status = obj.status || {};
      // Don't overwrite local edits with server pushes (status updates arrive often).
      if (!dirty) {
        config = JSON.parse(JSON.stringify(obj.config));
        loadText();
      }
    });
    syncCrosspoint = ServerConnector.sync("crosspoint");
    syncCrosspoint.subscribe((obj: any) => {
      devices = obj && Array.isArray(obj.devices) ? [...obj.devices].sort((a, b) => a.num - b.num) : [];
    });
    syncPresets = ServerConnector.sync("presets");
    syncPresets.subscribe((list: any) => {
      presets = Array.isArray(list) ? list : [];
    });
  });

  onDestroy(() => {
    syncPanels.unsubscribe(); ServerConnector.unsync("rawPanels");
    syncCrosspoint.unsubscribe(); ServerConnector.unsync("crosspoint");
    syncPresets.unsubscribe(); ServerConnector.unsync("presets");
  });

  function touch() {
    dirty = true;
    config = config;
  }

  function parseList(t: string): number[] {
    return (t || "").split(/[\s,;]+/).map((x) => parseInt(x)).filter((n) => Number.isFinite(n) && n > 0);
  }

  function addPanel() {
    let id = "panel_" + Date.now().toString(36);
    config.panels = [...config.panels, {
      id, name: "Panel " + (config.panels.length + 1), enabled: false, mode: "connect", host: "", port: 9923,
      takeMode: "direct", level: "all",
      destinations: { buttons: [], ids: [], pageUp: 0, pageDown: 0 },
      sources: { buttons: [], ids: [], pageUp: 0, pageDown: 0 },
      presets: [], take: 0, clear: 0, disconnect: 0, brightness: 0,
    }];
    buttonText[id] = { dst: "", src: "" };
    touch();
  }

  function removePanel(p: PanelConfig) {
    if (!confirm(`Remove panel "${p.name}"?`)) return;
    config.panels = config.panels.filter((x) => x.id !== p.id);
    touch();
  }

  function save() {
    for (let p of config.panels) {
      let t = buttonText[p.id];
      if (t) {
        p.destinations.buttons = parseList(t.dst);
        p.sources.buttons = parseList(t.src);
      }
    }
    ServerConnector.post("rawPanelSave", config).then((r: any) => {
      dirty = false;
      config = JSON.parse(JSON.stringify(r.data));
      loadText();
      ServerConnector.addFeedback({ message: "Panel configuration saved.", level: "success" });
    }).catch((e: any) => {
      ServerConnector.addFeedback({ message: "Can not save panels: " + (e && e.message ? e.message : e), level: "error" });
    });
  }

  function revert() {
    dirty = false;
    // next sync push restores the server state; request it by re-subscribing
    syncPanels.unsubscribe(); ServerConnector.unsync("rawPanels");
    syncPanels = ServerConnector.sync("rawPanels");
    syncPanels.subscribe((obj: any) => {
      if (!obj || !obj.config) return;
      status = obj.status || {};
      if (!dirty) { config = JSON.parse(JSON.stringify(obj.config)); loadText(); }
    });
  }

  function identify(p: PanelConfig) {
    ServerConnector.post("rawPanelIdentify", { id: p.id }).catch((e: any) => {
      ServerConnector.addFeedback({ message: "Identify failed: " + (e && e.message ? e.message : e), level: "error" });
    });
  }

  function deviceLabel(id: string) {
    let d = devices.find((x) => x.id === id);
    return d ? `${d.num} ${d.alias || d.name}` : `${id} (offline)`;
  }

  function addId(bank: Bank, id: string) {
    if (id && !bank.ids.includes(id)) { bank.ids = [...bank.ids, id]; touch(); }
  }
  function removeId(bank: Bank, i: number) { bank.ids = bank.ids.filter((_, k) => k !== i); touch(); }
  function moveId(bank: Bank, i: number) {
    if (i <= 0) return;
    let ids = [...bank.ids]; [ids[i - 1], ids[i]] = [ids[i], ids[i - 1]]; bank.ids = ids; touch();
  }

  function hasFlows(d: any, dir: string) {
    return Object.values(d[dir] || {}).some((l: any) => Array.isArray(l) && l.length > 0);
  }
</script>

<div class="panels-page">
  <div class="toolbar">
    <h2 class="text-xl font-bold">SKAARHOJ Raw Panels</h2>
    <div class="flex-1"></div>
    <label class="label gap-2">
      <span class="label-text" title="TCP port for UniSketch panels in Raw Panel client mode (the panel connects to this server). 0 = off.">Listen port</span>
      <input type="number" class="input input-bordered input-sm w-24" bind:value={config.listenPort} on:input={touch} />
    </label>
    <button class="btn btn-sm" on:click={addPanel}>Add panel</button>
    <button class="btn btn-sm" disabled={!dirty} on:click={revert}>Revert</button>
    <button class="btn btn-sm btn-primary" disabled={!dirty} on:click={save}>Save</button>
  </div>

  {#if config.panels.length === 0}
    <p class="p-4 opacity-70">No panels configured. Add a panel, enter its IP and the HWC numbers of the buttons you want to use.
      Press buttons on the connected panel and watch "Last trigger" to find the HWC numbers.</p>
  {/if}

  {#each config.panels as p (p.id)}
    {@const st = status[p.id]}
    <div class="panel-card">
      <div class="card-head">
        <input type="checkbox" class="toggle toggle-success" bind:checked={p.enabled} on:change={touch} title="Enabled" />
        <input class="input input-bordered input-sm w-56 font-bold" bind:value={p.name} on:input={touch} />
        {#if st && st.connected}
          <span class="badge badge-success">connected</span>
          <span class="opacity-70 text-sm">{st.info.model} {st.info.serial ? "#" + st.info.serial : ""}</span>
        {:else if p.enabled}
          <span class="badge badge-error">offline</span>
        {:else}
          <span class="badge badge-ghost">disabled</span>
        {/if}
        <div class="flex-1"></div>
        <button class="btn btn-xs" on:click={() => identify(p)} disabled={!st || !st.connected}>Identify</button>
        <button class="btn btn-xs btn-error" on:click={() => removePanel(p)}>Remove</button>
      </div>

      {#if st}
        <div class="status-line text-sm">
          <span>Destination: <b>{st.selectedDestination || "-"}</b></span>
          <span>Armed: <b>{st.armedSource || "-"}</b></span>
          <span>Pages: DST {st.destinationPage}/{st.destinationPages}, SRC {st.sourcePage}/{st.sourcePages}</span>
          <span>Last trigger: <code>{st.lastTrigger || "-"}</code></span>
          {#if st.lastError}<span class="text-error">{st.lastError}</span>{/if}
        </div>
      {/if}

      <div class="grid-form">
        <label>Connection
          <select class="select select-bordered select-sm" bind:value={p.mode} on:change={touch}>
            <option value="connect">Connect to panel (Raw Panel server mode)</option>
            <option value="listen">Panel connects here (UniSketch client mode)</option>
          </select>
        </label>
        <label>{p.mode === "connect" ? "Panel IP" : "Panel IP (empty = any)"}
          <input class="input input-bordered input-sm" bind:value={p.host} on:input={touch} placeholder="10.0.0.50" />
        </label>
        {#if p.mode === "connect"}
          <label>Port
            <input type="number" class="input input-bordered input-sm" bind:value={p.port} on:input={touch} />
          </label>
        {/if}
        <label>Routing
          <select class="select select-bordered select-sm" bind:value={p.takeMode} on:change={touch}>
            <option value="direct">Direct (source press routes)</option>
            <option value="take">Take (arm source, then TAKE)</option>
          </select>
        </label>
        <label>Level
          <select class="select select-bordered select-sm" bind:value={p.level} on:change={touch}>
            <option value="all">All flows (device)</option>
            <option value="video">Video only</option>
            <option value="audio">Audio only</option>
            <option value="data">Data only</option>
          </select>
        </label>
        <label>Brightness (0 = default)
          <input type="number" min="0" max="8" class="input input-bordered input-sm" bind:value={p.brightness} on:input={touch} />
        </label>
      </div>

      <div class="banks">
        {#each [{ key: "dst", title: "Destination buttons", bank: p.destinations, dir: "receivers" }, { key: "src", title: "Source buttons", bank: p.sources, dir: "senders" }] as b}
          <div class="bank">
            <h4 class="font-bold">{b.title}</h4>
            <label>HWC numbers (comma separated, in order)
              <input class="input input-bordered input-sm w-full" bind:value={buttonText[p.id][b.key]} on:input={touch} placeholder="1, 2, 3, 4" />
            </label>
            <div class="flex gap-2">
              <label>Page up HWC <input type="number" class="input input-bordered input-sm w-20" bind:value={b.bank.pageUp} on:input={touch} /></label>
              <label>Page down HWC <input type="number" class="input input-bordered input-sm w-20" bind:value={b.bank.pageDown} on:input={touch} /></label>
            </div>
            <div class="text-sm opacity-70 py-1">
              {b.bank.ids.length === 0 ? "Automatic: all visible devices, by crosspoint number." : "Assigned in this order (paged over the buttons):"}
            </div>
            <ol class="id-list">
              {#each b.bank.ids as id, i}
                <li>
                  <span>{i + 1}. {deviceLabel(id)}</span>
                  <button class="btn btn-xs btn-ghost" on:click={() => moveId(b.bank, i)} disabled={i === 0}>↑</button>
                  <button class="btn btn-xs btn-ghost" on:click={() => removeId(b.bank, i)}>✕</button>
                </li>
              {/each}
            </ol>
            <select class="select select-bordered select-sm w-full" on:change={(e) => { addId(b.bank, e.currentTarget.value); e.currentTarget.value = ""; }}>
              <option value="">+ add device…</option>
              {#each devices.filter((d) => hasFlows(d, b.dir) && !b.bank.ids.includes(d.id)) as d}
                <option value={d.id}>{d.num} {d.alias || d.name}</option>
              {/each}
            </select>
          </div>
        {/each}

        <div class="bank">
          <h4 class="font-bold">Function buttons (HWC, 0 = unused)</h4>
          <div class="flex gap-2 flex-wrap">
            <label>Take <input type="number" class="input input-bordered input-sm w-20" bind:value={p.take} on:input={touch} /></label>
            <label>Clear <input type="number" class="input input-bordered input-sm w-20" bind:value={p.clear} on:input={touch} /></label>
            <label>Disconnect <input type="number" class="input input-bordered input-sm w-20" bind:value={p.disconnect} on:input={touch} /></label>
          </div>
          <h4 class="font-bold pt-2">Preset buttons</h4>
          {#each p.presets as pb, i}
            <div class="flex gap-2 items-center py-1">
              <input type="number" class="input input-bordered input-sm w-20" bind:value={pb.hwc} on:input={touch} />
              <select class="select select-bordered select-sm flex-1" bind:value={pb.presetId} on:change={touch}>
                <option value="">(choose preset)</option>
                {#each presets as pr}
                  <option value={pr.id}>{pr.name} ({pr.type})</option>
                {/each}
              </select>
              <button class="btn btn-xs btn-ghost" on:click={() => { p.presets = p.presets.filter((_, k) => k !== i); touch(); }}>✕</button>
            </div>
          {/each}
          <button class="btn btn-xs" on:click={() => { p.presets = [...p.presets, { hwc: 0, presetId: "" }]; touch(); }}>+ preset button</button>
        </div>
      </div>
    </div>
  {/each}
</div>

<style>
  .panels-page { width: 100%; height: 100%; overflow-y: auto; padding: 1rem; }
  .toolbar { display: flex; gap: 0.75rem; align-items: center; margin-bottom: 1rem; }
  .panel-card { background: hsl(var(--b2)); border-radius: 0.5rem; padding: 1rem; margin-bottom: 1rem; }
  .card-head { display: flex; gap: 0.75rem; align-items: center; }
  .status-line { display: flex; gap: 1.5rem; flex-wrap: wrap; padding: 0.5rem 0; opacity: 0.9; }
  .grid-form { display: grid; grid-template-columns: repeat(auto-fill, minmax(14rem, 1fr)); gap: 0.75rem; padding: 0.5rem 0; }
  .grid-form label, .bank label { display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.85rem; }
  .banks { display: grid; grid-template-columns: repeat(auto-fill, minmax(20rem, 1fr)); gap: 1rem; padding-top: 0.5rem; }
  .bank { background: hsl(var(--b3)); border-radius: 0.5rem; padding: 0.75rem; display: flex; flex-direction: column; gap: 0.4rem; }
  .id-list li { display: flex; align-items: center; gap: 0.25rem; font-size: 0.85rem; }
  .id-list li span { flex: 1; }
</style>
