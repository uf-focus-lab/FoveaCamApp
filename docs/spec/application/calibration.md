# Calibration data model — behavior spec

Behavioral contracts for the calibration record model and the calibration-data manager.
Source pointers are per section; the code carries only load-bearing invariants inline.

## Calibration records {#calibration-records}

Source: `app/lib/calibration-records.ts`

A calibration RECORD is the per-camera replacement for the flat calibration document.
Both kinds — EXTRINSIC (per-fovea datapoint array) and INTRINSIC (center-camera solve) —
share one model:

- IMMUTABLE inner data (`RecordInner`) — the raw payload the record is built from. This is
  the HASH PRE-IMAGE: the record `id` (its primary key AND store filename) is a truncated
  SHA-256 (32 hex digits — `RECORD_ID_HEX`) of a canonical, key-sorted serialization of
  `inner`. Pure + deterministic → the same payload always yields the same id, across
  sessions/platforms, so a record imported from another rig collides with an identical
  local one (import then just ADDS an association).
- MUTABLE outer metadata (`RecordMeta`) — associations (camera-instance ⇄ triple bindings),
  a creation timestamp (latest-first ordering key), an optional label, and (for aggregates)
  the source record ids. Editing the outer metadata NEVER changes the id (only the inner
  data does).

`inner.computed` marks a record made from a solve of the whole rig, such as those of a
[calibration run](./calibrate-rig.md#apply). Its datapoints are shown as computed, never as captured or observed
ones, and `aggregateRecords` refuses it. As part of the inner data the mark cannot be lost without changing the id.

Records live in per-kind store directories, keyed by their 32-hex id: extrinsic →
`["calibrate-extrinsic", <id>]` (`EXTRINSIC_STORE`), intrinsic →
`["calibrate-intrinsic", <id>]` (`INTRINSIC_STORE`). Schema v2 removed the flat
`calibration-records/` directory; the v1→v2 migration moved every record into its per-kind
directory and truncated the id, and wrapped legacy `calibrate-intrinsic/<cameraKey>`
CameraCalibration docs as intrinsic records (see `store-migrations.ts`).

This module is PURE (no store IO, no Vue, no core/): the config window, the orchestrator
load path, and the store-migration framework all inject their own IO around these
functions, and every function here is unit-testable with plain objects. `sha256` is the
only async dependency (WebCrypto, available in both renderer and node/main).

## Calibration-data manager {#calibration-data}

Source: `app/lib/calibration-data.ts`

Calibration-data enumeration + friendly-naming for the config window's "Calibration data"
manager. Every persisted calibration document lives under one of three store directories:
`calibrate-intrinsic/<id>` (intrinsic record), `calibrate-extrinsic/<id>` (extrinsic
record), `triples/<hash>` (per-triple config doc: drift_l/drift_r, zoom_override,
baseline_mm, …).

Schema v2: both `calibrate-*` directories hold hash-keyed records. `.raw` analysis
artifacts may also sit there and are skipped. `<id>`/`<hash>` are 32-hex truncated
SHA-256; the triple hash is of the L/C/R camera keys (mirrors
`orchestrator/calibration.ts`'s `tripleConfigPath` — kept in lockstep here because that
module is Vue-free / core-importing and must not be pulled into the renderer).

The store is injected (`CalStore`) so this is unit-testable with an in-memory fake; the
config window passes the renderer `Store` client (`list`/`read`/`clear`). Reads use the
one-shot `Store.read` (no subscription) since this is a management view over many docs.

## Marker tracker {#marker-tracker}

Source: `app/orchestrator/marker-tracker.ts`

A camera's markers are found by a native `marker` node on its raw frames (`markerNodes`: foveas
at quarter scale, the wide camera at full). `MarkerTracker` reads that node for the solvers and
the overlay: it picks one marker, refines its corners and reports each detection through
`onDetection`. It moves no mirror. calibrate-extrinsic, calibrate-distortion and
calibrate-drift share it.

## Marker servo {#marker-servo}

Source: `core/include/MarkerServo.h`, `core/src/MarkerServo.cpp`, `app/orchestrator/marker-servo.ts`

**The way from a marker to a mirror is native**: `marker` → `marker-servo` → `mirror-out` →
motion stream, per eye. The session's `startMarkerServo` declares the nodes, sets their
parameters and links them to its lease; no detection passes through JavaScript.

Each detection moves the setpoint by `kp` times the marker's error.

