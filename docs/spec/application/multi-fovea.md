# Multi-fovea — developer behavior spec

## Rolling tour {#rolling-tour}

**Tracking - Multi** starts a rolling tour as soon as the calibrated cameras
and controller are ready. A second workspace adopts the running tour.
Motion tracking is a property of each target and can be changed during a tour.

**Center Wide** always shows the full center image. The desktop settings
panel stays 420 px wide. When the space to its left reaches an aspect ratio
of 4:3, the targets move into a 160 px column next to the settings and
the camera gains the height of the target row. In narrower layouts the
targets remain below the frame. A live 4:3 crop fills each card. The target
number, mode, tracking status and remove button sit over the image.
The list scrolls independently of its actions.

### Automatic targets

**Auto select** starts off. Its settings apply a 50 Hz base code rate and
stereo capture by default. In mono the selector chooses a reachable eye,
balancing assignments. Changing the eye default affects future detections.
Changing the base code rate updates all managed targets following the base.
Use the reset button beside a target’s code rate to clear an override.

A worker examines Center Wide at most ten times a second. It classifies
compact bright spots as ring targets and elongated emitters as linear scans.
These are shape estimates. The selector does not check transmitted bits.
Two consecutive observations confirm a candidate. A confirmed tile survives
four missed samples. The fifth miss retires it. Manual targets keep their
place in the eight-target roster and matching manual scans within 12 wide
pixels suppress duplicates. Switching the selector off retires its tiles.

Managed tiles use the live tracker between detections. The detector corrects
drift and estimates the perpendicular sweep in calibrated angular coordinates.
A median over three axis estimates and a one-degree dead band suppress jitter.
The selector owns movement, program choice and deletion. Each tile starts
with phase set to zero. Operators can adjust phase, code rate, amplitude,
camera settings and vergence. Amplitudes scale down when an increase in code
rate would exceed the estimated slew budget. Recording preserves the resolved
program and managed status.

### Mirror paths

Two independent trajectory buttons follow the wide camera controls.
Hover previews a path and click toggles it. Both start off. While either
is visible the renderer requests `mirrorPaths` on visit, skip and roster
changes, with at most one request in flight. The session keeps the latest
started visit per target. A skip clears that target and a roster update
clears the previous tour. Each active mirror’s command samples include the
transfer and scan. The overlay projects angular knots directly into the
undistorted wide camera model. A held eye contributes no line during a
monocular visit. Consecutive visits render as separate polylines.
Dashes march in command order. Hovering a card temporarily overrides the
selected target for highlighting. Each eye uses its own scheduled pulse
boundaries, including the exposure offset. A stationary exposure is marked
with a circle. The XY and voltage panels use reported strobe times.

Hovering a target tile highlights the box and its gallery group by ID.
The connector follows horizontal, vertical and 45° segments. Hover does
not change selection, gallery focus or the active streams.

The sidebar title shows the selected target number in its assigned color.
The Center Wide header shows **LPF** when dynamics telemetry is available and
**Loop rate**, the complete passes per second from consecutive pass starts on
the controller clock. It includes mirror transfers, camera recovery and
waits between visits. The code rate controls the length of a single scan.

The sidebar always shows the selected target’s matched frames above its controls.
Both 4:3 slots keep their dimensions. An unassigned eye shows **Fovea Unused**
over the frame hatching. With no selection, both slots clear. Hovering a
different target changes the path highlight and leaves the frames in place.

The read-only **Mirror paths** panel requests `mirrorLoop` once per pass
when visible. The loop spans consecutive pass starts on the controller
clock and includes the held voltages between visits. Each trace contains
the commanded X and Y voltages. The highlighted sections use the camera’s
reported strobe edges. Samples that bracket these edges survive display
decimation so interpolation uses the original segment. A stationary
exposure renders as a point. A target under the pointer takes precedence
over the selection. Editing or reseeding the roster discards incomplete
passes. The XY pads stay visible. Expand **V / t** below them to see both
voltage plots on the same time scale.

