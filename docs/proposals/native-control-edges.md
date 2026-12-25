# Native control edges

> Extends [the stream graph](../spec/orchestration/stream-graph.md). Rule of the step:
> **no JavaScript between a sensor sample and the mirror command or recorded frame it causes.**

## 1. Result ports

- A node hands out either frames or one typed result stream (`Node::outPort`). A kind
  names what a port reads by the schema its source emits, exactly as it names pixel
  formats; the engine refuses a mismatch in the plan.
- A result is an immutable shared object that carries the frame's trusted timestamp.
  Nothing re-stamps it.
- An edge between nodes is one bounded in-process link. Its policy belongs to the reading
  port: a **control** input keeps the latest result and drops the older one; an
  **evidence** input (exposures, recorded-frame notices) is a FIFO of 64, no drop.
- JavaScript reads a result only through `graph.tap(node, by, for, cb)` with `for` one of
  `display`, `telemetry` or `solver`. A tap is drawn as a JS edge into the service `by`
  and can never slow its node.

| Schema | Fields |
|---|---|
| `track` | found, center, bbox, seq, frame time |
| `match` | peak rect, score, crop origin, seq, frame time |
| `marker` | corners per id, frame size, exposure midpoint |
| `aim` | direction + velocity + distance (a track sample), or an eye's own angles or volts |
| `steer` | both eyes' aims, the DOF values, the step's verdict |
| `exposure` | the firmware's exposure record with its FIN edges and control points |

## 2. Kinds

| Kind | Reads | Emits | Parameters |
|---|---|---|---|
| `template-match` | needle, haystack | `match` | smoothing, `heatmap` |
| `kcf` `hybrid` `multi-track` | frame | `track` | as today |
| `vergence` | match L, match R, [track] | `steer` | geometry, gains, limits, `hold`, `follow`, `set`, `turn`; the predictor runs inside it |
| `servo` | track | `aim` | law (px → angle), gains, goal |
| `marker-servo` | marker, wide marker | `aim` | law (px → angle or volts), gain, `hold`, `run` |
| `marker-aim` | wide marker | `aim` | lens |
| `marker` | frame | `marker` | detector scale |
| `mirror-out` | aim, track or `steer` | the same | `eye` of a `steer`, max age |

The exposure join is not a node: **the join lives in the recorder, on the thread that writes the
frame**, and its `exposures` port takes the firmware's records from the motion stream.

Multi Tracking's predictors are not nodes yet: the session pipes each target's track port into a
native predictor and gives that to the planner's track, and the graph draws the two edges.
Nothing of a target's samples passes through JavaScript.

A `fovea` crop that follows its target is still a parameter the session patches at display
rate: it moves what the match sees, not the mirror. `undistort`, `scale` and the trackers are unchanged.

## 3. What a session does

It declares the graph, sets parameters, reads taps, and turns operator intent into
parameters. **A session grants and revokes; it never relays samples.** `MotionLease.drive(node)`
links a `mirror-out` to the motion stream for the eyes the lease holds and links it again after a
reconnect; releasing the lease, halting and app death cut the link in the stream itself.

An operator's write is a parameter: `set` (where to look and new integrator values, numbered
so it is taken once) and `hold` (why the loop does not step).

Behaviour that must not change:

- **Drag** is parallel follow. Pointer-down seeds pan, verge and shift with zero, sets
  `hold`, and puts both eyes on the cursor ray at infinity. No step runs in a drag.
- **Tracker lock and Auto arming** stay in the tracker and the session as they are.
- **Multi Tracking** still routes N targets to visits in the planner; each target has
  its own predictor on its track number.
- **Vergence steps only while the mirrors follow**: a halted or refused output sets
  `hold`, and the integrators keep their values.

## 4. The gate

`report()` gives every edge a transport: `native` (pointer), `ring` (shared memory) or `js`.
A service that runs JS code says so; an edge into or out of it is `js`.

`app/test/control-edges.test.ts` builds each app's declared graph without hardware and walks
back from every `mirror-out`, every motion input and every recorder input to a camera or
controller. A `js` edge on the way fails the test unless it is in `CONTROL_EDGE_DEBT`, the
burn-down list; an entry that no longer occurs fails it too. `JS_READERS` lists who may tap:
display, telemetry, calibration solvers.

## 5. Safety

- **A command is issued only from a sample younger than 200 ms** (a crop's or servo's source
  frame to the submit); an older one is counted, the eye holds, and the fault is named `stale`.
  Multi Tracking keeps its per-target age from the plan.
- `mirror-out` goes through the same planner entry as before, under the lease's claim. Output off,
  halt, a lost controller or a dead process move nothing. Quiescing and teardown are untouched.

| App | A starved or failed node |
|---|---|
| Split Tracking | the eye holds its last angle; ten misses release it as *lost* |
| Multi Tracking | the visit holds or is skipped by the planner's track age, as today |
| Disparity Scope | both eyes hold the last point; *tracker lost* after ten misses or a stall |
| MirrorLink | the centre holds; status names the stale side |
| Marker servo | no marker: holds, after five misses steps back to the origin; no detections: holds |

## 6. Order and what stays in JS

(a) ports, transports, gate with the full debt list; (b) the exposure join; (c) `servo`,
`mirror-out` for Split Tracking; (d) `template-match`, `vergence` for
Disparity Scope, then MirrorLink; (e) `marker` and the marker servo.

Stays by decision: calibration solvers, the autotune experiments (they write `set` and
gains, not commands), tour composition and strip re-planning (they change a plan, not a sample).
