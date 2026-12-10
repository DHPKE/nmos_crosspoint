# Activate the node's IS-07 websocket receivers directly (no crosspoint), back to back.
import json, urllib.request, time, sys
gap = float(sys.argv[1]) if len(sys.argv) > 1 else 0
import os
Q = os.environ.get("REGISTRY", "http://127.0.0.1:8010") + "/x-nmos/query/v1.3"
N = os.environ.get("NODE_API", "http://127.0.0.1:9010") + "/x-nmos/connection/v1.2/single"
op = urllib.request.build_opener(urllib.request.ProxyHandler({}))
get = lambda u: json.loads(op.open(u, timeout=3).read())
snd = {s["label"].split("/")[-1]: s for s in get(Q + "/senders") if "websocket" in s["transport"]}
rcv = {r["label"].split("/")[-1]: r for r in get(Q + "/receivers") if "websocket" in r["transport"]}
for name in ["b0", "b1", "c0", "c1", "s0", "s1", "t0", "t1"]:
    s, r = snd[name], rcv[name]
    tp = get(f"{N}/senders/{s['id']}/active")["transport_params"]
    body = {"sender_id": s["id"], "master_enable": True, "activation": {"mode": "activate_immediate", "requested_time": None},
            "transport_params": [{"connection_uri": tp[0]["connection_uri"], "connection_authorization": tp[0].get("connection_authorization", False)}]}
    t = time.time()
    mode = sys.argv[2] if len(sys.argv) > 2 else ""
    try:
        if "c" in mode: get(f"{N}/receivers/{r['id']}/constraints")
        req = urllib.request.Request(f"{N}/receivers/{r['id']}/staged", data=json.dumps(body).encode(), method="PATCH", headers={"Content-Type": "application/json"})
        op.open(req, timeout=5).read(); res = "ok"
        if "v" in mode: get(f"{N}/receivers/{r['id']}/active")
    except Exception as e:
        res = "FAIL " + str(e)[:40]
    print(f"{name}: {res} {int((time.time()-t)*1000)}ms", flush=True)
    if res != "ok": break
    time.sleep(gap)
