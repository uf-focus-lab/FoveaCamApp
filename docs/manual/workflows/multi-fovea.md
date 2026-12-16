# Tracking - Multi

Open **Tracking - Multi** with [three cameras](../getting-started/manage-cameras.md),
a [calibrated rig](./calibration.md) and a controller that supports rolling
visits. The mirrors start visiting the enabled targets automatically.
Each target can hold a fixed position or follow a moving feature.

The tour button at the top left of the controls panel stops the tour and starts it again. A
stopped tour stays stopped through edits and reconnects until you press it.
The button turns red when the tour is unavailable; hover it for the reason.
A skip mark beside a target number shows its last skipped visit; hover it for
the reason.

## Inspect the tour

Hover over **L** or **R** after the wide camera controls to preview that
mirror’s path. Click to keep it visible, then click again to hide it.
The solid cyan line follows the left mirror and the dashed green line
follows the right. Both can be visible together. The lines show commanded
motion projected through the rig calibration. Measuring physical motion
requires a separate observation.

Hover over a target tile to highlight its box and the matching group in
the gallery grid. A line in the target’s color connects the tile and box.
Your selection stays in place.

The two panels above the target settings collapse independently.

- **Fovea views** shows only the selected target. For a monocular target,
  the other camera’s tile shows **Fovea Unused**. Deselecting the target
  clears both images.
- **Mirror paths** shows the last completed loop. Choose **XY** for the
  two mirror paths or **V / t** for X and Y drive voltages over time. Both
  eyes share the same voltage scale. Hover over a target tile to preview
  its exposure intervals. Move away to return to the selected target.
  Only cameras with a recorded strobe get a highlight. A stationary
  exposure appears as a dot in XY.

## Place and edit targets

In wide windows the target list sits between **Center Wide** and the
settings panel. In narrower windows it moves below the image.

1. Select a numbered box or its tile. Drag on the wide
   image to move it. The dashed perimeter shows the available steering range.
2. To create another target, select **Add** or click the selected tile again
   to clear the selection, then click or drag where the target should go.
3. Choose **Stereo** for both cameras or **Mono** for one. Mono starts
   on **Auto**. Click the selected **Mono** segment again to choose
   **Auto**, **Left** or **Right**. Select an object exposure, a 1D ring
   or a 2D strip. The inspector applies edits during the tour.
4. For a moving target, enable **Track**. Shift-drag around a textured
   feature or resize the dashed patch with its corner handle. The solid
   outline shows the static fovea field of view. Use **Reseed** to reacquire
   a lost feature. For stereo targets, **Auto vergence** adjusts the distance
   using matched image pairs.

While you drag, the bottom of the sidebar shows the selected target’s
live fovea images. Tracking and auto vergence pause for that target.
Each new visit uses the latest pointer position. Release to save the
position and resume the enabled features from the new patch.

**Auto** prefers a camera that can reach the target. If both can reach it,
the app favors the camera with fewer assigned mono targets. It stays on that
camera until only the other one can reach the target. **Left** and **Right**
keep the camera fixed. **Off** pauses the target without removing its settings.

**Auto reorder** is on by default. At each pass the app looks for an order
that reduces waiting for camera readiness and scan phase. It favors less
mirror travel for equal durations. The cards stay in place. Turn it off to
follow the list exactly from the next pass. Use the arrows beside the target
name to adjust the list. Remove a target with
its close button. **Reset** restores the three examples. Disabling or removing
all targets pauses new visits while the wide feed stays live. Enable or add
a target to resume.

Open the warning triangle in the title bar to review errors and skipped visits.
After a rejected edit, **Revert** restores the last accepted targets and
**Retry** submits the current settings again.

### Fovea gain

Each camera uses the lowest gain requested by its enabled targets. For
example, pairing a 0 dB ring with a 24 dB object keeps that camera at
0 dB. The object receives a 24 dB boost in its preview. **Auto** adjusts
that boost from recent images and keeps the camera at its minimum gain.
Raising the lowest setting can help dim objects when the brighter targets
still have room before saturation.

Recordings keep the original samples. The [embedded visit journal](../../spec/application/multi-fovea.md#visit-journal)
stores the camera and digital gain for each matched frame. Digital gain can
make sensor noise more visible and cannot restore signal lost to clipping
or quantization.

### Setting up a scan

**1D ring** exposes one full turn and starts as soon as the approach and
camera timing allow. Leave **Axis ratio** at 1 for a circle. **Auto timing**
chooses a smooth entry bearing and uses the calibrated lead when available.
Turn it off to set **Orbit phase** and **Margin**.

**2D strip** makes one linear pass. At 50 Hz the pass takes 20 ms.
The mirror uses the available time to ease into the sweep. After the
commanded sweep, it can continue directly into the next approach.
**Start** and **End** select the exposed portion of the pass.
**Code rate** sets the scan period for either mode. At 200 Hz a scan takes
5 ms. Camera recovery, the other targets and mirror travel all affect the
revisit rate.

**Auto axis** starts on. Center the bright strip in the target. The scan
stays perpendicular to it and holds the last reliable angle when the strip
is hard to see. Turn the axis dial to take manual control. Zero points down.

**Schedule phase** anchors the strip to the controller run clock. At 50 Hz
a 90° phase selects starts 5 ms after each 20 ms boundary.
The exposure window and shutter delay apply relative to that start. The
controller clock alone cannot synchronize an independent LED clock.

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
streams and the [visit journal](../../spec/application/multi-fovea.md#visit-journal)
inside one `.fcap` file. You can move, edit, add and remove targets while
recording. A visit already scheduled may finish with the previous settings.

## Try a simulated tour

To try a mixed route without a camera, open **Utilities → Multi Tracking
Planner**. The chart and 80-LED bar travel on separate rails. The ring stays
fixed. Drag targets in the wide view and assign each one an eye or stereo
pair. Choose an object, 1D ring or 2D strip, then press **Step** to inspect one
visit or **Play** to follow the loop. **Replay JSONL** saves the simulated
events. Save before pressing **Stop**, which clears the playback history.