### Editing the roster

**Add** creates a selected target at optical center. Click a numbered box or
its live crop to select the target. Click the selected tile again to clear
selection. With nothing selected, a click or drag in **Center Wide** creates
one fixed stereo target at the pointer. With a selection, dragging moves
that target. Both gestures respect the calibrated steering limits.

During a drag, the editor sends a temporary aim for one target and revision
through `steerRolling`. It coalesces pointer samples and refreshes a stationary
hold. The controller finishes accepted visits. The planner samples the latest
aim at the preparation deadline for the next visit and keeps the entire scan,
transfer and exposure schedule together. A stale upload can be discarded
before it enters the queue. The next transfer starts at the accepted endpoint.

The dragged target’s tracker disarms and stereo feedback pauses. Manual
exposures carry a steering flag and route to the matching sidebar and gallery
views. The recording journal retains the commanded aim with the visit.
Release commits the final position or patch in one roster edit. Cancellation
or 750 ms without a refresh restores automatic operation at the saved position.
Numbers and colors stay with targets through reordering. **Reset** restores
the example targets in the slots left free by automatic selection. Removing or disabling the last active target lets
accepted visits finish and suspends new exposures until a target is enabled.
The wide feed and recording stay active. The floating toolbar and
the editor share motion tracking and program selection. The toolbar fades
when the pointer leaves and contains no frame previews.

Use the title-bar recorder for any part of the run. Placement, ordering,
program changes and inspector values all update the same live target list.
While the app is submitting an edit, later changes coalesce into the next
update. A rejected edit leaves the accepted configuration running.
The title bar error tray receives failures and warnings. Identical skip reasons
are reported once per target until it resumes or changes. The full phase,
pass, visit and skip counters remain available through session telemetry.
Reserved visits can finish with the previous revision. Order and additions
take effect in the next unfrozen pass. Use the
recorded target ID and revision for attribution. Display numbers can be reused.

### Order and phase

The live application's `auto_reorder` setting defaults to true. At a pass
boundary the planner compares list order against up to two rounds of pair
swaps. It minimizes the projected finish time using camera recovery, upload
availability and phase waits, then the angular distance of the more heavily
moving eye on each transfer. It uses the current aim estimates and nominal
transfer times. New measurements and hardware slew checks can change the
actual duration. The search is bounded and can miss the global optimum.
Each enabled target gets one slot. With automatic ordering on, targets
that missed an earlier pass move ahead of those served more recently.
Only accepted reservations count toward service. With duration as the first
metric, two automatically tracked strips alternate. A significantly displaced
staged aim can be replanned once per pass after a confirmed discard. Setting the switch off keeps list order
from the next pass. The UI keeps its list order in both modes.

The controller run origin, code rate and schedule phase define the linear
scan clock. Each strip deadline is rounded to microseconds from the run
origin. Rings use the earliest available shutter time and cover one full
turn. Ring phase sets the local orbit bearing. Automatic ring timing can
rotate the orbit to join smoothly without delaying the shutter.

The planner uses time between the previous motion and the next waveform
for the approach when the target prediction covers the transfer. The host
can upload the next trajectory into the free bank while the current scan
runs. An independent emitter needs its own clock alignment.

### Independent mirror timing

A stereo target synchronizes the two mirrors. Between stereo targets, each
mirror follows its own sequence of monocular visits. For example, after a
stereo object, the left mirror can draw a ring while the right approaches
and scans a strip. Each camera keeps its own exposure and recovery deadlines.
The strip still waits for its signal phase. The ring can start earlier.

The sidebar derives **Stereo**, **Mono** and **Off** from `enabled` and
`eyes`. Choosing **Mono** sets `autoEye` and disables both eye switches.
Turning off **Auto** keeps the assigned eye. Disabling one eye in **Stereo**
enters manual **Mono**. Transferring to the unused eye changes `eyes` in a
single edit. Disabling both eyes sets `enabled` to false.

