# Whole Rig Calibration

Measures the wide lens, both mirror eyes and the baseline in one run, from a dot target on a display. **Intrinsic**, **Extrinsic** and **Drift** stay available and use the same saved calibration.

**Prerequisites.** All three cameras with roles and a saved calibration to start from, the controller with the mirror output on, and a display that shows [TeleCanvas](./connector.md) in full screen. A motorized platform that offers `moveTo` is optional; home it first.

## Set up

1. Stand the display upright about 3 m in front of the rig, facing it.
2. On the display, calibrate the TeleCanvas scale with a ruler or a card. Without it the run takes its millimetres from the saved baseline and cannot measure the baseline.
3. Open **Whole Rig** and check the display rows at the bottom left. Set **Panel** to the panel's own resolution. `display_scaled` means that the system rescales the picture: choose another display mode.

## Run

1. Press **Start**. Set the number of placements first if you want more or fewer than 3 with a platform, or 6 without.
2. Keep the rig, the display and the room still while it captures.
3. When asked, move, tilt or turn the display, then press **Continue**.
4. **Stop** ends the capture early and solves what it has.

## Read the screen

| Part | Shows |
| --- | --- |
| Top line | What to do now, with the fault code if something stopped; placement, pose and visit |
| Second line | Platform, source of the millimetres, fit (about 1 σ is good), error on poses the solve did not see, faults with counts, the evidence file |
| Camera columns | Live view with the dots found, coverage of the field, and each quantity with its uncertainty |
| Bars | Fill as a quantity gets known better; past the mark it is pinned |

Without a platform the axes and the lever stay unknown; the rest can still be pinned.

## Apply

**Apply** writes only what is pinned. The table beside it shows each saved number, old and new; a struck-through value is not written.

- The wide lens and both eyes are saved together, or not at all: hover **Apply** to see which quantities hold them back.
- The baseline is saved on its own, when the display's scale is calibrated.
- Saved drift returns to zero, because the new steering contains it.
- Measure [Mirror Dynamics](./calibrate-dynamics.md) again after new steering.
- The controller takes its copy when the mirror output goes off; the count beside **Apply** shows what waits.

Check the result in [Distortion Check](./calibrate-distortion.md).
