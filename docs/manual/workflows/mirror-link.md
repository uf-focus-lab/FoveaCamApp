# MirrorLink

MirrorLink points both fovea mirrors at one spot and then sweeps them fast along
a small path around it while the controller triggers the fovea cameras at exact
points on that path. By default the path is a circle and each camera takes
exactly one frame per revolution, so a light source that blinks on and off at its
own rate paints a **dashed ring** in every fovea frame: the gaps in the ring are
the source's off-periods, so the ring itself is the decoded signal. Use it to
read a free-running optical transmitter, or simply to see a blink pattern you
cannot resolve frame by frame. The **Scan Pattern** pane also offers an ellipse,
a straight line, a triangle sweep that runs out and back along a line, which
can take one or two frames per cycle, with each direction selected independently, and a sawtooth sweep that only runs
out and snaps back, one frame per cycle (see *To scan*).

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
  see the raw sensor image. In triangle mode, frames from the falling sweep are
  flipped upright. The ring readout appears with **Pixels** selected for an
  ellipse scan (see *Reading the emitter*).
- **Center Wide** (orange) is the wide view you steer on. It carries a crosshair
  where you aimed (the scan center, unless **Auto Vergence** holds a pan) with
  its angle in degrees, the scan path with its exposed stretches drawn thicker,
  and a small cyan and greenyellow circle showing where each
  fovea is currently aimed.
- **Right Fovea** (greenyellow) shows the right fovea.

Below the camera row, the two position pads sit at the outer
edges. They show the commanded scan paths and their centers. **Start Scan**,
**Auto Vergence**, and per-eye display controls use the space between the pads.
Scroll down to reach these controls when the camera row fills the window.

