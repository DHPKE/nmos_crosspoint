<script lang="ts">
  // Settings: integrated NMOS registry (configuration + live status) and registry connections.
  import ServerConnector from "../lib/ServerConnector/ServerConnectorService";
  import type { Subject } from "rxjs";
  import { onDestroy, onMount } from "svelte";
  import JsonTree from "svelte-json-tree";

  let rawState: any = {};
  let registry: any = null;          // { settings, status, interfaces }
  let connections: any = { registries: [] };
  let form: any = null;              // local edit copy of registry.settings
  let dirty = false;
  let saving = false;
  let showRaw = false;
  let showLog = false;

  let syncRaw: Subject<any>;
  let syncRegistry: Subject<any>;
  let syncConnections: Subject<any>;

  function copySettings(s: any) {
    let f = JSON.parse(JSON.stringify(s));
    f.hostAddressesText = (f.hostAddresses || []).join(", ");
    return f;
  }

  onMount(() => {
    syncRaw = ServerConnector.sync("connectionState");
    syncRaw.subscribe((obj: any) => (rawState = obj));
    syncRegistry = ServerConnector.sync("integratedRegistry");
    syncRegistry.subscribe((obj: any) => {
      if (!obj || !obj.settings) return;
      registry = obj;
      if (!dirty) form = copySettings(obj.settings);
    });
    syncConnections = ServerConnector.sync("nmosConnectionState");
    syncConnections.subscribe((obj: any) => {
      if (obj && Array.isArray(obj.registries)) connections = obj;
    });
  });

  onDestroy(() => {
    syncRaw.unsubscribe(); ServerConnector.unsync("connectionState");
    syncRegistry.unsubscribe(); ServerConnector.unsync("integratedRegistry");
    syncConnections.unsubscribe(); ServerConnector.unsync("nmosConnectionState");
  });

  function touch() { dirty = true; form = form; }

  function save() {
    let payload = { ...form, hostAddresses: form.hostAddressesText };
    delete payload.hostAddressesText;
    saving = true;
    ServerConnector.post("registrySettings", payload).then((r: any) => {
      dirty = false;
      form = copySettings(r.data);
      ServerConnector.addFeedback({ message: "Registry settings saved. The registry restarts if needed.", level: "success" });
    }).catch((e: any) => {
      ServerConnector.addFeedback({ message: "Registry settings not saved: " + (e && e.message ? e.message : e), level: "error" });
    }).finally(() => (saving = false));
  }

  function revert() {
    dirty = false;
    if (registry) form = copySettings(registry.settings);
  }

  function restart() {
    ServerConnector.post("registryRestart", {}).catch((e: any) => {
      ServerConnector.addFeedback({ message: "Restart failed: " + (e && e.message ? e.message : e), level: "error" });
    });
  }

  const stateBadge: any = {
    running: "badge-success", starting: "badge-info", restarting: "badge-info",
    unhealthy: "badge-warning", error: "badge-error", not_installed: "badge-error",
    stopped: "badge-ghost", disabled: "badge-ghost",
  };

  function uptime(ts: number) {
    if (!ts) return "-";
    let s = Math.floor((Date.now() - ts) / 1000);
    if (s < 60) return s + " s";
    if (s < 3600) return Math.floor(s / 60) + " min";
    return Math.floor(s / 3600) + " h " + Math.floor((s % 3600) / 60) + " min";
  }

  function hasInterface(addr: string) {
    return !!registry && registry.interfaces.some((i: any) => i.address == addr);
  }
  function interfaceList() {
    return registry ? registry.interfaces.map((i: any) => i.address).join(", ") : "";
  }

  $: wsPort = form ? (Number(form.queryWsPort) || Number(form.httpPort) + 1) : 0;
</script>

