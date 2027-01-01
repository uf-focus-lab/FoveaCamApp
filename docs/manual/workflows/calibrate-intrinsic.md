# Intrinsic Calibration

Intrinsic calibration teaches one camera what its own lens does to the image — the focal length, optical center, and lens distortion. You point the camera at a known pattern (a checkerboard or a set of markers), capture it from several angles and distances, and the app solves for the lens model. The result is saved with that camera and is what every undistortion and triangulation step later relies on. This is the first calibration you run, and the **Center** (wide) camera in particular must be done before any of the mirror-geometry steps.

**Prerequisites:** A connected camera (see [Manage Cameras](../getting-started/manage-cameras.md)). A printed checkerboard or ArUco/AprilTag marker, or a [calibrated TeleCanvas display](../getting-started/README.md#calibration-targets). No prior calibration is required — this is where calibration begins.

## Cameras and target

The app opens with the live picture of the Center camera (or the first one connected) and the panel beside it. **Cameras** lists every connected camera with its role badge (L / C / R) and serial; hover over it for the vendor and model. A row also shows **RMS** (the reprojection error of the stored solve: **✓** below 1 px, **⚠** from there on), the field of view and the date of the calibration, or dashes when the camera is not calibrated. Click a row to calibrate that camera.

**Target** switches between **Checker**, for a printed or projected checkerboard, and **Marker**, for ArUco/AprilTag targets.

The bin clears that camera's stored calibration and is disabled when there is nothing to clear. It asks first, because it is more destructive than the Settings *Discard* (which only moves an orphaned record to the trash): the click opens **Delete permanently**, and only that removes it. If the intrinsic record isn't shared with any other camera, this is a permanent hard delete.

### To calibrate a camera with a checkerboard

1. Click the camera you want under **Cameras** and set **Target** to **Checker**.
2. The raw preview fills the left of the window; the footnote reads **Detector @ N Hz**, telling you the detector is running and how fast it sees frames.
3. Set the board geometry under **Pattern**: type the number of inner corners across in the first field and down in the second. **Corners** shows how many are detected now. This count must match `W × H` before a capture is meaningful.
4. Use the **Square** slider to size the checkerboard the app projects onto the rig's display, if you are calibrating against the projected board rather than a printed one. This only scales the projected squares; it does not change the corner-count math.
5. When the board is fully detected, green dots overlay every corner on the preview. Move the board to a new angle or distance and watch the dots track it.
6. Click **Capture** to freeze the current detection into a sample. **Capture** is disabled until a detection exists. Each capture appears as a thumbnail tile in the **Samples** panel on the right, with a running count in its heading.
7. Repeat across a spread of positions — tilt the board, move it to the corners of the frame, vary distance. More varied samples give a better solve.
8. When you have enough samples, click **Calibrate**. It is disabled until you have at least **3 samples** (fewer views solve to a plausible-looking but unusable model) — **n / 3** stands over the button until then — and spins while it works. Where the camera already has a calibration, a red question names its RMS and date first: the new solve replaces it.
9. After the solve, the panel beside the picture shows the new **FOV** and **Last RMS**. Check the RMS is low (see below). The result is saved automatically to the camera's configuration and as an **intrinsic calibration record** (visible under the camera's rig in [Settings → Device config → Calibration records](./settings.md#calibration-records), where it can be exported or discarded).

### To calibrate a camera with markers

1. Set **Target** to **Marker**.
2. Choose the marker family under **Dictionary** (for example `4X4_50`) to match the printed markers you are using.
3. Use the **Downscale** slider (**1 / N**) to trade detection speed against resolution — a higher downscale finds markers faster on large frames.
4. Detected markers overlay as green dots. As with checker mode, click **Capture** for each pose (disabled until a detection exists), collect a varied set, then click **Calibrate**.

### Reviewing and removing samples

The **Samples** panel shows every sample as a thumbnail of the actual grayscale image that was captured, so you can see what each one contains. Double-click a picture to enlarge it. To remove one, press the bin in its corner, then **Delete sample**. Records are cleared automatically if you change the pattern size or the sensor size mid-session, so set your pattern geometry before you start capturing.

### Reading the RMS quality number

**RMS** (root-mean-square reprojection error, in pixels) is the app's quality readout. It appears three ways: as **Last RMS** in the panel right after a solve, as **RMS** on the camera's row under **Cameras**, and it is stored with the calibration. A low RMS (well under a pixel is typical for a good solve) means the lens model fits the samples tightly. A high RMS means bad or too-few samples — remove any blurry or mis-detected records and capture more varied poses, then calibrate again.

## Capturing a single still

The titlebar record and capture controls work here too. `Cmd/Ctrl-R` (or the titlebar record button) records the selected camera's raw sensor stream, and the camera icon opens a single-stream still capture of the selected camera. These are ordinary captures of the raw sensor, independent of the calibration records described above. See [Single Capture](./single-capture.md) and [Recording and Capture](./recording-and-capture.md).

## What can go wrong

- **Capture is greyed out:** no pattern is currently detected. Check lighting, the pattern-size fields, and that the target is fully in frame — the corner/marker dots must be showing.
- **Calibrate is greyed out:** you have fewer than 3 captured samples (**n / 3** over the button), or a solve is already running (it spins).
- **High RMS after a solve:** samples are too few or too similar, or some are mis-detected. Remove suspect thumbnails and add more varied poses.

Next: [Extrinsic Calibration](./calibrate-extrinsic.md), which needs the Center camera's intrinsic calibration in place.
