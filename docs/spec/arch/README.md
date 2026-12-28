# Architecture overview

FoveaCam Duo is an Electron application driving a stereo camera rig with
MEMS-mirror foveation: three cameras (left/right foveal + center wide),
a serial MEMS controller, and real-time vision. The design principle
throughout: **the orchestrator is a thin coordinator** — per-frame pixel work
runs on free-running native (C++) threads and worker threads; the
orchestrator JS event loop only brokers resources, runs control loops, and
forwards results.

```
┌─ Electron main ──────────────────────────────────────────────┐
│ window manager · manifest restore · port broker              │
└──────────────┬──────────────────────────────┬────────────────┘
   MessagePort │ per window                   │ utilityProcess
┌─ renderer(s) ┴─────────────┐   ┌─ orchestrator ──────────────┐
│ Vue windows (core-free)    │   │ sessions · registry · store │
│ usePipeView ← SHM pipes ←──┼───┼─ C++ threads: capture sinks,│
│ session channel (frames/   │   │  converters, undistort, KCF │
│ telemetry/commands)        │   │ worker_threads: vision,     │
└────────────────────────────┘   │  recorder                   │
                                 │ serial controller (MEMS)    │
                                 └─────────────────────────────┘
```

## Design goals and responsibility boundaries

Keep the launcher responsive, isolate hardware ownership to the active app's engine, and keep high-throughput pixel processing off the UI and coordinator loops.

| Layer | Responsibility |
| --- | --- |
| Frontend | Vue renderers display previews and telemetry, manage interaction, and issue typed session requests. |
| Desktop host | Electron main owns window lifetimes, instance routing, shared settings authority and hardware handoff. |
| Backend | Each working app's orchestrator owns its sessions and leases, composes the processing graph, and brokers data. Native threads and vision workers execute process nodes. |
| Controller | The MCU plays the streamed mirror segments and scheduled triggers on its own clock, samples camera exposure feedback, enforces the electrical limits, and returns device state to the backend over USB serial. |

## Architecture references

1. [`processes.md`](./processes.md) — process/thread map, boundaries, preload rules, build entries.
2. [`sessions.md`](../orchestration/sessions.md) — the contract/session/hub model, resource scopes, the store.
3. [`stream-graph.md`](../orchestration/stream-graph.md) — the typed stream node graph: pipes, bricks, composition.
4. [`windows.md`](./windows.md) — window taxonomy, manager, stable window identity.
5. [`metering.md`](../orchestration/metering.md) — workload meters, native probes, the profiler.
6. [`recorder.md`](../orchestration/recorder.md) — the `.fcap` MCAP container (legacy `.fovea` readable), the standalone viewer, Python access.
7. [`serial-protocol.md`](../controller/serial-protocol.md) — MEMS controller serial protocol 4.4.0.
8. [Desktop packaging](./packaging.md) — package targets, dependencies and release verification.
9. [Releasing](./releasing.md) — the tag that publishes a release, its assets and signing.

## Invariant glossary

Code comments cite these ids; the defining discussion is in the linked doc.

| Id | One line | Doc |
|---|---|---|
| V1 | Never release camera leases while a capture/recording is mid-flight — drain first | `sessions.md` |
| V4 | One-shot frame topics replay a cached last payload to late subscribers | `sessions.md` |
| V8 | SHM seqlock requires both memory fences — torn frames validate without them | `stream-graph.md` |
| V9 | Slot metadata must be copied inside the validated seqlock window | `stream-graph.md` |
| V11 | Preloads: one build per entry — sandboxed preloads cannot require sibling chunks | `processes.md` |
| V11b | Preloads emit CJS named `.cjs` (unsandboxed preloads load `.mjs` as real ESM) | `processes.md` |
| V11c | No `createRequire(import.meta.url)` in preloads (vite CJS shim resolves to the dev-server URL) | `processes.md` |
| V12 | Opening the profiler must not start control sessions — a subscription only observes | `sessions.md` |
| FW5 | The native motion stream is the only writer of SEGMENTS, TRIGGERS and HALT; sessions command it through a motion lease | `controller.md` |

## Other load-bearing facts

- **Aravis is per-process exclusive** — all camera access lives in the
  orchestrator process. A control loop that needs frames gets them there
  (native thread or worker), never in a renderer.
- **Meters observe, never gate** (`metering.md`) — instrumentation can never
  throw into or slow a hot path.
- **Frame buffers are reused** — extract what you need from a frame before
  releasing it; SHM consumers reuse pre-allocated buffers, never per-frame
  allocation (`stream-graph.md`).
