# Calibrate-extrinsic — developer behavior spec

Developer-facing behavior spec for the `calibrate-extrinsic` app: a 3-step wizard that
builds the per-fovea extrinsic dataset `loadExtrinsic`/`leaseCalibratedTriple` consume.
Code carries tight one-line pointers here.

## Wizard state machine {#wizard}

The session holds one motion lease on both mirrors from activation to idle, in raw volts
(`identityCalibration`: identity eye models on the nominal mirror, re-applied when another
controller becomes active) — the steering fit does not exist yet. Three steps,
`state.step` switching the motion mode (`enterStep`, called at activation and on every
`step` change — `s.setState` does NOT fire `watch` for server-initiated changes, so command
handlers that change `step` also call it directly):

- **CAL** (capture): the [marker servo](./calibration.md#marker-servo) in volts on the lease,
  with manual override via drag. A fresh servo's per-eye override slots start
  released, mirrored into contract state so a stale engaged echo can't survive a step
  round-trip.
- **FIN** (review/regression-fit): the lease halts (static review). `finalize` fits both
  eyes' regressions (`fitExtrinsicRegression` over `createDataSet`).
- **PRV** (interactive test): each `setPreviewTarget` is one follow of the drag-computed
  `previewVolt` — testing the just-fitted regressions. An eye taken past its range stands at its edge: the pads and
  the overlay show it there, and the pad how far short that is (`short`). `setStep("PRV")` is gated on both
  regressions being fitted.

`telemetry.mirror` is the modelled mirror pose (`poseAt(now)`), published every 100 ms
when it changed. `telemetry.motion_status` reads `halted` while the mirror output is off, then `waiting` in CAL until
[a command](../orchestration/controller.md#motion-session): `follow`, a pad drag, a sequence or `setStep`.

This tool deliberately does NOT use `leaseCalibratedTriple()` — that requires EXISTING
extrinsic data, which is exactly what this tool produces. It uses role-matched cameras
(`matchTriple`) + the center camera's intrinsic calibration only (`loadIntrinsic`).

## Capture measurements {#capture-measurements}

Each CAL capture records, per record: the L/R foveae's marker img/obj points + mirror
voltage (the modelled mirror pose at the middle of that eye's frame exposure,
`poseAt(frame.exposureMidpoint)`, see [exposure midpoint](../orchestration/pipes.md#exposure-midpoint);
the pose now when the frame has none or the motion thread has no pose for it), and the center camera's marker + observed wide angle. Plus the measured-
magnification inputs off the center record:

- **`side_pts`** (preferred): the WIDE camera's raw view of the SIDE markers
  (the SAME physical markers the L/R foveae track) — matched from `C.otherTargets` by the
  per-eye target id, recording its outer 4-corner quad. Absent when the wide camera didn't
  see that side marker → that eye's record falls back to the center marker.
- **Center-marker quad** (fallback): the wide camera's own center-marker quad.
- The independently-adjustable marker sizes (`side_mm`, `center_mm = side_mm × ratio`)
  read from the app config at capture.

`dataset.ts` reshapes records into the per-fovea `ExtrinsicDataset` — all
measured-magnification fields are optional so a record captured before they existed (or
where the wide camera couldn't see the side marker) degrades to "no measured
magnification" for that record.

The PRV preview maps angle → volt via `A2V.predict` (NOT the reverse), then round-trips
each volt flown back through V2A → angle → pixel for the wide-view overlay.

A sample is recorded only when all three cameras see their marker and both eyes hold it
centred (within 1 % of the image). `capture` otherwise fails and records nothing:

| Fault | Meaning |
| --- | --- |
| `no_marker` | a camera sees no marker, or none seen recently enough |
| `servo_at_limit` | the marker is off centre and the mirror cannot turn further |
| `not_settled` | the marker is off centre |
| `not_ready` | the app is not in the CAL step |
| `no_pose` | the mirrors report no pose |

## Platform sequences {#platform-sequences}

Source: `app/modules/calibrate-extrinsic/platform-sequence.ts`

A pan-tilt accessory that carries the rig can collect the samples. The markers stay
still. The operator turns the platform until the markers are centred with the mirrors at
rest, zeroes it there, and that is centre.

The platform is the one connected accessory that offers `moveTo`:

| Platform command | Meaning |
| --- | --- |
| `moveTo { pan, tilt }` | go to these angles, resolve at standstill, stop when cancelled; fail with the code `limit` for an angle past the platform's own limit |
| `limits` (optional) | `{ pan: [min, max], tilt: [min, max] }` |
| `stop` (optional) | stop now |
| `describe` (optional) | what it says of itself; `pan` and `tilt` in degrees from the same zero are used by the [calibration run](./calibrate-rig.md) |

Angles are degrees of the platform from its zero. Positive pan turns the rig to its own
right, positive tilt turns it up. The app only hands angles back to the platform, so a
platform with other signs works but its box reads mirrored.

- **After each move** the app waits until the markers, seen in frames exposed after the
  platform stopped, are centred for 150 ms. After 5 s the move fails with the capture
  fault that holds then.
- **`findLimits { step? }`** steps out from centre along +pan, -pan, +tilt and -tilt
  (1 degree per step by default, at least 0.1). An arm ends where the eyes do not settle, where `moveTo` fails with `limit`, or at the
  platform's limit (45 degrees when it names none). The box is the last good angle of each arm.
- **`runZigzag { cols, rows, step? }`** captures a grid over that box, rows alternating in
  direction, in moves of at most `step` per axis so the eyes never lose the markers. A
  point whose settle or capture fails is skipped with its fault. The next one starts from centre, where the
  eyes find the markers again. It answers `{ captured, skipped: [{ index, pan, tilt, fault }] }`.
- **`stopSequence`** ends the running sequence and stops the platform.

A sequence ends with `stopped`, `cancelled` when its caller leaves, `halted` when the mirror output
goes off, or `peer_gone` when the platform disconnects. **Any fault of a platform move ends the sequence with that fault's
code; only a point's own settle or capture fault skips the point.** That covers `cancelled`
when the operator stops the move in the Connector window, `no_ack` after 1 s, `timeout` 60 s
later and the platform's own codes. The one exception is `limit` while `findLimits` steps
out: it ends the arm. Samples taken so far stay, and a platform that
offers `stop` is asked to stop. It does not start with `invalid_args`,
`no_platform`, `ambiguous_platform`, `unavailable` with the platform's own reason, `busy`, `not_ready`, `halted`, or `no_box` for a grid before
`findLimits`; `sequenceBlocks` in `sequence-plan.ts` is the one place that says when each
command can run. Leaving CAL ends it. The fit stays with the operator.

Progress goes to the caller as `{ phase, index, total, lastFault, box }`. `telemetry.sequence`
has `grid: { cols, rows, points }` in place of `total`: each point is
`{ pan, tilt, state: "pending" | "sampled" | "skipped", fault? }` in the order walked, at most
400, published when a point is done. A sequence takes minutes: call it with a
`doneMs` that covers it (0 = no limit), since a call that times out ends the sequence.

### Sequence strip {#sequence-strip}

Source: `PlatformStrip.vue`, `SequenceMap.vue` and `sequence-view.ts` in the module.

The strip under the capture buttons runs both sequences. Its size and the place of every
control are the same in all states.

- **Platform**: the name of the one accessory that offers `moveTo` beside a blue target; dim
  with a dash when none does, a warning when several do. It comes from the connector state of the bridge.
- **Buttons**: the one that started the running sequence becomes Stop, also when an
  accessory started it. A sequence ended that way raises no error. A disabled button names the reason in its tooltip.
- **Status**: running, limits found or grid done, done with skipped points (amber), ended
  early (red, with the reason; the code is in its tooltip), stopped (grey). The faults that end an arm of `findLimits` are its normal
  result and are not shown.
- **Capture** is disabled while the mirror output is off: a sample is the voltage at which the mirrors hold the
  markers. The line under it says so, and why the last capture was refused. Finalize and Confirm use samples already taken and stay.
- **Finalize** is the highlighted button once no point of the grid is left; Capture before.
- **Map**: the box and the grid as seen from the rig: hollow = to do, ring with a dot = in
  work, filled = sampled, cross = skipped. Before a run it previews the columns and rows
  entered. It is drawn from `telemetry.sequence` alone, so a reloaded window shows the whole run.

## Fit review {#fit-review}

Source: `FitReview.vue` and `fit-review.ts`. One row per pose, the worst eye's residual first: a bar and the
volts per eye, both eyes on one scale. A residual beyond 2 × the eye's RMS (the tick on the bar) has a warning mark. The outlines
of the three cameras are those of the row under the pointer or the keyboard focus, the worst pose before that. With too few
poses there is no fit, and the rows stand in the order of capture without numbers.

## Persistence {#persistence}

CAL records live in a scratch doc (`tmp/calibrate-extrinsic`) during the wizard. `confirm`
persists each eye's finalized dataset as a calibration-records-v2 RECORD (content-hash id
over the solve payload) bound to this camera + triple; an identical dataset (same id)
already on disk just gains the association (idempotent). `loadExtrinsic` resolves the
latest record bound to the camera. `confirm` then hands both eyes' Steering (fits, the triple's
current drift, measured magnification; ID = the eye's extrinsic record) and the triple's
Rig values to `saveToController`; a refused controller write (output enabled, no
controller) is a warning — the local records stand.

## Capture & recording {#capture}

capture-recorder-everywhere. Recording records the raw L/C/R sensor streams (advert-
verbatim). Capture is DEGRADED: this tool holds no undistort (it PRODUCES the extrinsic
data), so the L/R foveae stack raw WITHOUT the fovea homography wrap (stated in
`capture_meta`). EXCLUSIVITY: a recording is refused while a capture shot holds
the shared raw pipes; `busy()` refuses a mid-recording/mid-capture drain.

## Teardown {#teardown}

Resource-scoped (FIFO/LIFO defers). Two-stage acquire (`matchTriple` then center-intrinsic
load) releases IMMEDIATELY on either failure — the lease only becomes scope-owned once both
succeed. A match failure freezes the progress monitor at "Leasing cameras", a missing center
intrinsic at "Loading center intrinsics". The servo stops before the
trackers, the pose ticker stops before the motion lease releases; an in-flight recording
finalizes before the camera leases release (LIFO); the camera lease releases LAST.