| `space` | Setpoint | Error | `kp` | Marker gone |
|---|---|---|---|---|
| `volts` (calibrate-extrinsic) | volts | marker offset from the frame center, frame fraction | V per frame fraction | steps of at most `kp` V toward zero |
| `angles` (calibrate-drift) | own angles (rad) under the lease's eye models | the marker's angle off where the eye looks | fraction of the error removed per detection | `kp` of the remaining angle toward where the wide camera sees its marker |

- **A missed marker holds the eye; five misses in a row count as gone.**
- **The setpoint goes on from the last one the mirror took.** Volts stop at the lane's range; a
  refused setpoint is dropped. So nothing winds up.
- A new `run` starts from the pose the mirrors were last told: at the start, with the first command
  after a halt, and with a new controller. A halt ends the link, so the session asks for it (`restart`).
- `hold` pins the setpoint while the operator drags; the servo goes on from the pin.
- New gains, marker ids or a saved drift are parameters of the running servo.
- An eye at its range or refused counts as `atLimit`. Refusals go to `onRefusal`
  (calibrate-extrinsic's per-eye `refused` telemetry), else the first of a run is reported.
- The servo uses the detector's own corners. The tracker's refined corners, which the solvers
  use, differ by a fraction of a pixel.

`marker-aim` (calibrate-distortion) is the open-loop sibling: it points both eyes at the wide
marker's angle, and parks them at zero volts once the marker is gone.

## Marker-calibration primitives {#marker-calibration}

Source: `app/orchestrator/marker-calibration.ts`

Small, Vue-free primitives shared by the marker-calibration sessions (calibrate-extrinsic,
calibrate-drift, calibrate-distortion): the L/C/R `MarkerTracker` triple, the
`target ? { points } : null` detection overlay, per-tracker `onDetection` wiring, teardown,
retargeting, and one dictionary/`internal` constant set (drift drops subpixel
refinement). It is a toolkit, not a session framework: each session owns its
intrinsic/extrinsic data, motion mode, view taps and extra telemetry.

## Calibration visualizer {#calibration-visualizer}

Source: `app/lib/calibration-visualizer.ts`

Pure projection math for the extrinsic-calibration visualizer. For each recorded datapoint it
pairs the OBSERVED marker corners (as detected in the fovea image) with the PROJECTED corners
the calibration solve expects (the pinhole model's take on where those object-space corners
land). The gap is the reprojection residual the visualizer draws (observed dots vs projected
crosses + connecting error segments). Reuses the existing calibration math from
`findPinholeProjection` via the core-free `projection-geom` module (so it runs in a renderer
without native code); it does NOT re-derive camera math — it is the same construction stopped
one step earlier (observed vs the projected target, before the homography regression smooths
across poses).

## Live triple baseline {#triple-baseline}

Source: `app/lib/triple-baseline.ts`

RENDERER-ONLY composable: the LIVE per-triple stereo baseline (mm) for the calibrate-* marker
overlays. The session publishes the leased triple's config store path; this opens that same
`["triples", <hash>]` document reactively via `Store.open`, so a Settings-window edit to the
triple's `baseline_mm` reflects in the open calibration window's marker spacing live. The
resolution lives in the shared, Vue-free `resolveBaseline` (triple > 200) so renderers and orchestrator agree by
construction. Vue-importing → renderer-only; do NOT import from a session.ts.

## Drift calibration {#drift}

Sources: `app/lib/pointing-drift.ts`, `app/lib/drift-solve.ts`, `app/modules/calibrate-drift/`

A fovea's drift is what changed since its steering fit: a pointing offset of two mirror angles
(`x`, `y`) and one rigid turn of camera and mirror about the view axis (`roll`), all in rad
(`PointingDrift`). The app measures it in two ways: [markers](#drift-markers) give the pointing of
each eye, a [self-calibration](#self-calibration) gives pointing and roll of both eyes from any
still, textured scene.

### Equations {#drift-equations}

Directions are tangents in the wide camera's frame, x right, y down; `J(x, y) = (−y, x)`. An eye
whose fit says raw own angle `a` sees a fovea pixel at

`n = tan(a + d) + roll · J tan(a) + q + roll · J q`

where `d` is the pointing drift and `q` the pixel's offset from the frame center after the fit's
homography at `a`, over the wide focal length times the fovea magnification. The first `roll` term
turns the field the mirror sweeps, the second the image; a rigid turn makes them one number.
`withDrift` and `withoutDrift` are the pointing part and its inverse, `rollHomography` the image part.

The planner is given the pointing only. A saved roll is not flown: an angle target on a rolled eye
is off by about `roll` × angle.

::: details Flying the roll
Not built: it waits for a drift calibration that saves a roll.

- Aiming needs the host only, in `eyeModelOf`. To first order the roll is a small linear mix of x and
  y, under which a cubic stays a cubic. With 10 mrad of roll the rest is calculated at 3 µrad at
  0.1 rad and 27 µrad at 0.2 rad.
- The native homography lacks the roll too. Its image part would need that quadratic fitted again.
- The controller record must never hold the folded cubics, or the host would apply the roll twice. To
  store a roll it needs a new Steering schema, and so new firmware. Until then the roll is in the
  local config only.
:::

A feature the wide camera sees at `w`, at depth `Z`, is seen by the left eye at `w.x + B/2Z` and by
the right at `w.x − B/2Z`, with `B` the baseline. Depth drops out of three combinations:

- `nR.y − nL.y = 0`
- `(nL.y + nR.y) / 2 − w.y = 0`
- `(nL.x + nR.x) / 2 − w.x = 0`

| Parameter | Is | Observable without depth |
| --- | --- | --- |
| `gaze` | mean of both `d.x` | yes |
| `tiltL`, `tiltR` | `d.y` | yes |
| `rollL`, `rollR` | `roll` | yes, from directions spread over the field |
| `vergence` | `dL.x − dR.x` | no |

`nL.x − nR.x = B/Z` is the only place the depth appears, so a vergence offset looks exactly like
every point being nearer or farther. It takes a point of known range to tell them apart; a far
scene only bounds it. An app's auto vergence cannot reveal it either: it closes the same loop.

### Solver {#drift-solver}

`solveDrift` is a robust weighted least squares over the six parameters and one error of the assumed
magnification per eye: the extrinsic record's magnification comes from [marker sizes](#magnification)
and is 1 to 2 % above that of a scene; unsolved it would reject right matches at the frame's edge.
Each pose carries its own unknown pointing error (`noise.pose`, 0.3 mrad per axis), so many features
at one pose never count as many poses. That is the steering fit's error, which differs from pose to
pose; the mirrors themselves return to a pose within 0.01 mrad (one sigma, `scripts/drift-rig.py`).
Weights start from an L1 fit, anneal to a redescending loss and end as a hard gate at
four sigma. `scripts/drift-selfcal.py` is the numpy reference; `golden FILE` writes the vectors the
tests hold the port to (values within 1e-10 rad).
`kernel DIR ...` runs the app's matcher, sample builder and solver (`scripts/drift-kernel.mjs`) on
recorded three-camera captures and prints them beside the numpy ones.

**Sigma.** A parameter's sigma is the larger of its noise sigma and its spread across subsets of the data.

- The noise sigma comes from the covariance, widened where the poses' own errors scatter more than
  `noise.pose` lets them (by the root of their square sum over its expected value, never below 1).
- The spread is the jackknife over poses. For a roll it is at least half the difference between the
  turn of the field the mirror sweeps and the turn of the images: a rigid turn makes them equal.

| Verdict | When | More poses help |
| --- | --- | --- |
| `pinned` | sigma at most 0.2 mrad, roll 1 mrad | |
| `weak` | the noise sigma alone is above that | yes |
| `inconsistent` | the noise would pin it, but the subsets disagree by more than that | no: a fit or a match is wrong |

An error of the steering fit that varies smoothly over the field is no noise, and its mean over the
poses is drift by definition. With 0.4 mrad of it the true roll lies within two sigma in 19 of 20
simulated runs, the field's mean tilt only in 7 to 9 of 10: a run at other poses may differ by more
than its sigma says.

**Apply.** Apply writes only parameters that are pinned; weak and inconsistent parameters keep their
saved values. `applies` lists them. A roll that was never saved stays absent, and an eye nothing is
written to keeps its record as it is.

- `driftFault` names why nothing of an estimate may be applied, first match first:
  - `drift_unobservable`: its `requirement` is `poses` (fewer than 6), `features` (fewer than 20),
    `coverage` (the outline of an eye's poses encloses less than a quarter of the grid; poses on one
    line enclose nothing) or `parameters` (none is pinned).
  - `matches_disagree`: fewer than half of the features agree with one drift.
  - `drift_jump`: a pinned parameter would change by more than 10 mrad (roll 20 mrad).

### Pointing-error map {#pointing-error-map}

Source: `app/lib/pointing-error-map.ts`

Each pose keeps an error of its own once the drift is out. It repeats from run to run, so it belongs to
the steering fit. `pointingErrorMap` fits it per eye with a quadratic in both mirror angles (six
coefficients per axis, pulled weakly to 0) and publishes it as `errorMap`. It is shown, never applied or stored.

- `measured` is the rms of the errors at the poses, `rms` and `peak` those of the fitted field there.
- `left` is what the field leaves at the poses it was fitted to; `heldOut` what it leaves at each pose
  when fitted to the others. Only a `heldOut` well below `measured` says that a correction would help.
- `x`, `y`: the field on 7 × 7 points over ± `field`, rad, x right, y down, row by row from the top
  left; null outside the outline of the poses. Pan errors are the mean of both eyes, the only part
  that can be seen, and both eyes carry it.

### Self-calibration {#self-calibration}

Sources: `self-calibrate.ts` (sequence), `self-calibrate-plan.ts` (geometry), `tile-matcher.ts`
(nodes), [tile-match kernel](../orchestration/vision.md#tile-match)

`selfCalibrate` visits a grid of directions row by row, 5 × 5 over ±0.13 × ±0.11 rad unless told
otherwise, shrunk about the axis until both eyes reach every corner within 98 % of their voltage
range. The lease is the marker flow's, without drift; the marker servo stops for the run and
starts again after it. At each direction:

1. Both eyes aim at one point on that wide ray, at the depth of the last pose (infinity at first).
   Where converging would take an eye past its range, the point moves in toward the axis.
2. Both modelled mirrors must stay within 0.1 mrad of the target for 120 ms.
3. The whole fovea frame is found in the wide view, from infinity to 1 m along the ray and
   ±15 mrad across. A score below 0.5, or a second place within 0.05, is `no_match`.
4. The parallax gives the depth. If an eye looks more than 4 mrad beside the ray, both aim again.
5. Five frames are matched tile by tile. A tile counts at its median if most frames have it, and
   the pose if all three cameras share at least three tiles; otherwise it is `few_features`.
6. The drift is solved again from all poses so far, and published.

Two frames are skipped before each match: they may have been exposed before the mirrors came to
rest. From the ninth pose on the matcher takes out of each fovea the light that stayed the same
at every pose (`still`): a bright lamp in the room reaches the sensor past the mirror and lies over the
image wherever the eye looks. Poses lost to `no_match` or `few_features` get a second look at the end.

A pose that fails is skipped with its fault on the map. A switched-off output (`halted`), a
lost controller or Stop end the run; what was measured stays. Nothing is written until `applyDrift`.

A `knownRange` (metres, 1 to 1000) is the distance of a target at the center of the wide view. Eight
more looks around it follow the grid, 8 × 6 mrad apart, and features within 5 mrad of the axis
carry that range, each with 10 mm of relief. The error of the measured range itself, 10 mm or
0.2 %, whichever is larger, is one error for all of them (`rangeSigma`) and adds `B · σZ / Z²` to
the sigma of `vergence`: 0.5 mrad at 2 m, 0.13 mrad at 4 m. The offset is pinned from about 3.5 m on.

Telemetry says how much of the scene was usable: `visited` poses, `found` per eye (the eye alone was
placed in the wide view), `poses` that count, and `coverage` per eye. `matchMs` is each match worker's
kernel time per answered frame (count, mean, max over the run), from its
[own meter](../orchestration/metering.md).

The session composes undistorted wide → slice → scale and raw fovea → scale into one tile-match
worker per eye, for the time of the run, and reads one batched answer per frame.

The connector lists `follow` and `selfCalibrate` (both move the mirrors), `stopSequence` and `getDrift`.
A caller gives `selfCalibrate` a longer `doneMs` than the default minute.
`applyDrift` is not listed: it writes the configuration every app steers with, so the operator presses
Apply. It moves nothing: the open lease steers without drift.

### Magnification {#magnification}

The stored fovea-to-wide magnification multiplies the wide scale to that of a fovea image **after** its
homography. An extrinsic fit takes it as the mean over the poses of `sqrt(fovea area / wide area)` of the
same marker. The homographies are scaled to the same mean, so the mean, not the value on the axis,
belongs to the warped image. The wide view shows a black marker about one pixel too small on each
axis, which makes the ratio 2 % too large for a 55 px marker.

The self-calibration measures it from scene matches instead. Apply hands it to the controller's
Steering record where its [sigma](#drift-solver) is at most 0.2 % and it differs from the assumed one by at most 5 %;
otherwise the stored one stays. Later saves of the session carry it on. It is not kept in the triple
config: without a valid controller record the extrinsic fit's value is used, and a new extrinsic
calibration replaces it. A `zoom_override` still comes first.

### Self-calibration strip {#self-calibration-strip}

Sources: `SelfCalibrateStrip.vue`, `ResidualArrows.vue`, `self-calibrate-view.ts`

- The map is the extrinsic sequence's: pending, current, sampled and skipped poses.
- One bar per parameter spans the largest change that may be saved. A dashed tick is the saved
  value, a solid one the estimate, the band one sigma. Check = pinned, amber warning = inconsistent,
  ring = weak and left as saved, red = changes by more than may be saved.
  No parameter shows a check while the matches disagree.
- Below them, each eye's magnification: stored → measured, on a bar of ±5 %. Check = Apply stores it,
  ring = weak, amber warning = differs by more than 5 %.
- Measure is the primary button until there is something to apply, then Apply; the marker saves never are.
  They are disabled while the mirrors are halted or waiting: the drift is read from where the mirrors hold the markers.
- Apply writes nothing the strip does not show. It stores the parameters `applies` lists and the
  magnifications that apply; every other value is struck through, and the tooltip of Apply names them.
- Residuals lie over the wide view from each match, before the solve (gray) and after it (in the
  eye's color), all drawn at the scale of the bar in the corner; rings are rejected matches. At most
  400 are drawn.
- The group stands under a line with the glyph of its way, as the marker group above it does; the status is in its title row.
- The status says in words how many poses were skipped or why it ended; the code is in its tooltip.
- Apply works only for a finished estimate without a fault.

`node scripts/preview-self-calibration.mjs` (from `app/`) writes a page with every state.

### Online drift {#online-drift}

Source: `app/orchestrator/drift-online.ts`. No app feeds it yet.

`createOnlineDrift({ baselineMm, noise, inForce }).offer(samples)` takes the matches of one settled
pose and answers `hold`, with the fault if there is one, or `apply` with both eyes' new drift.

- Poses less than 4 mrad apart in both eyes are one pose; the later batch replaces the earlier.
  The last 64 poses count.
- One apply may change a parameter by at most 2 mrad (roll 4 mrad), else `drift_jump`. The faults
  are otherwise the solver's.
- A change counts once it exceeds three sigma and the sigma that pins the parameter.

How an app would feed it:

- **Disparity Scope** has the wide strip and both needles already. It adds one tile-match worker per
  eye on them and asks for a batch when both modelled mirrors have rested for 120 ms.
- It steers with a drift in force: the sample's `angle` is the raw one,
  `withoutDrift(modelled, pointing in force)`, and `offset` comes from the homography without roll.
- On `apply` the app hands the kernel a calibration with the new pointing and keeps the drift for the
  session. Writing the triple config stays an operator's act.
- A moving target breaks the equations only if the three exposures differ in time; batches taken
  while a target moves are not offered.

### Markers {#drift-markers}

Source: `session.ts`

Pointing drift is the angle the eye actually looks at minus the raw angle. The drift being measured
must not steer its own measurement. The session's lease therefore carries the triple's motion
calibration with every drift zeroed (`rawSteering`, ID suffix `/raw-steering`; `useMotionLease` with
`adjust`), so every angle on that lease is a raw own angle and the kernel alone converts it to volts.
The [marker servo](#marker-servo) runs in own angles and starts (or goes on from the live pose) each
time that calibration reaches a bound controller.

- Servo error: the [fovea pixel angle](#fovea-angle) of the marker center at the current setpoint
  minus the setpoint, computed in the node.
- Servo origin without a target: the raw angle that sees the center marker (`withoutDrift`).
  Without a wide intrinsic there is neither: the servo only takes pins.
- Derived drift: `driftBetween(r, a)`, where `r` is the wide-camera angle of the center marker and
  `a` the modelled raw own angle of the mirror now (`poseAt(now).mirror.angles`). Gated on each
  eye's tracker lock. One marker says nothing about the roll, so the saved one is kept.
- `telemetry.mirror` is that raw own angle per eye, `telemetry.field` half the wide camera's
  angular field (the largest own angle of its frame corners), the pads' extent.
- Pad drags pin the servo output in own angles; the renderer shows degrees.
- `telemetry.motion_status` reads `halted` while the mirror output is off, then `waiting` until
  `follow` or another command, in Drift and in Distortion ([shared rule](../orchestration/controller.md#motion-session)); both fovea views show it.

Update measures at the press, from where the mirrors hold the markers. While the mirror output is off the Save
buttons are therefore disabled and say so (`updateBlock`), by the signal that puts **halted** on the pads; Apply of a self-calibration writes what was already
measured and stays.

With the mirrors on the markers, Update re-derives the stored drift. An eye that was not measured keeps its saved
one; with none measured nothing is stored, and the refusal (`no_marker`) and the Save buttons' `title` name the
cameras without a marker.

### Storage and who applies the roll {#drift-storage}

The triple config holds `drift_l` and `drift_r`: `{ x, y, roll? }`, an absent `roll` being 0. Update,
Clear and Apply write only those keys (a key-level store-hub `update`) and hand both eyes'
Steering (the triple's fits and magnification, the new pointing; ID = each camera's latest extrinsic
record) to `saveToController`. A refused controller write is a warning; the triple config stands.

The controller record and the motion kernel know `x` and `y` only. `loadConversions` takes the
pointing from the controller record and adds the local `roll` while both name the same pointing.

- **With roll:** `useCoordinateConversions` (angle ⇄ volts, angle → homography) and everything built
  on it in the app.
- **Without it:** targets the kernel converts itself, its reported angles, the native homography
  undistort and scan lines. A target off the axis is missed by up to `roll · tan(a)`, 1.3 mrad for a
  roll of 10 mrad at 0.13 rad; warped frames and scan lines stay turned by `roll`. On another host the
  roll is missing until measured there.

## Fovea pixel angle {#fovea-angle}

Source: `app/lib/fovea-angle.ts`

The wide-frame angle a fovea pixel looks at with the eye held at own angle `from`: the pixel
and the fovea frame center go through the fovea-to-wide homography at `from`; their difference,
divided by the wide focal length times the fovea↔wide zoom, is added to `tan(from)` per axis.
calibrate-drift's servo error uses it; calibrate-dynamics' LED alignment applies the same math.

## Calibration target on TeleCanvas {#target-display}

Sources: `app/lib/target-pattern.ts` (geometry), `app/lib/target-display.ts` (for one viewer, and the rules),
`app/electron/telecanvas-display.ts` (commands)

The [calibration target](../../proposals/unified-calibration.md) is an SVG in millimetres, shown on the
primary viewer of the [TeleCanvas peer](../orchestration/orchestrator-runtime.md#telecanvas-peer). Main offers
it as provider `target` while that peer is connected:

| Command | Does |
| --- | --- |
| `target.show { distanceMm?, revision?, level? }` | Draws the target and completes with `ShownTarget`; without a revision, the next of 0-15 |
| `target.describe` | `{ target, fault }`: what is shown, and why a capture of it would be void |
| `target.clear` | Gives the display back to the app's canvas |

The target holds the display until it is cleared, a `show` fails, the peer leaves or another app window opens.

- **Pixels.** Dot pitch, dot diameter and marker modules are whole device pixels of the viewer, and every edge lies between two pixels.
- **Panel.** Pixel alignment is claimed only of a full-screen page whose device pixels are the panel's own resolution as the operator set it; the browser cannot see a system that rescales the page, so use a display mode that draws the panel's own pixels.
- **Scale.** A calibrated viewer gives the pitch (`scale: "display"`, its method recorded); otherwise the pattern is sized for a 27 inch panel and the rig's baseline gives the lengths (`scale: "baseline"`), and nobody is asked for a distance.
- **Synchronisation.** A capture uses frames taken after `show` is done plus the panel delay, and is void if the display's revision changed or its page was covered before it finished.
- **Revision.** The corner markers carry the target's revision, and a wide frame that shows another one, or no corner marker, is rejected.

A capture calls `target.describe` after its last frame; between two captures the later look covers both. A fault found at any time stays until the next `target.show`. A display without [`watch`](../orchestration/orchestrator-runtime.md#telecanvas-peer) is only looked at when asked, so there a cover that comes and goes between two looks is missed.

The panel delay, `PANEL_DELAY_MS`, is 100 ms: assumed, not measured. The [calibration run](./calibrate-rig.md)
captures the target.

| Warning | The target is usable, but |
| --- | --- |
| `uncalibrated` | Its lengths come from the baseline |
| `not_fullscreen` | The page is a window, so its pixels cannot be compared with the panel's |
| `panel_unset` | Nobody has set the panel's own resolution |
| `display_scaled` | The page's pixels are not the panel's: the browser or the system resamples it |

| Fault | Meaning |
| --- | --- |
| `target_changed` | Something else was drawn, or the page left, hid, resized or was recalibrated |
| `display_covered` | The page drew its own controls over the target |
| `wrong_revision`, `no_corner_marker` | The wide frame shows another target, or does not tell which |
| `panel_small`, `pixels_coarse` | The target does not fit, or its dots are under 6 px; nothing is drawn |
| `no_viewer`, `not_presented` | No page is open, or none confirmed the drawing |

A browser draws marker modules exactly; the edge of a dot is antialiased by its own rule, the only part that
differs from the computed raster. `scripts/target-detect.py screen` measures the effect on screenshots of
headless Chrome, 8 frames per case, in camera pixels:

| Page | Camera | Distance | Raster rms | Browser rms |
| --- | --- | --- | --- | --- |
| 3840 × 2160, ratio 1 | wide | 1.5 m | 0.0086 | 0.0086 |
| | wide | 3 m | 0.0120 | 0.0123 |
| | fovea | 1.5 m | 0.0063 | 0.0063 |
| | fovea | 3 m | 0.0056 | 0.0067 |
| 5120 × 2880, ratio 2 | wide | 1.5 m | 0.0089 | 0.0089 |
| | wide | 3 m | 0.0085 | 0.0085 |
| | fovea | 1.5 m | 0.0058 | 0.0065 |
| | fovea | 3 m | 0.0058 | 0.0058 |

`node scripts/target-pattern.mjs viewer DIR 3840x2160 1` writes the pages to photograph and their layouts.

## Marker-projection geometry {#projection-geom}

Source: `app/lib/projection-geom.ts`

Pure marker-projection geometry, extracted from `@lib/marker` so it can be shared by CORE-FREE
contexts (the renderer's calibration visualizer) as well as the core-importing `marker.ts`
(which re-exports these). Everything here is plain arithmetic over `Point2d`/`Point3d`
(type-only imports, erased at build → no `core/` at runtime): the single source of truth for
the pinhole marker model — obj-space corners, bilinear corner interpolation, relative→absolute
placement, and `transformPoints`, which gives the calibration solve's projected corners.
Do NOT duplicate these — import from here.

`transformPoints(points, toward, distance)` is a marker that faces the camera from the direction
`toward` (angles of `x/z` and `y/z`, x right, y down). It turns by the yaw about its own vertical,
then by the pitch about the camera's horizontal: a board standing in the room, seen from a rig that
tilts on a panning base. At a direction (x, y) the image is `1/cos² x` wide and `1/cos x` tall for
y = 0, the reverse for x = 0; in a corner the horizontal sides stay level and the vertical ones lean
by `tan x · sin y · cos y`. A rig that pans on a tilting base leans the horizontal sides instead and
needs the turns in the other order.

## Coordinate conversions {#coordinate-conversions}

Source: `app/lib/coordinate-conversions.ts`

Coordinate conversions for a calibrated fovea triple — angle ⇄ voltage (per fovea,
drift-corrected), angle ⇄ wide pixel (intrinsic undistort), and angle → homography. Pure math
over the loaded calibration objects, shared by the renderer and the orchestrator control
loops. Inputs are described structurally (`ConversionInputs`) so both the renderer's
`CalibratedTriple` and the orchestrator's loaded triple satisfy it — neither side is coupled
to the other's loader types.

## Calibration overlay toggle {#calibration-overlay}

Source: `app/lib/calibration-overlay.ts`

Live cross-window state for the extrinsic-calibration overlay toggle. Rides a single store
doc (`["ui", "cal-overlay"]`) — MAIN is the config authority, so a toggle in the Settings
window is visible LIVE in a running calibrate-extrinsic view (or any StreamView for the
target camera) with no bespoke IPC. The overlay renderer is the SAME component as the
standalone visualizer; this doc only says WHICH record to draw and for WHICH camera.
