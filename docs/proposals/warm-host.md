# A warm rig host

Status: **rejected**. [One process hosts one visit of one app](../spec/orchestration/sessions.md#visit),
so what a visit leaves behind ends with its process, and nothing has to prove it gone. Two parts that
hold without a warm host are built: [an open opens each camera once](../spec/orchestration/orchestrator-runtime.md#registry),
and [a drain ends with a verdict](../spec/application/windows.md#instances). The rest is kept as the record
of what was measured.

Today every app gets a new orchestrator process. Cameras are opened again, about 4.3 s pass
before the streams start on the rig (table below), and MAIN holds the next app back until the old process is
proven disarmed. The proposal: **one host process keeps the cameras and the controller link open,
and an app switch happens inside it.** Kill and respawn stays, as the way out of any doubt.


| Seconds after the fork | Rig, 16 opens on 2026-12-25 |
|---|---|
| 0 to 0.40 | process, addon, sessions, window's port |
| 0.40 to 2.75 | `controller.connect`; beside it two listings, for the controller's roles and for the camera triple, each opening all three cameras |
| 2.75 to 4.03 | `camera.enumerate`: the third opening, the one that is kept |
| 4.03 to 4.17 | stored settings, three cameras in turn |
| 4.21 to 4.26 | calibration and conversions |
| 4.32 | stream threads start (4.13 to 4.18 in Manage Cameras, which loads no conversions) |
| not measured | first picture: no span records it; about one frame time later at best |

That the first two listings are the 2.3 s is inferred: no span covers them. Without them and with
one open the streams should start near 2 s; the rig will say.

## States

| State | Holds | Leaves to |
|---|---|---|
| cold | nothing | warm idle, on the first app |
| warm idle | camera handles, controller link; no stream, no lease, not armed | app active; cold when the app quits, the viewer or another program needs the cameras, or 5 min pass |
| app active | one owner's graph, lanes and leases | switching; recycling on a fault |
| switching | the leaving app's teardown, then the leak check | app active on a pass; recycling otherwise |
| recycling | today's path: shutdown, ack, kill after its grace, janitor if not clean | cold, then the waiting app opens |

A switch is, in order: mirrors disarmed and acknowledged; the old owner's `Graph.apply(owner, {})`;
sessions dropped; cameras reset; leak check; the new app's sessions made and its graph applied. A
busy session (recording, exporting) refuses the switch before anything is touched, as now.

## What a switch keeps

| Survives | Does not |
|---|---|
| Camera handles, their clock calibration | Streams, triggers, line modes, exposure and gain overrides |
| Controller link and its motion thread, stopped | Motion leases, lanes, the armed rail, pending exposures |
| Controller store and its binding to the rig | Session state and telemetry: sessions are made anew per app |
| Vision worker pool, native thread pools | Graph nodes, SHM rings, taps, recorder, capture |

**A camera reaches an app as if just opened.** The host restores it, not the app that changed it:
the steps of `registerShared` (recorded settings and lines back, `runFree`, stored
configuration applied) become `resetCamera`, run at every switch. MirrorLink still writes its
exposure back when it stops; the reset is what a switch relies on.

MAIN stays the one configuration authority. **The connector hub and the Agent HTTP server stay in
MAIN**: they answer while the host recycles, and a listener in the host would die with it. The
renderer still imports no core.

## Leak check

**After a teardown the host is what it was when it first stood idle:**

- `Graph.report()` and `Pipe.list()` are empty and no ring is mapped;
- the threads are the idle set, by name and count;
- descriptors, timers and references held by native callbacks are at their idle count;
- the controller acknowledged the disarm and no lane has an owner;
- `malloc` in use is at most 10 MB above, and RSS at most 100 MB above, the floor taken after one lap of
  all apps (before that, both only show the process warming up).

**What it cannot see**: module variables, what the native tables hold, the cameras' registers, and session
state such as the 38 fields below. Those need sessions made per visit and a reset, not a check.

It runs in every switch and costs one report. It must hold within 1 s, or the host recycles.

## Recycling

| Trigger | The operator sees |
|---|---|
| Leak check fails | "Restarting the rig host", on the opening app's own progress list |
| Teardown exceeds its bound, or the disarm is not acknowledged | the same; the janitor runs first |
| The host dies, or an uncaught error reaches it | today's crash notice, and the app opens again on request |
| A camera is lost or its stream faults twice | the camera's fault, then the same state |
| The viewer, the standalone viewer or a second program needs a camera | nothing |
| A pass | nothing |

**A crash has today's guarantees.** The firmware lease disarms the mirrors, MAIN's janitor confirms
it, and settings recorded in the store go back at the next open. The janitor no longer runs for,
or delays, a switch that passed. Cameras are exclusive per process, so warm idle must let go when
asked: a second instance is refused by the single-instance lock, and a foreign program gets them
when the app quits or the idle time ends.

**A session that corrupts shared state is not contained.** In one address space a stray write or a
wrong module variable outlives its app; a separate process ends it. The leak check sees counts, not
values. It bounds the damage to what looks clean, and the recycle ends it. So a native fault always
recycles, and a host is retired after 50 switches in any case.

## What only the end of the process reclaims {#leaks}

Paths are in `app/orchestrator` unless they say otherwise.

**Motion.** Nothing: every session's idle releases its leases by owner (`resource-session.ts:209`), the
last one out disables the drivers. The simulated driver pin was off when the drain returned in the
brief run, one visit to each of the 12 apps; the 500-visit table below predates that reading. The
disarm of the process's end is one-way: `sessions/controller.ts:123` (`quiescing`), `teardown.ts:65`
(`cause`), `registry.ts:65` (`closed`).

**The next app's ENABLE.** The firmware takes one per 0.5 s (`firmware/src/Safety.cpp:171`). A new process never
came that fast; a warm switch can, and the app shows "ENABLE repeated too soon" (on faster switches than
the soak's: none in its 500 visits).

**Cameras.** The restore runs only at an open: `registry.ts:203` (recorded settings, lines, free run,
stored configuration, geometry). `camera-settings.ts:55` and `camera-trigger.ts:98` hold what was
found, by serial.

**Sessions.** Each `ServerSession` is a module singleton, so state and telemetry carry over: 38 fields
after one lap, 16 of them MirrorLink's (scan amplitudes, gains, target, last volts), 11 Disparity's.
Module variables beside them: `graph.ts:26`, `metering.ts:146`, `native-probes.ts:29`,
`time-align.ts:105`, `diagnostics.ts:64`, `session-access.ts:65`, `hardware-gate.ts:18`,
`index.ts:255`; in `app/`: `lib/store-commit.ts:32`, `modules/multi-fovea/planner/tracking.ts:72`,
`modules/calibrate-dynamics/frame-work.ts:80`. MirrorLink's checker collections close only at the end
(`index.ts:224`).

**Native.** One link thread for exposure records stays after the first recording
(`core/src/MotionLinks.cpp:132`). Tables by serial: `core/lib/Aravis/Camera.cpp:14`, `Stream.cpp:18`,
`ClockCalibration.cpp:46`; by owner:
`core/src/Graph.cpp:517`; by name: `core/src/PortPipe.cpp:43`, `Record.cpp:75`, `ShmRing.cpp:77`. They
came back empty in every visit, but nothing checks them.

## Soak {#soak}

The soak ran the production bundle with synthetic cameras and the simulated firmware, and visited every
app in rotation in one process. Its successor, `app/test/visit-leaks.mjs`, gives each app its own.

500 visits, 2026-12-26, 10 min, every visit from an app that had shown its picture or its first screen:

| After a teardown | Result |
|---|---|
| Drained within its bound | 500 of 500: median 194 ms, 95 % 270, 99 % 294, longest 328 |
| `Graph.report()`, `Pipe.list()`, rings mapped | empty, empty, 0, every time |
| Descriptors | 18, every time |
| Threads beside the idle set | controller-rx, motion, one exposure-record link; constant from the third visit |
| Node handles | constant but for 2 to 4 timers |
| RSS | 117 MB after the first visit, 187 after one lap, 216 after two, 225 after the last; 237 at most |
| `malloc` in use | 7.7 MB, 22.7 after one lap, 23.1 after two, 23.5 at visit 493 |
| JS heap | 10.6 MB, 15.2, 17.0: about 4 kB per visit |
| First picture | median 36 ms, 95 % 542, longest 563 (462 visits) |

A first version of this note said the mirrors were still armed after 64 drains and lanes still streaming
after 57. That was the controller's telemetry read 120 ms after the drain, which refreshes every 500 ms.
The soak now reads the simulated driver pin and sends no disable of its own.

The process's end after the last visit was clean: disarm acknowledged in 45 ms. With the camera handles
kept, 130 visits gave the same clean teardowns.

Two gaps. Calibrate Dynamics never got past "Connect the controller" here, so its 38 visits show
only an empty session. The 39 errors MirrorLink reported are the synthetic cameras' 40 ms readout,
not a leak. Times to the picture are synthetic and say nothing about the rig; other work ran on the
machine for the first minutes.

## What needs the rig

Stopping and starting a USB3 Vision stream on a kept handle, and what stays in its buffer queue; the
known faults of the right and centre cameras on a restart; the clock calibration over hours on one
handle; a foreign program asking for the cameras while the host idles.

## Accepted when

500 switches across all apps on synthetic cameras: no un-acknowledged command, the leak check green
every time, no `ENABLE` refused; and on the rig the distribution of the time to the first picture
before and after, with the 95th percentile under 1 s.

## Preconditions {#preconditions}

- **Sessions are constructed per visit** (`open(rig)` of step 7). First: without it the state of one visit
  reaches the next.
- **The disarm latch is reversible**: no ENABLE between the disarm and the next app's start. It also resets
  the operator's switch (`operatorOn`, `actuation.ts`), which a disarm leaves off for every app after it. The link renews
  the firmware lease as long as JS answers (`core/src/ControllerLink.cpp:672`), so a live host without an app
  could stay armed.
- **MAIN owns the switch's deadline** (proposed, not measured): 2 s from the request to the leak check's pass, then the host recycles.
- **ENABLE is spaced 0.5 s** from the one before, by the host, not by the app's luck.

## Tests the warm host must pass {#invariants}

1. No app active means the controller itself reports disabled.
2. An unacknowledged disarm never reaches the next app.
3. No command from a departed window can enable the mirrors.
4. A switch that never settles is recycled within MAIN's bound, janitor included.
5. A second visit starts with the same state as a first.
6. Every camera reads back its stored settings, free-running, before an app gets it.
7. Opening an app opens each camera once.
