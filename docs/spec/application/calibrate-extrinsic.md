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

- **CAL** (capture): `startServo` on the lease — tracker-driven visual servo following
  volts, with manual override via drag. A fresh servo's per-eye override slots start
  released, mirrored into contract state so a stale engaged echo can't survive a step
  round-trip.
- **FIN** (review/regression-fit): the lease halts (static review). `finalize` fits both
  eyes' regressions (`fitExtrinsicRegression` over `createDataSet`).
- **PRV** (interactive test): each `setPreviewTarget` is one follow of the drag-computed
  `previewVolt` — testing the just-fitted regressions. `setStep("PRV")` is gated on both
  regressions being fitted.

`telemetry.mirror` is the modelled mirror pose (`poseAt(now)`), published every 100 ms
when it changed.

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
each predicted volt back through V2A → angle → pixel for the wide-view overlay.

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
