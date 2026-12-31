# MirrorLink

MirrorLink points both fovea mirrors at one spot and then sweeps them fast along
a small path around it while the controller triggers the fovea cameras at exact
points on that path. **Ring** exposes one full orbit in each two-orbit frame.
A blinking source paints a dashed ring, with gaps where the source was off.
**Snake** spreads a single blinking spot across multiple rows and can combine several exposures into one image.
**Sawtooth** exposes a forward sweep and returns quickly for the next frame.

**Prerequisites:** a full calibration present (see [Calibration](./calibration.md))
and all three cameras connected (see [Manage Cameras](../getting-started/manage-cameras.md)). On
an uncalibrated rig the views still show live frames, but steering does nothing
and the center view falls back to the raw, distorted image.

## The layout

Three equally sized camera tiles sit in one row with even spacing. A short
window narrows the whole workspace evenly so the camera row fits.

- **Left Fovea** (cyan) shows the left fovea. With **Rectify** on in the
  display controls, the view is straightened into the wide view's frame using
  where the mirror is *aimed* —
  the scan's center — not where it happens to be during the frame: a frame that
  integrates a stretch of the scan has no single mirror position, so one fixed
  warp, the scan center's, applies to the whole frame. Turn **Rectify** off to
  disable the warp. The ring readout appears with **Pixels** selected for a
  Ring scan (see *Reading the emitter*).
- **Center Wide** (orange) is the wide view you steer on. It carries a crosshair
  where you aimed (the scan center, unless **Auto Vergence** holds a pan) with
  its angle in degrees, the scan path with its exposed stretches drawn thicker,
  and a small cyan and greenyellow circle showing where each
  fovea is currently aimed.
- **Right Fovea** (greenyellow) shows the right fovea.

Below the camera row, the two position pads sit at the outer
edges. They show the commanded scan paths and their centers. **Start Scan**,
**Auto Vergence**, the display controls and the scan's shape, frequency and
amplitude of each eye use the space between the pads. Under them stand each eye's plot and its numbers.
The marks under **Start Scan** tell for each eye whether the scan is as expected; hover one for the reason.

