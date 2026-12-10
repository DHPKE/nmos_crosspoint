# Plan: fast, snappy, super reliable routing

Goal: NMOS Crosspoint switches hundreds of receivers on dozens of devices in one clean cut, the UI
reacts instantly, and it stays correct under device faults, registry restarts and several
operators. Every step is measured on a synthetic fleet before it is merged.

## Where we are (baseline, see [findings-cards.md](findings-cards.md))

Per receiver today: sender lookup (SDP or IS-05 `/active`) → receiver `/constraints` (non-RTP) →
`PATCH /single/receivers/{id}/staged` → `GET /active` (verify) = **2–4 HTTP requests per
receiver**, serialized per device (F-01), up to 16 devices in parallel.

| Case | Today | Bottleneck |
|---|---|---|
| 20 receivers, 1 device | ~250 ms | serialized single requests |
| 64 receivers, 1 device, real HW at 50–200 ms per request | ~10–50 s | 2–4 requests × 64, serialized |
| 300 receivers / 100 devices | ~1–3 s | 16 devices in parallel, multiple round trips |
| Visual cut | devices switch one after another | no synchronized activation |

## Targets

| Metric | Target |
|---|---|
| TAKE → all devices acknowledged, 300 receivers / 100 devices, LAN | p95 < 500 ms |
| 64 receivers on one device | 1 request, p95 < 300 ms |
| Synchronized salvo (scheduled activation) | all devices switch within one frame of the target time (PTP locked) |
| UI: click → tally changes (optimistic) | < 50 ms; confirmed state < 1 s |
| HTTP requests per salvo | ≈ 1 per device (+ rare fallbacks) |
| Registry restart → full state again | < 5 s, no ghost devices |
| Soak: 24 h random salvos + faults | 0 wrong final states, 0 crashes, memory flat |

## Phases

Order chosen by gain / risk. Each phase ends with the benchmark (P0) and the e2e + chaos harness
against real nmos-cpp.

### P0 · Measure first: synthetic fleet + benchmark (½–1 day)
- `tools/test-harness/fleet.sh`: start N nmos-cpp-nodes (own ports + fixed `seed_id` each,
  `how_many` for receivers per device) → e.g. 100 devices × 3 receivers, and 1 device × 64.
- Optional latency injection per node (`tc netem` on a veth, or a small HTTP delay proxy) to
  imitate slow embedded devices (50–200 ms).
- `bench.js`: salvos of size 1 / 20 / 64 / 300, reports p50 / p95 / max time-to-ack,
  time-to-verified, requests per salvo, failures. Output JSON, so results can be compared over time.
- Instrument the server: per-salvo trace (requests, durations) behind `NMOS_TRACE=1`.

### P1 · IS-05 bulk per device (1–2 days) · biggest single gain
- Group a salvo by device control endpoint; one `POST /bulk/receivers` per device with all its
  receivers (`[{id, params}]`), activation inside params. Both bulk and single are compulsory in
  IS-05, so every compliant device must accept it.
- Parse the per-receiver results (each entry has its own status code); failed entries retried via
  `/single` once.
- **Capability cache** per device: if bulk returns 404/405/501 or misbehaves, remember "single
  only" (persisted in `state/device-caps.json`) and use the current path.
- Keep the per-device queue (one bulk request at a time per device, F-01).
- Same for disconnects and for presets / panels (they all go through `makeConnection`).
- **Acceptance**: 64 receivers / 1 device = 1 request; bench p95 improves ≥ 5× for that case;
  all harness tests green; device without bulk still works (mock).

### P2 · Request diet: prepare before TAKE, verify from answers (1–2 days)
- **Sender transport cache**: the registry subscription already tells when a sender changes
  (`version`). Fetch SDP / `/active` transport params in the background on change (already
  partly done for manifests) → at TAKE time no sender lookups. Cache invalidated by sender
  version; fetch on demand only on cache miss.
- **Receiver constraints cache** per receiver version (needed only for non-RTP).
- **Verify from the PATCH / bulk response** (it returns the staged / activated parameters) plus
  the IS-04 receiver `subscription` update from the registry. Read `/active` only when the answer
  and expectation differ or no registry update arrives within e.g. 1 s.
- Precompute the PATCH bodies while the operator is still selecting (prepared connections in the
  UI, preset preview).
- **Acceptance**: ≈ 1 request per device per salvo in the bench trace; verify correctness unchanged
  (inject a device that ACKs but does not switch → still detected).

