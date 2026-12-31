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
| Second line | Platform, source of the millimetres, fit (about 1 σ is good, amber above 1.5), error on pictures the solve did not see, the day of the saved run in force (`reverted` or `changed` if it no longer is, `—` with none), faults with counts, the evidence file |
| Camera columns | Live view with the dots found, coverage of the field, and each quantity with its uncertainty |
| Bars | Fill as a quantity gets known better; past the mark it is pinned. `carried` counts small terms that are saved without a limit of their own |

Without a platform the axes and the lever stay unknown; the rest can still be pinned.

`halted` means that the mirror output went off. The run waits. Switch the output on, then press **Continue**: it takes the same picture again, and everything before it stays.

`superseded` means that someone else drives the platform. The run waits and moves nothing. Let them finish, then press **Continue**: it goes on with the same pose.

A code beside the platform:

- `datum_changed` means that the platform was homed or zeroed during the run. The run goes on, and later poses count as if you had placed the display by hand. Do not home or zero it until the run ends.
- `snap_unsupported` means that it does not move to whole motor steps. The run works as before.
- `unidentified` means that it has no id of its own. Nothing is wrong, but the run cannot tell if another one takes its place.
- `platform_changed` means that another platform answered. The run ended; start again.

## Apply

**Apply** saves the wide lens, both eyes and the baseline together, or nothing. The table beside it shows each number, old and new. `aim` is what the saved and the new calibration miss the check pictures by, in mrad; an amber sign means that the new one misses more, by up to 0.2 mrad allowed.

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

**Revert**, once confirmed, puts back the calibration from before, drift included. It works after a restart too, until
anything it would replace is calibrated or edited again; its tooltip then names what changed.

- After two runs **Revert** returns to the first run only, not to the calibration before both.
- New Mirror Dynamics and settle time edits do not withdraw it.

Check the result in [Distortion Check](./calibrate-distortion.md).

## Check on the real platform

These are assumptions until they are measured, the first one first:

1. **Step error.** The solve takes the platform's angles to be good to 6 % of a full crank step, as if a crank's step turned the platform by the same angle. Compare the poses it reports with the poses the solve finds.
2. **Roll sign.** Positive roll lowers the rig's right side. `platform_slip` in every run points to a wrong sign. A roll that grows evenly with pan or tilt raises no code, because it looks like a tilted axis, so check the sign by eye once.
3. **Snap near the limits.** A whole step just outside the range falls back to a plain move.
4. **Stop.** The platform stands still within 10 s of **Stop**.
5. **Datum and id.** Both survive a pause; homing and a reload of its page change the datum, not the id.

## The first run on a rig

Keep a way back outside the app the first time.

1. Start this build and connect the controller and the cameras. Check that the calibration reads valid with nothing waiting. Note the baseline and the drift. This also refreshes this computer's copy of the controller's records, which step 8 needs.
2. Quit. Copy the whole store folder, `~/Library/Application Support/fovea-cam-app/store`.
3. Start again and run with the platform, or by hand with at least 4 tilted places of the display, at least two of them near 3 m.
4. Check that `aim` is no worse for either eye and that the baseline is plausible.
5. Press **Apply** once. Switch the mirror output off and wait for **Saved**.
6. Restart, and check the aim in [Distortion Check](./calibrate-distortion.md).
7. If it is wrong, press **Revert** before you calibrate or edit anything, and before a second **Apply**.
8. Only if Revert is refused, in this order:
   1. Press **Format store** under the [controller's calibration records](./settings.md), with the mirror output off.
   2. **Quit** the app.
   3. Put the copied folder back in place of the store folder.
   4. Start, connect the controller, and press **Restore from host copy** there.

The order matters. The running app keeps the store in memory, so a folder replaced while it runs is not read and is
overwritten. Without Format first, connecting copies the controller's new calibration into the old folder, and Restore
then writes the new one.
