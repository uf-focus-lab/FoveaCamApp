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
  that step settles or after 2 s, since each stop is a synchronous native call. Once all were told to
  stop, each that did is set to run free again, so another program gets pictures from it; one that
  refuses is only logged, and one that did not stop keeps its trigger.
- **Reason.** A sweep that could not confirm posts `{ type: "janitor:failed", failure }`
  to main first: which controller port or camera, and the last error.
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
`hardware-unreleased.json` in the data directory for the next launch to
[report](../application/windows.md#not-disarmed); a confirmed one removes it. The
watchdog ignores SIGTERM, SIGINT and SIGHUP: a dev restart signals every child of main,
including a detached one.

## Resource-scoped session lifecycle {#resource-session}

Source: `app/orchestrator/resource-session.ts`

Each opening gets a `ResourceScope` that owns the cleanups registered during
`activate` and drains them LIFO at the visit's end. A process opens its app once; only an opening
that failed is tried again, with a new scope. The scope enforces the two lifecycle invariants:

1. Ordered async drain: `idle()` returns a promise that resolves only after
   every registered cleanup — including camera-lease releases and async drains — has run,
   LIFO. The runtime's `drained()` awaits it, so the teardown covers it.
2. Stale-async-completion safety: if the visit ends while a
   slow `activate` is still running, that opening is abandoned — every resource it
   acquires from then on is released immediately instead of leaking, and another try
   waits until the one before it let go, so two never hold the leases at once.

3. Cancellation: `scope.signal` aborts at the end. An opening passes it to waits that can
   outlast a close (`acquireTriple(s, scope.signal)`, `retryUntil`), and a cancelled
   opening's failure is not surfaced. `drained()` also awaits the one under
   way, so everything it acquired is released before it resolves. A cleanup that
   throws is reported under the session name and the rest still run; a cleanup deferred
   after cancellation is awaited before `drained()` resolves.
4. Hardware release: after the drain, every [motion lease](./controller.md#motion-lease)
   held under the session's name is released by owner, whatever the cleanups did.

`ServerSession.open()` starts the [visit](./sessions.md#visit); `releaseResources()` ends it and clears
the frame cache, and whoever observes the session stays subscribed. `dispose()` is the
process-end form: it also reverts Agent patches and drops subscribers. A [patch](./orchestrator-protocol.md#patch)
is told to every window before its watchers run, each of them guarded. Each channel-closed hook and session detach on
a port close runs guarded, so one throw does not stop the rest; a request after
`Channel.close()` rejects at once.

Built on the `session-resources` primitives (DisposerBag/releaseLeases still used
inside `activate`); this adds the drain machinery around them. `defineResourceSession` is the
lower half of [the kit](#rig-app): an app calls `defineRigApp`, which `npm run check:boundaries`
enforces, and the shared `pipes`, `system` and `controller` call `defineSession`.

A failed opening shows its reason and drains at once: the cameras and mirrors it held are free
while its window still stands, and the next try starts from nothing. An `activate` that returns false
did not open, and drains the same way without an error of its own.

## An app over the triple {#rig-app}

Source: `app/orchestrator/rig-app.ts`

`defineRigApp(name, contract, { open, … })` is one app over the L/C/R cameras. **An app opens as one
visit, which takes what it needs from `rig` in its own order.** What it knows dies with it. **Each call on
`rig` registers its own release: closing refuses calls, then undoes them in reverse.**

1. A visit holds only what `rig` gave it or what it registered on `rig.scope`.
2. An app that takes the cameras first and the files last closes so: capture and recording finish, the
   visit's own cleanups, the graph, the cameras. An `open` that throws or returns null lets everything go
   at once, and Try again is offered.
   **Closing waits for neither an `open` still running nor a command in flight**: look at
   `rig.scope.cancelled` after every await. What must not be cut short, a calibration write, the
   visit registers on `rig.scope`: closing waits for it, and `busy` is asked until the last cleanup
   has run, so an exiting process gives it the time of a recording.
   What a visit says after that, `telemetry`, `setState` or `fail`, is dropped; the reason of a
   `fail` still goes to the log and the error tray.
3. A visit's command is refused with `not_ready`, "<app> is not open", while there is no visit, and is
   listed so. Capture and recording keep their own refusals. `settings` are the commands that only
   write contract state: they are taken while the app opens too, and the visit's `watch` applies
   them, as it does any [patch](orchestrator-protocol.md#patch); what was written while the app opened holds once it is ready.
   **An app that loads or derives state while it opens calls `rig.watch` first**: its watchers then take every
   write at once, so what the opening sets does not undo an edit (MirrorLink).
   A capture keeps raw stacks, or what the `shot` of `rig.files` gives it, such as the mirror poses.
   `rig.files` is for captures of the triple `rig.cameras()` gave. An app that captures other cameras
   serves its own file commands, and these go before the kit's: Extrinsic, whose
   cameras have no calibration yet, and Intrinsic, which captures the one camera picked. So does MirrorLink,
   whose captures carry more than a `shot`.
4. All telemetry returns to its default when the visit ends, and before another try.
5. `ready` means, for every app, that it is open with its cameras. The kit says it once `open` returns, unless
   the visit said it first, as Multi Fovea does when its tracker fails. It never says whether a command
   would run: that is the command's own reason, such as "The mirror controller is not connected."
   Where `rig.cameras()` gives null, an app returns null, or opens without them to say what is missing
   (Whole Rig): `ready` stays false and Try again is offered. An app that never asks for cameras opens none:
   Mirror Dynamics opens a rig of its own per run, and closing waits for that run.
6. **Opening an app is a command** ([the halt rule](controller.md#motion-session)): with the
   output off the visit waits as any does; with it on, the eyes move to the visit's aim.
7. **A window reload gives the mirrors no new target**: the visit goes on. Whole Rig sends nothing until
   a run starts.

| The app gives | |
|---|---|
| `open` | Runs the visit: takes `rig`, returns the visit below, or null |
| `settings` | The commands that only write contract state |
| `steps` | Its own opening steps, after the cameras'; an app that opens at once shows none |
| `expose`, `moves` | What it offers peers, and which of that moves the mirrors |

| `rig` gives | |
|---|---|
| `cameras()` | The calibrated triple; null when it is missing, the reason told |
| `watch(watchers)` | State writes from then on, first those the opening missed; instead of the visit's `watch` |
| `graph()` | The visit's stream graph |
| `mirrors(options)` | The motion lease of both mirrors ([motion session](controller.md#motion-session)) |
| `files(options)` | Lets the capture and recording commands work: the raw stacks' `note`, the `center` picture, the `shot` a capture keeps (raw stacks without it) |
| `scope`, `step`, `every` | The visit's own cleanups, its opening steps, its timers |

| The visit gives | |
|---|---|
| `commands` | Every command that is no setting; a file command only to serve it itself |
| `watch` | Applies a state write |
| `busy` | Why the app must not be drained now |

**Every app over the cameras is on the kit**: Whole
Rig, Disparity Scope, Split Tracking, Manual Control, Multi Fovea, Drift, Distortion,
Mirror Dynamics, Single Capture, Manage Cameras, Extrinsic, Intrinsic, MirrorLink. The viewer holds no
triple and is not.

## Camera registry {#registry}

Source: `app/orchestrator/registry.ts`

One discovery queue serializes camera opens. `acquire` and `acquireMany` re-check the
shared set, then the hardware gate and pending closes, list the devices and open the wanted
ones. **Opening an app opens each camera once.** `connectedCameras()` lists the bus without opening
anything (**the app looks for USB cameras only**: a GigE camera is not found): what a camera is (vendor, model, serial) is read from it once after it is plugged in and
kept by its device id in MAIN's memory, never stored, which hands it to each new process. A device
that leaves the bus is forgotten, and one that opens as another camera is asked again.
`perfSnapshot.cameraSerials` counts the opened cameras and those that report another serial than the
bus lists (FLIR lists its decimal serial in hexadecimal, which is read back; other makers' text is
compared as it is). Callers at the same time share one listing. A session sets every camera setting it depends on when it starts; a restore record
is a courtesy, not a requirement. So an open puts back what a killed session recorded, puts
the camera into free run (`runFree`: timed exposure, no overlap, no trigger), read back, and
applies its stored config. **A camera that cannot be put in the state an app needs is named
and left out; the others open.** `openRefusal(serial)` says which feature it refused;
`acquire` and `matchTriple` throw it, Manage Cameras lists the others beside it. One that does not
open is tried for 3 s, whether to use it or to ask a new one what it is, then named the same way with
the reason ("in use by another program" where the bus says busy or no access; one never asked, by the
serial the bus lists). So Welcome's probe asking a new camera is never named. A drain gives up the tries and
refuses new ones until it is done, as does the process's end. The opens of an app are started together, but natively
one camera is constructed at a time, and releasing another waits for it. A device listed without a serial or a GUID is left out. A feature the
camera lacks needs nothing; one that cannot be read or written is tried again for 3 s, then
refused. **Every open sets what it needs**; a close does not leave the camera free-running. `releaseAll()`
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
- `projection` — 0..N single-stream viewers (never exclusive, never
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
is ONE gate, not scattered per-session. With it the [visit](./sessions.md#visit) starts; until then
`system` shows the named step the window waits for. The gate is DISARMED by default so
unit tests never block; the orchestrator process `arm()`s it at boot, then
`signalHardwareClear()` opens it exactly once. Vue-free.

## Camera-enumeration probe {#probe}

Source: `app/orchestrator/probe.ts`

A small persistent utilityProcess main forks ONCE at startup — separate from any app instance
— whose ONLY job is to load `core`, enumerate connected devices on an interval (~2s), and post
the plain list to main, which forwards it to the status-only Welcome window. It opens a
camera only once after it is plugged in, to read what it is, so it holds no
hardware, gates nothing, outlives every app instance, and is restarted by main if it dies. It
is its OWN tiny entry (not the orchestrator binary in a flag-mode) so it pulls in none of the
session graph. Main PAUSES it while a hardware app instance is alive (Aravis is per-process
exclusive) and RESUMES it back at the Welcome screen.

A camera plugged in or out is noticed at the next listing; one another program holds stays listed,
and the app that opens it names it.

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

## TeleCanvas {#telecanvas}

Sources: `app/lib/telecanvas.ts` (which display), `app/electron/telecanvas-display.ts` (the one writer),
`app/electron/telecanvas-service.ts` (config, host process)

The app draws on an external display through [TeleCanvas](https://github.com/zhangyx1998/TeleCanvas).
Config `tele_canvas_mode` selects the display:

| Mode | Display | Dialled by the app | PUT |
| --- | --- | --- | --- |
| `client` | The server at `tele_canvas_url`; empty = off | `ws://<host>/connect` | To that server |
| `page` | A TeleCanvas page that connects to the app's connector | No, the page dials | No |
| `host` | The app's own server on `tele_canvas_port`, in a utility process | No | To `127.0.0.1` |

- **When a TeleCanvas peer is connected the canvas goes through `show`, newest wins and `superseded` is not an error; otherwise it is PUT to the URL.**
- Main is the only writer: every app window hands it the whole canvas, and at most one `show` is on its way.
- A canvas that no page could show is sent again every 2 s; a failed PUT waits for the next change.
- `show` and `describe` sent for the canvas are not in the operation log; everything a person or a session asks for is.

The app's own server still runs `telecanvas` 0.1.0, which has no connector, so `host` stays on PUT: nothing
confirms the canvas and the calibration target is not available there. `@zdv/telecanvas` 0.2.0 ends that.

### The peer {#telecanvas-peer}

Source: `app/lib/telecanvas-peer.ts`, the only module that knows the peer's names and fields

The peer `telecanvas`, kind `display`, offers `describe`, `show`, `clear`, `identify` and `calibration`. A
server and a page offer the same. `show` completes two animation frames after the page has drawn: the
compositor has the picture, the panel may not. A server also answers `GET /display` like `describe`; the
settings read it while no peer is connected, and nothing is ever controlled through it.

**The app holds one `watch` per connection when the peer offers it, and otherwise asks with `describe`.** A `watch` tells of every change at once, so a cover that comes and goes between two looks still voids the target; a second caller of it gets `busy`.

**The app remembers a full-screen display's width in millimetres and its panel under `display.id`, or without one under device-pixel size and pixel ratio, which cannot tell equal-sized monitors apart, and gives a page that lost its scale the one that fits (`calibration`, method `client`).** After swapping monitors with equal pixels and no `display.id`, calibrate again. The entries are in the store document `telecanvas-displays`.

An `https:` page may not open `ws://` to another machine, only to its own. On another device use the page that
a TeleCanvas server serves over `http:`.

### Settings readout {#telecanvas-readout}

Source: `app/src/components/telecanvas/CanvasReadout.vue`, shared by the settings and the TeleCanvas window

| Row | Shows |
| --- | --- |
| Display | Pages, device pixels, millimetres, density, calibration method. `~` marks the browser's guess |
| Panel | The panel's own resolution, set by the operator, and whether the page draws exactly that |
| Canvas | Last confirmed revision and its latency; `unconfirmed` after a PUT: amber, or grey in "This app" mode, which has no other way |
| Target | Revision and scale of the [calibration target](../application/calibration.md#target-display); show, clear |

Amber says that something is degraded (`uncalibrated`, `panel_unset`, `display_scaled`, `windowed`, `covered`, `no_viewer`, `hidden`,
`connector_off`, a dial that tries again), red that something stops (`bad_address`), grey that nothing is wrong (`put_only`, `no_display`).
**Display names the first reason of: address, connection, viewers, `covered`, `uncalibrated`; its tooltip lists them all.**
A refused target shows its own fault until the next show or clear, or until the mode, the connection or the display changes. `node scripts/preview-telecanvas.mjs` (from `app/`) writes a page with every state.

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

`nativeProbes()` is the meters of `Graph.report()` plus the batches that trackers and
workers register while they run. `system.perfSnapshot.workloads` merges it with the JS
meters, so the profiler shows a native thread like a JS loop. A batch that throws is
skipped.

## Stream faults {#stream-faults}

A camera stream that throws at its start or in its loop stays failed until the camera
is reopened, and every node reading from it reports `state: "failed"` with the nested
error. `watchStreamFaults(app, leases, scope, publish)` polls those reports once a
second, publishes `{L?, C?, R?}` with the device's own line, and reports each camera
once. A stream that runs without delivering frames is not a fault here: views show it
as stalled.

A camera's serial is read once at open, so `camera.serial` and `clockCalibration` never
touch the bus and still answer after the device drops off it.
