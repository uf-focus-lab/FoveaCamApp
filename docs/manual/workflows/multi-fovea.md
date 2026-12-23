# Tracking - Multi

Open **Tracking - Multi** with [three cameras](../getting-started/manage-cameras.md),
a [calibrated rig](./calibration.md) and a controller that supports rolling
visits. The mirrors start visiting the enabled targets automatically.
Each target can hold a fixed position or follow a moving feature.

The tour button at the top left of the controls panel stops the tour and starts it again. A
stopped tour stays stopped through edits and reconnects until you press it.
The button turns red when the tour is unavailable; hover it for the reason.
A warning mark beside a target number shows that its last edit leaves the
mirror's range, or that a ring or strip keeps missing its code boundary;
hover it for the reason. The previous tour keeps running.

## Inspect the tour

Next to **Center Wide**, **Loop rate** shows how often the first enabled
target is visited.

Hover over **L** or **R** after the wide camera controls to preview that
mirror’s path. Click to keep it visible, then click again to hide it.
The solid cyan line follows the left mirror and the dashed green line
follows the right. Both can be visible together. The lines show commanded
motion projected through the rig calibration. Measuring physical motion
requires a separate observation.

Hover over a target tile to highlight its box and the matching group in
the gallery grid. A line in the target’s color connects the tile and box.
Your selection stays in place.

The sidebar shows the selected target’s cameras and mirror paths.

- **Fovea views** shows only the selected target. For a monocular target,
  the other camera’s tile shows **Fovea unused**. Deselecting the target
  clears both images.
- **Tour** shows the visit rate, the longest gap, the failed exposures and
  the skipped visits for each target. Hover the health cell for planner
  details.
- **Exposure** sets an object's pulse. Unlink the cameras to give each eye its
  own exposure.

## Place and edit targets

In wide windows the target list sits between **Center Wide** and the
settings panel. In narrower windows it moves below the image.

1. Select a numbered box or its tile. Drag on the wide
   image to move it. The dashed perimeter shows the available steering range.
2. To create another target, select **Add** or click the selected tile again
   to clear the selection, then click or drag where the target should go.
3. In the sidebar header, choose **Stereo** for both cameras, **Mono**
   for one, or **Off** to pause the target and keep its settings.
   Selecting **Mono** turns on **Auto** so the scheduler chooses the eye.
4. Select an object exposure, a 1D ring or a 2D strip. The inspector applies
   edits during the tour.
5. For a moving target, enable **Track**. Shift-drag around a textured
   feature or resize the dashed patch with its corner handle. The solid
   outline shows the static fovea field of view. Use **Reseed** to reacquire
   a lost feature. **Auto vergence** adjusts the distance for mono and stereo
   objects using the wide camera. Stereo rings and strips use matched
   fovea image pairs.

While you drag, the bottom of the sidebar shows the selected target’s
live fovea images. Tracking and auto vergence pause for that target.
The mirrors follow the pointer. Release to save the
position and resume the enabled features from the new patch.

In **Mono**, **Auto** assigns a camera that can reach the target. In shared coverage
it uses estimated visit durations to balance each group of mono visits
between stereo visits. It keeps the current assignment for small changes.
The **L** and **R** switches show the assignment and stay locked until you
turn off **Auto**. This keeps the current eye. Use the arrow on the unused
tile to transfer the target directly to that eye. Turning off one eye in
**Stereo** also enters manual **Mono**. Turning off both eyes selects **Off**.

**Auto reorder** is on by default. With three or more targets the tour
visits the nearest remaining target next. The cards stay in place. Turn it
off to follow the list exactly. Remove a target with
its close button. **Reset** restores one object at the centre. Disabling or removing
all targets pauses new visits while the wide feed stays live. Enable or add
a target to resume.

Open the warning triangle in the title bar to review errors.
After a rejected edit, **Revert** restores the last accepted targets and
**Retry** submits the current settings again.

### Fovea gain

Each camera uses the lowest gain requested by its enabled targets. For
example, pairing a 0 dB ring with a 24 dB object keeps that camera at
0 dB. The object receives a 24 dB boost in its preview. **Auto** adjusts
that boost from recent images and keeps the camera at its minimum gain.
Raising the lowest setting can help dim objects when the brighter targets
still have room before saturation.

Recordings keep the original samples. Digital gain can
make sensor noise more visible and cannot restore signal lost to clipping
or quantization.

### Setting up a scan

**Amplitude** is measured from the centre, so the full sweep is twice as
long. It starts with a sweep of 80 % of the fovea's height. **1D ring** and
**2D strip** become available once the wide camera delivers images.

**Ringing** gives the largest path error predicted in the target's last visit,
in fovea pixels, and turns amber past half a pixel. The **Amplitude** percentage
beside it gives the share of the asked amplitude flown, amber below 100%.

**1D ring** exposes during one turn of an orbit. Leave **Axis ratio** at 1
for a circle. **Orbit phase** sets where on the orbit the turn starts.

**2D strip** makes one linear pass. At 50 Hz the pass takes 20 ms.
**Start** and **End** select the exposed portion of the pass.
**Code rate** sets the scan period for either mode. At 200 Hz a scan takes
5 ms. Camera recovery, the other targets and mirror travel all affect the
revisit rate.

**Auto axis** starts on. Center the bright strip in the target. The scan
stays perpendicular to it and holds the last reliable angle when the strip
is hard to see. Turn the axis dial to take manual control. Zero points down.

**Schedule phase** anchors the scan to the tour clock. At 50 Hz a 90° phase
selects starts 5 ms after each 20 ms boundary. The exposure window applies
relative to that start. The tour clock alone cannot synchronize an
independent LED clock.

### Tracking a moving LED strip

Place the target near the center of the lit strip in **Center Wide**.
Turn on **Track**. **Auto** checks the first frame and shows **Auto · LED**
when it finds a bright bar near the patch center. Otherwise it shows
**Auto · KCF**. If the strip was dark, choose **Reseed** while it is lit.

Choose **LED strip** to keep looking for a bar, even if it is dim or a little
off center. Choose **KCF** to track texture when a reflection looks like a
strip. Switching applies to this target alone. The **2D strip** scan setting
controls mirror motion independently of this choice. Slower code rates can
raise the maximum track age to cover the full scan and wait for its phase.

## Gallery and recording

Open the gallery with the stacked photos button above the top left of the wide image. Select a group
to enlarge it and pause the other previews. Click it again or press Escape
to return to the grid. Gallery focus does not change the visit schedule.

The [title-bar recorder](./recording-and-capture.md) saves the three camera
streams, the [exposure records and target roster](../../spec/application/multi-fovea.md#recording)
inside one `.fcap` file. You can move, edit, add and remove targets while
recording.
