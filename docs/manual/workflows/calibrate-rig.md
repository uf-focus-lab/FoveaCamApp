# Whole Rig Calibration

Measures the wide lens, both mirror eyes and the baseline in one run, from a dot target on a display. **Intrinsic**, **Extrinsic** and **Drift** stay available and use the same saved calibration.

**Prerequisites.** All three cameras with roles and a saved calibration to start from, the controller with the mirror output on, and a display that shows [TeleCanvas](./connector.md) in full screen. A motorized platform that offers `moveTo` is optional; home it first.

## Set up

1. Stand the display upright about 1.5 m in front of the rig, facing it. The next place is about 3 m away; the window names the distance.
2. On the display, calibrate the TeleCanvas scale with a ruler or a card. Without it the run takes its millimetres from the saved baseline and cannot measure the baseline.
3. Open **Whole Rig** and check the display rows at the bottom left. Set **Panel** to the panel's own resolution. `display_scaled` means that the system rescales the picture: choose another display mode.

## Run

1. Press **Start**. Set the number of placements first if you want more or fewer than 3 with a platform, or 6 without.
2. Keep the rig, the display and the room still while it captures.
3. When asked, move, tilt or turn the display, then press **Continue**. **Repeat** means that the last placement gave nothing; its code says why.
4. **Stop** ends the capture early and solves what it has.

## Read the screen

| Part | Shows |
| --- | --- |
| Top line | What to do now, with the fault code if something stopped; placement, pose and visit |
| Second line | Platform, source of the millimetres, fit (about 1 σ is good, amber above 1.5), error on pictures the solve did not see, faults with counts, the evidence file |
| Camera columns | Live view with the dots found, coverage of the field, and each quantity with its uncertainty |
| Bars | Fill as a quantity gets known better; past the mark it is pinned. `carried` counts small terms that are saved without a limit of their own |

Without a platform the axes and the lever stay unknown; the rest can still be pinned.

## Apply

**Apply** saves the wide lens, both eyes and the baseline together, or nothing. The table beside it shows each number, old and new. `aim` is what the saved and the new calibration miss the check pictures by, in mrad.

- **Held** names how many quantities are not known well enough; a lock marks them in the tables. Start again with more placements, or tilt the display more.
- `worse_than_saved` means that the saved calibration points better than the new one. Check that nothing moved, then start again.
- `solves_disagree` means that the result changes with the pictures it is given. Start again with more placements.
- `not_judged` means that no display stood near 3 m, so the two could not be compared. Start again with one place there.
- `solve_diverged` means that no solution was found. Start again.
- `baseline_changed` means that the baseline was edited during the run. Start again.
- Without a calibrated display the saved baseline stays as it is.
- Drift returns to zero, because the new steering contains it.
- `mirrors` turns `stale`. The mirrors go on as before; measure [Mirror Dynamics](./calibrate-dynamics.md) again when convenient.
- **Pending**: switch the mirror output off, and the controller takes its copy. All apps use the new calibration already, also after a restart.
- **Local**: the controller refused its copy or is not connected. Connect it, then press **Resend**.
- `newer_on_controller` means that the controller got another calibration meanwhile, from another computer. **Resend** replaces it with this one.

**Revert**, pressed twice, puts back the calibration from before, drift included. It works after a restart too, until
anything it would replace is calibrated or edited again; its tooltip then names what changed.

Check the result in [Distortion Check](./calibrate-distortion.md).
