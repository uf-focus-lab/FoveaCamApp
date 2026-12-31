# Recording and Capture

Every FoveaCam app can **record** a continuous session to disk and **capture** a still shot of the current cameras. Recording streams live frames to a `.fcap` recording file for later review in the [Viewer](./viewer.md); capture freezes and stacks the current frames into images you save as PNG/JPG/BMP/TIFF. Both are driven from the title bar of whichever app you are in.

**Prerequisites:** an app with a live camera session (any of the control or calibrate apps — see [Getting Started](../getting-started/desktop-app.md)). Recording and capture share the cameras, so only one of them can run at a time per camera set (see [Exclusivity](#exclusivity)).

---

## Run directory

Opening a sub-app starts a run with a dated directory such as `20261213-141516.mirror-link`. Still captures, quick captures, and recordings share that directory until you close or reset the sub-app. A successful **Save** or **Start** makes an edited directory the destination for all subsequent outputs in that run, including keyboard shortcuts. Cancelled or failed operations leave it unchanged. Existing files stay in place.

Capture folders and recording files count separately, so `0001/` and `0001.fcap` can coexist. The capture preview remembers the next number when you close and reopen it.

## Recording

The **Record** button is the hollow circle in the title bar, next to the camera icon. It is greyed out and unclickable in an app that has no recordable streams; where recording is available it lights up on hover.

### To start a recording

1. Click the **Record** button. A **Select Recording Destination** panel drops down from the top-right.
2. The panel shows a path as two fields separated by `/`: a **Save directory...** on the left and a short **sequence** name on the right, followed by the fixed `.fcap` extension. Both fields are pre-filled with a dated default; edit either.
3. If the directory is not writable, or a recording with that sequence name already exists, the path row outlines in red and **Start** is disabled. Change the directory or the sequence name until the red clears.
4. Click **Start** (green), or press `Enter`. The panel closes and the **Record** button becomes a red square, with the time recorded beside it.

Each recording is a single file named after the sequence — `<directory>/0001.fcap`. The sequence name auto-increments after each recording, so repeated takes land as `0001.fcap`, `0002.fcap`, and so on inside the same directory.

### To start or stop without the dialog

Press `Cmd/Ctrl-R`. In a recording-capable window this toggles recording immediately using the current save-directory and the next sequence number — no destination panel. Press it again to stop. In a window with no recording available it does nothing.

### To stop a recording

Click the red square of the **Record** button (or press `Cmd/Ctrl-R`). Recording stops and the button returns to its hollow idle state. If the recording finalized successfully, the [Viewer](./viewer.md) opens automatically on the new `.fcap` file — one Viewer window per file.

### Reading the recording stats

While recording, point at the **Record** button or the time beside it: a table appears, one row per stream. A click on the time keeps it open until the recording ends; another click or `Escape` closes it. Its columns, each with a tooltip:

| Column | Meaning |
|---|---|
| **pub** | Frames the camera *published* to this stream (the total offered). |
| **wrote** | Frames actually written to the `.fcap` file. |
| **fps** | Current write rate. |
| **size** | Bytes written so far for this stream. |
| **drops** | Frames lost. |
| **queue**, **burst**, **zip** | The same frames by their cause. |

`pub` always equals `wrote` plus `drops` — the count is honest, so a climbing **drops** number means frames are genuinely not reaching disk. The last three columns tell you *why*:

- **queue** — frames piled up faster than they could be handed off to the writer (the recorder's in-memory queue overflowed). This points at the writer or disk being momentarily too slow.
- **burst** — the reader fell behind the camera and the camera overwrote frames before they were read (the shared frame buffer lapped). This points at the source being faster than the recording pipeline can keep up.
- **zip** — the compressor fell behind the camera.

A wide, full-rate, high-bit-depth stream can drop frames on purpose when the disk cannot keep up — some drops on such a stream are expected. If **drops** climbs steadily on every stream, stop, record fewer/lighter streams, or record to a faster disk.

### Where recordings land

Recordings are `.fcap` files. Unless you change the path, they go into a dated per-app folder under your default save location, named for the date-time and the app. The `.fcap` file is what the [Viewer](./viewer.md) opens.

### Compression

By default recordings store the raw sensor data uncompressed. The **Compression** setting (in [Settings](./settings.md)) can switch this to **zlib (lossless)**, which compresses every recorded camera stream losslessly — the file is smaller and the [Viewer](./viewer.md) opens it exactly the same way, with no quality loss and nothing extra to do on playback.

The method is read **when a recording starts**, so changing it applies to your *next* recording; a recording already running keeps the method it began with. Old recordings made before you changed the setting still open normally.

Lossless zlib is not free: at full-rate 12-bit capture on all three cameras it may not keep up, in which case the recorder drops frames rather than stall — watch the **drops** column of the recording table (see [Reading the recording stats](#reading-the-recording-stats)). When you need every frame guaranteed, record with compression set to **None**.

Every recording also stores the controller's exposure records for the fovea streams, so each hardware-triggered fovea frame keeps its exposure times and mirror path. [Tracking - Multi](./multi-fovea.md) adds the target roster, which the Viewer uses to sort frames into one track per target.

---

## Capture

Capture takes a single high-quality still — in a stereo/fovea app that is the left, right, and center frames stacked together; in a single-camera app (see below) it is one sensor image. Captures are held in memory until you save or discard them.

The **camera** icon in the title bar opens the **Capture preview** window; `Cmd/Ctrl-S` toggles the same window. The icon is disabled in apps that hold no capturable cameras.

### To take and save a capture

1. Click the title-bar **camera** icon (or press `Cmd/Ctrl-S`) to open the **Capture preview** window.
2. Click **Capture shot** (bottom-right of the window). While the shot is being taken the button reads **Capturing…**.
3. The window fills with the shot: one tile per captured stream (left / center / right, or the single sensor), with its size, channels and exposure in a line below. Hover over the line for everything that is stored with the picture.
4. In the path row at the top, set the **directory** and **sequence** name (same `/`-separated path fields as recording) and pick the image format (`.png .jpg .bmp .tiff`; 16-bit data always saves as `.png`). An invalid or already-used path outlines red and disables **Save**.
5. Click the **Save** icon button. It spins while the images are written, and the window closes once they are. Click the **Discard** (trash) icon instead to throw the shot away and close the window.

Closing the **Capture preview** window at any time keeps the held shot on the server until your next capture, save, or discard — reopening the window shows it again.

### Single-camera apps

[Intrinsic Calibration](./calibrate-intrinsic.md) holds only one camera, so its capture is a single stacked sensor image rather than a left/right/center triple. The window and the Save/Discard flow are identical; there is just one preview tile. ([Manage Cameras](../getting-started/manage-cameras.md) and [Single Capture](./single-capture.md) have no capture at all — their title-bar buttons stay disabled.)

### Uncalibrated (degraded) captures

Some apps hold the cameras but not the per-frame calibration needed to warp the fovea crops and slice the center. In those apps a capture still works, but it falls back to **raw stacks with no warp**: the left/right images are stacked straight from the sensors and the center is the full undistorted frame. The line below the tile marks this with `raw-stack`; its tooltip has `wrap: none` and a short note explaining why (for example, no undistort before extrinsic calibration). If you expect aligned fovea crops and instead see raw, un-warped frames, look for `raw-stack` below the tile — the shot is intentionally degraded, not broken.

### Capture and save immediately

Press `Cmd/Ctrl-Shift-S` in a capture-capable app window to take the same capture and save it immediately as PNG, without opening the Capture preview window. `Cmd/Ctrl-S` continues to open the preview. MirrorLink saves its latest displayed preview frames without requesting fresh camera frames; other apps keep their usual capture behavior.

When a MirrorLink eye's chip decoder has a current grid, both displayed-frame
preview capture and immediate save also include `left.decoder.svg/json` and/or
`right.decoder.svg/json`. The SVG shows confidence cells and hatches excluded
partial cells; the JSON retains full-precision values, validity masks, geometry,
applied profile and separate decoder/preview frame provenance. Excluded matrix
entries are `null`, rather than measured black. The snapshot copies the current
readouts and displayed pixels before saving; it does not trigger a new decode
or camera exposure. Other apps add no decoder files.

The shortcut uses the current run directory and next capture sequence folder (for example, `<date-time>.<app>/0001`). Existing folders are preserved: a collision adds `-2`, `-3`, and so on. A message in the app shows the saved path or the error; click it to dismiss. An existing pending capture in the preview window is preserved.

### When a capture stalls

A capture grabs a short burst of fresh frames from each camera. If a camera's stream never delivers (for example a raw producer that did not restart after a prior recording released it), the capture no longer hangs the app: after about 10 seconds it fails and the window shows a red error naming exactly which stream stalled and how many frames each delivered, for example:

> capture burst timed out after 10000ms: center delivered 1/1, left delivered 0/5, right delivered 3/5

Here the **left** stream is the culprit (0 of 5 frames). The app stays responsive — click **Capture shot** to retry. If the same stream keeps stalling, return home and re-enter the app (or power-cycle that camera set) to re-establish the stream, then capture again.

One caveat: the red error appears when the shot was triggered from the **Capture preview** window's own **Capture shot** button. [Manual Control](./manual-control.md) fires captures from its in-app **Capture** / **Raster Capture** buttons instead, and a timeout there currently reports nothing — the preview just keeps waiting. If that happens, open the **Capture preview** window and retry from its **Capture shot** button to see the error.

---

## Exclusivity

Recording and capture both claim the raw camera streams, so **only one recording or one capture burst can run per camera set at a time — across every app**, not just the one you are in. If a recording is already active anywhere, starting a capture is refused with an inline error, and vice versa. Stop the active recording (or let the capture burst finish) before starting the other. This is why the **Record** button and **camera** icon can appear available yet refuse the action: another window already owns the cameras.

---

See also: [Manual Control](./manual-control.md), [Tracking - Multi](./multi-fovea.md), and [Viewer](./viewer.md) for reviewing what you recorded.