With automatic assignment, `eyes` records the camera actually assigned.
Both the editor and the session apply the same assignment
rule. For each group between stereo visits, enumerate the reachable choices
and minimize the longer camera workload, charging 2 ms for each reassignment.
Manual assignments contribute to that workload and stay fixed. With automatic
ordering and a single stereo visit, the two ends of the list form one group.
This estimate uses the local scan and shutter durations. The trajectory
planner resolves transfers, phase and camera recovery after assignment.

The planner combines the sample times from both paths and interpolates
each drive command at those times. A camera can finish and start another
visit while its partner is still exposing. The next stereo visit needs both
mirrors ready. If the combined path exceeds the controller's sample, time
or marker budget, the remaining visits continue in a later upload.

Each trigger belongs to a logical visit. The controller orders triggers by
start time and reports the actual strobe edges. Completion order can differ
from trigger order. Use the bank and marker mapping in the recording to
identify the target and camera, even when two triggers share a timestamp.

### Angular trajectories

At a queued handoff the planner carries each eye's angle and angular velocity
into the successor. It builds
transfer, scan and brake curves in radians. Ring entry blends the center
transfer with a forward arc. A quintic speed ramp joins the arc to the
constant-speed scan with matching position, velocity and acceleration.
When no successor is ready, the finite trajectory brakes to rest. A fixed
object ends with a 2 ms guard so the controller can finish the shutter cycle.

The compiler maps the angular curve through the per-eye calibration and
subdivides it to meet the controller's voltage interpolation tolerance.
Voltage and slew checks can reject a path or lengthen a transfer. The
recording retains the actual visit order, `autoReorder` flag, trigger times
and `angles.left` and `angles.right` in radians alongside each voltage knot.

Mix up to eight fixed and tracked targets. Switch each camera on or off
beside **L** and **R**. Turning both off pauses visits for that target.
An unused eye keeps its settings and disables its controls.

Each target starts with linked camera controls. Unlink to edit either side
independently. Relinking copies the most recently edited side to its peer.
Each fovea uses the lowest gain requested by any enabled target that uses
that eye. An automatic target requests the camera minimum and derives its
digital boost from recent matched preview samples. Gain is fixed for the
lifetime of each queued visit. Only changes to the physical minimum require
the executor to drain the outstanding exposures and readout. The journal
records these configuration changes as `camera-gain`.

The packed BayerRG12p preview path shares the recording tap. Each renderer
uses one worker per eye. The worker interpolates the Bayer channels, scales
about the camera's black level and quantizes the result once to RGBA8.
Other preview formats apply brightness to the converted display image.
Automatic gain depends on preview feedback. With no new preview, the last
estimate stays in use.

The FCAP stores original camera bytes. Each unambiguous `association`
entry provides `gain.requestedGainDb`, `gain.physicalGainDb` and
`gain.digitalGainDb` for the matched eye. Join by `stream`, `frameSeq`
and `logTimeNs`. The plan also stores the per-eye values under `gain.L`
and `gain.R`. For the same display brightness, use a multiplier of
`10 ** (digitalGainDb / 20)` on samples above the black offset, add the
offset back and clamp to the sensor range. The checkpoint records
`metadata.rawFoveaPreview` with the black level in percent of full scale.
Leave samples unchanged for photometric analysis.

Only **Object** allows exposure edits. The other modes display the pulse
width from their scan timing. Equal stereo exposures use one trigger.
Unequal exposures run left then right with a 2 ms gap. Each marker maps to
its own recorded frame and can be matched independently against the wide camera.

With the calibrated Duo and full-resolution BayerRG12p, a roster in which
every active shutter requests 10 ms can use camera-timed exposure and
overlapping readout. Both cameras must confirm the mode. This allows
14.5 ms between triggers. For mixed durations the controller sets pulse
width, reserving 9 ms after exposure for the measured pair. Editing the
roster across this boundary drains queued visits and pending readout before
switching cameras. The visit journal and recording checkpoint identify the
active timing mode. A refused switch falls back to variable pulses after
the original settings have been verified.