### P3 · Parallelism and transport tuning (½ day)
- Raise cross-device concurrency (16 → 64, auto-tuned by bench); per-device serialization stays.
- HTTP: measure keep-alive with a *tiny* pool (`maxFreeSockets: 1`, idle timeout 2 s) vs no
  keep-alive; keep-alive saves the TCP handshake per request but caused F-02 when unbounded.
  Adopt only if the soak test shows no pile-up.
- Timeouts per phase (connect 1 s, response 5 s) instead of one 10 s timeout.

### P4 · Synchronized salvos: two-phase TAKE (2–3 days)
- **Phase 1 (stage)**: bulk PATCH to all devices in parallel with
  `activation.mode = activate_scheduled_absolute`, `requested_time` = now + lead time
  (default 300 ms, adaptive: longest stage round trip × 2). TAI = PTP time, or system time + leap
  seconds (37 s) when the server is NTP/PTP disciplined.
- **Phase 2 (switch)**: devices activate themselves at the same TAI instant → one clean cut.
- Devices that do not support scheduled activation (capability cache) get `activate_immediate`
  at the target time from the server (best effort), marked in the result.
- Verify after the activation time (P2 path). If staging failed on some device before the time,
  options: abort the whole salvo (default for presets: all-or-nothing) or switch what is staged
  (operator setting).
- UI: "Take at …" and preset recall "synchronized"; result dialog shows per-device skew.
- **Acceptance**: in the fleet bench, activation timestamps reported by the nodes (`/active`
  activation_time) within one frame; abort path tested.

### P5 · Snappy UI (1–2 days)
- **Optimistic tally**: on TAKE show the new crosspoints as "pending" immediately, confirm or roll
  back when results arrive (no waiting for the registry round trip).
- Push per-salvo progress over the websocket (n of m done) for big salvos.
- Crosspoint state: send small patches for subscription changes only (today a routing change can
  trigger a full worker recompute + JSON patch of the whole grid); profile with 2000+ flows.
- Grid virtualization check for large systems (1000 × 1000 flows).
- Raw Panels and Companion get the same optimistic feedback.

### P6 · Reliability hardening (2–3 days)
- **Device circuit breaker across salvos** (today per salvo only): after a timeout, mark the device
  "not responding" for N s, probe it in the background (cheap GET), show it in the UI, skip it in
  salvos with a clear result instead of waiting.
- **Salvo journal + undo**: snapshot of affected receivers before every salvo → one-click undo,
  and the basis for preset "relative" logic.
- **Multi-operator safety**: compare the PATCH response with what was sent (IS-05 multi-client
  guidance); per-device queue already serializes our own operators; show conflicts.
- **Reconcile loop**: every 30 s (and after reconnects) compare intended routing (last salvo /
  preset) with the registry state; flag drifts ("receiver changed by someone else / device reboot")
  and optionally re-assert.
- **Metrics**: `/metrics` (Prometheus): salvo latency histogram, requests, failures per device,
  registry state, watchdog restarts → Grafana / Zabbix (AVAtor).
- **AMWA nmos-testing**: run the official test suite against the integrated registry and the
  crosspoint's IS-05 client behaviour in CI.
- Upstream: nmos-cpp issue for F-01.

### P7 · Soak and CI (1 day, then continuous)
- CI job: build, unit tests, fleet of nmos-cpp nodes, bench (fail on regression > 20 %), e2e,
  chaos.
- Nightly 24 h soak: random salvos / presets / panel presses + faults (kill registry, kill node,
  latency spikes, Avahi restart); assert final state == intended state, memory and sockets flat.
- A real `docker build` + compose up in CI (closes F-18).

## Order and rough effort

| Order | Phase | Effort | Gain |
|---|---|---|---|
| 1 | P0 measure | ½–1 d | makes everything else provable |
| 2 | P1 bulk | 1–2 d | 10–50× for big devices |
| 3 | P2 request diet | 1–2 d | 2–4× fewer requests everywhere |
| 4 | P3 tuning | ½ d | lower latency across devices |
| 5 | P5 snappy UI | 1–2 d | perceived instant switching |
| 6 | P4 synchronized salvo | 2–3 d | broadcast-grade clean cuts |
| 7 | P6 reliability | 2–3 d | self-healing, observability |
| 8 | P7 soak / CI | 1 d + nightly | keeps it that way |

## Risks
- Bulk / scheduled activation support varies between vendors → capability cache + fallbacks, and
  test against real devices (Riedel MediorNet, Embrionix, Matrox ConvertIP, Q-SYS, Dante/AES67
  gateways) early.
- Scheduled activation needs disciplined clocks on server and devices (PTP) → check offset, fall
  back to immediate when unknown.
- Verifying from responses must not hide devices that ACK but do not switch → keep a sampled
  `/active` check and the reconcile loop.