<div class="settings-page">
  <h2 class="text-xl font-bold">Settings</h2>

  <!-- ===================================================== Integrated registry -->
  <section class="card-box">
    <div class="head">
      <h3 class="text-lg font-bold">Integrated NMOS Registry</h3>
      {#if registry}
        <span class="badge {stateBadge[registry.status.state] || 'badge-ghost'}">{registry.status.state.replace("_", " ")}</span>
        <span class="text-sm opacity-80">{registry.status.message}</span>
      {/if}
      <div class="flex-1"></div>
      <button class="btn btn-sm" on:click={restart} disabled={!registry || !registry.settings.enabled}>Restart registry</button>
    </div>

    {#if registry}
      <div class="status-grid text-sm">
        <div><span class="opacity-60">Query API</span><br /><code>{registry.status.queryUrl || "-"}</code></div>
        <div><span class="opacity-60">Advertised address</span><br />{registry.status.advertisedAddress || "-"}</div>
        <div><span class="opacity-60">Ports (HTTP / WS)</span><br />{registry.status.ports.http || "-"} / {registry.status.ports.queryWs || "-"}</div>
        <div><span class="opacity-60">Uptime / restarts</span><br />{registry.status.state == "running" ? uptime(registry.status.startedAt) : "-"} / {registry.status.restarts}</div>
        <div><span class="opacity-60">Registered</span><br />
          {registry.status.resources.nodes} nodes, {registry.status.resources.devices} devices,
          {registry.status.resources.senders} senders, {registry.status.resources.receivers} receivers</div>
        <div><span class="opacity-60">Discoverable (mDNS)</span><br />
          {#if registry.status.advertised === true}<span class="badge badge-success badge-sm">visible on the network</span>
          {:else if registry.status.advertised === false}<span class="badge badge-warning badge-sm">not visible, re-advertising</span>
          {:else}<span class="opacity-60">not checked</span>{/if}</div>
        <div><span class="opacity-60">Binary</span><br /><code>{registry.status.binary || "-"}</code></div>
      </div>
    {/if}

    {#if form}
      <div class="form-grid">
        <label class="check"><input type="checkbox" class="toggle toggle-success" bind:checked={form.enabled} on:change={touch} />
          Run integrated registry</label>
        <label class="check" title="Use only the integrated registry. Static and mDNS discovered registries are ignored, so the routing state has exactly one source.">
          <input type="checkbox" class="toggle" bind:checked={form.exclusive} on:change={touch} />
          Use only this registry</label>
      </div>

      <h4 class="font-bold pt-3">Network</h4>
      <div class="form-grid">
        <label>HTTP port (Registration / Query API)
          <input type="number" min="1" max="65535" class="input input-bordered input-sm" bind:value={form.httpPort} on:input={touch} /></label>
        <label>Query websocket port (0 = HTTP + 1 → {wsPort})
          <input type="number" min="0" max="65535" class="input input-bordered input-sm" bind:value={form.queryWsPort} on:input={touch} /></label>
        <label>Bind address (empty = all interfaces)
          <select class="select select-bordered select-sm" bind:value={form.bindAddress} on:change={touch}>
            <option value="">All interfaces</option>
            {#each registry.interfaces as i}<option value={i.address}>{i.address} ({i.name})</option>{/each}
            {#if form.bindAddress && !hasInterface(form.bindAddress)}
              <option value={form.bindAddress}>{form.bindAddress} (not present)</option>
            {/if}
          </select></label>
        <label>Advertised address (empty = automatic)
          <select class="select select-bordered select-sm" bind:value={form.hostAddress} on:change={touch}>
            <option value="">Automatic (first interface)</option>
            {#each registry.interfaces as i}<option value={i.address}>{i.address} ({i.name})</option>{/each}
            {#if form.hostAddress && !hasInterface(form.hostAddress)}
              <option value={form.hostAddress}>{form.hostAddress} (not present)</option>
            {/if}
          </select></label>
        <label>Advertise on addresses (comma separated, empty = all)
          <input class="input input-bordered input-sm" bind:value={form.hostAddressesText} on:input={touch}
            placeholder={interfaceList()} /></label>
        <label>Host name (empty = system)
          <input class="input input-bordered input-sm" bind:value={form.hostName} on:input={touch} /></label>
      </div>

      <h4 class="font-bold pt-3">Discovery and registration</h4>
      <div class="form-grid">
        <label>DNS-SD domain ("local" = mDNS)
          <input class="input input-bordered input-sm" bind:value={form.domain} on:input={touch} /></label>
        <label>Priority (0-99 production, 100+ development)
          <input type="number" min="0" max="255" class="input input-bordered input-sm" bind:value={form.priority} on:input={touch} /></label>
        <label>Label
          <input class="input input-bordered input-sm" bind:value={form.label} on:input={touch} /></label>
        <label>Registration expiry (s)
          <input type="number" min="1" class="input input-bordered input-sm" bind:value={form.expiryInterval} on:input={touch} /></label>
        <label>Query paging limit
          <input type="number" min="10" class="input input-bordered input-sm" bind:value={form.pagingLimit} on:input={touch} /></label>
        <label>Logging level
          <select class="select select-bordered select-sm" bind:value={form.loggingLevel} on:change={touch}>
            <option value={-40}>Verbose (-40)</option>
            <option value={-10}>Debug (-10)</option>
            <option value={0}>Info (0)</option>
            <option value={10}>Warning (10)</option>
            <option value={20}>Error (20)</option>
          </select></label>
        <label>nmos-cpp-registry path (empty = auto)
          <input class="input input-bordered input-sm" bind:value={form.binary} on:input={touch} placeholder="/usr/local/bin/nmos-cpp-registry" /></label>
      </div>

      <div class="actions">
        <button class="btn btn-sm" disabled={!dirty || saving} on:click={revert}>Revert</button>
        <button class="btn btn-sm btn-primary" disabled={!dirty || saving} on:click={save}>{saving ? "Saving…" : "Save and apply"}</button>
      </div>
    {/if}

    {#if registry && registry.status.log.length > 0}
      <button class="btn btn-xs btn-ghost" on:click={() => (showLog = !showLog)}>{showLog ? "Hide" : "Show"} registry log</button>
      {#if showLog}
        <pre class="log">{registry.status.log.join("\n")}</pre>
      {/if}
    {/if}
  </section>

  <!-- ===================================================== Connections -->
  <section class="card-box">
    <h3 class="text-lg font-bold">Registry connections</h3>
    {#if connections.registries.length == 0}
      <p class="opacity-70 py-2">Not connected to any registry.</p>
    {:else}
      <table class="table table-sm">
        <thead><tr><th>Registry</th><th>Source</th><th>Subscriptions</th></tr></thead>
        <tbody>
          {#each connections.registries as r}
            <tr>
              <td><code>{r.ip}:{r.port}</code></td>
              <td>{r.source}</td>
              <td>
                {#each r.connected as c}
                  <span class="badge badge-sm {c.connected ? 'badge-success' : 'badge-error'}" title={c.version}>{c.endpoint} {c.version}</span>
                {/each}
                {#if r.connected.length == 0}<span class="badge badge-sm badge-warning">connecting…</span>{/if}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    {/if}
  </section>

  <section class="card-box">
    <button class="btn btn-xs btn-ghost" on:click={() => (showRaw = !showRaw)}>{showRaw ? "Hide" : "Show"} raw server state</button>
    {#if showRaw}
      <JsonTree value={rawState} shouldShowPreview={true} defaultExpandedLevel={1} --json-tree-font-size="13px" --json-tree-font-family="monospace" />
    {/if}
  </section>
</div>

<style>
  .settings-page { width: 100%; height: 100%; overflow-y: auto; padding: 1rem; display: flex; flex-direction: column; gap: 1rem; }
  .card-box { background: hsl(var(--b2)); border-radius: 0.5rem; padding: 1rem; }
  .head { display: flex; gap: 0.75rem; align-items: center; flex-wrap: wrap; }
  .status-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(16rem, 1fr)); gap: 0.75rem; padding: 0.75rem 0; }
  .form-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(16rem, 1fr)); gap: 0.75rem; padding-top: 0.5rem; }
  .form-grid label { display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.85rem; }
  .form-grid label.check { flex-direction: row; align-items: center; gap: 0.5rem; }
  .actions { display: flex; gap: 0.5rem; justify-content: flex-end; padding-top: 1rem; }
  .log { max-height: 20rem; overflow: auto; background: hsl(var(--b3)); padding: 0.5rem; font-size: 0.75rem; white-space: pre-wrap; border-radius: 0.25rem; }
</style>