The bottom **Controls** drawer holds the decoders of both eyes, the dials and the timing.
Click the up chevron at the bottom edge to open it or press `` Ctrl-` ``. Drag the
horizontal grip to resize the drawer, or click the grip to close it. The pictures and
pads shrink to make room for it. Scroll within the drawer to see any controls
below the visible area. In a window less than 800 px high it takes the place of the plots. The per-eye display controls
include **Preview Gain**, **Scan Gain**, **Invert brightness**, and **Rectify**.
If rectification is unavailable, the **Rectify** tooltip explains why. The sliders button
beside **Auto Vergence** opens its settings and the manual alignment controls beside it.
The smallest window is 1100 × 720. A larger one, such as 1440 × 900, also shows both decoders under the plots.

### To aim

Press and drag on the **Center Wide** view to aim both foveas. They follow
the cursor; a crosshair with a degree readout marks where you aimed and the
dashed path previews what the mirrors will trace. Releasing a target drag while the
scan is idle automatically engages **Auto Vergence** to finish alignment. A drag during
a scan changes the aim without engaging vergence. The **Axis** compass in
the drawer sets the scan direction. The **Verge Distance** slider sets
the depth the two eyes converge on.

On an uncalibrated rig the crosshair still follows your drag, but the mirrors do
not move and the aim markers stay hidden — there is no calibration to turn a
pixel into a mirror angle.

Aiming works the same whether or not the scan is running: the path simply moves
to the new center.

### To converge the foveas by hand

Two controls in the **Alignment** section of Auto Vergence settings let you
fine-tune the aim to center the emitter in each fovea frame.

- **Verge Distance** — the depth the two eyes converge on. Too near or too far
  and the source sits off-center in opposite directions in the two fovea views.
- **Vertical Shift** — the vertical toe between the eyes (±2°): it raises the
  left fovea and lowers the right by the same amount, for when the source sits
  high in one view and low in the other.

Both move the scan path's center without changing its size or shape, so you can use
them while the scan runs. The two small circles on the Center Wide view show
where each fovea is aimed.

### To converge automatically

**Auto Vergence** below **Center Wide** is the same loop Disparity Scope uses:
it finds each fovea's view inside the wide view and drives the mirrors until the two
agree on whatever you steered at. It is a *loop*, not a one-shot — leave it on and it
keeps up as the rig drifts.

1. Steer the wide view at what you want both foveas on.
2. Release the target drag to engage **Auto Vergence**, or press its button. The line beside it reads `hunting`, then `tracking` once it has settled, and **Verge Distance** /
   **Vertical Shift** start moving on their own — those two sliders *are* what the loop
   drives.
3. Press **Stop Vergence** to hand control back; the mirrors hold exactly where the loop
   left them, and the sliders hold the values it reached.

Drag-release alignment stops automatically after **2 seconds**, holding the final pose.
Set **Auto Vergence Timeout** in Auto Vergence settings (0.1–30 seconds); changes apply to the next
automatic release. Releasing a new target starts a fresh interval. You can press **Stop
Vergence** sooner. The loop does not use an additional “converged” threshold to finish early.
Pressing **Auto Vergence** manually keeps it running until you stop it; an existing manual
run stays continuous when you drag to a new target.

Starting a scan ends drag-release alignment. A manually started loop pauses while the **scan** is running (the status reads `paused: scanning`): a
scanned fovea frame is a smear along the scan path, not the patch the match needs. It picks up again the moment
you stop the scan, from the values it had. So the usual order is converge first, then scan.

Other things the status line can say: `hold: match ambiguous` — the target repeats, so more than one place fits; `hold: match low score` — no place fits
both views well enough to steer on; `hold: match stale` — one fovea's frames stopped arriving.

Moving **Verge Distance** or **Vertical Shift** yourself while the loop runs is allowed:
the loop takes your value as its new starting point and carries on from there. Steering
somewhere new re-aims it at the new spot.

**The gains** in Auto Vergence settings are the same three Disparity Scope has — **Pan** (how
fast the pair centres on the target), **Depth** (the convergence distance) and **Vertical**
(the toe between the eyes). **Min Match Score** is the confidence below which the loop refuses
to steer. The reset button in the heading puts all three back. Each is the
share of the measured error the loop takes per step, 0.5 by default; lower it if the eyes keep
moving on a noisy picture.

While the loop runs, a small dashed circle in each fovea's colour marks where that fovea
was found in the wide view. If the status sits at `hold: match low score`, look at those
two marks: on the right thing, the scene is simply low-contrast — lower **Min Match
Score** or raise **Preview Gain**; somewhere else entirely, a fovea has locked onto a repeating
pattern, so steer at something more distinctive. `no calibration` means the wide camera has
no undistort calibration and the loop has no map to steer with — calibrate it first. A
refused engage leaves the status at `off — <reason>` (`no cameras`, `uncalibrated`, `no frame`) with the detail in its hover.

### To scan

Scan controls start linked. **Split left/right** opens independent settings for each eye;
the link button copies the most recently edited eye’s settings to both eyes. Each eye
runs its own scan and can have a different pattern, frequency, phase, amplitude and
exposure windows when split. Frequency defaults to **50.00 Hz**, up to the camera limit.
Linked controls use the slower fovea camera’s maximum frame rate. Split controls use
each eye’s own limit. Your frequency and other scan settings are remembered. Opening
the tool never starts a scan automatically.


The scan's shape stands under the gains of its eye, its timing in the drawer. The path on the **Center Wide**
view always previews what the current settings will trace — dashed before you
start, solid while it runs — and the stretches drawn thicker are the parts the
cameras actually expose.

For a single blinking LED, select **Snake** and center the spot in the preview.
The first row sweeps left to right. Each following row reverses direction.
By default, one exposure spans all rows, including the turns between rows.
The camera closes for the final row blank and flyback.

- Copy **Rows**, **Row time**, **Row blank**, and
  **Flyback** from the corresponding fields in BlinkCode’s **Timing JSON**.
  Set horizontal resolution only on the emitter.
  Use the number inputs beside the duration sliders to enter whole microseconds.
  **Row blank** follows every row. **Flyback** adds time after the last row
  blank. Both accept zero when the mirror can make the transition. The bench
  defaults are 8 rows, 14,000 µs per sweep, 2,000 µs after
  every sweep, and 32,000 µs extra for flyback. The **Frame period** reads 160 ms.
- Turn on **Batch rows** and set **Rows per exposure** to expose groups of
  adjacent rows. The pane shows the resulting number of exposures per frame.
  Use the slider or type the row count. The × value is the number of exposures
  in one complete image. A 256-row raster can use up to 256 exposures when
  supported by the camera. Unsupported sizes snap to the closest feasible
  value, taking the shortest last batch into account. Leave at least 120 µs between exposures for trigger release.
  The preview uses the measured overlap between adjacent exposures to
  reduce horizontal seams. Original camera frames retain their sensor values.
  If optical lock cannot acquire at very small batch sizes, increase rows per
  exposure until both directions are visible. This leaves the raster period unchanged.
  A camera in Timed mode requires equal batches,
  so choose a batch size that divides the row count. If the camera cannot read
  out between triggers, try more rows per exposure or use one exposure.
- Send the rows in image order, reversing the horizontal direction on odd
  rows. Keep the LED dark while the mirror turns. Give the final return
  enough flyback time for the full vertical jump.
- **Ambient enhancement** starts on. It suppresses the background to make
  blinking spots easier to see. Once a complete batch cycle arrives, the
  preview combines light shared by consecutive exposures to reduce dark
  lines at their boundaries. Turning enhancement off retains the background.
  A missed frame clears the stack until consecutive batches arrive again.
- **X amplitude** and **Y amplitude** each specify half the angular span.
  The default full spans cover 80% of the horizontal and vertical fields of view.
- **Whole-row phase** steps by the row duration plus its blank. A full turn of
  **Fine phase** spans the same interval. Both shift motion and camera triggers
  together. For example, row 2 and a quarter turn shift the default schedule by
  36 ms. Set phase against the observed LED signal. Matching timing settings
  establishes relative intervals, while the camera and emitter still run on
  separate clocks.

The scope shows the mirror's angular offset in degrees and the camera exposures.
The motion planner plans the path between rows, the turns and the flyback. A scan faster than
the mirror can follow still runs at its period, as close to the plan as the mirror gets:
**Ringing** gives the largest path error left in the valid window and **Amp** the
share of the asked amplitude flown. Ringing turns amber past half a fovea pixel, Amp
below 100%. Dashed lines in the scope mark the asked amplitude. A path beyond the
mirror's range turns its control red, and the previous scan keeps running. Check optical speed using evenly spaced flashes. If their spacing
shrinks at the edges, shorten the illuminated interval and give that time to the
blank. Snake is available in MirrorLink only. The Pixels and Checker decoders stay
inactive for this pattern.

#### Optical lock

Set the whole row and fine phase until the image is recognizable. Then enable
**Optical lock** to minimize the horizontal displacement between alternating rows.
Each eye measures independently, from the stacked preview. **Searching** takes 10 to
30 seconds. **Tracking** means the last images measured are aligned, and keeps
correcting the phase as the clocks drift. The lock moves only the timing of the scan: the path and its exposures
shift together, and the shape never changes. Switching off keeps the last correction
until the next **Start Scan**. The dial remains the initial estimate. Lock is off at
app launch.

Light one LED, on as long as off, blinking a whole number of times in a row plus its
blank and in a frame; four a row locks fastest. Set the scan gain so that the stripes stay below full
brightness: near 0 dB for an LED in direct view. The control's tooltip gives both times for the current plan,
and says what a lock that does not track is waiting for.

Use at least four batches and 12 total rows. **Check timing** means a requirement is
unmet. **Unreadable** waits for a picture it can read: the tooltip says whether the light is
missing, only the room's, saturated, cut off by the edge of the view, its rows too close together, or its stripes not as wide
as their gaps.
**Out of range** means no phase within half a blink lines the rows up. Check the blink
against the tooltip, or turn the dial. **Refused** means the mirror could not take the phase step. A
warning sign marks a lock that waits for the picture, a fault sign one that stopped. The
lock cannot identify the correct whole row.

For the other patterns, follow these steps.

1. Pick **Ring** for a circle, ellipse or sinusoidal line. Pick **Sawtooth** for a
   forward sweep with a planned return.
2. Drag **Axis** to point the scan; `0°` points right (Sawtooth sweeps that way). The
   dial snaps to whole degrees. Hold **⌘/Ctrl** for finer adjustment. Right-click or
   press Home on the focused dial to reset it.
3. Set **Amplitude** to the Ring radius along its main axis, or to half the Sawtooth
   sweep. Ring **Ratio** sets the minor-to-major radius: 1 is a circle and 0 is a line.
   The Sawtooth return takes the shortest time the mirror allows.
4. Set the frequency and check the scope. While scanning, the percentage at the right
   end of the timing row is the share of each period the cameras can expose, as the
   mirror's planner drew it; before Start it reads "—".

   - **Ring** shows the orbit frequency as **Freq** and the corresponding camera FPS. For
     example, 50 Hz means 25 frames/s with a fixed 20 ms exposure.
   - **Sawtooth** takes one frame per sweep. Drag the shaded exposure window to move
     it within the sweep, or drag an edge to resize it. Arrow keys move the focused
     region or edge, and Shift increases the step.
   - In **Sawtooth**, enable **Alternating** for an emitter that inverts its chips
     each frame. It starts off. The preview and **Original** show differences with
     zero contrast at midgray. **Adaptive** reads both exposures to reject clipped
     pixels and recover signed contrast on upright sweeps. Start the transmitter on an
     inverted frame. A missing exposure interrupts the read until the next consecutive
     pair. **Checker** and raw camera frames keep their original pixels.

   **T** is the full frame period. **Schedule phase** shifts motion and triggers
   together. A full turn spans one orbit on Ring and one period on Sawtooth.
   Right-click or press Home on the focused dial to reset it.
5. Press **Start Scan**. It stays disabled until the three cameras are leased; hover
   the row to see what it is waiting for. The path goes solid. The status line next to
   the button shows the running mode, frequency, windows and valid percentage. Hover
   it for the exposure counts.
6. Adjust settings while it runs. The scan never pauses for an edit: the planner
   moves the mirror smoothly onto the new path, and the other eye is untouched. A setting beyond
   the mirror's range turns its control red and leaves the running scan as it was.
7. Press **Stop Scan** to end both eyes' scans. The cameras return to preview and
   the mirrors return to the aiming center.

At high frequency the mirror flies a path it cannot follow in full with more ringing or
at a smaller amplitude. Pick the highest frequency whose **Ringing** and **Amplitude**
you accept.

The position pads under the fovea views draw the commanded path in volt space. The
path is faint before the scan and solid while it runs. The round marker marks the
path center.

### What the exposure override does

While the scan runs, MirrorLink takes over both fovea cameras' **trigger** and
**exposure**. The controller triggers each camera at the start of a window, and the
camera exposes for exactly as long as the window lasts, so a frame covers precisely
the stretch of path drawn thick on the wide view. Nothing saved in
[Manage Cameras](../getting-started/manage-cameras.md) changes: the pre-scan settings
are remembered when the scan starts and written back when it stops or when you leave
the app.

A camera model that cannot take the trigger's length as its exposure falls back to a
fixed exposure as long as the first window, and the status line ends in `· timed`.
The status line turns amber when the cameras stop answering the trigger (no exposure
has completed for two scan periods), or when the scan cannot run exactly as set. In
that case its hover starts with *Exposure mismatch —* and names why. It is also amber
while idle after a refused start or a stopped scan (*L refused: slew rate*, *idle — stopped*).
Hover it while idle to see what the current settings would run, or, while one of those
messages stands, its reason.

| Amber reason | What it means, what to do |
|---|---|
| trigger rate above the camera's maximum frame rate | The cameras cannot take frames that fast. Lower **Scan Frequency**. |
| exposures closer than the sensor readout | Two exposures end closer together than the sensor needs to read out a frame. Use more rows per exposure or a lower rate. |
| Timed exposure clamped to the camera's exposure range | On a timed-fallback camera the window is longer or shorter than the camera can expose. Change the window's length. |

If **Start Scan** is refused, the status line names the eye and the quantity that is too much (*L refused: slew rate*), or what is missing (*idle — no controller*), and its hover
carries the reason. Possible reasons: no cameras leased, no controller connected, the
frequency is below the cameras' minimum, a camera rejected the settings (*exposure
override failed*), or the controller refused the path (its fault is named, and the
causing control turns red).

If a running scan is stopped under you, the status line reads *idle — stopped* (amber)
and its hover says why, for example a controller disconnect or a lost motion lease.

Either message stays until you press **Start Scan**, which checks again. It is not
re-checked on its own, so the hover ends with *Start re-checks*.

### Reading the emitter

Each fovea has independent **Pixels** and **Checker** decoder buttons. Select a mode
and start scanning, or click the selected mode again to turn that eye's decoder off.
Both eyes start with decoding off. **Pixels** reads chips and ring packets. For
**Checker**, use the checker emitter with a **Sawtooth** scan.
An eye can decode its own pattern and mode while the other eye runs independently.

Each active decoder works on the latest frame in its own worker. A slow decode skips
intermediate frames while the camera continues streaming. The worker waits for the
previous result to be consumed before sampling again. The profiler shows a row for
each active eye, with separate utilization and input/result rates.

In linear **Pixels** mode, the **Sample grid** button above the matrix toggles
chip outlines in that eye’s camera view. Hover a cell to highlight its visible
footprint, including hatched cells that have some camera coverage. Hover works
with the outlines off. The live image can be newer than the decoded geometry.

With the **Checker** decoder in view, hover a detected spot in the camera view to
see its PSF. Move off the spot to clear the tile. Open a frozen frame inspector
to see the mean and centerline ranges across the frame.

Ring packet decoding needs a closed path. **Sawtooth** infers a linear chip matrix.
Pixels follows the view’s rectification. With Alternating enabled, Adaptive
samples the exposures before preview subtraction.

With it on, and while the scan runs, MirrorLink decodes the ring in each sampled fovea frame —
separately for each eye — and annotates the view:

- The **circle** it found, in that eye's color. Solid means the frame decoded; dim and
  dashed means it found a ring but could not read it.
- A short amber **arc** marking the *leader*, the start-of-message burst — where the
  message begins. (For which way it runs, hover the readout.)
- **Ticks** crossing the ring at the message's internal boundaries — long ticks between
  fields (gap, leader, length, data, checksum), short ticks between data bytes.

Under each view a one-line readout shows the decoded text and the measured width of one
emitter slot (`px/chip`); it reads `idle` while the scan is not running and `reading…`
until the first frame is read (the Ring View strips' captions say the same). Hover it for the full text, the raw hex and the reading
direction. When a frame
fails, the line shows why and keeps the last message that did decode, so a good read stays
on screen:

| Reason | What to do |
|---|---|
| `no ring` | No circular track was found — the emitter is out of frame, too dim (raise **Scan Gain**), or the pattern is not a closed loop (a line or a Sawtooth sweep). |
| `no leader` | A ring, but no start marker: usually too dim or the emitter is not sending this format. |
| `below resolution` | The message is too long for the ring you are drawing. Raise **Amp**, or shorten the emitter's message. |
| `low contrast @ bit N` | The chips have blurred together at that point in the message — the dot is too big for the chip arc. Raise **Amp**, shorten the message, or improve focus. The hover shows the measured contrast. |
| `chip period inconsistent with LEN` | What was read as a message does not fill the ring the way its length field says — usually a mis-locked start marker on a noisy frame. |
| `no terminating gap`, `truncated` | The ring was garbled — check focus, exposure (the **Status** line must not be amber) and that the emitter's cycle matches the scan frequency. |
| `crc mismatch` | The message arrived damaged. Single frames fail all the time; a *persistent* failure means the emitter's rate and the scan frequency disagree. |

Nothing is corrected: a bad frame is dropped and the next revolution is a fresh read. That
is why the readout can flicker between a decode and a reason while the last good value
stays visible. Turning the switch off removes the annotations and the readout rows
entirely, and stops the decoding work.

### Looking inside the decoder

Each eye's **Ring View** selector in its decoder panel draws the ring decoder's
intermediate stages for that eye. It needs that eye's **Pixels** decoder enabled,
a Ring scan, and a running scan. Its selection is independent of the other eye.

- **Polar** — the ring unrolled: angle left-to-right, radius top-to-bottom. A healthy ring
  is a bright horizontal band with dark gaps; a band that wanders up and down means the
  path is an ellipse (normal), one that leaves the strip means the fit is off.
- **Binary** — the brightness around the ring after normalization, with the on/off decision
  drawn over it. Chips that merge into a smear here are why a decode fails.
- **Segments** — the same trace with the decoded structure marked: the start burst shaded,
  field boundaries as full-height lines, byte boundaries as short ticks, and a blue line
  where the message's data begins.

Turning **Ring View** off stops building the diagnostic strips.

### To brighten a dim source

**Preview Gain** controls both foveas while idle and aligning. **Scan Gain** is separate
for each pattern; each eye uses the gain for its own active pattern. Different patterns
can therefore have different gains without separate per-eye gain profiles. Changing an inactive
profile leaves the current camera gain alone. Stopping a scan restores Preview Gain.
Mode and gain profiles are remembered. Both controls use the gain range shared by the
cameras and stay disabled until it is known. Exiting restores the camera gains and
auto-gain modes from before the session, leaving Manage Cameras settings intact.

The **Invert brightness** switch reverses the brightness of the displayed fovea image.

**Schedule Phase** shifts the mirror and exposure triggers together relative to the scan's
original start reference. Returning to zero restores that cycle phase. Adjusting it live
briefly restarts only the changed eye's schedule while keeping the cameras armed. Use it to adjust timing
against an external emitter; the app does not automatically lock to an external LED signal.

The initial full scan span is 90% of the smaller fovea's calibrated vertical field of view,
rounded down to whole degrees. **Amplitude** shows half that span (the ellipse radius),
independent of emitter distance. For example, 11° FoV gives a 9° full span and 4.5° amplitude.
Manual edits are remembered; right-click the amplitude slider to restore the FoV default.
If a fovea has no separate lens calibration, its FoV comes from the calibrated
wide camera and that eye's measured optical magnification. The maximum is at
least twice the larger vertical FoV, rounded up to whole degrees. If neither
calibration path supplies a valid pair, the default remains 0.5° with a 2° range
fallback. Expanding the range preserves remembered amplitudes for both eyes.

## Capturing frames

The title-bar camera button or **Cmd/Ctrl-S** opens a save preview with the latest
frames already displayed in all three views. **Cmd/Ctrl-Shift-S** saves those
frames immediately. These actions copy the cached 8-bit pixels, including
rectification and Alternating processing applied to the displayed pipes, while scanning
continues. All three views must have a frame. A displayed-frame capture can
include the latest eligible **Pixels** grids and completed **Checker** collections.

### Inspecting a frozen frame

Click a fovea frame, or a cell in the **Pixels** confidence matrix, to open that
eye’s inspector. **Cmd/Ctrl-click** opens both eyes. Each inspector shows the
displayed frame alongside the decoder’s latest result, which can come from a
different frame sequence.

- **Pixels** shows the frozen confidence matrix. Hover a cell in the frame or
  matrix to preview its match. Click to keep that cell selected.
- **Checker** shows the selected spot’s PSF with X and Y centerline plots. With
  no spot selected, it shows the mean PSF and the minimum-to-maximum range of
  the centerlines across fully visible spots in the frozen frame. All spots
  and the mean share the same square field set by the largest footprint in
  that frame. The tile and plots sample every camera pixel, and the plots
  show intensity as a percentage of full scale.

In either inspector, click the selected cell again or click the frame background
to clear the selection. Click another cell to inspect it on the same frozen frame.

The read-only scope below the frame shows the X/Y voltage commands relative to
neutral and the exposure windows from the last confirmed scan at freeze time.
Widen the window to enlarge the frozen frame and the decoder panel together.
The minimum height grows with that row, within the available screen area.
Shorten the window and scroll to see the scope.

Click **Save frame** in the title bar or press **Cmd/Ctrl-S** to export the
frozen PNG and JSON sidecar. Checker saves 16-bit PNG and Pixels saves 8-bit
PNG. Click the live frame or matrix again to refresh the inspection.

### Collecting Checker samples

Under each eye's **PSF** panel, set **Samples** from 1 to 32 and leave **Armed**
enabled for the eyes you want to collect. With a detectable Checker grid, use
the title-bar camera button, **Cmd/Ctrl-S**, or **Cmd/Ctrl-Shift-S** from
MirrorLink. Each armed eye collects fresh detected frames alongside the
displayed-frame capture. The progress counter shows accepted samples.

With Checker enabled for either eye, the app saves the full capture as 16-bit
PNG, including the center reference and both eye previews. Arming controls
which eyes contribute extra samples. The `checker-L` and `checker-R` folders
contain a PNG and JSON per accepted sample and a `collection.json` summary.
Check that `count` matches `requested` and review
any `error` before using the batch. For field PSF comparisons, record target
distance with the capture directory, hold exposure and gain constant where
possible, and compare matching preprocessing settings. Settings in `context`
describe the applied capture configuration. Keep each sample's PNG and JSON
together. The left and right collections sample independently.

The current Checker view and decoder use converted 8-bit RGBA. The JSON
reports that source depth and the PNG's `sample_scale` of 257. Divide the PNG
channel values by 257 to recover the exact 8-bit values used by the decoder
and compare them with the saved PSF measurements. The PSF uses the maximum
of the RGB channels, including any rectification from the source
pipe. Check the source metadata for the frame's coordinate system and
precision.

## Reset Sub-app

Use the reset icon in the title bar and confirm to clear MirrorLink's saved
preferences and reopen it with defaults. Stop any active recording first.
Global settings, camera configuration, calibration records and saved files are
preserved. Save any pending capture you want to keep before resetting.

## Recording

The title-bar record button (or `Cmd/Ctrl-R`) writes the raw left, center, and
right streams to a `.fcap` file, exactly as in the other apps — see
[Recording and Capture](./recording-and-capture.md). You
cannot switch away from MirrorLink while a recording is running; stop it first.

## Related

- [Manual Control](./manual-control.md) — the same steering bench without the
  scan, plus set-points and still capture.
- [Manage Cameras](../getting-started/manage-cameras.md) — the exposure and frame-rate settings
  the scan temporarily overrides.

### Independent eye aiming

Drag the left or right voltage pad to aim that eye independently, including
while scanning. The selected eye's scan center follows the pad; the other eye
keeps its center. These manual eye adjustments reset when leaving the session.
The top and left rails show X and Y volts. The opposite rails show percentages.
Start a drag with **Cmd/Ctrl** to move relative to the current position.
During a relative drag, **Shift** or **Alt** slows movement to one quarter,
and holding both slows it to one sixteenth.
This stops automatic vergence. Releasing a voltage-pad drag
does not start automatic vergence; dragging the wide view restores shared
pointing and its existing automatic-vergence-on-release behavior. Set the scan
axis with the miniature compass in Scan controls.


### Preliminary optical chip matrix

Each eye shows a rectified matrix of estimated chip whiteness (0 black, 1
white). This analysis runs in the vision worker. Ring scans follow the
measured curved ridge, resample by arc length, and estimate local chip widths.
A valid existing ring packet supplies the clock and expected slot count; the
matrix includes the closed seam. Sawtooth scans extract separated
LED traces into independent rows, rectify modest path distortion with the
same native polynomial regression facility used by calibration, estimate the
cross-track optical blur, and fit bounded chip intensities to reduce light
bleeding from adjacent white chips.

For linear scans, optical transitions establish a shared clock when the
image supplies enough evidence. A continuous phase fit across the LED traces
accounts for scan shear before combining those transitions; the grid edges
follow that same fit. Fitted ridge curves and the clock extend across the
entire camera view, including dark margins. Every intersecting cell is retained
in a common bounding matrix. Rows run top to bottom and columns left to right
in the sampled camera image, including displayed rectification.
Vertical optical traces are transposed into that image orientation.

A partly visible cell has a confidence estimate when more than half its inferred
area is in the camera and actual camera samples support the fit. At exactly
half or less, its value is unknown and shown hatched; its visible geometry can
still be selected. Missing camera data is never measured black. The raw export
includes the visible-area fractions, validity mask, and original trace geometry.
An ellipse uses intersecting annular cells/arcs with the same majority rule,
rather than inventing a rectangular lattice across its interior. A clipped
ring keeps partial end tiles without connecting a clock across missing arcs or
claiming a valid complete packet.

Brightness is pooled across the image or visible ring arcs, so an extrapolated
all-dark row does not independently amplify camera noise into white chips. The
reconstruction is frame-local: no prior fit means no invented grid. Insufficient shared-clock evidence leaves the camera-oriented grid unavailable,
with an explicit waiting/unresolved reason. The decoder never substitutes an
independently phased trace matrix or silently reuses a previous grid. Camera capture and scan timing continue independently of decoder work;
each eye's independent worker samples latest images when it has result credit.
The displayed grid has no additional delayed redraw. Result rates depend on the
image, fitting cost and available CPU.

The reconstruction is preliminary. Stored camera captures include intentionally sheared and camera-clipped scans
and check visible QR finder cells; this does not claim full photographed QR
payload decoding. Synthetic arbitrary binary grids, including shears crossing
multiple cell pitches and 128/256-trace fixtures, check known chip
content; these checks do not establish accuracy for every emitter or camera.
Repeated equal symbols can hide clock subdivisions, so an optically fitted
matrix can remain ambiguous. Constant traces, insufficient transitions, poor
separation, inconsistent clocks, and chips smaller than the estimated blur can
produce an unresolved result. A matrix does not imply a decoded payload or valid
CRC. Whiteness estimates are fitted intensities, not calibrated probabilities.

With an enabled eye that currently has a grid, both the normal displayed-frame
capture and immediate-save shortcut include `left.decoder.svg` and
`left.decoder.json`, and/or the corresponding `right.decoder.*` files. The SVG is
a standalone, equally sized confidence-cell figure with hatched excluded cells.
The JSON schema is `foveacam.decoder.v1`: `matrix` contains full-precision
confidence values and `null` for excluded cells; `validity` carries the matching
boolean mask. `readout.rows` uses this same camera orientation. Original optical
trace rows remain in `readout.traceRows` with their paths, pitches and lattice
indices; geometry records the source trace axis/boundaries and whether the
matrix was transposed. Transposed camera rows carry `sourceColumn` to identify
the original longitudinal cell. Alignment and quality are retained. `decoderFrame` records the decoded image's
sequence, timestamp, dimensions, applied mode/profile and profile revision;
`previewFrame` records the displayed image metadata. Exact native sequence and
nanosecond timestamps are decimal strings alongside compatibility numeric fields.
These fields identify when a decoder result is older than the displayed camera
image. Pixels and readouts are copied together before any asynchronous save
work, without requesting new camera frames; immediate save preserves a pending
preview capture. Results from obsolete decoder profile revisions are discarded.
