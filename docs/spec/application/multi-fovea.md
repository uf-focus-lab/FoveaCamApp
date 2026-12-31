# Multi-fovea — developer behavior spec

## Rolling tour {#rolling-tour}

**Tracking - Multi** starts a rolling tour as soon as the calibrated cameras
and controller are ready. A second workspace adopts the running tour.
A new workspace starts with one stereo object target at the center of the
wide view. A target switched to a ring or strip, and an automatic one, scans
at 50 Hz over 80 % of the smaller vertical field of the foveas: `scan_amp` is
the half-extent, 0.4 of `rollingRegion.foveaFov`'s y (0.5° without one).
Motion tracking is a property of each target and can be changed during a tour.

**Center Wide** always shows the full center image. The desktop settings
panel takes 28 % of the width, 344 to 432 px. When the space to its left reaches an aspect ratio
of 4:3, the targets move into a 160 px column next to the settings and
the camera gains the height of the target row. In narrower layouts the
targets remain below the frame. A live 4:3 crop fills each card. The target
number, mode and tracking status sit over the image, and the remove button on the selected target and under the pointer or focus.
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
camera settings and vergence. The code rate and amplitude are independent;
the motion planner flies a scan as near as the mirror can and reports the
residual. Recording preserves the
resolved program and managed status.

### Mirror paths

Two independent trajectory buttons follow the wide camera controls.
Hover previews a path and click toggles it. Both start off. While either
is visible the renderer requests `mirrorPaths` as exposures arrive and the
roster changes, with at most one request in flight. The session keeps the
newest full exposure record per target and eye. Each path is the record's
commanded Bézier segments, converted to angles and projected into the
undistorted wide camera model. A stationary exposure is marked with a
circle. Where a shape flies smaller than asked, the one asked for lies faint and
dotted under it, about the record's `intended.center`. Dashes march in command
order. Hovering a card temporarily overrides the selected target for highlighting.

Hovering a target tile highlights the box and its gallery group by ID.
The connector follows horizontal, vertical and 45° segments. Hover does
not change selection, gallery focus or the active streams.

The sidebar title shows the selected target number in its assigned color.
The Center Wide header shows **Loop rate**: tour loops per second, the
fastest target's visit rate, from consecutive controller trigger times in the
exposure records. It includes mirror transfers, camera recovery and waits.
Rates cover the last 3 s back from the tour's newest exposure; with no
exposure for 3 s they show **—**.

The sidebar always shows the selected target's matched frames above its
controls. Both 4:3 slots keep their dimensions. An unassigned eye shows
**Fovea Unused** over the frame hatching. With no selection, both slots
clear.

The tour monitors strip shows, per target, the visit rate, the longest gap
between visits, the failed exposures and the deadline skips. A health cell shows the planner
profile and underruns; its tooltip lists lanes, lead, planning time, late
retries, replans and restarts from the motion node's `probe()`, then each
fault the tour flew on through with its count. The cell turns amber on an
underrun or a restart. Each underrun, restart and fault also reaches the
orchestrator log: the first of a kind at once, later ones folded into one
line per 10 s.

`rolling` is a credited stream (`contract.streams`): a view receives each exposure record
once, and after that its place in the list.

### Editing the roster

**Add** creates a selected target at optical center. Click a numbered box or
its live crop to select the target. Click the selected tile again to clear
selection. With nothing selected, a click or drag in **Center Wide** creates
one fixed stereo target at the pointer. With a selection, dragging moves
that target. Both gestures respect the calibrated steering limits.

During a drag, the editor sends a temporary aim for one target and revision
through `steerRolling`. It coalesces pointer samples and refreshes a
stationary hold. The session streams each aim to the planner as a track
sample and the target's visit aims at that track until release.

