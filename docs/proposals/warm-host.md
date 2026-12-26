# A warm rig host

Status: design and soak only. Nothing of the shipped lifecycle has changed.

Today every app gets a new orchestrator process. Cameras are opened again, 3.6 to 4.3 s pass
before the first picture on the rig, and MAIN holds the next app back until the old process is
proven disarmed. The proposal: **one host process keeps the cameras and the controller link open,
and an app switch happens inside it.** Kill and respawn stays, as the way out of any doubt.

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
- after a collection, RSS is at most 150 MB above the floor taken after the first full teardown.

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

**Motion.** The switch drain releases no lane: after Manual Control and MirrorLink the rail is still
armed and both lanes stream for the app that left (`index.ts:202`; `motion-node.ts:876` could release
them by owner, and nothing calls it there). The disarm
is a one-way step of the process's end: `sessions/controller.ts:123` (`quiescing`), `teardown.ts:65`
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

`app/test/warm-switch-soak.mjs` runs the production bundle with synthetic cameras and the simulated
firmware, and visits every app in rotation in one process.

500 visits, 2026-12-26, 10 min, every visit from an app that had shown its picture or its first screen:

| After a teardown | Result |
|---|---|
| Drained within its bound | 500 of 500: median 194 ms, 95 % 270, 99 % 294, longest 328 |
| `Graph.report()`, `Pipe.list()`, rings mapped | empty, empty, 0, every time |
| Descriptors | 18, every time |
| Threads beside the idle set | controller-rx, motion, one exposure-record link; constant from the third visit |
| Node handles | constant but for 2 to 4 timers |
| RSS | 117 MB after the first visit, 211 after the 41st, 225 after the last; 237 at most |
| JS heap | 10.6 MB, 15.2, 17.0: about 4 kB per visit |
| Mirrors still armed | 64 (MirrorLink 28, Manual Control 23, Multi Fovea 10, Disparity 3) |
| Lanes still streaming | 57 |
| First picture | median 36 ms, 95 % 542, longest 563 (462 visits) |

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
