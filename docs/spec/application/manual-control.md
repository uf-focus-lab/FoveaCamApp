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
split (one rule, no special cases — both eyes return to the shared solution).

`aim` solves the per-eye angles from the single steered angle via `inverseTriangulate`
(baseline, distance, shift), then applies the per-eye split override (`eyeTargets`: override >
unified; a null eye keeps its angle). Unified eyes follow one `{ angles: [L, R] }` pair; a
split sends one follow per eye.

## Split fovea {#split}

Session-local, NOT persisted (re-entry starts unified). Normally both eyes share one
target. A drag on the L (or R) voltage `PosView` pins THAT eye to a directly-chosen
volt-space position; the other eye keeps following the unified solution ("holds its
current command" since nothing else moves it). Volt-space, so it works uncalibrated.
Release KEEPS the pin — the eye stays where dragged; only a wide-view drag or a set-point
reunifies (the renderer emits no clear on release). `split.ts` holds only the precedence
rule (`eyeTargets`, `splitFlags`) so it is unit-testable without a session.

The per-eye wide-view footprint boxes are drawn from the per-eye L_PX/R_PX projections of
the modelled mirror volts (`A2P.C(V2A(volts))`), so the two boxes physically separate while split.
DEGRADE on uncalibrated rigs — `A2P.C` throws without an undistort; return {0,0} and let
the renderer hide the boxes.

## Display worker & views {#views}

The center tile offers four views: `sliced | disparity | anaglyph | sgbm` (`coerceView`
maps any other value to `sliced`). Only `sliced` still rides the shared `display`
vision-worker kernel; the other three are native pipes (the same bricks disparity-scope
uses), consumer-gated — the renderer connects the SELECTED pipe and the rest park.

- **sliced** — the magnified center crop, off the JS event loop in the `display` kernel. Main
  pushes `voltParams` (the fovea homographies `A2H∘V2A(volts)` + the depth Q-matrix at the
  modelled mirror pose) on each pose tick where the pose moved, and `sliceAtParam` (the
  undistorted center pixel the crop centers on) on each target change. The kernel ONLY serves this view (no `view`/depth params —
  it defaults to `sliced` and stays there).
- **disparity / anaglyph** — the COMPOSITE brick (`nodeId.stereo("manual-composite")`) over the
  L/R undistorted (homography-warped) sources: `disparity → difference`, `anaglyph → anaglyph`
  at the configured `anaglyph_style`. `syncCompositeMode(state.view)` retunes the mode on the
  `view` watch; the style is read at activate (`readAnaglyphStyle`) and live-subscribed
  (`subscribeAnaglyphStyle`), retuning iff a composite view is up.
- **sgbm** — the STEREO SGBM brick (`nodeId.stereo("manual")`, pinned `SIGNED_DISPARITY_WINDOW`)
  feeding a HEATMAP (`nodeId.heatmap(…, "view")`, pinned `SIGNED_DISPARITY_HEATMAP_RANGE`), over
  the same warped L/R sources.

The renderer binds each L/C/R main view to its own `camera/<serial>/undistort` pipe DIRECTLY
(C intrinsic, L/R homography — the mirror-pose-tracked warp), at pipe rate independent of the
kernel. The center-view bricks + the composite-style subscription are torn down on idle, before
the undistort producers they read retire (LIFO).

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

- reads the modelled mirror pose (`poseAt(now)`) and, when it moved, publishes `volt`,
  `L_PX`/`R_PX` and the display worker's `voltParams`;
- reloads the calibration when another controller became active or the mirror-dynamics
  profile stopped qualifying, and re-sends the target when the motion node is bound to a
  controller that has not received it;
- retries trigger-sync engagement.

A refused target is reported to the tray as a warning. The stereo baseline is resolved from
the leased triple (`resolveBaseline`, triple > legacy app > 200 mm) and published as
`telemetry.baseline`; distance readout, toe-in and capture metadata use it.

## Capture & recording {#capture}

capture-recorder-everywhere. Capture is the shared `@orchestrator/capture-helper` (the
createCaptureNode wiring + the ON-DEMAND per-shot raw L/R advertise/connect + telemetry + the
recording-vs-capture exclusivity guard all live in the helper); manual-control is a CONSUMER
supplying its calibrated-triple snapshot (`captureSnapshot`: the calibration-derived transforms
+ per-resource metadata for the whole shot). Full fovea snapshot requires undistort — null
degrades the command to "Capture not ready".

The renderer drives the raster: it owns the set-points + steer, so it issues a per-shot
`capture({tag})` for each shot. `tag` present ⇒ a raster shot that ACCUMULATES
an indexed resource; `tag === 0`/absent starts a fresh accumulation. Resources are held by the
capture node; images are PULLED per resource via `getCapturePreview`.

Recording flows entirely through the RECORDER NODE (`@orchestrator/recorder-node`) — one worker
thread FIFO-consuming the full-bit-depth `camera/<serial>/raw` pipes and hosting the mcap writer
in-worker (built on the shared `@orchestrator/recording-service`). Main only advertises the raw
pipes and creates/retires the node. The node writes the motion exposure records of the L/R
fovea streams (`motion/exposures`); free-run frames carry no mirror pose. On finalize, main is notified (`recording:finished`) so the viewer
auto-opens the finished `.fovea`.

EXCLUSIVITY: a capture shot in flight holds the raw L/R pipes; starting a recording
would re-advertise the same ids and the shot's release would then retire the recording's
producers — so a recording is refused (false) while `capturing`. Between raster shots `capturing`
is false, so a recording CAN start there; the next capture shot is then refused by the helper's
guard. `busy()` refuses a mid-recording/mid-capture drain.

## Teardown ordering {#teardown}

Every await that does not take a resource (config and anaglyph-style reads) happens before
the camera lease, followed by a `scope.cancelled` check, so no await remains after the first
resource. The stereo/heatmap/composite retire defer is registered before those bricks are
created.

The trickiest teardown in the fleet: a capture/recording pass may still be reading a stream (or
awaiting a one-shot center-pipe read) when the last subscriber leaves — it MUST fully drain BEFORE
the worker terminates + the pipes disconnect + the leases release. Resource-scope defers are
registered in REVERSE of the drain (LIFO): stop the pose tick FIRST → disengage trigger-sync →
await the async capture/recording drain (raw pipes release) → release the motion lease → terminate
the worker + disconnect pipes → release the camera lease LAST. The undistort producer retirers are registered before the worker's defer so they
retire AFTER consumers disconnect. The worker holds its own Undistort independent of main's
`triple`, so it keeps posting for a capture waiting on the next processed-center tick.