The dragged target’s tracker disarms and stereo feedback pauses. Manual
exposures carry a steering flag and route to the matching sidebar and gallery
views.
Release commits the final position or patch in one roster edit. Cancellation
or 750 ms without a refresh restores automatic operation at the saved position.
Numbers and colors stay with targets through reordering. **Reset** restores
the default target in a slot left free by automatic selection. Removing or disabling the last active target lets
accepted visits finish and suspends new exposures until a target is enabled.
The wide feed and recording stay active. The floating toolbar and
the editor share motion tracking and program selection. The toolbar fades
when the pointer leaves and contains no frame previews.

Use the title-bar recorder for any part of the run. Placement, ordering,
program changes and inspector values all update the same live target list.
While the app is submitting an edit, later changes coalesce into the next
update. When a target's visit leaves the mirror's range the planner refuses it (at the call, or later
with the visit's index): the session sends the list again with that target
on its last applied visit, or without it when it has none, so the other
targets fly their new versions; a refusal that names no visit keeps the
running tour. A tour starts without a target refused from rest. The
refused target carries a warning icon on its row (its slot is always
reserved) whose tooltip, also on the row button and its accessible name,
names the fault and whether the target keeps flying its last applied
version or is not in the tour; the tour button stays Stop. A tracked
target whose program changes keeps its planner track and estimate while
its tracker is re-armed, so its last applied visit flies on meanwhile. The session
does not try a refused target revision again on its own (track joins,
strip axes, vergence distances): an edit of that target, steering it,
reseeding it, a recalibration or a change of motion profile does.
A target whose newest edit the planner refused carries the reason in one word, white on red, on its card and in the
timing row, and a red cross beside its number on the wide picture; the tooltip has the full reason.
The volts-over-time plots have one height whatever the target, and each window its target's number.
The panel takes the width beside the picture: its feeds and pads grow with it, its rows of controls keep theirs,
and the plots halve the height that is left, up to 9 rows each.
The panel shows every parameter of an object, a ring or a strip, tracked or fixed, without scrolling from 1000 × 720 up.
While auto vergence measures, the distance field shows its distance.
The tour button is Start or Stop and nothing else; what is wrong is a mark
in a fixed slot beside it. A tour the planner stops because it cannot plan
within its lead shows a red error icon there, **Tour stopped** in its tooltip; nothing
flies it again (not an edit, steering, reseed, recalibration or profile
change) until Stop, then Start. When the mirror output goes off or the controller is lost, the tour ends and the cameras
return to their previews; a Start before both are back is refused. The red icon says so while it
is off, a violet one that the tour waits once it is on again, and no edit starts a tour before Start. A global fault the tour flies on through
(a plan fault with no list waiting, a controller fault) shows an amber
warning icon in the same slot until the next Ok exposure, and adds one to
its count in the health tooltip. The same icon shows while the tour runs and
no Ok exposure (with a target enabled) or no wide frame has arrived for 3 s,
with **No exposures** or **No wide frames** in its tooltip. A camera whose
stream failed ([stream faults](../orchestration/orchestrator-runtime.md#stream-faults))
shows the red error icon, the camera and its device error in the
tooltip, and covers that camera's view with the same icon; the tour flies on and
Stop still works. The mark stays while stopped. An edit still waiting when the
window closes is sent as it closes. Use the recorded target ID and revision for attribution.
Display numbers can be reused.

### Tour {#tour}

The session decides what to visit; the motion planner decides how. The
session keeps the roster, the wide-camera tracks, ordering, exposure choice
and vergence. It sends one visit per enabled target with
`lease.visits(list, {repeat: true})` whenever the list, a program or an
aim changes. The planner owns every trajectory, transfer, settle and
deadline.

- **Object.** A dwell at its aim. Linked eyes share one pulse; unlinked, a
  stereo visit carries `pulseUs: [left, right]` and a right-eye mono visit
  the right-eye exposure.
- **Ring.** A ring shape with the profile's period, amplitude, ratio and
  axis. The exposure is the scan window.
- **Strip.** One sweep across the strip axis (the measured one when the
  tracker supplies it): a one-row raster over the scan period with
  `fastest`, so the planner chooses minimum-time turns and the row stays the
  intended mirror path. The shape is the one the planner is tested with
  (`app/test/multi-fovea-planner-shapes.test.ts` pins it to
  `test/motion-app-tours.cpp`). A strip re-plans when its axis moves 2° or more, at most
  every 250 ms.

Ring and strip windows open on a code boundary: `codePeriodUs` is the scan
period and `codeAnchorNs` the tour's host origin plus the profile's phase and
the window start. A ring's phase anchors to the same origin; its period is
the code's. A strip's sweep anchors to its window: with its turns the period
is longer than the code's, so every visit to a target opens at the same place
on the sweep and draws the same path, and a fixed list of fixed targets
repeats at a constant interval. The
deadline is one code period (`CODE_DEADLINE_PERIODS`); past it the planner
skips the visit that round with a `Skipped` record. Five skips in a row mark
the target **Starved** (a fault on its row and its phase and code-rate
controls) until it next exposes; a landing phase that repeats every round
would otherwise be skipped forever. At tour start the session sets each
fovea camera's readout with `lease.setReadout({L, R})`; `settleUs` is left
to the planner. The wide camera is not triggered, so `C` is not set.

A fixed target aims at its angles and its vergence distance. A tracked
target aims at a planner track fed natively: the tracker's `trackOut(key)`
port feeds that target's IMM brick, and the brick's `motion_out` feeds the
track through `lease.attachTrackSource`. No JS runs per tracker result. A
result moves the next visit the mirrors have not left for, never the one they fly:
a strip's row is drawn whole on one sample. The
brick maps the filtered center through the wide pinhole (the same angles as
the wide view) and adds the aim offset, the vergence distance and the
target's age limit and speed limit. The session re-sends these parameters
only when they change: an edit, a vergence step, the distance limit at the
field edge, or the wide clock gaining or losing calibration. Without a
calibrated wide clock the brick publishes nothing. A first result or a gap
longer than the age limit re-seeds the brick at the measurement with zero
velocity. A result implying a step faster than the speed limit is rejected
and the track holds; once the age limit passes since the last accepted
result, the next one re-seeds the brick as a fresh acquisition. A lost
target publishes nothing and its track ages out. Disarm, removal, reseed, a drag and
stop unlink the track before the brick is released. A tracked target joins
the list once the session's own estimate, kept for telemetry, strip axes and
ordering, reports it tracked, and stays: when the tracker loses it, the
planner flies its visits at the track's held aim (coast, brake, hold) and the
list is neither re-sent nor halted; a strip keeps its last planned axis. The
row shows the track lost. An exposure whose track sample is older than the
target's age limit (`track.ageUs` in the record) is marked `trackLost`: its
frames are shown as lost and feed no gain, vergence or object measurement.
On the track's return its visits pick the samples up with no new list.

An edited target's shapes are found off the orchestrator thread while the
running tour flies on (`prepareVisits`). An edit replaces one visit's program at
that visit's next turn; every other visit and the tour's clock are untouched. The
planner has up to 200 ms of visits queued, so an edit is on the mirror 0.2–0.3 s
after it. Removing and reordering targets take the same way, and so does swapping one
target for another. Only a list with more visits than the one in flight starts at the
tour's next replan, ahead of the visits queued.

A list counts as flown once a visit it introduced is recorded: the newest sent list whose
first new visit ID is not above the recorded one. A refused edit flies the target's visit
of the last flown list, so refusing the end of a drag holds the target where the drag had
got to.

`auto_reorder` defaults to true. With three or more targets, the tour
starts at the first target and visits the nearest remaining aim next. Off
keeps list order.

`tour_jump_ms` (Jump, empty or 0 = Auto) and `tour_quality` (Q, 0–1,
default 1) are persisted under `multi-fovea/tour` (`persistState`) and sent with every tour
as `visits`' `jumpUs` and `quality` (controller spec, visits); a change
re-sends a sent tour at once. Beside them the roster shows the
mean gap flown and the largest predicted distortion across targets, from
telemetry `hops` (per target: the latest `jumpUs`, `strayRad`,
`bound` and `residual`), as `12.3 ms · 0.4 mdeg` in a fixed-width slot; a distortion
under 0.1 mdeg reads `<0.1`, over 999 `>999`, and the slot reads `—` while
the tour is stopped. Its tooltip names what held a gap past the one asked
(camera readout, code clock, row transfer, code deadline). Ring and strip
visits open on their code boundaries, so their gaps are whole code periods
and Q shortens them only where a period's worth of gap is saved.

The inspector shows the selected target's last visit as Mirror Link shows a
scan (`ResidualReadout`): **Ringing**, the largest predicted path error in its
window, for the mirror as calibrated or any within the calibration's spread, in
fovea pixels (mdeg without a fovea focal length), amber past 3 d
([settled](./mirror-link.md), about half a fovea pixel) and bold past 5 px, and for a scan **Amplitude**, the size
flown of the size asked, rounded down, amber below 100%. Either marks the target's
roster tile with a warning glyph; a refused or starved target shows a red one.
While the tour does not fly the target's newest edit the numbers are muted, with a
pending glyph in the warning glyph's place.

An object opens when settled, and a host stall brakes and holds.

### Camera controls and target gallery

The wide header exposes the camera's available exposure, gain and frame rate
ranges, in the order and units of a tile's caption (ms, dB); exposures are kept,
shown and typed to 1 µs, and stepped by 0.1 ms. Manual adjustments temporarily enable frame-rate control or disable
automatic gain or exposure as needed. On session teardown the app restores
the original values and modes. Closing the cameras holds up the orchestrator's loop, about 0.3 s with
synthetic cameras; the mirrors are off before. Recording checkpoints include the camera
readback.
For moving strips, the session caps the initial exposure at 8 ms, so a
moving strip's dots stay sharp and the frame rate has room for 60 Hz, and
requests at least 60 Hz within the camera limits. It raises the gain by what
the shorter exposure took from the image (20·log10 of the exposure ratio, up
to the camera's maximum). Manual settings take precedence. Removing the last tracked strip restores automatic changes.

The stacked photos button above the left edge of Center Wide opens or focuses one gallery for the editor. Click a group
to enlarge the selected target and pause rendering of the other groups.
Click again or press Escape to show all. **Back to app** focuses the editor.
The two windows share selection and target metadata. Each window reads the
full converted images directly. The gallery has no control over the timing
of the tour, the camera streams or recording.

Frames route through the shared `ExposureJoin`: each eye's frame pairs with
the planner's exposure record by order, anchored on each eye's strobe
window. A skipped visit takes no frame.
Records and images can arrive in either order. The sidebar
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
the estimated motion between the two timestamps. Each observation carries
the current revision and its exposure ID.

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
exposure. Rings use normalized image correlation. Strips correlate vertical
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

## Topology {#topology}

The session leases all three cameras. The editor reads the undistorted
center image, with the converted center stream available for preview when
calibration is missing. One native multi-target tracker processes active
patches on the calibrated center stream, with one IMM brick per tracked
target between it and the motion planner. Each brick registers its graph
node, its edge to the controller and its probe, and unregisters on release. The editor and gallery read the
full converted left and right frames. The session keeps both streams open
during the tour so a hidden window cannot stop acquisition.

## Recording {#recording}

Each recording contains three camera streams, the wide calibration, the
motion node's exposure records on `motion/exposures` and the target roster
on `motion/targets`. The streams store the camera's packed BayerRG12p
frames. The session reads the per-stream `record_compress` flags and the
app's compression method when recording starts. The controller can idle
with an empty roster while the wide camera continues recording.

The recorder joins each exposure record to its frame and names its target
through `targetOf`: the target bound to the record's visit ID. The session
posts a full roster snapshot when recording starts and whenever targets are
added, removed, renamed, paused or moved between eyes. Exposure target IDs
match the roster's. The [standalone viewer](./viewer.md#visit-tracks) resolves
per-target mono and stereo tracks from these two channels.

The recorder claims the container path exclusively and removes it if the
recording fails to open.