The **Vergence** header keeps its **Auto** switch and settings button visible
when collapsed. Manual distance and infinity are disabled during automatic
operation. The settings popover adjusts response, minimum match score and
maximum correction per update.

Object exposures span 2–10 ms. Ellipse and linear scans support code rates
from 5 to 200 Hz. Camera frame rate limits trigger spacing between visits.
At the default 50 Hz code rate, Auto select requests a ring diameter or
linear sweep spanning 80% of the fovea image height when the slew budget permits.
The amplitude control shows half the angular span in 0.01° increments.
Stereo uses the smaller vertical field. Each eye uses its lens calibration
or the wide focal length and measured optical magnification. Without either
source, amplitude starts at 0.1°.

The default amplitude uses the calibrated voltage change per radian across
the steering field. It reserves 10% of the slew budget and accounts for the
distance around a ring or along a linear pass. Auto select uses a smaller
budget near the steering boundary, where clipping can speed up tangential
motion. Lower code rates can restore more of the field of view.
Changing the aim keeps the requested scan settings. The amplitude range starts at 0.01° and goes
up to a predicted limit for the selected eye, bearing, scan shape, frequency
and vergence distance. The manual ceiling is the larger of 10° and five
vertical fields of view rounded up to a whole degree. Stereo uses the tighter limit. This
estimate samples a stationary scan and leaves 10% of the slew budget for
launch and braking. The number field preserves an existing
out-of-range request when another setting changes. The slider then shows
the estimated ceiling. A rejected edit leaves the previous tour running.
The planner checks the complete trajectory against the controller's
differential range, electrode rails and software slew budget. The calibrated
Duo uses 8 V/ms at its measured 120 Hz filter setting. Other configurations use
1.5 V/ms. The full trajectory check includes launch, moving target prediction
and braking, so the actual amplitude limit can be lower than the stationary
estimate.

The **5× VFoV** button requests a full diameter or end-to-end linear sweep
of five vertical fields of view. It rounds the half-sweep up to 0.01°.
If that span needs a slower code rate, the button shows the proposed
whole-Hz rate before applying both changes together. The emitter must
match the selected rate. On an automatically selected target these edits
override amplitude and, if needed, the base rate. The preset leaves the
exposure window alone. A partial window or steering-field clipping can
reduce the exposed span. Normal amplitude edits keep the rate fixed.

The dashed perimeter shows the steering range for the selected eye or the
shared range for stereo. Scan amplitude does not reduce this range.
Each mirror follows the requested path inside its field. Outside the field
the planner limits radial distance along the requested bearing, so part of a
ring or strip may follow the boundary. Exposure timing and phase stay fixed.
The next visit inherits the clipped position and velocity.
The range comes from the undistorted wide frame and each eye's calibrated
angle-to-voltage map. For long transfers, the planner extends the move to the
scan approach point separately from the final acceleration into the scan.

The solid outline shows a stationary fovea's sensor dimensions divided by
its optical magnification. Stereo shows the common dimensions. This outline
stays centered on the commanded bearing, including near a frame edge.
The selected tracker patch has its own dashed outline and resize handle.

Choose **Track** and resize the patch using Shift-drag or the lower-right
handle. Each patch is 16–512 px per side in the undistorted image. Choose a
textured feature and use the X/Y offset (±4 mrad per axis) to aim away from
its center. Tracked aim uses the same calibrated field. Speed is limited to
0.5 rad/s. The maximum observation age defaults to 150 ms. Its minimum
depends on the upload budget, approach, scan and trigger window. The editor
raises the configured age when scan edits need more time, allowing for a
wide frame interval and, for strips, one code period for phase alignment. Live object visits
normally reserve 8 ms for settling after the approach. A short jump to a
fixed object on the calibrated rig can use 3 ms when every active axis
changes by at most 12 V and the exposure offset matches the measured delay.
Prediction follows
the target throughout that interval. The minimum age budget includes any
calibrated mirror response delay. The recorded schedule includes `settleUs`,
the effective scan profile and the actual marker offset.

