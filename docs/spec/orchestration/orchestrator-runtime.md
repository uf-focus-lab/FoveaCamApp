# Orchestrator runtime & lifecycle — behavior spec

Behavioral contracts for the orchestrator process runtime, sessions, and hardware
safety. Source pointers are per section; the code carries only load-bearing invariants
inline.

## Hardware janitor {#janitor}

Source: `app/orchestrator/janitor.ts`

The single hardware-safety codebase, run in two modes. Its whole job is the
hardware-safety invariant: the MEMS controller must never stay energized and no camera
may stay streaming/locked after the process that armed them is gone. Its pieces
(`disableMems`, `readState`, `runWatchdog`) are injectable and only self-run when
`FOVEA_JANITOR_MODE` is set.

- **MEMS.** Every serial port matching the default controller ids plus every recorded
  port (`FOVEA_JANITOR_SERIAL`, or the watchdog state's `serialPaths`) is disarmed in
  parallel. Enable=false is sent even on a version mismatch or a failed version check
  (capped at 1 s). Each disable attempt is bounded at about 1 s; a lapse counts as a
  failed attempt, the port is released and retried, 3 attempts per port.
- **Cameras.** Cameras are listed alongside the MEMS step; their acquisition stops once
  that step settles or after 2 s, since each stop is a synchronous native call.
- **Exit.** 0 only when every port was disarmed; 1 on any failure or on the 8 s global
  deadline. Main counts only exit 0 within 10 s as a confirmed release.

### Mode 1 — one-shot (default)

A utilityProcess the MAIN process forks whenever the orchestrator dies without confirming
quiescence (crash, abort, kill) and on final app quit. In-process handlers cannot cover a
SIGABRT/SIGSEGV — this runs in a fresh process, so it works no matter how the orchestrator
died (devices are claimed per-process; a dead owner's claims are already released by the
OS).

### Mode 2 — watchdog (`FOVEA_JANITOR_MODE=watchdog`)

A detached process main spawns early (via `ELECTRON_RUN_AS_NODE` so it outlives main) to
cover main's OWN hard crash — the one path mode 1 cannot, since its spawner would be dead.
It polls main's liveness against a per-main-pid state file (`FOVEA_WATCHDOG_STATE`).
`readState` returns `absent | unreadable | present`: only an absent file (main deleted it
after a confirmed release) stands the watchdog down, and an unreadable read keeps it
polling with the last readable state. Main gone with the file still present ⇒ crash: wait for the orphaned orchestrator to be reaped (kill it if it lingers so its
device claims free), then run the same quiescence as mode 1. See main.ts's "Main-crash
watchdog" header for the process tree. A failed quiescence leaves
`hardware-unreleased.json` in the data directory for the next launch to report. The
watchdog ignores SIGTERM, SIGINT and SIGHUP: a dev restart signals every child of main,
including a detached one.

## Resource-scoped session lifecycle {#resource-session}

Source: `app/orchestrator/resource-session.ts`

Each activation gets a `ResourceScope` that owns the cleanups registered during
`activate` and drains them LIFO on idle. The scope enforces the two lifecycle invariants:

1. Ordered async drain: `idle()` returns a promise that resolves only after
   every registered cleanup — including camera-lease releases and async drains — has run,
   LIFO. The runtime's `drained()` awaits it, so a window switch waits for the real
   teardown.
2. Stale-async-completion safety: if the session idles (or re-activates) while a
   slow `activate` is still running, that activation is abandoned — every resource it
   acquires from then on is released immediately instead of leaking, and a re-activation
   serializes behind the prior drain so two activations never hold the leases at once.

3. Cancellation: `scope.signal` aborts on idle. Activations pass it to waits that can
   outlast a close (`acquireTriple(s, scope.signal)`, `retryUntil`), and a cancelled
   activation's failure is not surfaced. `drained()` also awaits the in-flight
   activation, so everything it acquired is released before it resolves. A cleanup that
   throws is reported under the session name and the rest still run; a cleanup deferred
   after cancellation is awaited before `drained()` resolves.
4. Hardware release: after the drain, every [motion lease](./controller.md#motion-lease)
   held under the session's name is released by owner, whatever the cleanups did.

`ServerSession.releaseResources()` forces the session idle and clears its active
interest and frame cache; Agent and passive observers stay subscribed. `dispose()` is the
process-end form: it also reverts Agent patches and drops subscribers. A `setState` of a
key absent from the contract state is ignored and reported, and each watcher runs
guarded, so the peer echo always happens. Each channel-closed hook and session detach on
a port close runs guarded, so one throw does not stop the rest; a request after
`Channel.close()` rejects at once.

Built on the `session-resources` primitives (DisposerBag/releaseLeases still used
inside `activate`); this adds the generation/drain machinery around them. Additive:
`defineResourceSession` sits alongside `defineSession`, so sessions migrate one at a time.

## Camera registry {#registry}

Source: `app/orchestrator/registry.ts`

One discovery queue serializes camera opens. `acquire` and `acquireMany` re-check the
shared set, then the hardware gate, pending closes and `Camera.list`, register the wanted
cameras, and on failure release the rest and close the entries they opened. A camera is
registered only after its stored config applied and its pipe advertised. `releaseAll()`
closes the open cameras, waits for the discovery queue, then closes whatever that pass
opened. `closeRegistry()` latches the registry closed (later opens refuse) and releases
everything; the orchestrator calls it on shutdown.

## Window/app catalog {#windows}

Source: `app/lib/windows.ts`

The single source of truth for the multi-window foundation. Imported by the renderer
(welcome launcher, per-app window shell), the Electron main process (window manager entry
wiring), vite.config.ts (multi-entry renderer build), and the window-manager unit tests.
Must stay Vue-free and Node-free (pure data + string helpers) so every consumer can load it.

Window taxonomy:
- `welcome` — singleton, the fallback when no app window is open.
- `app` — ≤ 1 at a time (apps are mutually exclusive over camera leases + the controller).
- `profiler` — 0..N utility; one per orchestrator instance, each pins to the app instance
  alive when it was opened and outlives it frozen; does not count toward the welcome rule.
- `projection` — 0..N single-stream viewers (passive subscribers, never exclusive, never
  counted for the welcome rule, survive their source app's close).
- `viewer` — 0..N recorder playback windows, ONE PER `.fcap`/`.fovea` file (non-exclusive,
  never counted for the welcome rule, STANDALONE: never touches the orchestrator).

## Hardware-acquisition gate {#hardware-gate}

Source: `app/orchestrator/hardware-gate.ts`

A fresh orchestrator instance forks and builds its node graph IMMEDIATELY, but must not touch
the exclusive hardware (Aravis cameras, MEMS serial) until the PREVIOUS hardware instance is
confirmed dead + swept — main signals this with a "hardware-clear" message. Aravis is
per-process exclusive, so acquisition serializes even while spin-up overlaps the old
instance's teardown. Every hardware chokepoint (`registry.acquire`/`acquireMany`,
`controller.connect`) awaits `awaitHardwareClear()` before opening a device, so the deferral
is ONE gate, not scattered per-session. While something waits, the gate reports a "waiting"
state so the orchestrator surfaces a named progress step. The gate is DISARMED by default so
unit tests never block; the orchestrator process `arm()`s it at boot, then
`signalHardwareClear()` opens it exactly once. Vue-free.

## Camera-enumeration probe {#probe}

Source: `app/orchestrator/probe.ts`

A small persistent utilityProcess main forks ONCE at startup — separate from any app instance
— whose ONLY job is to load `core`, enumerate connected devices on an interval (~2s), and post
the plain list to main, which forwards it to the status-only Welcome window. It NEVER opens a
camera (only `Camera.list()`, which constructs + immediately releases handles), so it holds no
hardware, gates nothing, outlives every app instance, and is restarted by main if it dies. It
is its OWN tiny entry (not the orchestrator binary in a flag-mode) so it pulls in none of the
session graph. Main PAUSES it while a hardware app instance is alive (Aravis is per-process
exclusive) and RESUMES it back at the Welcome screen.

It posts the first enumeration after start or resume, even an empty one, so Welcome can tell
"probed, none" from "not probed yet"; after that it posts only on a change. Main keeps the
last list: a window that subscribes later starts from it (`useProbeCameras`).

## Diagnostics (report / span) {#diagnostics}

Source: `app/orchestrator/diagnostics.ts`

Process-wide error reporting for orchestrator code with no single owning session (the camera
registry is shared) or that would otherwise fail silently into the utility process's stdio.
`report()` always logs locally; `onReport()` lets `index.ts` forward reports to every connected
renderer once, at boot, so failures are visible without watching the orchestrator console.
`report(scope, message, level)` carries a `ReportLevel` — `"error"` (default; a failure EVENT,
console.error, danger identity in the renderer tray, exact scope+message coalescing) or
`"warning"` (a degraded STATE, console.warn, warn identity, coalesced BY SCOPE renderer-side:
one row per scope whose message tracks the latest report, so a flapping condition never floods
the tray ring). Every report reaches every connected window by design — use a fine-grained
scope label (e.g. "trigger-sync") so cross-window reports stay interpretable.
`span()` is the sibling for structured timing measurements (boot phases, per-activation
camera/calibration work, controller connect) instead of failures — same shape, always recorded
locally (bounded ring), forwarded via `onSpan()` so a profiler window renders a live
timeline without polling.

## State-in-URL helper {#url-state}

Source: `app/lib/url-state.ts`

Stateful windows expose internal state in their URL so a dev restart / manifest restore lands
back in the same internal state, not just the same window. The orchestrator session stays
authoritative — the URL is the ADDRESS of that state, not a second copy: components sync
state → URL with `history.replaceState` (no navigation, no history spam) and read the URL
once on load to initialize the session. State rides the QUERY STRING, not a path subpath: packaged
windows load via `loadFile(file, { search })`, where a path subpath would break file://
resolution — the query string is the one URL slot that rides both the dev-server URL and the
packaged file URL unchanged. Renderer-only; framework-free (Vue callers wrap `writeUrlState`
in a `watchEffect`).

## TeleCanvas contract {#telecanvas}

Source: `app/lib/telecanvas.ts` (standalone dual-mode module)

The TeleCanvas shared contract. Pure data — Vue-free AND Node-free — so every consumer can
load it: the renderer (config refs, the TeleCanvas window, the settings section), the typed
IPC bridge (`electron/bridge.ts`), and the main-side host manager
(`electron/telecanvas-manager.ts`). Two modes (config `tele_canvas_mode`): `client` — the app
PUTs its merged projection SVG to a configured REMOTE TeleCanvas server URL
(`tele_canvas_url`); the default. `host` — the app spins up the published **`telecanvas`
npm package's server** (`createServer`, in a utilityProcess via `electron/telecanvas-host.ts`)
on `tele_canvas_port`; external displays open the served viewer page (the package's client,
with on-screen scale calibration). The push path is unchanged — it just targets
`http://127.0.0.1:<port>/`, and app-window pushes go through the package's coalescing
`TeleCanvasClient` (`telecanvas/view`, the browser-safe entry — the root entry pulls in
express and is for the host process only). Deliberately NO `persist` option: a fresh app
start has fresh providers, the next PUT refills the canvas. The TeleCanvas window's
host-mode preview mounts `telecanvas/view`'s `mountView` inside the app-owned 16:9 preview
box (the same WebSocket wire an external display uses).

### Calibration target page {#target-page}

Sources: `app/src/target-page/`, `app/lib/target-display.ts`, `app/lib/target-raster.ts`;
readout `app/src/components/telecanvas/TargetReadout.vue`

The [calibration target](../../proposals/unified-calibration.md) has its own page at `/target` on the
connector's listener, `http://<host>:17420/target`. TeleCanvas itself only sends: a viewer cannot answer,
and its server confirms a drawing when it is stored, not when it is on the display. The page answers over
the [connector](./connector.md), as accessory `target` of kind `display`, and is served from the same port,
so it works in both TeleCanvas modes. The TeleCanvas window shows its address and its state.

- **Pixels.** The canvas has exactly the display's device pixels (`devicePixelContentBoxSize`). The page
  computes every pixel itself: green only, dot edges by 8 × 8 coverage as in `scripts/target-detect.py`,
  marker modules on whole pixels. Any size change redraws before the next paint.
- **Revision.** Every new picture has a new revision, 0-15, in the corner markers; `level` keeps it.
  `drawn` counts every drawing.

| Command | Does |
| --- | --- |
| `describe` | Returns `TargetDescription`: layout name, revision, `drawn`, level, the `TargetSpec`, `measured`, `entered`, faults |
| `show { revision?, distanceMm? }` | Draws the target for this distance; without a revision, the next one |
| `level { value }` | Green of the dots, 0-1; 0 blanks the display |

`measured` is read by the browser: size, panel resolution, `devicePixelRatio`, full screen, whether pixels are
exact. `entered` is typed on the page and remembered there: panel size (diagonal in inches or width in mm)
and the panel's own horizontal resolution. `spec.pitchMm` follows from the size, with `scale: "display"`.
Without a size the pitch is that of a 27 inch panel and `scale` is `"baseline"`: the solver rescales.

**Synchronisation.** `ack` only says that the page has the call. `done` of `show` and `level` comes in the
second animation frame after the drawing: the frame that carries it has been handed to the display. A capture

1. waits for `done`, then drops the frames exposed within the panel's own delay (100 ms until measured),
2. rejects a wide frame whose corner markers carry another revision,
3. compares `drawn` before and after; a difference voids the capture.

| Fault | Meaning |
| --- | --- |
| `scaled` | The picture is resampled: browser box and pixel ratio disagree, pinch zoom, or the system's resolution is not the entered one |
| `not_fullscreen` | The page does not cover the panel |
| `panel_small`, `pixels_coarse` | The target does not fit or its dots are under 6 px; nothing is drawn, `show` refuses |
| `not_presented` | No frame within 1 s: the page is hidden or the display asleep |
| `changed` | The picture was drawn again before it was presented |

A page replaced by a newer one goes black. Only a page on `localhost` can keep the display awake; on a LAN
address turn the display's sleep off. `TargetPattern.vue` draws the target through the plain viewer, in
millimetres and without an answer, as a fallback; nothing mounts it yet.

`node scripts/preview-target-display.mjs` (from `app/`) writes a page with every state of the readout,
`node scripts/target-page.mjs FILE` the page itself.

## Unified time (time-align) {#time-align}

Source: `app/orchestrator/time-align.ts`

THE time origin is the orchestrator's steady clock (`process.hrtime.bigint`, integer ns,
monotonic). Every other clock — camera tick counters, the MCU's uint64 micros, Aravis wall
stamps — maps INTO host-ns via a calibrated offset estimated with the MIN-FILTER: latency
noise is one-sided; the minimum over N samples converges on the true offset, the mean
absorbs tail latency (PTP's trick). Consumers never see raw device time: they call
`toHostNs(clock, ts)` after boot calibration. Caveat owned here: hrtime PAUSES during system
sleep — `sleepDetected()` compares wall-vs-steady progress; a jump invalidates every
calibration.

## Native probes seam {#native-probes}

Source: `app/orchestrator/native-probes.ts`

The free-running C++ threads — the SHM pipe producers (`Pipe.probeAll()`) and the KCF tracker
(`tk.probe()`) — expose native meters in the `WorkloadSnapshot` shape, probed OUT-OF-LOOP.
This tiny registry folds those probes into `system.perfSnapshot.workloads` alongside the JS
meters WITHOUT `system.ts` touching `core`: the orchestrator index injects `Pipe.probeAll`,
the tracking session injects its tracker's probe, and `system.ts` merges them. Keeps the
snapshot builder native-free (so its vitest keeps running) and lets the profiler render a
native producer/tracker stream identically to a JS one.

## Stream faults {#stream-faults}

A camera stream that throws at its start or in its loop stays failed until the camera
is reopened, and every node reading from it reports `state: "failed"` with the nested
error. `watchStreamFaults(app, leases, scope, publish)` polls those reports once a
second, publishes `{L?, C?, R?}` with the device's own line, and reports each camera
once. A stream that runs without delivering frames is not a fault here: views show it
as stalled.

A camera's serial is read once at open, so `camera.serial` and `clockCalibration` never
touch the bus and still answer after the device drops off it.
