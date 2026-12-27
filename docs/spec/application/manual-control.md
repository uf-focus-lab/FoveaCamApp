# Manual-control — developer behavior spec

Developer-facing behavior spec for the `manual-control` app: a calibrated L/C/R
triple steered by hand through the motion node, with NO KCF tracker. Distinct from the user manual.
Code carries tight one-line pointers to these anchors.

## Targeting {#targeting}

There is no tracker state machine — the target is ALWAYS whatever `steer` last set:
either a mouse-drag pixel (converted server-side via `undistort.angular`) or a
locally-held set-point's angle (radians the renderer computes from a selected set-point;
pure client-side data, no camera access). Angle mode carries optional per-point
distance/shift overrides. Any `steer` (wide-view drag OR programmatic set) REUNIFIES the
split (one rule, no special cases — both eyes return to the shared solution). The verge and
shift sliders move the mirrors at once; a pinned eye stays on its pin, and a set-point's own
distance or shift still overrides its slider. A slider is a command to both eyes: after a
[halt](../orchestration/controller.md#motion-session) it also wakes a pinned eye, back to its pin.

The app is a [rig app](../orchestration/orchestrator-runtime.md#rig-app). Its last steer is the state
`aim` and its pins the state `pins`: a reloaded window goes on from both; a closed app
forgets them with its process. A patch of either is the command it stands for: `aim` steers and
unpins, `pins` pins, within the lane's range. A patch while the app is closed takes effect when it
opens, as if made then: `aim` unpins an eye unless its pin was set later. All telemetry starts anew
with each visit.

`aim` solves the per-eye angles from the single steered angle via `inverseTriangulate`
(baseline, distance, shift), then applies the per-eye split override (`eyeTargets`: override >
unified; a null eye keeps its angle). Unified eyes follow one `{ angles: [L, R] }` pair; a
split sends one follow per eye.

### Past the range {#range}

A target past an eye's range takes that eye to its edge; the other eye goes on; what is missing is
shown. One rule for the wide view, the sliders and the set-points (`withinReach`): the
target's volts are cut on each axis at 99.9 % of the lane's `rangeVolts` (`EDGE_SHARE`), and the eye is
sent there in volts. The planner takes the last 0.1 % too, but keeps room to turn back within the range
at every point of a move: at the very edge there is none, and the move takes its longest time, 2 s.
Its tag then reads the angle it stops short (`short`), amber with a warning glyph. An eye that was not
sent, or stands since a halt, shows none. A pad's drag stops at the edge, and that is its target: it
shows no shortfall, a wider range does not move it, and only a range that shrinks later leaves it short.

The volts are the planner's own: `triple.planned` is the steering fit with the pointing drift and
[without the roll](./calibration.md#drift), as `eyeModelOf` gives it to the planner.
`test/planned-steering.test.ts` holds the two together. The range belongs to the profile in use and is read
at most every 0.2 s; when it changes, the targets are judged again, which wakes no eye at rest.

So a target is never refused for its range, with one brief exception: in the up to 0.2 s after the range
shrank, a target past the new one can be refused once, with a warning, until the next judgement cuts it.

## Split fovea {#split}

Normally both eyes share one
target. A drag on the L (or R) voltage `PosView` pins THAT eye to a directly-chosen
volt-space position; the other eye keeps following the unified solution ("holds its
current command" since nothing else moves it). Volt-space, so it works uncalibrated.
Release KEEPS the pin — the eye stays where dragged, so the sliders move only the other eye; only a
wide-view drag or a set-point reunifies (the renderer emits no clear on release). `split.ts` holds only the precedence
rule (`eyeTargets`, `splitFlags`) so it is unit-testable without a session.

The per-eye wide-view footprint boxes are drawn from the per-eye L_PX/R_PX projections of
the modelled mirror volts (`A2P.C(V2A(volts))`), so the two boxes physically separate while split.
DEGRADE on uncalibrated rigs — `A2P.C` throws without an undistort; return {0,0} and let
the renderer hide the boxes.

## Views {#views}

`modules/manual-control/graph.ts` declares the app's [stream graph](../orchestration/stream-graph.md#description)
as one function of the leased triple. Nothing else builds or retires a node.

The center tile offers `sliced | disparity | anaglyph | sgbm` (`coerceView` maps any other
value to `sliced`). All four are [display stages](../orchestration/frame-surface.md#stages) of
the window over pipes that exist anyway, shared with disparity-scope (`center-view.ts`):

- **sliced** — the center picture cropped at the target by the zoom (`slice.ts`).
- **disparity / anaglyph** — the L/R warped pictures, as their difference or an anaglyph in
  the configured style.
- **sgbm** — the disparity map of the SGBM brick (`nodeId.stereo("manual")`, pinned
  `SIGNED_DISPARITY_WINDOW`) with colors over `DISPARITY_RANGE`. The brick runs only while
  this view is up.

Each L/C/R main view shows its own `camera/<serial>/undistort` pipe (C intrinsic, L/R
homography — the mirror-pose-tracked warp).

## Trigger-sync capture {#trigger-sync}

Hardware-gated — hardware-triggered capture requires the full camera + controller rig to verify.

Optional hardware-triggered L/R stereo pairs, ported from disparity-scope MINUS all pairing /
staleness (manual-control has no match-join). `state.trigger_sync` is USER INTENT (a plain
state binding; the server never refuses the write); ENGAGEMENT is a live state machine:

- **Preconditions** (`triggerBlockReason`, `@lib/trigger-sync`): a leased triple, an enabled
  controller, and the triple's motion calibration loaded into the motion thread. Any unmet
  reason surfaces on `telemetry.trigger_blocked`.
- **Engage** (`createTriggerSync`, `@orchestrator/trigger-sync`) serializes on a FIFO op chain so
  a fast OFF→ON toggle can't interleave enables with in-flight disables: `enableHardwareTrigger` L
  then R (revert-on-failure), an epoch guard against disengage-during-await, then one native
  repeating pair exposure on the lease (`cameras: ["L","R"]`, pulse, `afterSettleUs` = the settle
  time, `everyUs` from `pairTriggerBudget`); stopping it cancels the request. A camera timing
  change restarts the exposure with a new budget; a reconnected controller disengages and the
  retry re-engages on it. Exposure records and faults of the lease feed the counters; a `TriggerRateWindow` gives
  the achieved Hz on ≥1 s maturity windows.
- **Telemetry** (`telemetry.trigger`, non-null exactly while engaged) publishes on the pose tick.
  `trigger_blocked` is published on TRANSITIONS only + duplicated to the title-bar tray as a
  warning (`report("trigger-sync", …, "warning")`).
- **Retry & teardown**: while intent is on but not engaged, the pose tick retries engagement
  (preconditions are lazy). On idle / `trigger_sync` flip-off, the session stops the exposures,
  then reverts the hardware trigger while the camera leases are live.

## Actuation {#actuation}

While the mirror output is off both eyes read `halted` (`motion_status`); the next steer or
pad drag moves the mirrors again ([motion session](../orchestration/controller.md#motion-session)).

The session holds a motion lease on both eyes from activation to idle. Every target change
(`steer`, `splitEye`) is one `follow` to the planner, which plans the slew; there is no
host pacer. Angle targets need the triple's steering calibration in the motion thread, so the
session loads it (`loadMotionCalibration`) for the active controller and sends nothing before
it lands; then it sends the latest target.

A pose tick every `VOLT_TELEMETRY_INTERVAL_MS`:

- reads the modelled mirror pose (`poseAt(now)`) and, when it moved, publishes `volt` and
  `L_PX`/`R_PX`;
- reloads the calibration when another controller became active or the mirror-dynamics
  profile stopped qualifying, and re-sends the target when the motion node is bound to a
  controller that has not received it;
- retries trigger-sync engagement.

A refused target is reported to the tray as a warning. The stereo baseline is resolved from
the leased triple (`resolveBaseline`, triple > legacy app > 200 mm) and published as
`telemetry.baseline`; distance readout, toe-in and capture metadata use it.

## Capture & recording {#capture}

capture-recorder-everywhere. Capture is the shared `@orchestrator/capture-helper` (the
createCaptureNode wiring + the raw L/R nodes declared per shot + telemetry + the
recording-vs-capture exclusivity guard all live in the helper), served by the rig app's `files`;
manual-control supplies the visit's `shot` (the calibration-derived transforms, the mirror poses
+ per-resource metadata for the whole shot). Full fovea snapshot requires undistort — null
degrades the command to "Capture not ready".

The renderer drives the raster: it owns the set-points + steer, so it issues a per-shot
`captureShot({tag})` for each shot. `tag` present ⇒ a raster shot that ACCUMULATES
an indexed resource; `tag === 0`/absent starts a fresh accumulation. Resources are held by the
capture node; images are PULLED per resource via `getCapturePreview`.

Recording flows entirely through the RECORDER NODE (`@orchestrator/recorder-node`) — one worker
fed by the full-bit-depth `camera/<serial>/raw` nodes (built on the shared
`@orchestrator/raw-recording`, compressed as Settings say). Main only declares the raw
nodes. The node writes the motion exposure records of the L/R
fovea streams (`motion/exposures`); free-run frames carry no mirror pose. On finalize, main is notified (`recording:finished`) so the viewer
auto-opens the finished `.fovea`.

EXCLUSIVITY: a shot and a recording would each load the same raw streams
— so a recording is refused (false) while `capturing`. Between raster shots `capturing`
is false, so a recording CAN start there; the next capture shot is then refused by the helper's
guard. `busy()` refuses a mid-recording/mid-capture drain.

## Teardown ordering {#teardown}

The [rig app](../orchestration/orchestrator-runtime.md#rig-app) closes in order: a capture and a
recording finish while the paired exposures still run, then the pose tick stops, trigger-sync goes
back to free run, the motion lease ends (which unlinks the mirror poses), the stream graph, the
cameras last. The capture worker holds its own Undistort, so it keeps posting for a capture that
waits on the next processed center picture.