Each scan visit has one exposure marker. Its timing reference is the start
of the commanded turn or line. One period is `round(1e6 / scan_hz)` µs.
**Exposure offset** shifts the shutter for objects, rings and strips by
the same signed number of microseconds. The setting is saved across sessions.
Changes apply to new reservations. Visits already reserved keep their timing.

- A ring uses `scan_mode: "ellipse"` and a full-period exposure. Axis ratio 1
  draws a circle. The default budget adds 8 ms of rotation on each side
  at supported rates and covers signed trigger offsets. On the matched
  calibrated rig, automatic timing uses a 3 ms lead. A queued successor
  takes over directly. The braking segment runs only without a handoff.
  The lead estimates the response of the smooth ring entry
  from the largest measured sweep-speed to turn-acceleration ratio across
  the four axes. Circular settling still needs optical verification.
  A manual `ringMarginUs` can range from 1 µs to one period.
- A strip uses `scan_mode: "linear"`. It traverses the commanded amplitude
  once from negative to positive. The approach blends into the sweep. The
  exposure uses `scan_window` as fractions of the pass. A delayed shutter
  can close during braking. The visit reserves at least 2 ms after closure
  for the camera strobe. At 0° the pass runs top to bottom.
- With `autoAxis`, the native tracker fits an angular strip axis on each
  usable wide frame. The planner unwraps the axis modulo 180° and predicts
  its orientation at the exposure midpoint. The last four fits give a median
  angular velocity with a reversal check. A brief dropout retains the last
  fit for up to 100 ms without refreshing its timestamp. Fixed strips use
  revision-scoped wide observations. Neither source updates the target
  definition. The planned profile contains the resolved sweep direction.
- For automatically selected strips with automatic amplitude, the planner
  checks the rotated span and sweep against both participating fields of view.
  It may shorten the sweep by up to 20% to preserve a 5% margin. An impossible
  fit keeps the requested coverage. Manual amplitude takes precedence.
- Resetting the tour's exposure offset uses +5,350 µs on controller 19160280,
  cameras 24044020 and 24155467 and the 120 Hz filter. This estimate comes
  from straight portions of measured triangular sweeps at ±0.10°. The same
  calibration evaluates moving-target aim 5,350 µs ahead of each command
  sample to account for mirror response. Adjusting the shutter offset changes
  trigger timing and leaves the calibrated response delay in effect. Other
  configurations default to zero for both offsets.
- With firmware 2.6.2 the matched rig can start the next mirror command
  up to 5.35 ms before the last pulse ends. The advance fits within the
  positive exposure offset and the last pulse, preserving the whole strip
  sweep. The camera stays on the original trigger. The voltage plot shows
  measured strobe times, which may cross the loop boundary.

The native tracker follows all patches on the wide stream. The predictor fits
both angular axes from recent camera-timestamped observations. It suppresses
stationary jitter, estimates velocity and uses acceleration when the
observations support curvature. The calibrated controller clock maps the
model to each command sample's expected physical response time.

The planner binds the latest valid model at the feasible upload deadline.
For automatic targets, the configured maximum age limits how old an observation
can be at planning and upload. The model may forecast through longer
slew-limited transfers, up to one second from observation, subject to speed
and field limits. For manual tracks, the configured maximum age also caps
forecasting.

The initial preparation budget is 20 ms. It grows after deadline misses.
With a calibrated controller clock, four consecutive
early queues let the host replace the budget with the slowest of the four
measured uploads plus a timing margin, down to 6 ms. Tracked strips
include wake-up and fresh path fitting in the measurement and reserve
at least 16 ms under the standard budget. A new miss immediately
increases the budget again.