The bottom **Controls** drawer holds **Scan Controls** between both decoder panels.
Click the up chevron at the bottom edge to open it or press `` Ctrl-` ``. Drag the
horizontal grip to resize the drawer, or click the grip to close it. The drawer
stops growing when its controls fit. Scroll within the drawer to see any controls
below the visible area. The per-eye display controls
include **Preview Gain**, **Scan Gain**, **Invert brightness**, and **Rectify**.
If rectification is unavailable, the **Rectify** tooltip explains why. The gear
beside **Auto Vergence** opens its settings and the manual alignment controls.

### To aim

Press and drag on the **Center Wide** view to aim both foveas. They follow
the cursor; a crosshair with a degree readout marks where you aimed and the
dashed path previews what the mirrors will trace. Releasing a target drag while the
scan is idle automatically engages **Auto Vergence** to finish alignment. A drag during
a scan changes the aim without engaging vergence. The **Axis** compass in
**Scan Controls** sets the scan direction. The **Verge Distance** slider sets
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
2. Release the target drag to engage **Auto Vergence**, or press its button. The line beside it reads `tracking` and **Verge Distance** /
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

Other things the status line can say: `hold: match low score` — neither view is confident
enough to steer on; `hold: match stale` — one fovea's frames stopped arriving.

Moving **Verge Distance** or **Vertical Shift** yourself while the loop runs is allowed:
the loop takes your value as its new starting point and carries on from there. Steering
somewhere new re-aims it at the new spot.

**The PID sliders** in Auto Vergence settings are the same three groups Disparity Scope has —
**Pan** (how the pair is centred on the target), **Depth** (the convergence distance) and
**Vertical** (the toe between the eyes) — each with **Kp** how hard it corrects, **Ki** how
it removes the last bit of standing error and **Kd** damping if it overshoots. **Min Match
Score** is the confidence below which the loop refuses to steer. The reset button in each
heading puts that group back. The defaults are a slow, safe loop; raise Kp first if it
crawls.

While the loop runs, a small dashed circle in each fovea's colour marks where that fovea
was found in the wide view. If the status sits at `hold: match low score`, look at those
two marks: on the right thing, the scene is simply low-contrast — lower **Min Match
Score** or raise **Preview Gain**; somewhere else entirely, a fovea has locked onto a repeating
pattern, so steer at something more distinctive. `no calibration` means the wide camera has
no undistort calibration and the loop has no map to steer with — calibrate it first. A
refused engage leaves the status at `off — refused` with the reason in its hover.

### To scan

Scan controls start linked. **Split left/right** opens independent settings for each eye;
the link button copies the most recently edited eye’s settings to both eyes. Each eye
runs its own scan and can have a different pattern, frequency, phase, amplitude and
exposure windows when split. Frequency defaults to **50.00 Hz**, up to the camera limit.
Linked controls use the slower fovea camera’s maximum frame rate. Split controls use
each eye’s own limit. Your frequency and other scan settings are remembered. Opening
the tool never starts a scan automatically.


The scan's shape and **Frequency** live together in the drawer's **Scan controls**. The path on the **Center Wide**
view always previews what the current settings will trace — dashed before you
start, solid while it runs — and the stretches drawn thicker are the parts the
cameras actually expose.

1. Pick a **Mode** (the last-used mode is remembered): **Ellipse** (a closed loop — the circle, an ellipse or a
   straight line), **Triangle** (a straight sweep out and back) or
   **Sawtooth** (a straight sweep out only, then a snap back).
2. Drag the miniature **Axis** compass to point the scan. Ellipse/Triangle `0°`
   points right; Sawtooth `0°` sweeps top-to-bottom. Keep holding and move farther
   from the compass for finer control: the pointer stays captured until release.
   Angles snap to whole degrees; hold **⌘/Ctrl** for continuous angles. Arrow keys
   step by one degree, or by `0.1°` with **⌘/Ctrl**. Focus the dial and press Backspace,
   Delete, or Home to restore its default axis. Right-clicking the dial also resets it.
3. Set **Amplitude** (the range expands to include the FoV default): the radius along the axis for the ellipse, half the
   sweep for the triangle and the sawtooth.

   **Reverse** rotates the scan axis by 180° around the aimed center. Press it again to
   return to the previous direction. The resulting axis is remembered.

   **Frequency** shows two decimal places in hertz. Arrow keys adjust it by 0.10 Hz,
   or by 0.01 Hz with **⌘/Ctrl**. Right-click resets it to 50.00 Hz or the slider
   maximum, whichever is lower. The controller schedules periods in whole microseconds,
   so the maximum shown can be slightly below the camera’s frame-rate limit.

4. Shape it per mode:
   - **Ellipse** — **Ratio** sets the minor-to-major radius: `1.00` is a circle,
     smaller values flatten it, and `0` collapses it into a line.
   - **Triangle** — one sweep out and one back form a full cycle, so **T** is
     twice the base frequency period. Allocate the cycle between rising and falling
     sweeps to set their speeds independently, then select which sweeps trigger an
     exposure. At least one nonzero sweep must expose each cycle. A 0% sweep becomes
     an instantaneous commanded reset and cannot expose; this requires firmware 2.5+.
     **Sync windows** copies relative window fractions and the exposure offset; unequal
     sweep times can still give unequal exposure durations. Turn it off to move each
     window independently. Falling frames are flipped before display, including when
     only falling exposures are enabled. On a **Timed** camera every enabled exposure
     uses the first enabled sweep's duration; a lone falling window remains editable.
   - **Sawtooth** — one forward sweep and an instant commanded return form a cycle.
     The hardware filter smooths the return; the default window leaves settling time.
     Firmware 2.5+ supports the exact commanded reset. Older firmware uses a one-microsecond
     return, recorded in the capture's compilation information.

   The voltage scope plots the compiled **X/Y commanded voltage**, relative to the
   neutral voltage at the demanded location. Its time axis spans **−0.5T to 1.5T**;
   **T always means a full cycle**, including both triangle sweeps. It shows no voltage
   trace without steering calibration. Each eye has its own scope and calibrated
   voltage trace, including when the scan controls are linked.

   Drag either edge of a shaded window to adjust that exposure edge. Drag the body to
   offset exposure relative to mirror motion while preserving its duration. Offsets can
   be earlier or later, and windows can cross the period boundary. Triangle windows
   move independently with Sync off; with Sync on, edits affect both sweeps. Arrow keys
   fine-tune the focused edge or body; Shift increases the step. The camera's duration
   and readout limits still apply. Exposure offsets keep each triangle marker associated
   with its original sweep across the period boundary.

   Drag the **Schedule phase** dial to shift motion and exposure triggers together relative
   to the scan’s original start reference. Twelve o’clock is zero and a full clockwise
   turn spans one cycle. Arrow keys adjust phase by 0.01 rad, or by 0.001 rad with **⌘/Ctrl**.
   Backspace, Delete, or Home on the focused dial returns it to `0.000 rad`. Right-click
   also resets it. In either dial's numeric readout, Backspace and Delete edit the text.

   An explicit Fourier path appears as **Custom**. Its frequency controls one full
   cycle. Reverse rotates the entire Fourier path around the aimed center. Select a named
   pattern to replace it.
5. Press **Start Scan** (it stays disabled until the three cameras are leased —
   hover the row to see what it is waiting for). The path goes solid. The status
   line next to the button shows what is running, for example `ellipse · 10.00 Hz · 100.0 ms · 0.0–95.0
   ms` (mode, frequency, period, exposure window) or `triangle · 10.00 Hz · 200.0
   ms · 5.0–95.0 + 105.0–195.0 ms` (the two windows, timed within the doubled
   period). Hover it for the trigger bookkeeping.

6. Adjust settings while it runs. A changed eye briefly pauses after its current exposure,
   then restarts at its original schedule phase. The other eye keeps scanning with its
   existing camera timing. Linked edits update both eyes. If the controller clock link
   has lapsed, an edit stops the scan until the clock recovers; press **Start Scan** again.
7. Press **Stop Scan** to halt both eye schedules immediately. Their final exposures finish
   before the cameras return to preview and the mirrors return to the aiming center.

The scan needs a controller with firmware 2.3.0 or later: the pattern runs on
the controller itself, which fires the camera triggers at exact points along
the path. On older firmware **Start Scan** is refused and the hover says why.

The commanded path is exact, but the mirrors themselves roll off at high
frequency, so the path you actually see shrinks as you raise the frequency. That
is physical, not a bug — pick the highest frequency where it is still usable.

The position pads under the fovea views draw the commanded path in volt space.
The path is faint before the scan and solid while it runs. The round marker
marks the path center.

### What the exposure override does

While the scan runs MirrorLink takes over both fovea cameras' **trigger** and
**exposure**: each camera is triggered by the controller at the start of a
window and exposes for exactly as long as the window lasts, so a frame covers
precisely the stretch of path drawn thick on the wide view. It does not change
anything saved in [Manage Cameras](../getting-started/manage-cameras.md): the pre-scan settings
are remembered when the scan starts and written back when it stops or when you
leave the app.

A camera model that cannot take the trigger's length as its exposure falls back
to a fixed exposure as long as the first window; the status line then ends in
`· timed`. The status line turns amber when the cameras stop answering the
trigger (no exposure has completed for two scan periods — also mid-run, after
good frames, e.g. a trigger cable coming loose), or when the scan cannot run exactly as set — its hover starts with
*Exposure mismatch —* and names why. It is also amber while idle after a
refused start or a stopped scan (*idle — refused*, *idle — stopped*, below).
Hover it while idle to see what the current settings would run — or, while one
of those messages stands, its reason.

| Amber reason | What it means, what to do |
|---|---|
| trigger rate above the camera's maximum frame rate | The cameras cannot take frames that fast — lower **Scan Frequency**. |
| exposures closer than the sensor readout | Two exposures END closer together than the sensor needs to read out a frame — in triangle mode make both windows end at the same point of their sweep (**Sync Windows** does this), or lower **Scan Frequency**. |
| exposure windows too close for reliable flipping at this frequency | The two triangle frames are too close together in time to tell apart which one to flip — widen the spacing between the windows, or lower **Scan Frequency**. |
| unequal windows: Timed exposure gives both the rising window's length | On a timed-fallback camera with **Sync Windows** off, the camera takes the rising window's length for both frames; set the windows equal (or turn Sync on) if that is not what you want. |
| Timed exposure would run into the next trigger | On a timed-fallback camera the exposure the camera can take is longer than a whole sweep (its minimum exposure is above one sweep — the **Scan Frequency** period; a triangle's full period is two sweeps), so a frame would still be exposing when the next trigger arrives — lower **Scan Frequency**. Shortening the windows does not help: the app already keeps a shorter exposure inside its sweep. |
| Timed exposure clamped to the camera's exposure range | On a timed-fallback camera the window is longer or shorter than the camera can expose — change the window's length. |
| controller clock calibration lapsed | The controller's clock link stopped answering mid-scan, so the frames can no longer be timed against the path — check the controller's connection. The scan keeps running meanwhile, but a **Mode** or **Scan Frequency** change — or the app's own restart when live edits used up the controller's pattern tables — stops it until the clock recovers (then press **Start Scan**). |
| replacement swap unconfirmed — the mirror may run the previous edit | A live edit did not get through cleanly and the controller may be running either the old or the new path. The app retries once on its own; otherwise make any change to the scan's aim or shape (even back to the same value) — steer, verge/shift, amplitude, ratio, axis or windows; a **Mode** or **Scan Frequency** change also settles it. **Scan Gain**, **Ring Reader** and PID edits do not. A retry that fails after stopping the uncertain path settles it too. On a timed-fallback camera the exposure stays at the shorter window meanwhile. If further changes also fail to get through, the app restarts the scan. |

If **Start Scan** is refused the status line reads *idle — refused* and its
hover carries the reason: no cameras leased; no controller connected; the
controller firmware is too old; the controller clock is not calibrated yet —
wait a moment and press again; a camera rejected the settings (*exposure
override failed*); the controller could not start the pattern
(*trajectory start failed*); or the controller ended the pattern, or
disconnected, while it was being started (*the controller ended the trajectory
run before the scan started*, *controller disconnected before the scan
started*).

If a running scan is stopped under you, the status line reads *idle — stopped*
(amber) and its hover says why: the controller ended the run or cancelled it;
the controller disconnected; a **Mode** / **Scan Frequency** restart, or the
app's own restart when live edits used up the controller's pattern tables,
failed (*scan restart failed*); after a live edit, a timed-fallback camera rejected
its new exposure (*exposure re-apply failed*), the triangle's frame flipping
could not be rebuilt (*flip pipe rebuild failed*) or the re-upload ended the
run (*live trajectory re-upload ended the run*); or the controller's clock had lapsed when
you changed **Mode** or **Scan Frequency**, or when the app restarted the scan
because live edits used up the controller's pattern tables (*controller clock
calibration lapsed — press Start once it recovers*).

Either message stays put until you press **Start Scan**, which checks again
(**Stop Scan** is not offered while idle) — it is not re-checked on its own, so
the hover ends with *Press Start to re-check.* (unless the reason already says
when to press Start).

### Reading the emitter

Each fovea has independent **Pixels** and **Checker** decoder buttons. Select a mode
and start scanning, or click the selected mode again to turn that eye's decoder off.
Both eyes start with decoding off. **Pixels** reads chips and ring packets. For
**Checker**, use the checker emitter with a **Triangle** or **Sawtooth** scan.
An eye can decode its own pattern and mode while the other eye runs independently.

Each active decoder works on the latest frame in its own worker. A slow decode skips
intermediate frames while the camera continues streaming. The worker waits for the
previous result to be consumed before sampling again. The profiler shows a row for
each active eye, with separate utilization and input/result rates.

In linear **Pixels** mode, the **Sample grid** button below the matrix toggles
chip outlines in that eye’s camera view. Hover a cell to highlight its visible
footprint, including hatched cells that have some camera coverage. Hover works
with the outlines off. The live image can be newer than the decoded geometry.

With the **Checker** drawer open, hover a detected spot in the camera view to
see its PSF. Move off the spot to clear the tile. Open a frozen frame inspector
to see the mean and centerline ranges across the frame.

Ring packet decoding needs a closed path. **Triangle** and **Sawtooth** scans
instead infer a linear chip matrix; a grid does not imply a valid ring packet.
The reader samples the same pipe as the view, including rectification and
triangle flips when enabled.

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
| `no ring` | No circular track was found — the emitter is out of frame, too dim (raise **Scan Gain**), or the pattern is not a closed loop (a line, the triangle or the sawtooth). |
| `no leader` | A ring, but no start marker: usually too dim or the emitter is not sending this format. |
| `below resolution` | The message is too long for the ring you are drawing. Raise **Amplitude** (Scan Pattern pane), or shorten the emitter's message. |
| `low contrast @ bit N` | The chips have blurred together at that point in the message — the dot is too big for the chip arc. Raise **Amplitude** (Scan Pattern pane), shorten the message, or improve focus. The hover shows the measured contrast. |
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
an ellipse scan, and a running scan. Its selection is independent of the other eye.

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
rectification and triangle flips applied to the displayed pipes, while scanning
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
of the RGB channels, including any rectification and flip from the source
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

### Independent eye aiming and exposure lag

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

Exposure timing offsets are remembered between sessions. Drag a scope window body
to shift its exposure triggers relative to mirror motion and compensate lag. Schedule Phase still shifts the mirror
and triggers together. The offset preserves exposure duration and wraps trigger
starts into the periodic table; an exposure can finish after the mirror period
ends. The 95% maximum window retains its readout gap (1 ms at 50 Hz). Live timing
edits use the same table replacement as window edits and may produce a transient
busy trigger while an exposure from the previous table finishes.

### Preliminary optical chip matrix

Each eye shows a rectified matrix of estimated chip whiteness (0 black, 1
white). This analysis runs in the vision worker. Ellipse scans follow the
measured curved ridge, resample by arc length, and estimate local chip widths.
A valid existing ring packet supplies the clock and expected slot count; the
matrix includes the closed seam. Triangle and sawtooth scans extract separated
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
in the sampled camera image, including displayed flips and rectification.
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
