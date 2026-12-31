# Getting Started

[Camera assembly](./assembly.md) comes first. Use [Downloads](../../downloads.md) to get the desktop app for your platform.

## Power and USB

1. **Always connect the rig's DC 12 V power before plugging the USB 3 data cable into the computer.** Confirm the power connection is seated, then connect USB 3 for camera data.
2. Connect the MEMS controller's USB serial lead if you will use hardware triggering or steer the mirrors. The controller uses its own USB connection. The camera GPIO leads carry trigger and strobe signals. Keep external power off those leads.
3. Open FoveaCam Duo. On **Welcome**, check that the camera list shows all three serial numbers. See the [desktop app guide](./desktop-app.md) for the launcher, shared controls and controller connection panel.

## Camera roles, focus and wiring

1. Open **Manage Cameras** and identify each camera by its live preview and serial number. Assign **Left Fovea**, **Center Wide**, and **Right Fovea** to match the rig. If prompted, choose which fovea settings the pair should share.
2. Put a high-contrast target at the intended working distance. With each live preview visible, adjust that camera's physical focus ring in small increments. Compare detail on either side of the best setting, then lock the ring if the lens has a lock and check sharpness again. For the foveal cameras, make sure the target is visible in their reflected views while adjusting.
3. Open the controller panel from the title bar and connect the controller. In **Manage Cameras**, click **test** in the **Trigger** row. Look for **OK · sw+hw trigger · L R C**. A software-only pass confirms the cameras can deliver frames. The hardware leg checks the outgoing trigger line on each assigned camera.
4. Verify the fovea strobe returns during a live [Trigger sync](../workflows/manual-control.md#capturing-and-recording) session when the rig meets that app's [prerequisites](../workflows/manual-control.md). Look for an engaged status showing the achieved rate and pulse width. If it remains in free-run, read the warning tray. The hardware trigger test in Manage Cameras confirms the trigger inputs, while live trigger sync exercises the exposure feedback from **Line2**. See the [rig wiring reference](../../spec/controller/rig.md#cameras) for port mapping and strobe timeouts.

Use the [Manage Cameras walkthrough](./manage-cameras.md) to interpret the trigger test and set [exposure and gain](./manage-cameras.md#exposure-and-gain), frame rate or pixel format.

## Calibration targets

- **Printed target.** Use a flat checkerboard or supported fiducial markers for Intrinsic. For Extrinsic, mount the markers on the calibration rig and set the matching dictionary, marker IDs and dimensions in the app. Check that all three cameras see their intended markers before collecting a pose.
- **Remote display.** Open the television icon in the title bar to configure **TeleCanvas**. With **This app**, open the shown network address in the display's browser. With **Server**, enter the address of a TeleCanvas server elsewhere and open that server's page on the display. Calibrate the display scale so a millimetre in the projection matches a physical millimetre, then open the calibration app and confirm its pattern appears at the intended size. [TeleCanvas controls](../workflows/settings.md#telecanvas)
- **Motorized marker rig.** Open [TriStepper](https://tristepper.z-yx.cc/) to position the calibration rig between samples. Wait for it to settle, confirm marker detection in FoveaCam Duo, and capture the pose in the calibration app.

Run the [calibration workflow](../workflows/calibration.md) in order, starting with Intrinsic.