Firmware 2.6.3 advertises a six-entry cache for identical sample tables. A
cache hit still requires a fresh start, markers, seal and reservation. The
`reserved` journal entry records the upload payload bytes through SEAL, any
source visit, elapsed host reservation time and remaining controller lead.
The planner rechecks freshness and field limits before queuing the uploaded path.
If new observations move the predicted aim by more than a quarter of an
exposing eye's calibrated footprint at an exposure check, the executor
discards the staged visit. Accepted paths finish as scheduled.

A missing frame timestamp leaves the previous observation usable within its
age limit. The camera clock retains its last stable offset for up to 90 seconds
while retrying noisy refreshes every three seconds. Moving visits require a
valid wide-clock mapping and controller clock calibration.

The default tracking kernel is **Auto**. An LED strip supplies a measured midpoint on the first frame. KCF
needs a second valid observation. Switching kernels starts a new generation
at the current patch. The visit log records the requested kernel in the target
definition and the resolved kernel in each wide observation. Loss, expiry, excess speed or travel outside the permitted region
can skip a turn. Other targets continue. With no eligible turns, the tour
waits for new observations or edits. **Reseed** (`reseedRolling`) restarts the
selected tracker at its applied patch. Applying a new patch also starts a new
generation. Results from an older generation cannot steer the new one.

