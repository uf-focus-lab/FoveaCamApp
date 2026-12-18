# MirrorLink — developer behavior spec

Developer-facing behavior spec for the `mirror-link` app: a calibrated L/C/R triple
whose two fovea mirrors trace a fast periodic SCAN PATTERN — Ring, Snake, or Sawtooth around a
hand-aimed center. The pattern runs on the MCU as an uploaded trajectory whose markers
trigger both fovea exposures at exact phases, the trigger pulse being the exposure
window. A free-running blinking source (known blink frequency) then renders as a dashed
stroke along the exposed stretch of the path in every fovea frame — the on/off pattern
along it IS the decoded signal. Manual-control's steering bench minus set-points, raster
capture, split fovea, and the center-tile views. Distinct from the user manual. Code
carries tight one-line pointers to these anchors.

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

`A2V` per eye turns them into volts. At `offset = 0` this IS `followTarget`'s forward map
(`@lib/vergence`) — the auto-vergence loop's output and the scan ride the SAME chain, which
is why `scan_path` and every trajectory sample are the exact commanded path, never a
linearization (§actuation). `mirror-link-vergence.test.ts` pins both facts. The pattern's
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

The SAME fovea-into-wide template-match loop Disparity Scope runs — one control law, one
tuning surface, one set of hold semantics, hoisted to `@lib/vergence/` so neither app
imports across module boundaries. Read
[disparity-scope §match-join](./disparity-scope.md#match-join) and
[§control-law](./disparity-scope.md#control-law) (with
[§capture-epoch-target](./disparity-scope.md#capture-epoch-target),
[§derivative-on-measurement](./disparity-scope.md#derivative-on-measurement) and
[§seed-space](./disparity-scope.md#seed-space)) for the law itself; only the differences
are spelled out here.

**Nodes** (all under `win/mirror-link`, built on ENGAGE and disposed on disengage — the
ring-reader's on-demand shape, not disparity-scope's always-on one):

| node | what |
| --- | --- |
| `camera/<C>/undistort/slice/vergence-strip` | target-centred match strip off the C undistort, re-steered on every `steer` |
| `…/slice/vergence-strip/scale/match` | the strip at the match scale `s` |
| `camera/<L\|R>/convert/scale/vergence-needle` | each RAW fovea at `foveaTileSize` |
| `win/mirror-link/match/L`, `…/R` | the two template-match workers |
| `win/mirror-link/pid` | the join + the three DOF controllers |

The needle source is the RAW convert pipe, never a homography-undistorted one
([§needle-geometry](./disparity-scope.md#needle-geometry)) — the §views rectify pipes
exist for the operator's views and the ring reader, not for the match.

**Magnification.** No zoom knob here, so the resolution order starts one tier down: the
triple's stored `zoom_override`, then the calibration-measured fovea↔wide ratio, then 1
([§magnification](./disparity-scope.md#magnification)).

**Holds.** `hold: match low score` and `hold: match stale` are the shared ones. The one
app-specific hold is `paused: scanning`: while the scan runs each fovea frame is a RING,
not the dot the needle was cut from, so a step would servo on noise — the integrators keep
their values and the loop resumes the moment the scan stops. Engagement is allowed at any
time, scanning or not.

**Seams with the sliders.** On ENGAGE the controllers are seeded with `seedVergence` from
the current commanded ANGLES (never a volts round-trip —
[§seed-space](./disparity-scope.md#seed-space)); with `pan = 0` and the sliders as the only
authority, that reconstruction reproduces the held pose exactly. While engaged the
integrated `verge`/`v_shift` are mirrored into `state.verge`/`state.shift` at ~10 Hz so the
sliders show the result. A MANUAL slider write (one that differs from the mirror) re-seeds
that one controller; a `steer` re-references the loop by resetting `pan` to 0 (the new ray
is the new intent) and re-steering the strip. On DISENGAGE the mirror is flushed and `pan`
— which has no slider — folds into `target`/`target_angle`, so the disengaged chain
reproduces the engaged pose bit-for-bit and the mirrors hold.

**Telemetry.** `vergence_status` (`off` / `tracking` / `paused: scanning` / `hold: …` /
`no calibration`), `vergence_blocked` (the refusal reason, the `scan_blocked` shape — the
status reads `off — refused` with it in the hover, not only a tray toast), and
`match_left`/`match_right` as `{rect, score}` in ABSOLUTE wide px, which the wide view draws
as hollow per-eye markers while engaged: a `hold: match low score` then SHOWS what was
matched instead of leaving it inferred. The per-side correlation HEATMAPS are not emitted —
this app has no debugger window, so computing them would be wasted work — and no frame size
is published: the wide pipe payload already carries it.

## Ring views {#ring-views}

`state.ring_view` (`off` | `polar` | `binary` | `segments`, default `off`, persisted)
selects a per-eye histogram of the reader's own intermediates, drawn in the CENTER column
of the main view, directly under the scan row — the column is shorter than L/R by their
PosViews, and the rings belong under the wide tile they were measured from. The strips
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

Source: `scan.ts` (pure, Vue-free, unit-tested — `mirror-link-scan.test.ts`).

**One per-eye execution engine.** `scan_profiles.L` and `.R` are the canonical
`ScanProfile` values, each containing mode, frequency, schedule phase, axis, amplitude,
Ring ratio, inversion, control-delay overrides, Alternating, and exposure-window settings. Both eyes
always use separate firmware trajectory lanes, including when their controls are linked.
`scan_synced` controls how edits apply. Splitting clones the current shared settings.
Relinking copies the last edited eye’s profile to both eyes.
Legacy shared `scan_*` fields are migration/command aliases for Left (both while linked).
Old preference documents migrate to linked controls by default.

Named frequency defaults to **50.00 Hz** per eye with a 1 Hz minimum. The Fourier control
has a 0.50 Hz minimum. The maximum follows each fovea camera’s supported frame rate,
limited by the timing range of the selected pattern. Both controls use the slower
camera’s limit while linked. When only one linked camera has a known limit, the controls
use that limit. When no relevant camera reports a usable limit, the controls fall back to
100 Hz. The slider uses hundredths of a hertz and its largest setting keeps the executable
whole-microsecond sweep or cycle within the camera limit. Right-click restores the default
or the current maximum, whichever is lower. All profile options and the linked-control
flag persist in `["mirror-link"]`.
Scan engagement itself is never restored from disk.

Every offset is radians in the WIDE angular frame, added to the center ray `A0 + pan`
BEFORE `inverseTriangulate` (§targeting). Each eye applies its own profile around the
shared aimed scene point; linked controls simply give both profiles identical values. `θ = scan_axis_deg` (normalized into (−180, 180]), `a =
radians(scan_amp)`, `R(θ)` the counter-clockwise rotation (+x → +y), `T = 1/scan_hz` the
base period: one Ring orbit or one Sawtooth sweep and reset.

- **Ring** (`scan_mode = "ellipse"`): one orbit takes
  `T = round(1e6 / scan_hz)` µs. Each frame period `P = 2T` contains two
  identical orbits, with a single nominal exposure of `T` at offset zero.
  At normalized frame phase φ, the offset is `R(θ) · (a cos 4πφ, r · a sin 4πφ)`,
  where `r = scan_ratio`. Ratio 1 is a circle and ratio 0 is a sinusoidal line.
  Camera rate is `1e6/P` frames/s. The orbit-frequency ceiling accounts for
  twice the supported camera frame rate and whole-microsecond timing.
- **Sawtooth** (`scan_mode = "sawtooth"`): period `T` — so `scan_hz` IS the frame rate, one
  forward sweep per period. `o = R(θ) · (s(φ), 0)` with `s` −a → +a linearly over the
  forward sweep, then back to −a. Firmware 2.5+ uses a distinct terminal endpoint
  at `t = P`, making the commanded reset instantaneous. Earlier firmware retains
  the one-microsecond return (`Tf = T−1` µs), reported as `compilation.resetDurationUs=1`;
  exact resets report 0. The hardware low-pass filter shapes the physical return.
  The ratio is ignored; nothing is flipped (one sweep direction).

- **Snake** (`scan_mode = "zigzag"`) is specific to MirrorLink. The host builds
  alternating horizontal rows from top to bottom around the aimed center.
  `zigzag_amp_x` and `zigzag_amp_y` are half-spans in degrees, initially 40%
  of the corresponding intrinsic angular fields. Linked eyes use the smaller
  field on each axis. A single row runs through the vertical center.
  The return joins the last endpoint to the first, including the horizontal
  component when the row count is odd.

  For N = `zigzag_rows`, D = `zigzag_row_duration_us`,
  B = `zigzag_row_blank_us`, and F = `zigzag_flyback_blank_us`, the stride is
  S = D + B and `zigzag_period_us` derives from P = N × S + F. Row k starts
  at k × S. Its active interval is [k × S, k × S + D), followed by B.
  Flyback begins at N × S. The final transfer uses the combined B + F
  interval. The emitter sets the horizontal sample count independently.
  Defaults are N = 8, D = 14,000 µs, B = 2,000 µs, and F = 32,000 µs.

  The epoch shift in microseconds is
  `(zigzag_row_phase + zigzag_phase / (2π)) * S`. The coarse dial wraps modulo N.
  Fine phase wraps modulo 2π. The scheduler converts the shift to radians
  over P. Switching back to a frequency-based mode preserves its separate phase.

  Profiles support 1–256 rows. Explicit
  intervals use integer microseconds and the full period is capped at 2 s.
  Zero-duration blanks require connected endpoints. The compiled waveform
  must fit the per-eye controller record budget and calibrated slew limits.
  Camera checks use the shortest interval between exposure ends, including
  wraparound, and compare the average trigger rate against the camera limit.
  Unsupported cadences are rejected with the authored timing intact.

  Legacy preferences used `zigzag_blank_us` for the terminal return. Migration
  applies the historical period and return bounds, sets F to the old return,
  rounds S = (old period − F) / N, and sets B = round(S / 8) and D = S − B.
  Rounding can change the derived period. The last active sweep is shorter by B
  than the previous final sweep when the stride is exact.

`zigzagDefinition` supplies the Snake geometry, and `scanDefinition` supplies
the full-period path and timing. `compileEyeScanWaveform` fits cubic Bézier
segments in calibrated volts for each eye. The initial pieces follow row and
turn boundaries, including the ramps in long transfers. The fit uses the
calibrated positions at 0, ⅓, ⅔ and 1 of each piece, with local subdivision
when independent voltage probes exceed 3 mV on a row or four DAC codes
during a blank. The compiler checks each segment's voltage control hull and
the endpoint and interior extrema of its slew, including the effect of
quantizing controls to DAC codes. The firmware rounds each evaluated channel
to a DAC code. Each eye has room for 2,048 records at two per segment, with
positive durations and matching endpoints at every join and at wrap. Camera
markers retain the authored timing. The voltage scope and saved
`cubic_voltage_segments` describe the differential curve through the quantized
controls before final output rounding.

Sawtooth tables cover the forward ramp and its terminal endpoint or legacy
one-tick return. Ring retains two orbit repetitions on the frame time axis.

**Phase.** `scan_phase` (rad, `[0, 2π)`, default 0) delays the mirror pattern and
exposure triggers TOGETHER. Sample and marker offsets never move relative to each other;
exposed path segments stay unchanged. A fresh Start establishes
one common phase-zero reference at `hostNowNs() + 50 ms`; the actual epoch is the first cycle at or
after the safe lead time congruent to `reference + round(φ/2π · P)` modulo `P`.
Live phase edits stop/close/reopen the schedule with that epoch while cameras remain armed.
Each eye keeps its own period and phase against this common reference. The reference survives
phase, frequency, mode and geometry restarts (and follows controller
clock rebases); Stop/new Start resets it. Returning phase to zero restores the original
cycle phase against the saved reference. No external LED edge is
available in this protocol: this is a manual schedule offset, not external phase locking.

**Reverse and remembered settings.** **Reverse** adds 180° to `scan_axis_deg` for a named
pattern and wraps the result into (−180, 180]. For Fourier scans it rotates the DC and
harmonic vectors by 180° around the aimed center. Legacy `scan_invert` negates generated
angular offsets before triangulation and calibration, and the compass displays the resulting
effective axis. Each trajectory table retains its legacy inversion flag for triangle frame
direction, including retired tables' late pushes. `scan_mode`, the axis, legacy inversion,
preview gain, per-mode scan gains, `output_invert` and manual amplitude overrides persist in the
`["mirror-link"]` store document; scan/vergence engagement never auto-resumes from disk.
**Invert brightness** (`output_invert`, default false) independently swaps black and white
in the displayed L/R raster after rectification and any Alternating processing. It does not alter
geometry, camera pixels, capture/recording data, ring decoding or overlays. Projection
windows snapshot this presentation hint when opened or dragged, like their title and theme.
Sawtooth uses `R(θ + 90°)` so axis zero sweeps top-to-bottom (+angular y projects down).
The scan compass uses the same convention.

**Amplitude default and range.** Resolve each fovea's vertical FoV independently:
prefer its valid standalone intrinsic record. If absent, use the wide intrinsic
and that eye's calibrated optical magnification (or a valid stored optical zoom
override), through the same `deriveFoveaIntrinsics` model at neutral aim. For a
view height `H` and derived vertical focal `fy`, `fov.y = 2 atan(H / (2 fy))`.
Neither the target, steering pose, vergence, emitter distance nor the legacy
marker-distance-dependent scale enters this calculation. An unmeasured zoom is
not silently treated as 1. Direct intrinsic records describe their calibrated
sensor frame; legacy records have no ROI/binning origins to infer.

`fullSweepDeg = floor(0.9 × min(L.fov.y, R.fov.y) × 180/π)` and
`scan_amp = fullSweepDeg / 2`: amplitude remains half the total sweep (ellipse
radius). `scan_amp_max` is at least `ceil(2 × max(L.fov.y, R.fov.y) × 180/π)`,
retaining the legacy 2° floor and remembered amplitudes; existing controller
voltage clamps remain in force. Missing calibrated optical data retains the
0.5° default and 2° range fallback.

The default initializes both eye amplitudes only while no manual override
exists; redraws and range updates never reset authored profiles. Saved canonical
profiles take precedence over a stale legacy scalar amplitude. The internal
`scan_amp_manual` preference distinguishes new automatic defaults from manual
edits, so automatic defaults recompute across activations and app sessions.
Legacy canonical profiles without that provenance retain their explicit values.
Frequency-only profile edits leave automatic amplitude provenance unchanged;
an actual amplitude edit in either eye is remembered. Right-click amplitude
restores `scan_amp_default`.

**Drawn geometry.** `profilePath` uses `patternPath` for named presets and gives `SCAN_PATH_SAMPLES` (48) points for drawing: the
Ring as a closed loop, a ratio-0 Ring and Sawtooth as the open
segment −a → +a along the axis. Through the exact chain they become `scan_path` (volts per eye, clamped to
the controller envelope like every commanded pose) and, projected with `A2P.C` of the
center ray, `scan_path_px`. `profileWindowPaths` gives the EXPOSED stretch per marker
(`scan_window_px`, one polyline each, sampled at the path's density at the markers' own
pattern-relative times, unaffected by schedule phase — the APPLIED windows:
in the Timed fallback the equal, slope-clamped pulses of §exposure-windows, republished
on their own whenever the applied exposure moves: arm, retime, disarm).
`scan_center_px = A2P.C(A0 + pan)` is the path's center.
`scan_path_closed` says whether the renderer closes `scan_path` / `scan_path_px`:
closed for nondegenerate ellipses and custom Fourier paths, open for line presets.
Path, closing rule, windows and center go out in one telemetry patch. Uncalibrated
(no wide undistort), the px fields are empty / `{0,0}`; `scan_path` and its closing
rule remain available. Geometry is republished on inputs that move or reshape the
pattern, including aiming, vergence, per-eye profiles, windows and activation,
and never per tick.

**Direction.** The scan compass edits `scan_axis_deg` in the selected eye profile,
normalized to (−180, 180]. Synced edits apply to both eyes. Wide-view drags place
the shared target and finish with automatic vergence while idle.

**Sanitizing.** Pattern keys are normalized by their watches and the result written
back (`scan_amp` to [0, `scan_amp_max`] — non-finite → 0, `scan_ratio` to [0, 1],
`scan_axis_deg` normalized, `scan_phase` wrapped into `[0, 2π)` — non-finite → 0, every window through
`clampWindow`, a `scan_mode` outside `SCAN_MODES` (ellipse | zigzag | sawtooth) →
`ellipse`, including retired Triangle presets), so the drawer never shows a value the scan does not run. Windows compare with
a float tolerance (`sameWindowValue`, 1e-9 per end), so a clamp's ULP nudge
(§exposure-windows) is never written back as a "change".

## Scan lifecycle {#lifecycle}

`IndependentScanRun` is the only MirrorLink run engine. Start requires a calibrated,
leased camera triple and a bound controller with firmware **2.3.0 or newer**
(`v23Capable`) and a calibrated controller clock. Refusal touches no camera.

Start snapshots and arms each camera independently, builds one eye-only table per role,
and uploads both before either START. The two STARTs share one phase-zero reference;
each eye's epoch is the first safe cycle congruent to its own schedule phase and period.
Linked identical profiles therefore start aligned, without a different execution mode.
A window edit made during camera reconfiguration is reconciled before the table starts:
the Timed camera pulse must agree with the profile used to build that table.

All scan operations run on the existing FIFO. Live geometry changes coalesce at 10 Hz.
An edit restarts only the changed lane: STOP that clock, drain the old exposure while
retaining its originating table's frame listener, close the old table, re-arm that eye,
then upload/start against the original phase reference. The unchanged eye's clock,
camera timing and gain are not reconfigured. This path does not use atomic table swaps.
Edits made during a pending Start are reconciled at commit.

Full Stop issues **both STOPs before awaiting either exposure drain**. Marker listeners,
flip metadata and controller DAC ownership remain live through both drains
(`max marker pulse + 5 ms strobe margin + 50 ms host slack`). Only then are both tables
closed and the cameras' pre-scan timing restored. Failures in one STOP, drain or close
never skip cleanup of the other eye or the camera/preview-gain restore.
A queued cancellation or teardown prevents later STARTs.

Unexpected lane termination stops the whole run and latches `scan_blocked_kind = stopped`;
a failed Start latches `refused`. A lapsed controller clock is reported while the MCU
continues its existing schedule; an edit requiring restart stops until calibration recovers.
`scan_eyes.L/R` publishes each running profile's applied timing and own mismatch reasons.
The legacy `scan` readout uses Left's pattern timing with both cameras' applied values and
combined mismatch reasons. All running readouts clear on Stop.

## Exposure windows {#exposure-windows}

Source: `scan.ts` (windows → markers) + `exposure.ts` (camera timing; pure over a
`Camera`-shaped seam, unit-tested with a fake — `mirror-link-exposure.test.ts`).

**Nominal windows.** Ring exposes exactly one orbit. Snake exposes adjacent
rows in groups of `zigzag_batch_rows`, with zero selecting all rows together.
A group of m rows starting at k has a marker at k × S with width m × S − B.
Each group includes its internal turns, and ends before its trailing blank.
The controller supports up to 256 markers per period. In TriggerWidth
mode, the actual gate for batched exposures can extend into the dark
turns. Each edge extends by `min(delay, max(0, floor((B − 300 µs) / 2)))`.
The camera still requires at least 120 µs to release the trigger. This leaves the trigger spacing
and the mirror waveform unchanged. The final group can
be shorter in TriggerWidth mode. Timed mode requires equal groups.

For TriggerWidth, the batch control uses the lower of the available
free-running maximum and the positive frame-rate readback after arming.
The shortest interval between exposure ends must cover one camera period.
With a 7,584 µs row stride and 123.22 Hz readback the minimum is two
rows. A one-row tail also fails this check.

Above eight exposures the preview locates the strongest horizontal band
of each frame and retains that strip with optical margins. A signed 32-bit
rolling sum removes the old strip and both neighboring seam corrections
before adding its replacement. The sum stays reversible until final display
clipping. For unequal batches the second lowest of four startup samples
estimates ambient in full-exposure units, rejecting one short exposure.
Once flyback identifies the short tail, the preview scales the background to
its shutter width before subtraction. This optimization assumes a single
emitter and does not crop recorded data.

Snake uses a sliding window of the latest exposures and resets the assembly
when the frame cadence breaks. The preview accepts optical phase adjustments
only across flyback, based on the time remaining after the last shutter pulse.
This works even when a short last batch makes the wrap interval shorter than
an ordinary batch. Lock corrections belong to the running controller lane and
reset on restart, even when the compiled waveform is reused. The detector
requires two consecutive samples to establish flyback. Capture metadata
reports `applied_trim_ns` for the last observed controller cycle. A correction
acknowledged in that cycle first affects exposures in the following cycle.

`zigzag_ambient` defaults to true. For one
exposure, a 9×9 morphological opening estimates the background and isolates
compact spots. With two through eight exposures, ambient estimation uses the per-pixel
minimum after accounting for relative exposure. For two batches a 9×9
opening removes the narrow shared ridge from that estimate. Each adjacent
pair contributes the sum of its background-subtracted signals. With
enhancement off, the brighter original value plus the smaller corrected
contribution retains one background. Take the maximum across pairs per
channel, saturating to 8 bits. Order the rolling window by physical batch
when cadence resolves the flyback, including the oldest/newest boundary.
With indistinguishable equal exposures, evaluate all circular neighbors.
During warmup or ambiguous unequal exposures use the maximum, applying
spatial enhancement only for a complete stack with enhancement enabled.
The preview estimates residual attenuation across an exposure join. It
locates the crossover between neighboring green signals in 40-pixel groups,
fits a line to the subpixel crossings and rejects outliers. It compares
the join to its shoulders 6–10 pixels away and takes the median ratio
across groups. A common gain up to 2× applies to the pair’s signal across
RGB, interpolated along the fitted line. At least four usable crossings
and a measured central deficit are required. A very narrow band may lack
usable shoulders. The rolling sum retires the correction with its pair.
This affects only the preview. The original camera exposures are unchanged.

Sawtooth stores its
editable nominal window as `saw_window`, measured as a fraction of the actual
forward sweep. Authored Fourier paths retain `scan_window` as a fraction of
their own period. Fractional windows are clamped to
`0 ≤ w0 < w1 ≤ 0.95` and `w1 − w0 ≥ 0.005`. Markers use whole-microsecond
rounded edges.

**Control delay.** The nullable profile fields `snake_control_delay_us` and
`saw_control_delay_us` resolve separately from `telemetry.scan_control_delay_us`.
The default comes from `app/lib/mirror-timing.ts`: 5350 µs on the matching Duo
controller and fovea pair at 120 Hz LPF, otherwise 0 µs. The resolved delay
shifts the trigger within the pattern period while preserving pulse width.
The nominal window stays anchored on the scope and is independent of the
delay. Schedule phase shifts the trajectory and trigger epoch together.

**Camera timing.** Cameras take the window as `ExposureMode = TriggerWidth`: the trigger
pulse IS the exposure, so no exposure is written
per frame. Per fovea, on the lease's safe path, the per-camera config docs untouched:

1. `snapshotTiming` (reads only, before the trigger write — `arv_camera_set_trigger`
   resets TriggerActivation): `frame_rate_enable`, `frame_rate`, `exposure_auto`,
   `exposure`, and the `ExposureMode` / `TriggerActivation` / `TriggerOverlap` nodes (null
   when the model lacks one — the restore then skips it).
2. `enableHardwareTrigger(lease)` (TriggerSource Line3, strobe on Line2 as ExposureActive
   with the branch's measured `LineInverter = true`; `camera-trigger.ts`). A failed
   `LineInverter` write is reported as a warning, not a refusal.
3. `applyTriggeredTiming(cam, { pulseUs, preferTriggerWidth })`: `exposure_auto = Off`,
   frame-rate enable OFF (the trigger paces the frames; with the limit off the exposure
   ceiling only widens), then `TriggerWidth` + `TriggerActivation = LevelHigh` — or the
   **Timed fallback** when the model refuses either: `ExposureMode = Timed`,
   `TriggerActivation = RisingEdge`, `exposure = clamp(pulse of marker 0,
   exposure_range)` (min and max, read at the write). Neither mode → throws (refused).
   Either mode then sets `TriggerOverlap = ReadOut` where the model has the node (skipped
   silently otherwise, and a refused entry is not a failure): the next trigger may start an
   exposure while the previous frame is still being read out, so the sensor needs its
   readout time only between exposure ENDS.

Exposure mode is **per eye**. A Timed-only camera does not force its partner into Timed.
Its table uses that eye's applied, clamped marker-0 exposure for all its markers, keeping
pulses inside their slope and reporting unequal windows, clamp or overrun mismatches.
TriggerWidth cameras retain each marker's own requested pulse.

Each camera's limits are read after applying triggered timing. Frequency is checked
against that eye's maximum frame rate. The minimum circular spacing between exposure
**ends** is checked against that eye's sensor readout time (or the frame-rate fallback).
One camera's readout time never constrains the other camera's independent lane.
Triangle flip tolerance is also computed from that eye's own period and marker edges.
Mismatch reasons remain visible per eye while the requested scan runs.

Exposure delay moves only trigger edges, wrapping offsets through the table without
shortening pulses. Schedule phase moves mirror and exposure epochs together. Neither
changes a marker's rising/falling identity: anchors use the mode, inversion and marker
metadata retained with the table that produced the push, even during an old exposure's
completion drain. Stop restores the saved timing through the leased reconfiguration path
before clearing triggers. Blackfly S rejects disabling triggers in TriggerWidth mode.
The override never changes camera configuration documents.

## Gain override {#gain}

Source: `gain.ts` (pure over a `Camera`-shaped seam, unit-tested with a fake).

Gain values remain shared **per pattern**, rather than per eye. `preview_gain` drives both
foveas while idle/targeting; `scan_gains` holds per-pattern values. Each
running eye applies its own active pattern's entry before its trajectory START. Different
patterns can therefore use different gains. An edit to one lane reconfigures only that
camera; an explicit shared pattern-gain edit applies to the eyes using that pattern. Every stop,
abort or failed start restores preview gain. Editing an inactive profile never changes the
camera currently in use. `gain` remains a compatibility alias for the effective profile.

At activation each eye's gain/auto mode is snapshotted. Missing profiles seed from the live
L camera (legacy shared `gain` migrates into all profiles); the shared range is the
intersection of both cameras' ranges. Applied values clamp to that range and update their
profile. Writes use `lease.reconfigure` on the timing FIFO, force `gain_auto` Off, and never
write per-camera configuration documents. Teardown ignores late profile writes and restores
the pre-session gain and auto mode after exposure timing. Mode and profiles persist through
the store authority, independently of session engagement.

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
terminates only that worker and disconnects only that input. Legacy `ring_reader` and `ring_view` writes update both eyes for
compatibility, and explicitly carried legacy reader settings migrate on
activation. Each role receives its own applied profile, mode, debug setting and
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
revisions or modes. Rebinding an eye invalidates only its generation. A triangle
flip-source change rebinds only the affected eye. A global rectification swap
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
scan scope. The scope uses frozen scan metadata, including the applied
voltage trace and exposure markers from the confirmed scan. Native inspectors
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
STOPPING THE SCAN clears it (as does a run the controller ended, disposing the node, and
`idle()`): the readout describes a frame exposed along the scan path, and free-running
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

The L/R main views bind, at pipe rate, `flipPipes[side] ?? rectifyPipes[side] ??
nodeId.convert(serial)` (the renderer reads the state, never builds a pipe):

- **Rectify** (`state.rectify`, default ON). While the triple is leased AND calibrated
  (`t.undistort`) AND `rectify` is on, the session advertises one homography undistort
  pipe per eye (`advertiseHomographyUndistortPipe(undistortSeam, lease.camera)`,
  `camera/<serial>/undistort`, chained on that eye's convert) and publishes
  `state.rectifyPipes = { L, R }` (null otherwise). The warp is the mirror's NOMINAL
  pointing direction — the scan CENTER pose, no scan offset: `H_side =
  conv.A2H[side](centerAngles()[side])`, exactly `center_pose.H_L/H_R` of §capture. A frame
  that integrates a scan window has no single instantaneous pose, so the instantaneous one
  is never used. ONE sample per side is pushed (`pushHomography(pipeId, hostNowNs(), H)`):
  no feeder, no mirror history — the brick's ParamRing holds the newest sample for every
  later frame. `pushNominalH()` rides `publishScanGeometry()`, so every input that moves
  the center pose (steer, direction edits, verge, shift, baseline, a vergence write-back,
  disengage) re-pushes; an H equal to the last one pushed is skipped (a pattern-shape edit
  pushes nothing). The `rectify` watch builds / retires live on the scan op chain
  (idempotent, a no-op without a triple; activation builds from the state). A toggle takes
  the fovea consumers off first (ring reader, flip bricks), swaps the pipes, then re-attaches
  them to the new source; OFF is consumers-first: `rectifyPipes` → null, the reader and the
  flips let go, then the pipes retire. A failed flip rebuild there stops a running scan
  (`flip pipe rebuild failed: …`).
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
uncalibrated) and is the ONLY steering surface; no display worker, no
stereo/composite/heatmap bricks. Overlays on the center view, all in wide px:

- the target dot at `telemetry.target` (center theme color),
- the scan PATH — `telemetry.scan_path_px` as one SVG path, CLOSED iff
  `telemetry.scan_path_closed` (closed for a Ring with `scan_ratio > 0`, Snake, or a custom Fourier path) — the flag is published WITH the path, so the renderer never pairs an old
  path with a new mode's rule and never derives it from `state` — dashed and faint
  while idle (a preview), solid while active; on top of it each `telemetry.scan_window_px`
  polyline (one per marker: the EXPOSED stretch) at twice the stroke and full opacity,
  dashed with the path while idle. Empty uncalibrated, nothing drawn,
- per-eye markers at `L_PX`/`R_PX`, projected from the CENTER pose (`A2P.C ∘ V2A` of the
  offset-free volts, shift included), not the instantaneous scan pose — they show where
  each fovea is aimed, and separate with the verge/shift. Hidden uncalibrated ({0,0}).

The position pads draw the scan path with a stable center marker. `telemetry.volt` is
the commanded pose while idle and the path's CENTER while scanning (sampling the path at
the 30 Hz telemetry throttle reads as random flicker, not motion), and
`telemetry.scan_path = { L, R }` carries the commanded path in VOLT space —
`SCAN_PATH_SAMPLES` points per eye through the trajectory's own chain (offset →
`inverseTriangulate` + shift → `A2V`), which the renderer closes into a loop iff
`telemetry.scan_path_closed` (the center view's rule), drawn with `Line2D` (faint idle,
solid while active). It is republished on
every input that moves or reshapes the path (steer, every pattern key,
`verge`, `baseline`, `shift`, a vergence step's write-back, activation) and
never per tick. The path is empty without a leased triple. Each pad steers its
own eye with absolute or relative input. Releasing it leaves the independent
aim in place.

Below the center tile, after the ring controls: ONE button whose label swaps Start Scan / Stop Scan (the row is a
GRID with a fixed 9em first track, so neither the label nor the status text can move or
resize it; label tracks `telemetry.scan`; disabled until `ready`, dimmed in place while a
start/stop round-trip is in flight; solid `--accent` fill idle, solid `--danger` while
scanning — emphasis is a FILL, never a border, and both pairs clear AA) and
a compact status span — `mode · hz · period · windows` while active (the period is the
TRAJECTORY period, T or 2T; each `ScanTelemetry.windows` entry as `start–end` ms within
it, joined by `+`; a trailing `· timed` on the `Timed` exposure fallback), `idle` /
`idle — refused` (`scan_blocked_kind` `refused`) / `idle — stopped` (`stopped`, §lifecycle)
otherwise. Warn-toned on `mismatch`, on a run whose
`perf.trajectory.pushes` show failures and no OK push, on `perf.trajectory.stalled` (no
OK push for two periods — a trigger that stops answering mid-run, after good exposures;
the `title` then says no exposure has completed for two scan periods — or, for a run with no OK push at all, that none has completed this run), or on a refusal or a stop. The `title`
carries, on a mismatch, the NEUTRAL lead-in "Exposure mismatch — " (not every reason is a
camera limit) followed by
`ScanTelemetry.mismatch_reason` with no second colon — or, with no reason, "the cameras
cannot take the requested window" — then the `Timed`
fallback note and the applied per-eye exposure — `exposure = trigger pulse` (the window's
length) on a TriggerWidth eye (the scan's `exposure_mode`, or a mixed rig's eye whose
`exposure_us` is the TriggerWidth 0), the applied ms on a Timed one — and the `max frame
rate` per eye (the camera's readback limit); then, while stalled, the stall
sentence; then the `perf.trajectory` bookkeeping (pushes ok / timeout / busy / other, last lateness, and in
triangle mode flipped / unmatched / `skew_us` per eye — "—" for an eye whose `flipped`
count is 0, so a never-matched eye does not read as a perfect 0 µs — and
`flip_tolerance_us`) — or, idle, what Start would run (its period from
`scanDefinition(profile).periodUs`, then rounded — never from the rounded
readout), or the blocked reason followed by "Press Start to re-check." (the block is
latched, §lifecycle) — the suffix is skipped when the reason already says how to recover
(contains "press Start": the lapsed-clock stop). The OK-toned `Timed` hover gives the same per-eye exposure. The row is a PLAIN div, never a
`<label>`/ConfigEntry: a label would forward a status-span click to the button and
toggle the hardware override; the button's own explanation rides the ROW's `title`
(a disabled button suppresses hover). The drawer carries FOUR columns (nested
`HorizontalDivision`s, ≈ 0.20 / 0.23 / 0.27 / 0.30 — the two right columns carry the
longest strings: the window readouts, the frequency readout and the status line): the
mirror controls (Verge Distance, Vertical Shift); the vergence loop — the Auto Vergence
toggle with its status FIRST (the thing you press and the thing you read, above the knobs
that tune them), then the SHARED tuning block (Pan / Depth / Vertical PID groups, each
with a one-line hover on its heading and a `faArrowRotateLeft` reset, plus Min Match
Score) — the SAME groups, keys, defaults, ranges, per-term hovers and reset glyph as
Disparity Scope's, out of `@lib/vergence/tuning`; the **Scan Pattern** pane
(`ScanPatternPane.vue`, below); and Preview Gain, Scan Gain, the Ring Reader toggle,
the **Rectify** toggle (the Ring Reader row's Off | On
`SingleSelect` on `rectify`, disabled until `ready`; its hover appends "Unavailable: no
calibration; views show the raw image." while it is on, `ready`, and `rectifyPipes` is
null) and a
Status row. Scan Gain follows the selected mode; Preview Gain applies during alignment. The §ring-views
strips are NOT in the drawer — they live under the center tile.

The Scan Pattern pane edits the selected eye’s profile. The session applies changes to
the corresponding trajectory (§actuation). **Frequency** shows two decimal places and
uses 0.10 Hz steps, or 0.01 Hz with ⌘/Ctrl. **Schedule phase** is a circular `ScanDial`
with zero at twelve o’clock, increasing clockwise. Its readout shows radians to three
decimal places. Arrow keys adjust by 0.01 rad, or 0.001 rad with ⌘/Ctrl. Home and
right-click reset to zero.
Each eye's segmented selector offers **Ring | Snake | Sawtooth**. Selecting a
named mode clears the custom Fourier path. Edits mirror to the other eye while
linked. Ring shows orbit frequency, camera FPS, and a fixed exposure of one
orbit. Snake shows its derived **Frame period**, **Rows**,
three duration sliders with adjacent numeric inputs, X/Y amplitude, and
whole-row and fine phase dials. **Batch rows** enables **Rows per exposure**
and displays the effective exposure count. **Ambient enhancement** controls
background suppression. Sawtooth's scope supports resizing or translating the nominal forward
window within the sweep: ←/→ steps by 0.1% of the period (1% with Shift).
Its commanded voltage trace and the applied timing remain available alongside
the nominal window. Snake and Sawtooth expose a **Control delay** slider with an adjacent numeric input and a
**Calibrated** reset that writes null for the selected mode.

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
drag hands the loop a new starting point; `holdDof` suspends the write-back for the length
of the drag so a fully-controlled slider cannot be yanked out from under the pointer, and
the release re-seeds both controllers from the final values. The release is caught on
WINDOW `pointerup`/`pointercancel`, not on the wrapper: RangeSlider tracks its drag through
a window listener and never captures the pointer, so a release outside the slider would
otherwise leave the hold latched. The disengage flush forces the write-back past the hold,
so a stuck hold can never make the pose jump.
Every slider carries a `title`. Both gain controls declares NO `neutral` — a stray
right-click must never slam a live camera to range-min, and its `title` says so — and it
is disabled (readout `—`) until `ready` with a non-degenerate `gain_range`; its `v-model`
proxy CLAMPS on read and refuses writes while disabled. No explanatory text anywhere —
hover tooltips only.

## Actuation {#actuation}

MirrorLink uses two independent MCU trajectory lanes (`CMD_TRAJECTORY`, protocol 2.3.0).
`compileEyeScanWaveform` compiles each profile through the exact angular-offset →
triangulation + shift → calibration → voltage clamp chain via `compilePeriodic`.
`assembleEyeScan` attaches exposure timing and marker identity to the cached waveform. Left tables set `leftOnly`; Right tables set
`rightOnly`. Each marker addresses only its originating camera. The firmware clocks each
lane independently and permits simultaneous captures only for disjoint camera masks.

The controller node admits two disjoint eye owners and rejects overlapping or full-pair
owners while either eye is leased. Idle position inputs stay held while any lane runs.
`stop(true)` retains that ownership until close, so a completed STOP cannot steer mirrors
to the idle pose during the final exposure drain. The input resumes only after all held
lanes close. Disconnect detaches both handles; no automatic re-upload occurs.

Geometry edits use the lane restart lifecycle above, preserving the common reference and
leaving the other lane's clock and camera untouched. Old exposure pushes remain routed to
the old built profile until its completion grace ends; no current drawer value is used to
reinterpret them. `perf.trajectory` retains aggregate push, flip, lateness and stall counters;
`scan_eyes` carries the independently applied timing/readout details.

The firmware's legacy combined-camera trajectory and atomic-replacement protocol remain
available to other clients. MirrorLink does not select them as a synchronized alternative.
The original single-table/atomic-swap implementation notes in the design brief are
historical, rather than the current MirrorLink state machine.

## Legacy Triangle flip {#triangle-flip}

Triangle is retired as a named operator preset. This section describes the
legacy execution path retained internally.

The triangle can expose one frame per sweep. Falling-sweep frames are vertically flipped
before the L/R views and ring reader see them. `markerFlipped(mode, P, marker, invert)`
uses the marker’s sweep identity, with a midpoint fallback for legacy markers. Legacy
`scan_invert` swaps the direction flags. These flags follow the sweep across schedule phase
changes and axis rotations. Each table's flag
is retained for late pushes during its completion drain. Both the anchors and `flipEdges` (hence the
tolerance) use it. The sawtooth sweeps one way only and builds no flip bricks at all. The vertical flip is what was asked for, and
it stays. For the record: the geometrically exact reversal of a falling sweep is a
reflection across the line PERPENDICULAR to the scan axis through the center (it maps the
+a end onto the −a end and leaves the cross-axis alone); the vertical flip equals it only
for a VERTICAL scan axis (θ = ±90°). At any other axis the flipped falling frame is a
mirror image of the rising one about a different line — a later refinement, not this
change.

**Bricks.** While the triangle scan runs on a leased triple the session builds ONE native
`FlipStream` for each eye whose own active profile is triangular ([core-streams §flip-stream](../orchestration/core-streams.md#flip-stream)) through
`createFlipPipe(flipSeam, source, sourceSpec, nodeId.flip(serial),
{ toleranceNs, anchorFrom: trajectoryNodeId() })` — `source` the §views RECTIFY pipe while
it exists (FlipStream resolves an undistort source like a convert one), else
`nodeId.convert(serial)`: the pipe
`camera/<serial>/convert/flip` is advertised with the SOURCE pipe's own spec BEFORE the
brick attaches (a failed attach un-advertises it again). `sourceSpec` is the broker's own
record of the advertised source pipe (`broker.connect(source).spec`, connected just long
enough to read it); `cameraPipeSpec(camera)` — the shape the convert pipe (and the rectify
pipe) is advertised with — is the fallback when that connect fails. A `rectify` toggle while
the bricks exist retires and rebuilds them on the new source (§views). The session registers NO graph rows for the
bricks: `Topology.report()` reports each as a native kind-`flip` row with its `frame` input
from the source pipe and — through `anchorFrom` — its `anchor` input from the trajectory
node `controller/trajectory`; their meters come from core's `flipProbeAll()` probe, already
registered by the orchestrator. Then `state.flipPipes = { L, R }` (a `s.setState`, like
`undistortPipe`) and an existing ring reader is rebuilt on the flip pipes. In ellipse and
sawtooth mode nothing is built and nothing is copied. Without an injected flip seam the triangle scans
unflipped, with one warning.

**Anchors.** Every OK marker push becomes `{ tStart: f.tExposure, tEnd: f.tExposure +
pulse_us·1000, flip: markerFlipped(mode, P, marker, tableInvert) }` — BOTH exposure edges, `pulse_us`
and the flag that marker's in the
spec of the table that pushed it (§actuation: scored by `f.trajectoryId`) — pushed to both
bricks FIRST and synchronously in the push callback — no await, no other work before it.
Failed pushes (timeout, busy) exposed no frame and push nothing. Both edges because which
instant the Blackfly S stamps a frame with (exposure start or end) is not documented here:
the brick matches either.

**Matching.** The brick flips a frame iff the anchor with an EDGE nearest its timestamp,
within `toleranceNs`, is marked `flip` (matching against `tStart`/`tEnd`; owner-applied
trusted host-ns on both sides), and reports the matched frames' mean signed (frame stamp −
matched edge) per probe as `matchedSkewNs` → `perf.trajectory.skew_us` per eye (kept from
the last probe that matched anything). Near 0: the camera stamps the edge it matched; near
±pulse: the other one; anything else is a clock-alignment problem — the bench reads it.
Because the brick matches EITHER edge, the ambiguity that matters is the gap between the
EDGES of markers of different flip — the next marker's start minus the previous marker's
end, circularly (`minFlipEdgeGapUs`; with the default `[0.05, 0.95]` windows it is
`0.1 T`, not the `T` between the marker starts), computed from the markers as the MCU runs
them (`flipEdges`). The tolerance (`flipToleranceUs`, scan.ts) is `0.4 · min(T, edge
gap)`, FLOORED at 1 ms (room for the host↔camera clock alignment) and CAPPED at
`0.45 · edge gap`. The cap is the guarantee: below half the gap, the two flip classes'
match bands never meet, so a frame stamped within the tolerance of ITS marker's edge is
more than the tolerance from every edge of the other flip — it can never be mis-flipped,
and if its own anchor is late it is unmatched (passes unflipped) instead. A frame stamped
farther than the tolerance from its own edge has no such guarantee. When the floor
exceeds the cap — an edge gap under ~2.2 ms (the defaults at 100 Hz: a 1 ms gap) — the
cap is used and `scan.mismatch` names "exposure windows too close for reliable flipping at
this frequency"; the scan still runs. `perf.trajectory.flip_tolerance_us` shows the value in force. The
brick takes it at attach, so a restart with a new sweep time rebuilds the bricks. A live
window change rebuilds them only when the tolerance in force is UNSAFE or STALE
(`flipRebuildNeeded`, scan.ts): tighter when it exceeds the new cap (`0.45 · edge gap`),
wider when it is below the 1 ms floor while the floor fits under the new cap (windows
dragged close and apart again), or below half the new tolerance. In between the bricks
keep their value — `flip_tolerance_us` shows it — so dragging a window does not rebind
the views and restart the ring worker on every throttled replace; the "too close"
mismatch follows the rule for the new windows, not the brick. `flipped` / `unmatched` ACCUMULATE
across such rebuilds within one scan (a retired brick's final counters fold into the
run's); only a new `startScan` resets them.

**Late anchors.** The brick NEVER holds a frame back: a frame it processes before its
marker push arrived passes through UNFLIPPED and counts as `unmatched`. Normally the push
(sent when the strobe falls, at exposure end) beats the frame (readout + USB transfer), but
not under load — hence the synchronous anchor push. `perf.trajectory.flipped` /
`.unmatched` carry the bricks' counters (probed at the telemetry throttle), and when the
unmatched share of `flipped + unmatched` over the last two periods (at least 500 ms, and
at least 8 frames) exceeds 5 % the session warns ONCE per run: "falling-sweep frames
arriving before their marker push — they are shown unflipped".

**Retire** (stop, a switch to another mode, idle, a rectify toggle) runs consumers first:
`flipPipes` → null (the views fall back to the rectify or raw convert pipes), the ring
reader lets go of the flip pipes, each brick is probed one last time and detaches +
un-advertises, and — outside the teardown drain — the reader re-binds the fovea source.
Every step is best-effort (failures reported
once as "flip pipe retire incomplete: …"), so a stop always reaches the camera restore. The
RAW capture / recording pipes are never flipped (§capture).

## Recording {#recording}

capture-recorder-everywhere: the title-bar record button writes the raw L/C/R streams
through the shared `@orchestrator/raw-recording` facility (`recorder/mirror-link`; no
per-frame fovea binding — a scanned frame has no single pose). `busy()` refuses a
mid-recording drain.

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
mode, Timed duration or TriggerWidth marker widths, commanded nominal pose,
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
`mirror_link` block — `scan`
(the applied timing, null when idle), `pattern` (`mode`, `axis_deg`, `amp_deg`, `ratio`,
`windows`, `phase_rad` — what the trajectory is built from), `ring` (the last per-eye readout: fitted
circle, chip arc, reason), `shift`, `verge`, `baseline`, `target_angle`, and the
center-pose volts/angles/`A2H` matrices for reference — so a saved frame explains itself.
Raw capture and recording use the original camera frames. Alternating
processing applies to displayed-frame captures through their rendered source.
`scripts/ring-debug.py <image>` reads both.

OBSERVE-ONLY — no camera write, no allocation on the shot path. Nothing in a shot calls
`lease.reconfigure` or any camera setter (the native raw brick subscribes to the
camera's EXISTING `Arv::Stream`), so the exposure override is untouched. The raw L/R pipes
are PRE-ACQUIRED at activation with `CAPTURE_RING_DEPTH`: `rawPipes.acquire` on a 0→1
transition advertises the pipe — allocating a depth × full-depth-frame SHM ring — and runs
the native attach, both synchronous on the orchestrator loop that also delivers the
trajectory pushes and the flip anchors (§triangle-flip). Per shot that cost would stall the
loop for tens of ms and late anchors would leave falling frames unflipped; pre-acquired, a
shot only bumps the refcount and opens the consumer gate. The producers stay parked until then, so this costs nothing while idle.
`telemetry.perf.tickGapMs` meters the pacer's own tick interval, so any remaining stall on
the orchestrator loop is visible on the rig instead of inferred.

Exclusivity, as everywhere: a capture in flight refuses `startRecording`, a recording
refuses a shot, and `busy()` names either. The drain awaits an in-flight capture before the
recording drain and the lease release. **Reset Sub-app** uses the same busy
check, reopens the app with a fresh session and clears the entire MirrorLink
preferences namespace after its old writers exit. Calibration and camera
configuration remain in their shared stores.

## Teardown ordering {#teardown}

Resource-scope defers, registered in REVERSE of the drain (LIFO): `scanAllowed` off (no
queued start may arm or START any more) and `stopScan` FIRST, on the live leases and while
the idle position input is still open (STOP + close the trajectory — the node's
`resumeInputs` hands the DAC back to that input, so the mirror returns to the center →
retire the flip pipes, `flipPipes` → null → timing restore then `disableHardwareTrigger`
per eye, §lifecycle) + the gain restore → stop the pacer and close the JS position input →
`triple = null` / `ready: false` → await
the recording drain → dispose the vergence loop if engaged (both match workers → the pid
node → wiring → its pipe connections → the needle/strip scale and slice producers) →
dispose the ring node if one exists (worker → wiring → its L/R pipes) → retire the
§views rectify pipes (`rectifyPipes` → null, then detach + un-advertise; no feeder to stop,
and no consumer is left) → retire the C
undistort producer + drop the serial taps → release the leases LAST. During the drain the
flip retire does NOT rebuild the ring reader on the raw pipes (the reader is disposed a few
steps later anyway); a `stopScan` command does. The ring node's and the vergence loop's
pipes are the session's ONLY pipe connections (the renderer binds every view, the recorder
node connects its own raw pipes). Disengaging the loop FLUSHES its integrated
`verge`/`v_shift` into the sliders and folds `pan` into the target ray first, so the pose
the mirrors hold is bit-identical across the transition (§auto-vergence).

## Rig pass {#rig}

Hardware-gated checks (`docs/spec/controller/rig.md` "MirrorLink scan pass"):

- **Path.** The realized path vs. `scan_amp` / `scan_ratio` / `scan_axis_deg` across
  5/20/50/100 Hz (mirror LPF roll-off); ratio 0 traces a line along the axis; editing the
  scan compass turns the selected eye's path about the center.
- **Trigger rate.** Check the limit against triggers per second. Ring takes
  one frame every two orbits. Sawtooth takes one frame per period. Snake takes
  one exposure per batch and assembles one image per period.
- **Exposure window.** On a scope, the strobe (ExposureActive) width matches each marker's
  `pulse_us` (TriggerWidth) and starts `t_offset_us` into the period; the exposed stretch
  matches the applied marker and configured control delay.
- **Ring.** At 50 Hz orbit frequency, confirm a 20 ms strobe once per
  40 ms frame period. Changing the old exposure window must leave the strobe
  width and placement unchanged.
- **Timing.** `perf.trajectory.lateness_us` within tens of µs; restore leaves Manage
  Cameras' values byte-identical (ExposureMode / TriggerActivation / TriggerOverlap
  included).
- **Live edits.** A burst of steer / slider / axis edits while scanning restarts only the
  changed lane, at most once per 100 ms (the latest edit wins); a failed restart activation
  restores the camera gain.
- **Sawtooth.** One frame per period, all swept the same way; the LPF's step response
  (the physical retrace) settles within the default 5 % lead (the frame's start shows no
  smear back toward −a). At 100 Hz (a 0.5 ms lead) widen the lead if it does not.
- **Phase.** Turn the schedule dial through zero in both directions. Check that the mirror
  and trigger epochs move together against the original reference. Adjust the mode’s Control delay to compensate mirror lag.
- **Rectify.** With `rectify` on, a fovea view aimed at a wide-view feature overlays it in
  orientation and scale (the `A2H` direction is an open question from
  `homography-feeder.ts` — verify it is not the inverse); a steer re-warps; toggling is
  glitch-free while scanning.
- **Teardown.** Leaving the app mid-scan returns the mirrors to the center pose.
