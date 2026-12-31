# Camera, Calibration and Settings Apps

## Manage Cameras

Enumerate cameras by serial and render each live feed next to its settings. Give the operator a way to assign a role and identify its camera. The fovea pair shares exposure, gain, black level and pixel format. If saved pair settings disagree on link, ask the operator which side to keep before applying shared values. Exposure and gain are set in the [menu of a tile](./camera-controls.md), here as in every app, one camera at a time. Preserve role assignments and camera settings between apps.

The trigger test captures a software-triggered frame first, then checks for a hardware-triggered frame when a controller is connected and the mirrors are free: the test leases both mirrors, holds them where they are, and sends one exposure request per fovea camera. The wide camera is never triggered. Report the tested roles and failures per camera, and restore preview acquisition afterward. Live trigger sync validates the strobe feedback separately through the [exposure records](../controller/serial-protocol.md#exposure). [Operator controls](../../manual/getting-started/manage-cameras.md)

## Single Capture

Use one selected camera for a live preview and release the camera when the session closes. Keep the view useful for framing, focus and a quick feed check. **Capture** stacks five raw frames of the chosen camera, and a camera that is left keeps streaming until its shot is done. Nothing records here. [Operator controls](../../manual/workflows/single-capture.md)

## Distortion Check

Require the active camera set and its intrinsic and extrinsic calibration. Warp the foveal imagery into the wide image for visual inspection at multiple mirror positions. The window is an inspection tool and leaves the calibration records as stored. [Operator controls](../../manual/workflows/calibrate-distortion.md)

## Drift Calibration

Track the target markers continuously and compare the resulting per-eye angular offsets with the values already stored. Show the derived value, delta and saved value together. Gate individual writes on a live lock and a meaningful delta for that eye. Gate the combined write on both eyes. Store the committed correction for use by subsequent pointing sessions.

Measure the same correction without markers from any still, textured scene: visit a grid of directions with both eyes, show the poses, the residuals and each parameter's precision as they come in, and store nothing until the operator applies it. [Rules](./calibration.md#self-calibration) · [Operator controls](../../manual/workflows/calibrate-drift.md)

## Settings

Expose app preferences such as the save directory, marker geometry and TeleCanvas transport, plus persistent rig records. Allow the operator to review and export the calibration associated with a camera or rig. Show state before destructive actions and require confirmation where the operation permanently removes calibration data. [Calibration record format](./calibration-record.md) · [Operator controls](../../manual/workflows/settings.md)
