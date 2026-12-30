# MirrorLink — developer behavior spec

Developer-facing behavior spec for the `mirror-link` app: a calibrated L/C/R triple
whose two fovea mirrors trace a fast periodic SCAN PATTERN — Ring, Snake, or Sawtooth around a
hand-aimed center. The host streams each eye's scan to the controller as a kernel
program, and repeating exposure requests trigger both fovea exposures at exact phases,
the trigger pulse being the exposure window. A free-running blinking source (known blink frequency) then renders as a dashed
stroke along the exposed stretch of the path in every fovea frame — the on/off pattern
along it IS the decoded signal. Manual-control's steering bench minus set-points, raster
capture, split fovea, and the center-tile views. Distinct from the user manual. Code
carries tight one-line pointers to these anchors.

## Parts {#parts}

`session.ts` runs one visit of the app: it makes the parts, opens, orders and publishes. It holds the one queue (`queueScanOp`) that scan,
gain, rectification and vergence share. What it uses, in `app/modules/mirror-link/`:

- **`scan-checks.ts`**: A scan starts only with every part it needs, and on cameras that can take it.
- **`pose.ts`**: Both eyes aim from one target, what the eyes share, and each eye's trim; idle mirrors follow it.
- **`scan-settings.ts`**: Both eyes' settings are linked, limited, given defaults and saved in one place. It
  outlives a visit, as the checker sets do: which amplitudes were set by hand is still known after a failed opening.
- **`drawing.ts`**: The views draw the scan asked for, and what flies where that differs, at most 30 times a second.
- **`record-context.ts`**: A capture or a frozen frame states the scan, pose and cameras it was taken with.
- **`idle-record.ts`**: Where an idle eye is aimed, and how far short of it it stands, for recordings.
- **`files.ts`**: Captures, recordings and frozen decoder frames; closing waits for the capture under way, then the recording.
- **`frozen-frame.ts`**: A frozen frame is saved as its picture, then what it says of the scan; both are written in full before either appears.
- **`scan-run.ts`**: A scan starts, changes and ends as one ordered list of lease and camera calls. The hold on
  the cameras comes before the first is armed, and goes after they are restored.
- **`exposure-watch.ts`**: A run's exposures are counted, and an eye that confirms none is warned of once.
- **`scan-readouts.ts`**: What an eye flies becomes what the views, captures and accessories read.
- **`eye-lane.ts`**: One eye's program and its exposures hang on the same phase anchor, which the optical lock shifts.
- **`scan-lock.ts`**: The optical lock moves only a Snake's phase anchor, never while an edit waits for its settle.
- **`gain-run.ts`**: Each eye has the gain of what it is told it flies, and gets its own back at the end.
- **`fovea-optics.ts`**: What each fovea sees at neutral aim, from its own lens calibration or the wide camera's.
- **`wiring.ts`**: Views and readers hang on the pipe that exists; consumers leave before it does.
  On a pattern change only the eye's decoder leaves first: the old pipe goes before the optical lock and
  the views move, which is harmless, since the graph keeps a node that is still held.
- **`vergence-run.ts`**: One owner, by hand or automatic, runs the loop until it stops or its deadline passes.
- **`drag-release.ts`**: The end of a target drag engages the loop, unless something else was asked for before its turn.
- **`vergence-deadline.ts`**: A new target gets a fresh budget; the same target again keeps its deadline.

Still to do:

- `record-context.ts` takes the scan run and the wiring instead of single getters, and
  `checkerCollectionSource` moves beside `checker-collections.ts`.
- The choice of pipe and the register of readers (`openReader`, `decoderSource`) go below the decoders,
  and the order of a swap above both.

`scan-run.ts` still reaches into the session, and stays so:

- The lock asks it what flies, `editing` and `settledNs`.
- `triple()`, `motion()`, `streamFaults()` and `focalPx` are read through functions: the parts exist before the
  cameras, so that an edit made while the app opens reaches them.
- `queue`, `pose.tracked` (written) and `s.stateRevision` are shared.

## Targeting {#targeting}

A completed center target drag calls `finishSteer`, which engages vergence only while idle.
The queued session guard checks lease identity, activation, pending scan starts and a
targeting generation; a newer steer, explicit vergence stop, scan start or teardown cancels
stale releases. Axis drags do not engage it. Explicit vergence controls remain available.

**Automatic engagement timeout.** `auto_vergence_timeout_s` defaults to 2 seconds and
persists in `["mirror-link"]`; finite values clamp to 0.1–30 seconds, invalid values to 2.
The drawer edits the next automatic target-release run's duration. Its deadline starts
only after engagement succeeds, and is fixed for that run. A new target release resets an
automatically owned run's budget; duplicate release for the same target does not extend it.
Expiry immediately stops control updates, then uses the normal FIFO stop to flush the held
pose and dispose the match workers, PID and pipes. It is normal completion (`off`), not an
error. The loop has no separate convergence-complete heuristic; it may be stopped earlier
through the existing Stop Vergence control.

Manual Start Vergence takes continuous ownership and cancels the automatic deadline,
including a timeout stop already queued. A target release does not impose a deadline on an
already manual loop. Scan start ends only automatic ownership; manually engaged vergence
keeps its scan-pause behavior. Explicit stop and teardown cancel timers; queued expiry work
checks run identity again so it cannot stop a later engagement. Changing other tuning or
gain controls does not reset or shorten the automatic budget.

The scan CENTER is always whatever `steer` last set: a wide-view drag pixel, converted
server-side via `undistort.angular` (= `conv.P2A.C(px, false)`) into the wide angular
frame (`A0`, radians). Uncalibrated → `A0 = {0,0}` and origin volts. There is no tracker
and no programmatic angle mode.

**One pose chain.** `anglesAt(offset)` solves the per-eye angles from the ONE center:

    ray   = A0 + pan + offset
    angles = inverseTriangulate(ray, baseline, vergeToDistance(verge, baseline), v_shift)

`A2V` per eye turns them into volts. At `offset = 0` this is the vergence law's forward map
(`@lib/vergence`) — the auto-vergence loop's output and the scan ride the SAME chain, which
is why each scan program center is the exact commanded pose, never a linearization
(§actuation). `scan_path` is the path asked for through the same chain; a scan flown
smaller (`reach` below 1) commands `scan_flown` instead. `mirror-link-vergence.test.ts` pins both facts. The pattern's
center ray is `A0 + pan` — the same point the overlay geometry is
projected from (§scan-patterns).

**Where the DOF live.** `{pan, verge, v_shift}` come from the loop's integrators while
auto vergence is ENGAGED and from the drawer sliders while it is off (`pan` is 0 there).
Verge Distance sets the depth both eyes converge on (∞ at `verge = 0`); Vertical Shift is
the toe that raises L and lowers R. Both slider ranges ARE the corresponding controller's
saturation limits (`VERGE_MIN_DISTANCE_MM`, `VSHIFT_LIMIT_DEG` from `@lib/vergence/tuning`)
so the two authorities can never disagree. They move the pattern's centre, never its
shape, scanning or not.

### Auto vergence {#auto-vergence}