The workspace invokes `startRolling` automatically. This requires a calibrated triple and a compatible
[controller](../controller/serial-protocol.md#rolling-visits). It checks for exclusive controller access before starting.
`updateRolling` replaces the editable roster. `stopRolling` stops the
executor and unwinds three undo stacks in order: mirrors (ramp back, then
release the `visit` actuation lease), session (dynamics watch, tracks,
recording) and cameras (restore timing). A failed start unwinds the same
stacks. The lease's release is registered before it energizes, so a lost
ENABLE reply still disables the drivers. If a mirror or camera restore fails,
the session enters `fault` and blocks further control until reactivation.
A user Stop holds through edits and reconnects until Play.
The [visit journal](#visit-journal) records the executed
plan and evidence independently of display updates. Before switching to
TriggerWidth the app runs the foveas with a 1 ms Timed exposure for 300 ms.
This prevents a first-strobe timeout after a long preview. Both preview
snapshots are saved before either camera is changed.

When the controller rejects a visit header, the executor reads back the
controller clock and reservation state. It can skip an expired start only
if ownership is unchanged and there is no staged or queued visit. The
rejected header never reserved a bank. For a late queue request, it checks
the run ID, accepted predecessor and staged visit before discarding that bank.
It records the skip and plans from the last accepted pose. A third consecutive
deadline miss or an unresolved reservation stops the run.

### Camera controls and target gallery

The wide header exposes the camera's available frame rate, gain and exposure
ranges. Manual adjustments temporarily enable frame-rate control or disable
automatic gain or exposure as needed. On session teardown the app restores
the original values and modes. Recording checkpoints include the camera
readback. The journal logs subsequent edits as `wide-controls`.
For moving strips, the session caps the initial exposure at 8 ms and
requests at least 60 Hz within the camera limits. Manual settings take
precedence. Removing the last tracked strip restores automatic changes.

The stacked photos button above the left edge of Center Wide opens or focuses one gallery for the editor. Click a group
to enlarge the selected target and pause rendering of the other groups.
Click again or press Escape to show all. **Back to app** focuses the editor.
The two windows share selection and target metadata. Each window reads the
full converted images directly. The gallery has no control over the timing
of the tour, the camera streams or recording.

The preview matches each eye's device timestamp to a single verified exposure
end within 500 µs. Markers and images can arrive in either order. The sidebar
and gallery hold the last matched frame for each enabled target and eye until
a later exposure arrives. Frames from accepted visits still reach the previews
during parameter edits, dragging and release.
**Auto vergence** starts at the configured distance or infinity and applies
bounded horizontal corrections to future visits. For an object, each
triggered fovea is rectified at the strobe midpoint using the calibrated
mirror response delay and the visit's sampled trajectory. The editor
correlates each rectified fovea image independently against a matching crop
from the calibrated wide camera. The nearest wide timestamp must be within 18 ms of the associated exposure
midpoint. For a tracked object, the limit is 8 ms and the wide crop follows
the estimated motion between the two timestamps. Each observation uses the current
revision and a verified run, visit and marker.

A simultaneous stereo object match can apply the full estimated correction
within the configured maximum step when both eyes agree within 1 mrad,
their vertical residuals stay within 2 px, and their match scores reach
0.88 or the configured minimum, whichever is higher. A strong monocular
estimate needs two distinct wide frames. Moderate matches need three
consistent frames and use the configured response and maximum step. This
path allows up to 4 mrad of vertical residual per eye and 5 mrad of
difference between the two disparity estimates. Averaging the two estimates
cancels a horizontal shift common to both eyes. The controller holds on
ambiguous correlation or contradictory estimates and checks accepted
changes against exposures taken with the updated command. Residuals
within one wide pixel hold the settled distance.

Stereo rings and strips correlate the two fovea frames from the same
marker. Rings use normalized image correlation. Strips correlate vertical
gradients over up to 640 central rows and reject ambiguous peaks. These
scan updates use the configured response and maximum step. Strip matches
require confirmation across exposures and allow up to 4 mrad of rectified
vertical error. Rings allow up to 2.5 mrad. Ring matches with at least 12 px
of rectified vertical error require a second exposure with consistent depth
and signed vertical residual. After a correction, exposures still using the
previous distance cannot issue another correction. New automatically
selected stereo strips start with auto vergence enabled.

Changing the aim offset or exposure on the same tracked patch can retain
the distance while the editor waits for fresh evidence. Observations and
confirmation belong to one revision. Replacing or reseeding the patch,
disabling auto vergence, or switching a scan to mono clears the estimate.
The journal records evaluated matches as `stereo-vergence`, including
the source match, the distance used for that exposure and the next command.

The controller link retries a timed-out status read once. Before repeating
a timed-out stop, it checks that the same run is still open and has not begun
stopping. A missing queue acknowledgement requires a status check before
any further scheduling. An unresolved reservation stops the tour.

## Topology {#topology}

The session leases all three cameras. The editor reads the undistorted
center image, with the converted center stream available for preview when
calibration is missing. One native multi-target tracker processes active
patches on the calibrated center stream. The editor and gallery read the
full converted left and right frames. The session keeps both streams open
during the tour so a hidden window cannot stop acquisition.

## Recording {#recording}

Each recording contains three camera streams, the wide calibration and
a visit journal. The streams store the camera's packed BayerRG12p frames.
The session reads the per-stream `record_compress` flags and the app's
compression method when recording starts. The controller can idle with
an empty roster while the wide camera continues recording.

### Visit journal

The [standalone viewer](./viewer.md#visit-tracks) uses this journal to resolve
per-target mono and stereo tracks from the interleaved raw camera streams.

The finalized `.fcap` contains the complete visit journal as standard MCAP
attachments of type `application/x-ndjson`. Read `visits.jsonl` first, then
`visits.000002.jsonl`, `visits.000003.jsonl` and so on in attachment order.
Parts end on a line boundary. During recording the app streams to
`<container>.visits.jsonl`. It deletes this temporary file after it reopens the
finalized container and verifies the embedded bytes against the journal's
SHA-256 digest. Keep the temporary file for recovery if finalization fails.

To extract a copy using the Python `mcap` package included with `pyfcap`,
run the following from the directory containing the recording.

```python
from mcap.reader import make_reader

with open("run.fcap", "rb") as recording, open("visits.jsonl", "xb") as output:
    for part in make_reader(recording, validate_crcs=True).iter_attachments():
        if part.media_type == "application/x-ndjson" and part.name.startswith("visits."):
            output.write(part.data)
```

The first line identifies the schema `fovea.visits/v1`, source, recording ID
and checkpoint. Check the run ID and recording ID against the JSON value of
`visitJournal` in `fovea:session` metadata. Each line carries a run ID, a
run-wide sequence and host monotonic `receivedNs`. Nanosecond timestamps use
decimal strings. Preserve the original event time and clock separately from
receipt time.

| Source | Evidence |
| --- | --- |
| `legacy` | Older recordings only. Slot and stream identifiers cannot be interpreted as planner visit IDs. |
| `rig` | A fixed tour stores the table, per-visit definitions and marker labels. Use the cycle and marker together. The firmware 2.5 trigger report combines stereo strobe evidence. |
| `rolling` | The checkpoint includes the MCU configuration in `rolling`, two recent plans in `recentPlans`, and their reservation, start, marker and completion reports in `recentEvents`. Each controller run resets this history. A plan alone does not prove execution. |
| `simulation` | Synthetic events used for integration tests. |

In rolling mode, `wide-track` records the wide sequence, device timestamp,
clock mapping and observations with target ID, revision, generation, patch,
update cost, estimate and rejection reason. The `planned` record includes the
estimate used to generate the voltage samples. Both the planned record and
live exposure telemetry include a `forecast` for modeled motion. It contains
`plannedAtUs`, optional model receipt time `generatedAtUs`,
`observationAgeUs` at planning, and the minimum and maximum prediction horizons
`minHorizonUs` and `maxHorizonUs`. Horizons are relative to the observation
timestamp and include the calibrated mirror response delay.
[Mirror Dynamics](./mirror-dynamics.md)
uses the executed marker and its associated raw image to inspect motion.

Each `recorded` row identifies an MCAP message by `stream`, `frameSeq` and
`logTimeNs`. Its `tNs` carries the device timestamp when available. The
wide feed runs independently. For calibrated Blackfly S TriggerWidth scans,
the expected frame time is `triggerEndUs * 1000 + offsetNs` in host steady
nanoseconds. The checkpoint's `rollingClock` and subsequent `rolling-clock`
events supply the offset and tolerances. Apply the calibration in effect
when the marker arrived. Each marker in `recentEvents` retains its own
`rollingClock` so recalibrating during readout preserves the original match.

Join `association` to the controller marker using `run`, `visit`, `marker`
and `eye`, then to the image using the same three message fields as
`recorded`. The join requires valid trigger and strobe evidence and a
unique timestamp match in both directions. A null `frameSeq` includes the
failure reason. `stereo` reports the larger of the absolute rising and falling
strobe skews. Both eyes must match and satisfy the skew tolerance for
`paired` to be true. A clip can start or end between trigger and readout.

Multi Tracking buffers up to 32 pending frames per stream to absorb short
writer stalls. A full queue drops its oldest pending frame. The recorder
counts the drop under `droppedQueue` if the writer is busy and `droppedRing`
if a burst outruns the drain between writes.

At `cutoff` the journal stops accepting executor events and drains remaining
write notices and associations. An outstanding calibrated marker with a
valid strobe keeps the camera taps open through its per-eye readout and
guard interval measured from marker receipt. The wait ends when a frame
candidate arrives or the interval expires, with a hard ceiling of 100 ms.
The `end` row's `status` describes recording
integrity. Its separate `execution` field summarizes observed rolling events.
An intact recording can contain a failed tour. An unconfirmed release is
expected if recording stops while the tour continues. Check `droppedEvents`,
`details.missing` and each stream's `dropped` counter before relying on
coverage. A missing footer means the journal is incomplete. The writer limits
pending data to 4 MiB. The Viewer reads the original image channels directly.
Retain the `.fcap` when exporting video to preserve the journal.

Run `test/multi-visit-recording-soak.ts` with the soak Vitest config to compare
channel, sequence and log time against a native MCAP with synthetic pipes.