Disparity Scope's own nodes and law, over the same tuning: read
[match join](./disparity-scope.md#match-join), [control law](./disparity-scope.md#control-law),
[capture-epoch target](./disparity-scope.md#capture-epoch-target) and
[operator writes](./disparity-scope.md#seed-space) there. Only the differences are here.

**Nodes** (all under `win/mirror-link`, built on ENGAGE and disposed on disengage — the
ring-reader's on-demand shape, not disparity-scope's always-on one):

| node | what |
| --- | --- |
| `camera/<C>/undistort/slice/vergence-strip` | target-centred match strip off the C undistort, re-steered on every `steer` |
| `…/slice/vergence-strip/scale/match` | the strip at the match scale `s` |
| `camera/<L\|R>/convert/scale/vergence-needle` | each RAW fovea at `foveaTileSize` |
| `win/mirror-link/match/L`, `…/R` | the two `template-match` nodes |
| `win/mirror-link/vergence` | the join and the law, with each eye's manual trim as `turn` |
| `win/mirror-link/mirror/L`, `…/R` | the `mirror-out` nodes that feed the eyes' planner tracks |

**Who moves the mirrors.** Engaged and idle, each lane follows its track, and no JavaScript runs
between a fovea frame and the mirror it moves. The session gives the lanes to the tracks on engaging, after
a scan, after a halt ends and on a new controller, and takes them back with a plain follow
before it disengages. A scan plays its own program around the pose the loop holds.

The needle source is the RAW convert pipe, never a homography-undistorted one
([§needle-geometry](./disparity-scope.md#needle-geometry)) — the §views rectify pipes
exist for the operator's views and the ring reader, not for the match.

**Magnification.** No zoom knob here, so the resolution order starts one tier down: the
triple's stored `zoom_override`, then the calibration-measured fovea↔wide ratio, then 1
([§magnification](./disparity-scope.md#magnification)).

**Holds.** `hold: match low score`, `hold: match stale` and `hold: match ambiguous` are the shared ones.
`paused: scanning`: during a scan each fovea frame is a RING, not the dot the needle was cut
from, so the node holds, and goes on when the scan stops. Engagement is allowed at any
time, scanning or not. `hold: mirrors not following`: the loop steps only while the mirrors
follow ([§control-law](./disparity-scope.md#control-law)). A scan started by hand holds the
loop from the start's first search on, so the scan is centred on the pose the loop had then.

**Seams with the sliders.** On ENGAGE the node is written with `seedVergence` from
the current commanded ANGLES (never a volts round-trip —
[§seed-space](./disparity-scope.md#seed-space)); with `pan = 0` and the sliders as the only
authority, that reconstruction reproduces the held pose exactly. While engaged the
node's `verge`/`v_shift` are published as `telemetry.vergence_dof` at ~10 Hz, which the sliders
show; `state.verge`/`state.shift` keep what was last set, and a scan start writes what the loop reached and shows it at once, so that both are one number. A slider write moves the loop in
that one quantity; a `steer` re-references the loop by resetting `pan` to 0 (the new ray
is the new intent) and re-steering the strip. On DISENGAGE the session writes both to the state once, `vergence_dof` is null, and `pan`
— which has no slider — folds into `target`/`target_angle`, so the disengaged chain
reproduces the engaged pose bit-for-bit and the mirrors hold.

**Telemetry.** `vergence_status` (`off` / `hunting` / `tracking`, once [settled](./disparity-scope.md#lock) / `paused: scanning` / `hold: …` /
`no calibration`), `vergence_blocked` (the refusal reason, the `scan_blocked` shape — the
status reads `off — <status text>`, e.g. `off — no cameras`, with its title in the hover, not only a tray toast), and
`vergence_places`, for each eye the place it goes by in the newest pair and its score, in ABSOLUTE wide px,
which the wide view draws as hollow per-eye markers while engaged. An eye without a place that
counts has no marker and no score. The per-side correlation HEATMAPS are not emitted —
this app has no debugger window, so computing them would be wasted work — and no frame size
is published: the wide pipe payload already carries it.

## Ring views {#ring-views}

`decoder_eyes.{L,R}.view` (`off` | `polar` | `binary` | `segments`, default `off`)
selects a per-eye histogram of the reader's own intermediates, drawn in the CENTER column
of the main view, directly under the scan row — the column is shorter than L/R by their
pads, and the rings belong under the wide tile they were measured from. The strips
take the tile's own width (4:1, so 7.5vw each at a 30vw tile), and the stage selector sits
on its own layout-stable row above them, named by its visible label (`aria-label="Ring
View"`). The ring worker builds a DEBUG STRIP only while
it is not `off` (pushed with `enabled` via `sendParams`), so the views cost nothing when
closed.

The strip is ONE mono8 session frame per eye (`ring-L`, `ring-R`), width = the ANGULAR
sample count `n` — the arc-domain rows are mapped back through the same arc→angle table the
overlay uses, so every row lines up column-for-column. Rows, top to bottom: the polar image
(`polarRows`, normalized to its own p1/p99), the envelope-normalized profile, the binary
ring, and a segmentation row (0 none · 64 byte edge · 128 field edge · 192 leader span ·
255 data start). `telemetry.ring.<eye>.strip` carries `{ polarRows, width, rows }` — the
renderer needs no other agreement. Each strip is a FRESH buffer (the worker transfers
emitted frames). Frames flow only while the ring node exists AND the scan runs; otherwise
the canvas is empty and the caption says why (`idle` / `reading…`, §views).

## Scan patterns {#scan-patterns}

Sources: `scan.ts` (profiles, windows, ranges) and `scan-program.ts` (profile →
kernel program, exposure windows, drawn path). Both are pure and unit-tested
(`mirror-link-scan.test.ts`, `mirror-link-scan-program.test.ts`).

**Per-eye profiles.** `scan_profiles.L` and `.R` are the canonical `ScanProfile`
values: mode, frequency, phase, axis, amplitude, Ring ratio,
Snake geometry, Alternating and exposure windows. Each eye always runs its own scan.
`scan_synced` only links edits. Splitting clones the shared settings, and relinking
copies the last edited eye's profile to both. While linked, a write of `scan_profiles`
that changes one eye reaches both; one that changes both takes the left's.

Frequency defaults to **50.00 Hz** per eye, with a 1 Hz minimum. The maximum follows
the pattern's timing range and, once a scan has armed the cameras, each fovea camera's
armed frame-rate limit (`scan_max_hz`). Linked controls use the slower camera. With no
usable limit, the maximum falls back to 100 Hz.
Right-click restores the default or the maximum, whichever is lower. Profiles persist
in `["mirror-link"]`, but scan engagement is never restored from disk.

Every offset is in radians in the WIDE angular frame, around the center ray `A0 + pan`
(§targeting). Here `θ = scan_axis_deg`, `a = radians(scan_amp)` and `T = 1/scan_hz`.

**Pattern → kernel shape** (`eyeScanPlan`, `scanProgram`):

| Pattern | Kernel shape | Frame period | Exposure window | Valid fraction |
| --- | --- | --- | --- | --- |
| Ring (`ellipse`) | `ring {periodUs: T, ampRad: a, ratio, axisRad: θ}` | 2T (two orbits) | the first orbit | 0.5 |
| Sawtooth (`sawtooth`) | `raster {rows: 1, ampXRad: a, ampYRad: 0, axisRad: θ}`, `fastest: {periodUs: T}` | T | `saw_window` fractions of the planner's sweep | planner |
| Snake (`zigzag`) | `snake {rows, rowUs, blankUs, flybackUs, ampXRad, ampYRad}`, `fastest: {periodUs: N × (D + B) + F, keepPitch: true}` | N × (D + B) + F | first to last sweep of each batch | planner |

Sawtooth and Snake ask for the kernel's minimum-time turns at a fixed period: the planner
lengthens the sawtooth's row to fill it, so the valid window is as large as the mirror
allows. A snake's rows stay D + B apart: a row is as long as its turn leaves, longer or
shorter than D (5120 µs rows fly as 2303 µs on the rig at 0.55°, their sweeps 3.2 ms): the
emitter plays them at that pitch, and a row drawn off it shears the picture.
The sawtooth's row is sent with a placeholder flyback (`SAW_FLYBACK_US`, at most half
the period) that the minimum-time return replaces. The planner keeps the period exactly:
a code read along the sweep holds still only at the emitter's period. Together a scan's
repeated turns may leave no more ringing than half a
fovea pixel (`Tolerance::scan_d`, 3 d), below the mirror's jitter at rest, at every
resonance its record allows; each sweep is exposed where the mirror is within that of its
line. Where the turns do not fit the period, the planner
flies the closest path the mirror's limits allow in it: turns that ring more, then a
smaller amplitude about the same center. Neither is refused; both are reported.
Finding the path may take seconds past the caps, so `prepareScan` finds both eyes' on
worker threads before Start or an edit calls `scan()`; a Stop meanwhile ends the wait.
`scan_preparing` is true once such a search has lasted 150 ms. An edit made during a
start's search is planned as soon as the scan runs.
`scan_settling` is true from the first edit of a running scan until no settle (its own turns
and windows, 300 ms after the last edit) is pending and each eye whose exposure requests were
replaced has fired one of the new ones; the replaced ones may still fire until then.
Settling ends with a new exposure, a refusal, or the scan stopping. After a refusal that
came once the exposures were replaced, the new exposure is the first of the restored scan.
`scan()` returns each eye's `ScanTiming` (`sweeps`, `validFraction`, `fastest`, `reach`,
`residualRad`), published as `scan_eyes[eye].residual`
(§views).
A sweep is where the mirror holds its row's line: it may end inside the row or run past
either end, so the exposed span is not `2 × amplitude` in general. Past the caps the
sweep is the quietest that holds half its row, so the windows may cover as little as half
of the size asked: `residual.span` is that part (a ring's, of its orbit). The scope and overlay
draw that line across `rowUs`.
`appliedScan` takes the frame period, the sweeps, the exposure windows and the valid
fraction from it; nothing is derived from the authored blanks.

- **Ring.** Ratio 1 is a circle, and ratio 0 is a sinusoidal line along the axis.
  The camera runs at `1e6 / 2T` frames per second.
- **Sawtooth.** One forward sweep per period along the axis (`0°` sweeps toward +x,
  as the Ring's major axis), then the planner's minimum-time return.
- **Snake** (`zigzag`). Alternating horizontal rows run from top to bottom around
  the aimed center. `zigzag_amp_x` and `zigzag_amp_y` are half-spans in degrees,
  initially 40 % of the intrinsic angular fields. For N = `zigzag_rows`,
  D = `zigzag_row_duration_us`, B = `zigzag_row_blank_us` and
  F = `zigzag_flyback_blank_us` (the emitter's timing), the frame period is
  N × (D + B) + F; the mirror's rows and turns inside it are the planner's. Defaults are N = 8,
  D = 14,000 µs, B = 2,000 µs and F = 32,000 µs. The phase is
  `(zigzag_row_phase + zigzag_phase / 2π) × (D + B)`. Profiles allow 1–256 rows and
  periods up to 2 s. Legacy `zigzag_blank_us`/`zigzag_period_us` preferences
  migrate to F and to a stride split ⅞ row and ⅛ blank.

**Phase.** `scan_phase` (rad, `[0, 2π)`) offsets the eye's phase anchor, so the
path and its exposures move together (§actuation).

**Invert brightness** (`display_profiles.{L,R}.output_invert`) swaps black and white in the displayed L/R
raster only. It does not change geometry, camera pixels, capture data, decoding or
overlays.

**Amplitude default and range.** Each fovea's vertical FoV comes from its standalone
intrinsic record, or else from the wide intrinsic and that eye's calibrated
magnification. `fullSweepDeg = floor(0.9 × min(L.fov.y, R.fov.y) × 180/π)` and
`scan_amp = fullSweepDeg / 2`. `scan_amp_max` is at least
`ceil(2 × max(L.fov.y, R.fov.y) × 180/π)`, with a 2° floor. Without optical data, the
default is 0.5° and the range is 2°. `scan_amp_manual` keeps automatic defaults apart
from manual edits. Right-click restores `scan_amp_default`.

**Drawn geometry.** `planPath` samples each eye's program offsets (48 points). They
are projected through the exact pose chain into `scan_path` (volts per eye, for display
only) and, through `A2P.C` of the center ray, into `scan_path_px`. While the running scan
flies smaller than asked, or keeps its path after a refused edit, `scan_flown` and
`scan_flown_px` (the left eye's) carry the flown path beside the asked one; otherwise they
are null. `planWindowPaths`
gives the exposed stretch of each window (`scan_window_px`). `scan_center_px` is
`A2P.C(A0 + pan)`. `scan_path_closed` is true for a nondegenerate Ring. Geometry is
republished when aiming, vergence, profiles, windows or activation change, and never
per tick.

**Sanitizing.** Both profiles are normalized at a write and written back:
`scan_amp` to [0, 180] (its slider ends at `scan_amp_max`), `scan_ratio` to [0, 1], the axis to (−180, 180],
`scan_phase` into `[0, 2π)` and every window through
`clampWindow` (`0 ≤ w0 < w1 ≤ 1`, `w1 − w0 ≥ 0.005`). A mode outside
`ellipse | zigzag | sawtooth` leaves the one before.
**Named limit: a scripted scan amplitude past the lens range is refused by the planner (`Range`), not cut.**

## Scan lifecycle {#lifecycle}

Start requires a calibrated, leased camera triple, a bound controller and the
session's motion lease (§actuation). A refused Start touches no camera.

**A running scan keeps its eyes' cameras acquiring, viewed or not.** A camera that nobody
reads stops and answers no trigger, so a reloaded or closed window would leave exposures
missing. The session holds both foveas' pictures at no rate from before the first camera
is armed until the cameras are restored; frames nobody wants are not converted.

Start snapshots and arms each camera (§exposure-windows). It then sets
`referenceNs = hostNow + 30 ms` and issues each eye's `lease.scan(eye, program,
{phaseAnchorNs})` and that eye's repeating exposures. Both eyes share the reference,
so linked identical profiles start aligned.

A parameter change is another `scan` call for the changed eye, throttled to one per
33 ms. A session finishes the change in hand, then takes the
newest. The scan never stops for an edit, and the other eye is untouched.

A new rate goes on from the phase the scan is at: the call names the old and the new
period (`carryPhase`), the motion stream finds the anchor in the scan's own time
([Anchors](../orchestration/motion-stream.md#anchors)) and answers it, and the windows
and the other eye take that one.

An edit that leaves the exposure windows the same, each within one controller tick
(50 µs), keeps the eye's exposure requests, camera arming, scan pipe, decoder and
optical lock. Only an edit that moves a window reissues that eye's requests, and only a
`Timed` camera is armed again, for a new pulse.

A centre, amplitude or axis edit keeps the period, the phase and the exposure windows
while it goes on: the mirror blends from one path to the next as both run on, and flies
the turns last found (`keepTurns`). 300 ms after its last change the scan takes its own
turns and windows, once.

A new period carries on from the phase the mirror is at, so the eye's reference moves. An
eye whose new period is the other eye's takes that eye's reference instead, so linked
eyes stay aligned. Each edit is answered progressively:

- The drawn geometry is published at most 30 times a second, the newest always last.
- A gain edit takes the newest gain when its camera write comes up.
- Preferences are written once, 300 ms after the last edit.
- A value is sent back to its writer only when it is not the one written.

### Refusals {#refusals}

Only a path leaving the mirror's range (Range) or a malformed shape (Shape) is refused; a
scan faster than the mirror can follow flies with a residual (§scan-patterns). A lane
without a mirror record can also refuse with Slew, where it never catches up with the
shape. A refusal
from rest (Start) throws with the fault code and latches `scan_blocked` with the eye and
fault. A refusal while running leaves the running scan untouched: a shape refused at once is
never sent, and a transition the planner refuses later (`onFault`, kind `plan`, `detail` the
fault) only takes the session's exposures and scan pipes back to the accepted scan. The
refused edit is not sent again until it changes, except that one refused on kept turns
gets its own turns when it settles. Both
publish `scan_refused[eye] = {fault, keys}`, where `keys` are the shape keys edited since the
accepted program, else the amplitude keys for Range and every shape key for Shape. The next
accepted program clears it, as does setting the controls back to the running one.

Stop cancels the exposures, returns the eyes to `follow`, and restores the cameras.
Failures in one eye never skip cleanup of the other eye or the camera restore. Losing
the lease or the controller, switching the mirror output off or a halted stream
(`endsPrograms`) stops the run, and `scan_blocked` latches kind `stopped`, or `halted`
while the output is off; Start is then refused, and runs once the output is back.
`scan_eyes.L/R` publishes each running eye's applied timing. All running readouts
clear on Stop.

## Exposure windows {#exposure-windows}

Sources: `scan-program.ts` (windows), `app/lib/camera-timing.ts` (camera timing,
unit-tested with a fake camera in `mirror-link-exposure.test.ts`) and
`holdTriggeredCameras` in `app/orchestrator/camera-settings.ts`.

**Windows** sit inside the planner's sweeps. Ring exposes the first orbit of its 2T
frame. Sawtooth exposes `saw_window` fractions of its sweep; a window that
would run into the next one's readout ends that much earlier. Snake exposes rows in groups
of `zigzag_batch_rows` (zero: all rows), each from its first row's sweep start to its last
row's sweep end; what the first and last rows hold into the flyback is left out. A window opens at least the camera's readout
(`readoutSpacingUs`, sent to the stream with `lease.setReadout`) after the one before it
closes, the stream's own overlap rule. Snake batches closer than that alternate frames:
odd batches expose in the next period, the frame period doubles, and a window that would
still run into the next one's readout ends that much earlier. Windows are listed in opening
order, the even batches before the odd, and `batches` names the batch each exposes. Each
window is one repeating exposure request:
`{cameras: [eye], pulseUs, atNs: next slot of anchor + offset, everyUs: period,
throughTransfers: true, slot: window index, program}`, where `program` is new for every
set of requests. The exposures start once the eye is on its path. They then keep firing
through every edit, and new requests take over from the ones they replace: a frame taken
while the mirror crosses to a new path is kept, and its record's `residualRad` says how
far off that path it was.

**Raster stack.** Snake with batches (or with ambient removal) binds a native
`raster-stack` pipe per eye. It joins the latest exposure of each batch into one
preview frame. The session links the eye's fired exposures into the brick
(`lease.linkExposures(eye, pipeId)`, unlinked before the brick retires), so each frame's
batch is `batches` at its exposure's `slot` and a new `program` (an optical-lock move)
continues the stack instead of restarting it. Unlinked, the brick falls back to timestamp
cadence.
The Alternating pipe is linked the same way and pairs frames on their exposures'
planned opens. Above eight batches the preview keeps the strongest
horizontal band of each frame. For unequal batches, ambient is estimated from the
second-lowest of four startup samples. `zigzag_ambient` (default true) subtracts a
morphological background (one exposure) or the exposure-scaled per-pixel minimum (2–8
exposures). Neighboring batches combine their background-subtracted signals, and the
residual attenuation across each join is gain-corrected from 40-pixel crossing groups;
above eight batches, only where neighbors are exposed in turn. This affects only the
preview, and recorded data is never cropped.

Sawtooth with **Alternating** binds a native `alternating` pipe per eye with
`periodNs` equal to the scan period.

**Camera timing.** Cameras take the window as `ExposureMode = TriggerWidth`, so the
trigger pulse is the exposure. Start holds both foveas with `holdTriggeredCameras`
(shared with Multi Tracking and Mirror Dynamics). For each fovea, on the lease's safe path:

1. The hold reads frame-rate enable and rate, auto exposure, exposure, gain, trigger
   source, pixel format and the `ExposureMode` / `TriggerActivation` / `TriggerOverlap`
   nodes, refusing a camera whose trigger is already on.
2. `armTrigger(lease)` sets Line3 as the trigger and Line2 as the
   ExposureActive strobe (`LineInverter = true`); a refused LineInverter fails the start.
3. `applyTriggeredTiming` turns auto exposure and the frame-rate limit off, then sets
   `TriggerWidth` with `LevelHigh`. If the model refuses, it falls back to Timed with
   `RisingEdge` and `exposure` set to the first window's pulse. With neither mode, Start
   is refused. `TriggerOverlap = ReadOut` is set where the node exists.

Exposure mode is per eye. A Timed camera does not force its partner into Timed. Each
camera's limits are read after arming: `frame_rate_range.max`, held to the read-back rate
of a TriggerWidth camera (`triggeredLimits`). The same limits give the readout the windows
are spaced by, the stream's `setReadout`, and the check. `exposureFeasibility`
(`app/lib/camera-timing.ts`) then judges the applied windows against the armed camera: a
Timed exposure that misses a window (`exposure`), a trigger rate above the maximum
(`camera rate`), and a close-to-open gap under the readout (`readout`, the motion
stream's own `minCloseToOpenUs` rule). A camera rate reason refuses every scan, any reason refuses a Snake,
and an exposure reason refuses a Ring; the rest run with `mismatch_reason` set. Stop restores the held settings before clearing triggers and reads
them back; what did not land is reported. The override never changes camera
configuration documents.

## Gain override {#gain}

Sources: `gain-run.ts` (what each eye's gain is, and when it is written) and `gain.ts` (pure over a
`Camera`-shaped seam), unit-tested with a fake.

Each eye's gains are in `display_profiles.{L,R}`: `preview_gain` while idle/targeting, `scan_gains`
per pattern. `display_synced` links the eyes: a write that changes one eye reaches both, one that changes
both takes the left's. Each
running eye applies its own active pattern's entry before its scan starts. Different
patterns can therefore use different gains. An edit to one eye reconfigures only that
camera. Every stop,
abort or failed start restores preview gain. Editing an inactive profile never changes the
camera currently in use.

At activation each eye's gain/auto mode is snapshotted. Missing profiles seed from the live
L camera; the shared range is the
intersection of both cameras' ranges. Applied values clamp to that range and update their
profile. Writes use `lease.reconfigure` on the timing FIFO, force `gain_auto` Off, and never
write per-camera configuration documents. Teardown ignores late profile writes and restores
the pre-session gain and auto mode after exposure timing.

**Preferences.** `["mirror-link"]` holds a fixed set of keys (`orchestrator/persist-keys.ts`):
`scan_synced`, `scan_profiles`, `scan_amp_manual`, `zigzag_amp_manual`, `display_synced`,
`display_profiles`, `auto_vergence_timeout_s`, `checker_capture` and `linear_algorithms`. The
process reads them when it starts and at each opening, each through its normalizer, and a field edited meanwhile keeps the edit.
A field set back to its start value before the first read takes the saved one;
every change saves its keys whole. Top-level copies of profile fields in older documents are
ignored.

## Ring reader {#reader}

Pixels measures the optical signal independently for each eye. A raw buffer
with no framing, pilots or known bits is a supported input. Camera calibration,
the physical scan path, optical blur and visible transitions can inform the fit.
The default result is the full observed grid with geometry, whiteness estimates
and a validity mask. A constant signal can hide both the clock and the extent
of the buffer. Report ambiguous or unresolved measurements in that case.

Code geometry and semantics belong in optional plugins. These include finder
patterns, fixed dimensions, orientation, framing, pilot positions and packet
lengths. A plugin can publish its own interpretation after measurement. It must
leave the raw grid unchanged even if it recognizes the payload or fails.

For Ring scans, **Ring View → Segments** opts that eye into the MirrorLink
packet plugin. It receives a copy of the normalized arc profile after grid
measurement. Off, Polar and Binary skip packet processing. Changing this
selection clears stale packet results. `RingReadout.ok` describes packet
success alone. Use `grid.status` and cell validity for optical evidence.

Each enabled eye owns a separate worker and a single input role (`L` or
`R`) on the same fovea pipe its operator view reads:
the Alternating stream when enabled, then the rectified or converted camera pipe,
`meterName`/node ids `win/mirror-link/chip-decoder/L` and
`win/mirror-link/chip-decoder/R` (graph kind `chip-decoder`). Each row has only its
own role's input, result rate, latest-frame skips and worker utilization.

The reader is an OPTIONAL NODE, DEFAULT OFF. Canonical per-eye settings are
`state.decoder_eyes = {L:{enabled:false,view:"off"},R:{enabled:false,view:"off"}}`.
Each eye's node exists only while its decoder is enabled; disabling one eye
terminates only that worker and disconnects only that input. Each role receives its own applied profile, mode, debug setting and
profile revision, derived from its scan lane and `telemetry.scan_eyes`.

`buildRingNode()` reconciles the per-eye workers and graph rows. Each decoder
connects one selected view pipe. Pixels runs two stages per eye. A read-only
ingress worker copies published SHM sequences in order and reduces the active
image to the exact maximum of its color channels, ignoring alpha. It passes
each monochrome raster to the decoder as a transferable lease. The decoder
fits and measures one raster at a time and can have two results awaiting host
ACK. Ingress continues during a cold fit or delayed ACK until the finite raster
pool fills. The pool holds up to 28 rasters within a 48 MiB grayscale budget
per eye, plus a reusable input buffer sized to the source pipe. A sequence that
has already been recycled from SHM counts as an overwrite. A processed frame
with insufficient optical evidence returns an unresolved result.

An already enabled decoder starts at the newest available input when it opens
a pipe. Later enable or profile changes fence at the head of the input pipe
and clear queued work for the prior generation. The host rejects results and debug frames with obsolete
revisions or modes. Rebinding an eye invalidates only its generation. A scan-pipe
change rebinds only the affected eye. A global rectification swap
drains both consumers before retiring their sources. Per-eye disposal releases
the workers, row, pipe connection and readout. Checker retains its per-eye
latest-frame pump and single result credit.

Pixels transfers a full linear grid when the reader fits a layout and sends
fresh measurements against that layout during reuse. The orchestrator keeps
complete readouts for exact API snapshots and captures. For renderer delivery,
each subscriber has an independent one-message credit and a merged pending
eye patch. The sender chooses a full or measurement-only update when it posts
the patch, using the layouts already sent to that subscriber. A new subscriber
or a cache-mismatch ACK receives a full current snapshot. Slow renderer
subscribers can coalesce display updates while the decoder continues processing
published frames.

### What limits a scan {#scan-limit}

The planner keeps the rate and the size asked for: turns that need longer first shorten
the sweeps, then settle less and ring more, and only then shrink the scan. `limited_by`
(`scan_eyes`, per eye) names the mirror limit behind it, `acceleration`, `slew` or
`voltage`: the one whose cap the command's peaks use most of (`ScanTiming.limitUse`), while
the sweeps fill less than half the period, ring past 3 d, or fall short of the size.
Otherwise it is null, and always for a mirror without a record. The `title` of Valid and of
the status adds it with the path error (`residual.errorRad`, in mrad); the profiler's lane
table has it as `limit`.

### Checker delivery {#checker-delivery}

Decoding never runs on a window's main thread, and a window receives at most one
decode result per display frame. Each eye's worker decodes the newest frame when it
is free; the frames that passed meanwhile are its `superseded` drops in the profiler.
`checker` is a credited stream: a window acknowledges a result once it has displayed
a frame with it, and the session holds only the newest of each eye until then, so
switching the decoder off clears the overlay on the next frame. The cells cross
threads as one array (`lib/checker-transport.ts`), taken apart only for hover and
inspection, and are drawn as one path.

### Frozen decoder inspectors {#checker-inspection}

The per-eye Checker worker detects a spot lattice on the fovea pipe during
applied Sawtooth scans. The checker overlay and the Pixels grid
show the latest decoder geometry.

Click a cell in the camera view or the Pixels matrix to open that eye's
inspector with the cell selected. Click elsewhere in the camera frame to
leave the selection empty. Cmd-click opens both inspectors, taking both
snapshots in the same renderer turn. Clicking again in MirrorLink refreshes
the same inspector. Clicking a cell inside an inspector selects it on the
already frozen frame.

The Pixels inspector shows the frozen confidence matrix. Hover and selection
highlight the corresponding matrix cell and footprint in the image. Checker
uses the same PSF panel in its live decoder and frozen inspector. It shares a
0%–100% full-scale intensity key between the X and Y centerlines. The tile and
profiles use one sample per camera pixel. The widest centered footprint sets
the same square extent for every cell and the mean in a frame. See the
[PSF geometry and sampling contract](./chart-design.md#mirrorlink-psf).

The live Checker drawer requests a PSF only while a detected cell is hovered.
The observer copies an eligible decoder frame after it has room for the next
measurement. Results from an earlier hover are discarded. The frozen
inspector computes and caches the mean and centerline ranges for its snapshot.

MirrorLink copies the pixels from the completed canvas paint and records
that paint's source metadata. The decoder readout travels with its own frame
sequence because decoder and preview updates arrive independently. Each eye
holds one frozen snapshot. Its passive window can retrieve it while
MirrorLink remains open, including after a scan stops.

The matched-height camera and decoder panels appear above the eye’s read-only
scan scope. The scope uses the frozen scan record (`FrozenDecoderScan`:
profile, scope in degrees, exposure, kernel program and provenance applied at
freeze), so it shows the angular offset path and exposure windows of the
confirmed scan. Native inspectors
open at a width sized to their contents and the display work area. Resizing
the width scales both panels together and updates the minimum height from the
instrument row. Vertical resizing preserves panel size. Scrolling reveals the
scan scope in a shortened window. The window's size limits fit the work area.

The title-bar Save frame button and Cmd/Ctrl-S write the frozen PNG and its
companion JSON. The JSON carries the frame and decoder provenance, decoder
geometry and measurements, current cell selection, MirrorLink settings, and
the frozen `scan` record. Preview inversion is recorded as a display setting
alongside the original raster values. Checker saves a 16-bit PNG. Its
`source_bit_depth` and `sample_scale` fields identify the original pixel codes
and their mapping to the PNG. The frozen display is RGBA8, so the PNG stores
each code multiplied by 257. Decoder geometry and PSF measurements retain
their original units. Pixels inspector saves use 8-bit PNG.

### Decoder replay measurements

`app/scripts/benchmark-pixel-decoder.mjs --workers` replays two SHM inputs at
60 Hz per eye. With `--with-renderer`, the test also runs session telemetry,
Agent observation and copy-based renderer delivery into a sink that reconstructs
the grid. The benchmark records camera-format load, decoder and renderer counts,
warm-up and per-range skips, layout recovery, and SHM read and ACK latencies.
Renderer painting is outside this measured path.

On macOS ARM64 with an Apple M1 Max, three independent Node trials and one
Electron 41.2.0 trial used 690 × 1824 RGBA input with 256 traces and ran
45 warm-up frames, 360 steady frames and three 90-frame layout transitions
per eye. The host loop paused for 35–45 ms nine times per trial, including
once during each layout transition. Every frame was decoded and delivered to the host.
The largest fitted-grid recovery time was 384 ms and the host returned to
within two publication periods in 664 ms. The raster pool peaked at 25 of 28
leases. The replay also verified an eight-frame loss of optical contrast,
changing linear payloads, and annular reads with Ring View on and off. The
validated cadence and scene changes define the test envelope. The producer can
still recycle SHM during a sufficiently long pause.

The earlier archived Checker replay at 60 Hz with a selected cell delivered
1,196 of 1,200 left frames and 1,195 of 1,200 right frames. Its host p95 was
8.56 / 8.55 ms and its maximum was 60.33 / 55.19 ms.

For Sawtooth images, native raster evidence and ridge sampling
feed polynomial ridge fits and a
continuous transverse phase regression align optical transitions before pooling
the shared clock. The same phase adjusts sampling boundaries and neighboring
cell corners, so scan shear is represented by the lattice geometry. There is no
fixed LED count or payload size. Bright samples are selected evenly across the
whole raster within the existing 262144-point budget; dense strokes do not abort
the fit or truncate evidence to a camera prefix.

On a raised ambient pedestal, a near-vertical array with visible illuminated
margins can use the sweep model in `app/lib/chip-grid-sweep.ts`. Transverse
correlation and band phase estimate carrier spacing and bow. Pooled rising
and falling edges establish an interior clock. Tracking proceeds outwards
using recent gaps, allowing two missing transitions before ending the fit.
In the MirrorLink control drawer, each eye's **Pixels → Signal** setting
selects **Adaptive** (default) or **Original** for linear scans. The choices
persist independently of decoder enablement. A change invalidates that eye's
cached geometry and pending results. Ring and Checker decoding are unchanged.

Adaptive samples seven transverse positions over the middle half of each
cell. It blends ridge-to-valley contrast with the mean of the inner five
samples after subtracting a valid-only 7×7 background. In regions with
mostly high or mostly low ridge measurements, it shifts weight toward ridge
contrast to preserve broad solid areas. Weak carriers borrow pooled contrast
levels. No pilot, payload template or QR registration is used.

The adaptive path caches the lattice and sampling bounds. It stores the
piecewise linear ridge at half-band knots (`sampling.sweepStep`) and clips
polygons only for possible edge cells. Changes in local transverse contrast
trigger reacquisition. If distortion narrows the apparent aperture at a
matching pitch, the reader can retry the previous aperture while fitting
phase and clock afresh. A matching carrier with no recoverable clock on
reacquisition returns unresolved. Confidence always comes from the current
frame. Original keeps the earlier ridge sampling, adjacent valley subtraction
and per-carrier normalization. Sparse, dense and compact models remain
available for other geometries.

The live kernel and ordered replay use one `createLinearGridReader(algorithm)`
per independent stream and slot. An isolated image can use
`readLinearGrid(image, algorithm)`. Omit the argument for `"adaptive"` or
pass `"original"` for the fallback.
Both enter the same optical detector. BTM replay writes the full camera
matrix before optional QR scoring. Registration, cropping and comparison
with a reference are evaluation steps. A score measured on registered QR
crops cannot establish performance on arbitrary buffers.

Run `node app/scripts/benchmark-pixel-decoder.mjs --workers --with-renderer --stereo-gray=/path/to/pairs.gray --steady-frames=1800`
from the workspace root to replay interleaved left/right 1440×1080 unsigned
8-bit frames at 60 Hz per eye. Add `--original` for the control. Compare
steady skips, unresolved results, delivery rate and publication-to-host
latency separately. The renderer endpoint measures transport with a simulated
consumer and excludes UI painting.

The lattice extends through the full camera view. Its `camera-intersections`
bounding matrix retains intersecting cells, including partial diagonal edge
regions. `ChipGridRow.visibleFractions[i]` records clipped/unclipped inferred
cell area. Confidence is valid only when this fraction is strictly greater than
0.5 and actual profile samples support the cell. `valid[i] === false` means
unknown; it never means measured black. Partial unknown cells retain geometry
for overlays and hover. Missing samples are excluded from amplitude fitting.
 Aligned linear `rows` are canonical
camera-coordinate output: rows increase downward and columns rightward in the
sampled preview pipe, respecting its existing flips/rectification. Vertical
traces are transposed once before publishing. `geometry.matrixOrientation` is
`camera` and `geometry.transposed` records the mapping; source `axis` and
`boundaries` retain their original trace basis. `traceRows` preserves the fitted
optical rows, paths, pitches and masks. Transposed canonical rows use
`sourceColumn` to identify their original longitudinal cell and `path` for camera
cell centers. UI, SVG and JSON use the same canonical `rows`; annular ring grids
keep their angular representation. `latticeRow` and geometry
boundaries retain lattice position. Ring grids describe visible annular cells/arcs. Their radial sampling and
arc interpolation carry observed masks, renormalizing interpolation when only
one endpoint is measured. Locally inferred clocks extend to the intersecting
end tiles; they do not bridge missing arcs or assert packet closure. Ring tiles
use the same area-majority and observed-support rule, while complete packet
validation retains its full-support requirement. Geometry wraps spatially at
the ring seam independently of whether its clock can be closed. Insufficient shared-clock evidence returns an unresolved, empty linear grid
still tagged `matrixOrientation: camera`, with an explicit waiting reason.
Trace-local independent phases are never substituted for the camera matrix and
old geometry is not held as a fresh result. No geometry is invented from an
all-dark frame. A shared inferred clock does
not resolve hidden subdivisions of repeated symbols.

`DecoderView` draws each readout synchronously without an additional timer and
hatches excluded cells. Displayed-frame capture snapshots deep-copy current
readouts alongside the copied preview pixels before any await. A generic held
capture-artifact entry carries fixed `left.decoder.svg/json` and
`right.decoder.svg/json` filenames for enabled eyes with grids. Both preview
save and private immediate save use this seam; other modules supply no decoder
artifacts. Artifact names are flat, bounded and validated before replacing held
resources; private immediate save does not replace a pending preview.

The standalone SVG uses equal-size cells and an excluded-cell legend. JSON
schema `foveacam.decoder.v1` carries `matrix` (full-precision confidence or
`null` for excluded cells), `validity`, full `readout` geometry/alignment/row
arrays, `decoderFrame` and `previewFrame`. Decoder provenance includes role,
sequence, device timestamp, dimensions, applied mode/profile and revision.
`seqExact` and `deviceTimestampExact` preserve native integer clocks as decimal
strings; bigint preview metadata also uses decimal strings, and typed metadata
arrays retain a type label and values. Decoder/preview provenance explicitly
identifies a result older than the camera preview. Confidence represents raw
light whiteness, not a payload bit or calibrated correctness probability.

Gated on the scan too: `enabled` is pushed via `sendParams` on every scan start/stop (and
at node creation), and a disabled kernel does NO pixel work — an un-scanned frame holds no
pattern.

`telemetry.ring = { L, R }` carries the per-eye `RingReadout` (null until that eye's first
result). With Segments selected, a packet failure keeps the CURRENT reason AND the last successful read on `last`
(`ring-code.md` §error recovery), so a decoded value stays on screen while frames drop.
STOPPING THE SCAN clears it (as does a run the controller ended, and disposing the node): the readout describes a frame exposed along the scan path, and free-running
frames are not.

## Views {#views}

The three camera viewports form one row with consistent margins. The tiles
divide the available width and retain the source raster aspect ratio. If
the full camera row, including its titles and readouts, exceeds the visible
height, the whole workspace narrows with equal side insets.

The pads and controls always sit below the camera row and can be reached by
scrolling. Each interactive pad is at least half the camera tile width in both
dimensions, with room for its readouts. The pads anchor the outer edges and
the controls share the middle. At narrow widths the middle controls move
below the pads. The Controls drawer reserves scroll space below the workspace.

The L/R main views bind, at pipe rate, `scanPipes[side] ?? rectifyPipes[side] ??
nodeId.convert(serial)` (the renderer reads the state, never builds a pipe):

- **Rectify** (`display_profiles.{L,R}.rectify`, default ON). While the triple is leased AND calibrated
  (`t.undistort`) AND `rectify` is on, the graph declares one homography undistort
  node per eye (`camera/<serial>/undistort`, reading that eye's convert) and publishes
  `state.rectifyPipes = { L, R }` (null otherwise). The warp is the mirror's NOMINAL
  pointing direction — the scan CENTER pose, no scan offset, an idle eye past its range at the
  edge where it stands: `H_side = conv.A2H[side](standingAngles()[side])`, exactly `center_pose.H_L/H_R` of §capture. A frame
  that integrates a scan window has no single instantaneous pose, so the instantaneous one
  is never used. ONE sample per side is pushed (`pushHomography(pipeId, hostNowNs(), H)`):
  no feeder, no mirror history — the brick's ParamRing holds the newest sample for every
  later frame. `pushNominalH()` rides `publishScanGeometry()`, so every input that moves
  the center pose (steer, direction edits, verge, shift, baseline, a vergence step,
  disengage, an eye stopping at its edge) re-pushes; an H equal to the last one pushed is skipped (a pattern-shape edit
  pushes nothing). The `rectify` watch builds / retires live on the scan op chain
  (idempotent, a no-op without a triple; activation builds from the state). A toggle takes
  the fovea consumers off first (ring reader, scan pipes), swaps the pipes, then re-attaches
  them to the new source; OFF is consumers-first: `rectifyPipes` → null, the reader and the
  scan pipes let go, then the pipes retire. A failed scan-pipe rebuild there stops a running
  scan (`scan pipe rebuild failed: …`).
- **Alternating.** When enabled on Sawtooth, each eye's view binds the
  signed-contrast stream derived from its rectified or converted input.
- **Raw** convert otherwise (rectify off, uncalibrated).

While that eye's decoder is enabled AND the scan is running (and ONLY then — an off
feature leaves no phantom row, and an annotation describes the sampled decoder frame, whose provenance may precede the preview)
the raw ring view shows the fitted circle and the measured cell count or
grid status. Selecting Segments also enables packet annotations in frame
pixels. These include the fitted circle (solid on a decode,
dim + dashed when only the fit succeeded), the LEADER arc in `--warn` (distinct from both
eye colors), and radial ticks at every field (long) and byte (short) boundary. The arc +
ticks stay mounted and fade rather than remount — a marginal emitter flips ok↔fail at
frame rate. Under it a fixed-height, START-aligned mono row reads the decoded text +
`px/chip` (emphasized), or `idle` (the scan is not running) / `reading…` (waiting for its
first readout) / the failure reason (the row is mounted only while the reader is on, so it
has no "off" state; with the last decode, muted); the full text, the hex and the reading direction ride its `title`.
Each eye's camera drawer holds its own decoder controls, grid and §ring-views
stage selector/strip. Each strip's caption speaks the row's vocabulary — `idle` (scan not running), `reading…`
(no strip or readout yet), then the grid status or packet result — and has no "off"
state either (each strip is mounted only while its eye's decoder is enabled and its view is not
`off`).

The center view binds the intrinsic `undistort:<serial>` pipe (raw convert fallback
uncalibrated) and is the ONLY steering surface; no stereo
brick. Overlays on the center view, all in wide px:

- the target dot at `telemetry.target` (center theme color),
- the scan PATH — `telemetry.scan_path_px` as one SVG path, CLOSED iff
  `telemetry.scan_path_closed` (closed for a Ring with `scan_ratio > 0`) — the flag is published WITH the path, so the renderer never pairs an old
  path with a new mode's rule and never derives it from `state` — dashed and faint
  while idle (a preview), solid while active; on top of it each `telemetry.scan_window_px`
  polyline (one per exposure window: the EXPOSED stretch) at twice the stroke and full opacity,
  dashed with the path while idle. Empty uncalibrated, nothing drawn,
- per-eye markers at `L_PX`/`R_PX`, projected from the CENTER pose (`A2P.C ∘ V2A` of the
  offset-free volts, shift included), not the instantaneous scan pose — they show where
  each fovea is aimed, and separate with the verge/shift. Hidden uncalibrated ({0,0}).

The position pads draw the scan path with a stable center marker. `telemetry.volt` is
the commanded pose while idle and the path's CENTER while scanning (sampling the path at
the 30 Hz telemetry throttle reads as random flicker, not motion), and
`telemetry.scan_path = { L, R }` carries the asked path in VOLT space —
`SCAN_PATH_SAMPLES` points per eye through the scan's own pose chain (offset →
`inverseTriangulate` + shift → `A2V`), which the renderer closes into a loop iff
`telemetry.scan_path_closed` (the center view's rule), drawn with `Line2D` (faint idle,
solid while active, faint under `scan_flown` where that is set). It is republished on
every input that moves or reshapes the path (steer, every pattern key,
`verge`, `baseline`, `shift`, a vergence step, activation) and
never per tick. The path is empty without a leased triple. Each pad steers its
own eye with absolute or relative input. Releasing it leaves the independent
aim in place.

Below the center tile, after the ring controls: ONE button whose label swaps Start Scan / Stop Scan (the row is a
GRID with a fixed 9em first track, so neither the label nor the status text can move or
resize it; label tracks `telemetry.scan`; disabled until `ready`; reads Stop Scan from the click on
Start, so a Stop cancels a start still preparing; pending while a stop is in flight; the
second click of a double click is ignored; solid `--accent` fill idle, solid `--danger` while
scanning — emphasis is a FILL, never a border, and both pairs clear AA) and
a compact status span — pattern, rate, exposure window and valid share while active, as
cells of one row, or a row per eye led by its letter when any of them differs. The window
is `start…end` ms within the frame period (T or 2T), or a count of several; the period,
every window, the share and the `Timed` fallback are in the `title`. A share under 50 %, the target at 1°, is
amber with a warning glyph, and its `title` names the window. A narrow window
drops the exposure window, then the pattern, which the path beside it shows, whole; the share
stays at every width. `preparing` from Start until the scan runs, `idle` /
`idle — <status>` (`scan_blocked`, rendered by `app/lib/motion-status.ts`: the eye and
planner fault, e.g. `idle — L Accel`, or the failed precondition: `no controller`,
`uncalibrated`, `no cameras`, `L camera rate`, `L readout`, `L exposure`; `idle — stopped`
for a stopped run, §lifecycle) otherwise. A halt shows in the title row of both eyes, as in every app, and this line stays `idle`. A glyph slot before the text, always reserved, holds a
spinner while a start or an edit is prepared, and a warning icon with the warn tone. Warn-toned on `mismatch`, on a run whose
`perf.motion.exposures` show failures and no OK record, on `perf.motion.stalled` (no
OK record for two periods — a trigger that stops answering mid-run, after good exposures;
the `title` then says no exposure has completed for two scan periods — or, for a run with no OK push at all, that none has completed this run), or on a refusal or a stop. The `title`
carries, on a mismatch, the NEUTRAL lead-in "Exposure mismatch — " (not every reason is a
camera limit) followed by
`ScanTelemetry.mismatch_reason` with no second colon — or, with no reason, "the cameras
cannot take the requested window" — then the `Timed`
fallback note and the applied per-eye exposure — `exposure = trigger pulse` (the window's
length) on a TriggerWidth eye (the scan's `exposure_mode`, or a mixed rig's eye whose
`exposure_us` is the TriggerWidth 0), the applied ms on a Timed one — and the `max frame
rate` per eye (the camera's readback limit); then, while stalled, the stall
sentence; then the `perf.motion` bookkeeping (exposures ok / late / missed / other, last lateness) — or, idle, what Start would run (its period from
`eyeScanPlan(profile).periodUs`, then rounded — never from the rounded
readout), or the blocked status title followed by "· Start re-checks" (the block is
latched, §lifecycle). The OK-toned `Timed` hover gives the same per-eye exposure. The row is a PLAIN div, never a
`<label>`/ConfigEntry: a label would forward a status-span click to the button and
toggle the hardware override; the button's own explanation rides the ROW's `title`
(a disabled button suppresses hover). The drawer carries FOUR columns (nested
`HorizontalDivision`s, ≈ 0.20 / 0.23 / 0.27 / 0.30 — the two right columns carry the
longest strings: the window readouts, the frequency readout and the status line): the
mirror controls (Verge Distance, Vertical Shift); the vergence loop — the Auto Vergence
toggle with its status FIRST (the thing you press and the thing you read, above the knobs
that tune them), then the SHARED tuning block (one Gains group: Pan, Depth, Vertical, each with a
one-line hover, one reset; plus Min Match
Score) — the SAME keys, defaults, ranges and hovers as
Disparity Scope's, out of `@lib/vergence/tuning`; the **Scan Pattern** pane
(`ScanPatternPane.vue`, below); and Preview Gain, Scan Gain, the Ring Reader toggle,
the **Rectify** toggle (`UiToggle`, as the Ring
Reader row, on `rectify`, disabled until `ready`; its hover appends "Unavailable: no
calibration; views show the raw image." while it is on, `ready`, and `rectifyPipes` is
null) and a
Status row. Scan Gain follows the selected mode; Preview Gain applies during alignment. The §ring-views
strips are NOT in the drawer — they live under the center tile.

The Scan Pattern pane edits the selected eye’s profile. The session applies changes to
the corresponding eye's scan (§actuation). **Frequency** shows two decimal places and
uses 0.10 Hz steps, or 0.01 Hz with ⌘/Ctrl. **Schedule phase** is a circular `ScanDial`
with zero at twelve o’clock, increasing clockwise. Its readout shows radians to three
decimal places. Arrow keys adjust by 0.01 rad, or 0.001 rad with ⌘/Ctrl. Home and
right-click reset to zero.
Each eye's segmented selector offers **Ring | Snake | Sawtooth**. Edits mirror to the other eye while
linked. Ring shows orbit frequency, camera FPS, and a fixed exposure of one
orbit. Snake shows its derived **Frame period**, **Rows**,
three duration sliders with adjacent numeric inputs, X/Y amplitude, and
whole-row and fine phase dials. **Batch rows** enables **Rows per exposure**
and displays the effective exposure count. **Ambient enhancement** controls
background suppression. Sawtooth's scope supports resizing or translating the nominal forward
window within the sweep: ←/→ steps by 0.1% of the period (1% with Shift).
Its commanded voltage trace and the applied timing remain available alongside
the nominal window. Sawtooth has an axis dial like Ring, and no return control (the
planner's turn is minimum-time). Above the scope are four readouts, each number under its
label in a column of fixed width, so every pane width shows the same row; each is "—" while
idle: **Valid** (the planner's valid fraction), **Ringing** (the largest predicted path
error in the valid window, in fovea pixels, or mdeg without a fovea focal length),
**Amplitude** (flown as a share of the amplitude asked, rounded down) and **Span** (the part
of that amplitude the windows expose; never a warning by itself). They read the
running scan (`scan_eyes`), also while an edit is pending or refused. From an edit until
the settled scan flies (`scan_settling`) the numbers are muted, a pending glyph takes the warning glyph's place, and the scan
status is muted with the same glyph. Ringing is amber
(`--warn`) when it is not settled and bold past 5 px, Amplitude amber below
100%; either shows a warning glyph and turns the scan status amber, whose `title` carries
both per eye. The scope draws the path as flown on the scale of the asked amplitude, marked
by faint dashed lines, and its applied band is the planner's sweeps. A program leaving the mirror's range outlines the
causing controls in `--danger`, and their `title` is the fault name
(§refusals).

**Settled** means ringing of at most 3 d, the tolerance the planner cuts sweeps at, in Mirror
Link and Multi Tracking alike (`scanResidual`). Ringing is the largest departure known: the
modelled mirror's and, for a tour's visits, that of any mirror within the calibration's
spread (a repeating scan reports no spread). It is judged in d because a sweep may use the
whole 3 d, which is half a fovea pixel only nominally: 0.51 to 0.53 px on the rig's x axis,
so a limit in pixels would call an exact scan unsettled.

**Alternating.** The boolean `alternating` defaults to false and applies only to
named Sawtooth scans. A per-eye native stream computes signed contrast from
consecutive frames with zero contrast at midgray. The fovea preview and the
Original Pixels reader share that stream. Adaptive Pixels takes both exposures
from the pre-subtraction fovea source, retaining rectification when enabled.
Checker and the raw camera path keep the original frames.

The ordered worker and offline replay both call
`createLinearGridReader().readAlternating(image, stamp)` once per exposure,
with a per-eye sequence, device timestamp and scan period in nanoseconds. Start
with the inverted exposure. The first exposure primes the reader. Each adjacent
pair yields a new measurement, including pairs that overlap. Missing or
off-cadence pairs cannot produce a measurement. Source, crop and profile
revisions invalidate history. The reader owns its copy of the previous raster.

For upright sweeps the absolute difference locates emitters and signed
transitions determine row timing. Sampling follows each ridge, aligns the
shoulders of small moving highlights and discards clipped samples in either
8-bit exposure. At least two supported lines are needed for a cell. Inspectable
sample regions describe candidate pixels before rejection. The sign gives the
decision and the local row amplitude scales its confidence. The reader uses no
pilots, QR layout or reference bits. Applications may separately average scores
for a known stationary payload. The reader never averages successive payloads.

One STATUS vocabulary across the drawer, scan and vergence alike: `muted` = nothing
running, `ok` = healthy, `warn` = the operator must look, with a `dim` modifier on `ok` for
a deliberate, expected pause (`paused: scanning`). The Verge/Shift sliders are never
DISABLED while the loop drives them — they read as loop-owned (`--accent-bright`) and a
drag hands the loop a new starting point; `holdDof` keeps `vergence_dof` at what the drag set for its
length, so a slider is not yanked out from under the pointer, and on the release the loop goes on
from the values dragged to; a slider that was not moved keeps the loop's. The release is caught on
WINDOW `pointerup`/`pointercancel`, not on the wrapper: RangeSlider tracks its drag through
a window listener and never captures the pointer, so a release outside the slider would
otherwise leave the hold latched. The disengage writes the state whatever the hold,
so a stuck hold can never make the pose jump.
Every slider carries a `title`. Both gain controls declares NO `neutral` — a stray
right-click must never slam a live camera to range-min, and its `title` says so — and it
is disabled (readout `—`) until `ready` with a non-degenerate `gain_range`; its `v-model`
proxy CLAMPS on read and refuses writes while disabled. No explanatory text anywhere —
hover tooltips only.

## Actuation {#actuation}

MirrorLink holds one motion lease from activation to teardown:
`motionNode().acquire("mirror-link", {from: win/mirror-link/pid})`. The lease is
released on every exit path. Activation loads the triple's motion calibration into
the lease (`loadMotionCalibration` → `setCalibration`), and every exposure record
carries that calibration id.

**Idle.** `aim()` calls `lease.follow("both", {angles: A0 + pan, distanceMm})`, with
vergence as distance. It sends an explicit angle pair instead when per-eye pads or
`v_shift` are set. Aiming re-runs on every steer, vergence or pad change and when the
bound controller changes. Nothing is paced from JS. The PosPads and the eye boxes show the
modelled mirror pose, so a mirror at rest reads rest, and a pad says how far short an eye stops at its edge
(`short`); while scanning they show the scan's centre. The pads span
the controller's `differentialVolts` range (`useMirrorVoltRange`).

**Scanning.** Each eye runs `lease.scan(eye, {shape, center: {angles}}, {phaseAnchorNs})`.
The center is that eye's own angles for the aimed ray. The kernel plans the path, its
flyback and transitions, flies them as near as the mirror can and refuses only what
leaves its range (§refusals). The anchor
is `reference + phaseUs × 1000 + lockOffsetNs`. Optical lock changes only
`lockOffsetNs`, so the path and its exposures move together.

**Telemetry.** `perf.motion = {running, exposures: {ok, late, missed, other},
lateness_us, stalled}` counts `lease.onExposure` records (Cancelled is ignored).
When no OK record arrives for ten periods in a row, counted from the end of the last
edit's settle, the session warns once per run; ten periods at 50 Hz outlast the 150 ms
the motion stream rides out on its own. It names the trigger/strobe cabling only for an
eye whose camera stream did start.
`stream_faults[role]` is the device error of a camera whose stream failed
([stream faults](../orchestration/orchestrator-runtime.md#stream-faults)): a red
error glyph with the camera's letter leads the scan status, and one covers that camera's view; both carry
the error in their tooltip. A healthy eye keeps its row, led by its letter; a failed eye has none.
With no wide frame for 3 s the status is amber, **No wide frames** in its tooltip.
`scan_eyes[eye].valid_fraction` and `scan_scope[eye].validFraction` are the planner's
constant-speed share of the frame period (`fastest` says its turns are minimum-time).
Idle, the scope draws the nominal timing with no valid band and `validFraction: null`.

### Optical lock {#optical-lock}

Snake only. A phase worker reads the eye's raster-stack pipe (stacked), or else its
convert pipe, and reads the row alignment (`optical-detector.ts`). It needs at least four
batches, twelve rows and a flyback that sets one gap apart from the others.

**What the emitter must show.** One LED blinking, on as long as off, a whole number of
times in one row stride (D + B) and in the frame period. Every
row then draws the same upright stripes, and a phase error displaces the rows drawn one
way against those drawn the other. For 5120 + 2464 µs rows and a 30,336 µs flyback, a
1896 µs blink, four a row. The steps are sized for four: other whole numbers line up too, in
more steps, and the µs in the tooltip hold for four. The whole picture must lie inside the
view, below full scale. The rows line up again every half blink (948 µs); the lock finds one
of the two nearest such phases. Several LEDs blinking in step lock as one.

**Detector.** The camera stamps the end of an exposure, so a frame's place in the pattern
comes from the gaps between the windows' closes, ±1 ms. A stacked picture is read four
times a pass, once a whole pass has followed the pattern: a drop empties the stack. Single
exposures are read once a pass. `rowMisalignment` averages the rows of a band into one
profile across the picture. Where rows of both ways light a column it is at its brightest;
where only one way does, at half of that. `misaligned` is the share of the width between a
quarter and four fifths of the brightest, counted less toward both sides, the median of
eight bands: 0 where the rows
line up, 1 in antiphase, a quarter blink (474 µs) off, and in proportion between, at any
brightness below full scale. An LED always on reads 1 at every phase. A picture that cannot be read
carries a fault, the first that holds: `dark` (hardly a lit pixel), `room` (light across the
whole view with no gap in it), `saturated` (over 60 % of the lit pixels at
full scale, where one stroke is as bright as two), `clipped` (light at the edge of the view),
`small` (under two pixels a row) or `uneven`: the lit width and the width lit by both ways add
up to twice the LED's duty, so to 1 with the LED on half of the time, and to more where a
bright stroke passes for both. The 1 is derived; the limits 0.82 and 1.12 are margins measured
on pictures from the rig. Outside them the picture says nothing.

**Loop** (`optical-lock.ts`). A sample counts once a whole pass has been exposed at the
offset flown: one period and one window, about 4 s at 256 rows, 5 s a step in all. The rules:

- A picture says how far off the phase is, not which way. The lock steps by the distance
  read, first the way that helped last; if the next picture is worse, it goes as far the other
  way. The first correction made while tracking tries half as far: only it shows which way the
  clocks drift. The way is kept across edits until the next Start.
- `Tracking` rests on what is measured at the phase flown: two pictures in a row at most 30 %
  misaligned. One worse picture ends it, and so does a step that could land beyond that if it
  went the wrong way.
- An edit of the phase, the gain or the scan ends `Tracking` at once. It is earned again from
  pictures of which all was exposed after the edit.
- A lock corrects from 12.5 % (60 µs) on.

From any phase this takes one to four steps: `Tracking` within 31 s with clocks up to 5 µs/s
(5 ppm) apart, as on the rig, and within 50 s at 10 µs/s. Shown `Tracking`, the rows are
within 160 µs of alignment at up to 5 µs/s, 170 µs at 10, mostly within 65.

Two failed tries both ways above 30 %, or a phase further than a half blink from the one last
tracked (or the start), are `Out of range`: the lock returns there and waits for a picture
that is aligned. A fault leaves it where it is, `Unreadable`, and it searches on from there
with the next picture. The offset from the dial has no
limit of its own while tracking: the clocks drift by 500 µs in two to three minutes, and a
lock that follows them must go as far. The tooltip shows it. Every step
adds to `lockOffsetNs` and reissues the eye's scan and exposures on the new anchor, with a
new exposure `program` label: the linked raster stack keeps its batches across the step.
The program itself never changes.

Known limits:

- An LED on for less than 45 % of the time, with one stroke at 75–85 % of full scale, can read
  aligned up to about 290 µs off.
- Aligned rows can read `Unreadable`: at 55 % duty when very dim (strokes at 35–50 of 255), and
  with a wide spot near full scale.
- After an edit or a long unreadable spell the lock can settle one half blink over: the rows
  line up, but on and off are swapped. The eye sees no difference; a decoder would.

`snake_feedback[eye]` publishes `{status, offsetUs, misaligned, fault, frames, lit,
spacingMs, matched, dropped, restarts}` at least once a second: the frames seen since the worker started and
those with light in them, the median time between the last pass's frames, the share of
its gaps that follow the pattern, the frames missed, and how often the pattern broke off and
the stack restarted. `scan_eyes[eye]` has the drawn row and pitch and the peaks against the
mirror's limits (`drawn`), the size and ringing (`residual`), and `batches`, which recordings
keep too. The Optical lock control's tooltip says from them what the
search is waiting for and gives the emitter's row and frame times from the profile shown;
alignment reads in percent, `1 − misaligned`, with the µs that is. A reserved glyph slot holds a warning glyph at
`Unreadable` and `Out of range` and a fault glyph at `Check timing`, `Unavailable` and
`Refused` (`lockGlyph`), and a warning glyph at `Searching` only while under 90 % of the gaps
fit the exposure pattern. Turning `snake_lock` off stops that eye's worker and
keeps its offset. A new Start resets it.

## Recording {#recording}

capture-recorder-everywhere: the title-bar record button writes the raw L/C/R streams
through the shared `@orchestrator/raw-recording` facility (`recorder/mirror-link`; no
per-frame fovea binding — a scanned frame has no single pose). `busy()` refuses a
mid-recording drain.

**A recording says where each idle eye is aimed and how far short of it it stands** (`idle-record.ts`, `RecordedIdle`),
at its start and at each change: the aim in radians, and volts per axis, asked minus flown. Zero is an eye that
reaches its aim; both are `null` for one without a still aim: it
scans, follows a track, or was halted. A refused aim leaves the last one standing.

## Capture {#capture}

The title-bar camera button and `Cmd/Ctrl-S` stage copies of the latest displayed
L/C/R frames through
`stagePreviewCapture`. This uses the renderer cache, preserves the displayed rectification
and Alternating contrast, and performs no camera acquisition, stacking or reconfiguration. Source
pipe/frame metadata describes the copied pixels. `Cmd/Ctrl-Shift-S` saves
an independent snapshot without replacing the staged preview. All three views
must have a frame. Both routes save eligible Pixels grids as decoder JSON and SVG
alongside the images.

If either eye uses Checker when the snapshot is taken, all images in the
capture save as 16-bit PNG, including the left, center and right previews.
This applies with either eye disarmed or with no grid detected. A staged
capture keeps its selected encoding after scan or decoder settings change.
Each Checker image sidecar records `source_bit_depth`, `png_bit_depth` and
`sample_scale`. An 8-bit input uses a scale of 257 and an already 16-bit
input uses a scale of 1. The source depth is the encoder's input raster depth.
When available, `source_significant_bits` records a narrower sample depth
inside a 16-bit raster.
For a legacy raw stack, the eye sidecar also reports its `sensor_bit_depth`
before normalization and stacking. Non-Checker displayed captures save as
8-bit images.

Each eye's Checker Capture setting is armed by default and remembers its own
sample count. When an eligible Checker decoder is running and armed, an app
capture gathers a new set of detected frames for that eye. Samples and their
scan, calibration and source metadata are held with that one capture. Saving
adds a `checker-L` or `checker-R` directory with a PNG and JSON per sample and a
`collection.json` summary. Replacing or discarding the capture releases its
samples. If no grid is detected when capture starts, the capture records the
reason and saves the app preview without waiting for Checker samples. A source
change or timeout records the reason and any samples already collected.

Checker samples are stored in 16-bit PNGs. The current decoder input is
converted RGBA8, so each 8-bit code is multiplied by 257 to preserve it exactly
in the PNG. The decoder's PSF and other measurements remain in its original
units. The frame JSON records the source bit depth, scale and decoder-pipe sequence,
plus available device and host timestamps. The sample PNG and readout refer to
the same decoder frame. Collection context records gain readback, exposure
mode, Timed duration or TriggerWidth window widths, commanded nominal pose,
and calibration. These describe the configuration at collection start. The
collections are independent of each other and of the base preview, with no
per-frame controller outcome association.

The `captureShot` command provides the full-depth input for offline debugging
through the shared `@orchestrator/capture-helper` (`capture/mirror-link`), holding
full-depth stacked L/R foveae + the undistorted center, and the preview sub-window saves
them as `<resource>.<png|tiff>` (BGR, 16-bit for the foveae) + `<resource>.json`.

`stackCount` is `state.cap_stack` (default 1 — one window IS the frame; no slider).
The homographies are IDENTITY and the rect is the whole center frame: a frame exposed along
the scan path has no single mirror pose to warp against, and the UNWARPED frame is exactly
what the analyzer reads — whatever `rectify` shows (the views' warp is for the operator;
the capture never reads the rectify pipes). Every resource's metadata carries a
`mirror_link` block — `scan` and `scan_eyes` (the applied timing, null when idle),
`scan_programs` (per eye: run id, revision, profile, kernel shape, center angles,
period, windows, valid fraction, phase reference and anchor ns, optical-lock offset,
and the last exposure record with its occurrence and calibration id),
`requested_pattern` (`mode`, `axis_deg`, `amp_deg`, `ratio`, `windows`, `phase_rad`), `ring` (the last per-eye readout: fitted
circle, chip arc, reason), `shift`, `verge`, `baseline`, `target_angle`, and the
center-pose volts/angles/`A2H` matrices for reference — so a saved frame explains itself.
Raw capture and recording use the original camera frames. Alternating
processing applies to displayed-frame captures through their rendered source.
`scripts/ring-debug.py <image>` reads both.

OBSERVE-ONLY — no camera write, no allocation on the shot path. Nothing in a shot calls
`lease.reconfigure` or any camera setter (the native raw brick subscribes to the
camera's EXISTING `Arv::Stream`), so the exposure override is untouched. The raw L/R nodes
are declared for the whole activation: creating one allocates its SHM ring and attaches to
the camera, both synchronous on the orchestrator loop that also carries the scan commands
and exposure records. Per shot that cost would stall the loop for tens of ms; declared
ahead, a shot only adds a hold. The nodes stay parked until then, so this costs nothing
while idle.

Every shot uses only exposures that start after it was requested, on the program each eye
flies at that moment ([start bound](../orchestration/capture-recording.md#start-bound)).
Checker samples follow the same rule and add one scan period, since a decoder frame can
gather a period's exposures.

Exclusivity, as everywhere: a capture in flight refuses `startRecording`, a recording
refuses a shot, and `busy()` names either. The drain awaits an in-flight capture before the
recording drain and the lease release. **Reset Sub-app** uses the same busy
check, reopens the app with a fresh session and clears the entire MirrorLink
preferences namespace after its old writers exit. Calibration and camera
configuration remain in their shared stores.

## Accessory commands {#connector}

Source: `app/modules/mirror-link/connector-commands.ts`. MirrorLink offers these over the
[connector](../orchestration/connector.md):

| Command | Result | Faults |
| --- | --- | --- |
| `getConfig` | `{ linked, L, R }`, each eye's scan settings (`ScanProfile`) | |
| `setConfig { linked?, L?, R? }` | `{ linked, L, R, flying }`, the settings after limits | `eyes_linked`, `refused`, `timeout` |
| `startScan` | `true` | `refused` with the reason shown in the app, `cancelled` |
| `stopScan` | | |
| `capture { note? }` | `{ path, frames, scan }` | `not_scanning`, `settling`, `no_frames`, `cancelled` |
| `annotate { note }` | | `not_recording` |

- **`setConfig`** edits as the drawer does. While the scan is stopped it stores the settings
  and answers at once with `flying: false`; `startScan` flies them. While it runs, the answer
  comes at the first exposure of each eye that is triggered after the edit settled, with
  `flying: true`. A scan that stops meanwhile answers `flying: false`. `refused` names the planner's reason; the previous scan keeps
  flying, and sending its settings again takes the refusal back. While the eyes are linked both fly `L`, and an `R` patch is `eyes_linked`.
  Only the operator and the Agent change `linked`: a peer that does is `refused`, since it decides which eyes a drag edits.
  `timeout` comes after 15 s.
- **`startScan`** cancelled before the mirrors move, also during the planner's search, does
  nothing; cancelled after, it stops the scan it started. The start listens between its
  camera writes, so a cancel sent during them counts too.
- **`capture`** uses only exposures that start after the call arrives, so a pattern shown
  before the call is in every frame. It does not wait for an edit: while one settles, or
  when one arrives during the shot, it fails with `settling` and saves nothing. The
  images go to a numbered folder under
  `<default save folder>/<time>.mirror-link.connector`; the operator's held capture is
  untouched. `note` is stored verbatim in
  [`accessories.json`](../orchestration/capture-recording.md#accessories), `frames` lists
  the camera frames of each image and `scan` is what each eye flew
  when the last of them was taken.
- **`annotate`** adds a note to the running recording.

`capture` is unavailable while the scan is stopped or a recording runs, `annotate` while
none does. One pattern per capture is the loop

```text
setConfig → for each pattern: show it → mirror-link.capture { note: JSON.stringify({ seed }) }
```

An accessory that also offers `describe` is asked during each capture, so it must answer
while its own `capture` call is pending.

## Teardown ordering {#teardown}

MirrorLink is a visit of [the kit](../orchestration/orchestrator-runtime.md#rig-app): it closes in the reverse of
its opening, and refuses commands from the first step on.

1. **The scan stops first**, on the session's queue, while the mirrors and cameras are still held: the vergence
   loop ends, exposures are cancelled, the eyes return to `follow`, the scan pipes retire, each camera's timing
   is restored, then its gain.
2. The motion lease goes, then `ready` is false.
3. The capture under way finishes, then the recording.
4. The vergence nodes, the decoders, the rectified pipes, and a gain the opening took but no scan stop gave back.
5. The pending drawing is cancelled, and the graph goes, then the cameras.
6. Unsaved preferences are written, and all telemetry returns to its default.

**The mirrors go before a recording ends**; Drift, Distortion and Extrinsic do the opposite. After the scan stopped,
a recording has no motion left to see.

**A failed opening lets go of what it held at once**, and offers Retry. The gains are given back however far it got.
Ending the loop first writes `verge`/`v_shift` to the state and folds `pan` into the target ray, so the held pose is
unchanged (§auto-vergence).

**A command sent while the app opens or closes is refused with `not_ready`**, but for the captures' and recordings'
own answers. An edit made while it opens holds: the scan and display settings outlive a visit and listen for good,
so the saved values, the defaults from the lenses and the cameras' gains leave it alone. While the app
closes an edit is saved but reaches no camera. The settings are read when the app's process starts, to show them at
once, and again at the opening: the process before this one has ended by then, and wrote its last edits as it closed.
Nothing is written before that second read is done. The page sends no command
before `ready`, only edits, and what would send one shows it: the mirror pads, the checker capture, the link buttons
and the display toggles are off, titled "Waiting for the cameras"; so are the Snake's amplitude sliders, edits
included, for their right-click asks the session for the preset; and a click on a fovea picture opens no inspector.

## Rig pass {#rig}

Hardware-gated checks (`docs/spec/controller/rig.md` "MirrorLink scan pass"):

- **Each pattern with optical lock.** Run Ring, Sawtooth and Snake on the LED-strip
  checker. `exposures ok` climbs and `late`/`missed` stay flat. Snake reaches `locked`
  and stays sharp.
- **Fastest turns.** Sawtooth and Snake read a larger valid % than the authored blanks
  give, and each exposure window sits inside a constant-speed sweep on the scope.
- **Sawtooth axis.** Turning the axis dial rotates the sweep on the wide view.
- **Optical lock.** The Snake stack stays assembled (no restart) through lock steps.
- **Residual.** Push amplitude or frequency past what the mirror can follow. The scan
  keeps running at its period; Ringing and Amplitude turn amber.
- **Exposure window.** On a scope, the strobe width matches each window's pulse and
  starts at its offset into the period.
- **Live edits.** A burst of edits never stops the scan and replans at most once per
  33 ms.
- **Target drag.** Dragging the target through a running scan keeps both fovea views,
  the decoders and an alternating pair of views going.
- **Rectify.** A fovea view aimed at a wide-view feature overlays it in orientation and
  scale. Toggling is glitch-free while scanning.
- **Capture per pattern.** Capture 20 alternating strip patterns through the connector.
  Every saved frame shows its own pattern, none the previous one.
- **Teardown.** Leaving the app mid-scan restores every camera setting and returns the
  mirrors to the idle pose.
