# Drift Calibration

Over a session the rig can develop a small, steady angular offset — the mirror geometry still fits, but where the calibration predicts a marker should appear and where it actually appears drift a little apart. Drift calibration measures that per-eye offset live and lets you commit a correction, without redoing the full extrinsic fit. It is the fastest calibration to run and the one you reach for at the start of a session or whenever pointing looks slightly off. Run it after the rig is fully calibrated.

**Prerequisites:** All three cameras connected and role-matched as **Left**, **Center**, and **Right**. The full camera set must already be intrinsically *and* extrinsically calibrated — this app builds on the complete calibrated triple and reads/writes the drift correction on it. If it can't acquire the cameras it reports **Cameras unavailable — held by another app or not connected**. If the calibration data itself is missing, the app instead stalls partway through its startup progress — go back and complete [Intrinsic](./calibrate-intrinsic.md) and [Extrinsic](./calibrate-extrinsic.md) first.

## Continuous mode

Unlike extrinsic calibration there is no wizard — the app runs one continuous mode. Three camera previews (**L**, **C**, **R**) show live marker detection with green dots and a **✓ / ✗ Marker** input each. In the background a visual servo continuously aims each mirror at the center-observed marker direction *plus* the currently-saved drift, so you watch the mirrors converge on the corrected target in real time. The rig projects the target markers and a crosshair for you; three sliders in the center column set **Marker size** and **Center marker** plus the live **Servo gain** in percent (the centering servo restarts seamlessly on change).

Under the Left and Right previews are the live readouts:

- **Derived Drift** — the offset the app currently measures for that eye (what an update would commit).
- **Δ vs Saved** — how far that live measurement sits from the drift already saved.
- A position pad for the mirror, which you can drag to override the servo. An empty pad says why in its corner: **no intrinsic** when the wide camera has no intrinsic calibration.

The middle column has a group for each way to a correction: **Markers**, with its three save buttons and the saved values, and **Scene**, with **Measure** and **Apply**. The colored button is the next step of **Scene**: **Measure**, then **Apply** once there is something to apply.

The center column carries the currently committed values: **Saved Drift (L)** and **Saved Drift (R)**.

### To measure and commit drift

1. Confirm each eye has locked its marker — the input shows **✓** and dots sit on the marker.
2. Let the servo settle. Watch **Derived Drift** stabilize for the eye you care about; it updates several times a second.
3. Compare against **Δ vs Saved** to see whether the new measurement actually differs from what is already stored.
4. Commit with the center buttons: **Update Drift (L)** writes only the Left eye, **Update Drift (R)** only the Right, and **Update Drift (All)** writes both. The saved readouts update to match.

## The drift lock gate

The update buttons are deliberately gated so you cannot commit a meaningless value:

- An update button is **disabled unless its eye currently has a live marker lock.** If the fovea's tracker is not locked, the derived drift reads **N/A** and that eye's button is greyed out — an unlocked eye would otherwise report a bogus value from a mirror parked at origin. Re-acquire the lock (check for **✗** on the marker input) before committing.
- An update button is also **disabled when the live measurement is within measurement noise of what is already saved** — that is, when **Δ vs Saved** is negligibly small. Re-committing a value that hasn't really changed is churn, not signal, so the app blocks it.
- Every update button is **disabled while the mirrors do not follow the markers**: while the mirror output is off, and after it came back until you press **▶**.
- **Update Drift (All)** requires *both* eyes to pass those gates.

So if a button is greyed out, either that eye is not locked (fix the tracking) or the drift hasn't meaningfully changed (nothing to commit — you are already up to date).

The saved correction is written to the camera set's configuration and is picked up automatically by the pointing and multi-fovea apps.

If the mirror output goes off, the mirrors stay at rest when it comes back. Press **▶** beside the eye's name to let both eyes follow the markers again. Pressing a pad or **Measure** does it too.

## Measure without markers

**Measure**, under **Scene**, finds the drift of both eyes from the scene itself. The mirrors look at a 5 × 5 grid of directions, the app finds each fovea image in the wide view, and one correction is solved for all of them. It also finds the **roll**: a small turn of a camera and its mirror about the view axis, which markers cannot show.

### What to point at

- A **still** scene: no people, screens or leaves in view.
- **Texture everywhere** the wide camera sees, with edges in more than one direction. A bookshelf, a cluttered bench or printed posters work. A blank wall, blinds or a repeating pattern do not.
- Depths from about **1.5 m** to as far as the room allows. Nothing nearer than 1 m.
- **Even light without saturation** in any of the three cameras. Turn an LED strip off.

### Run it

1. Open **Drift** with the mirror output on. Nothing needs a marker, but the mirrors leave any marker they hold.
2. Leave the range field empty, or fill it as described below.
3. Press **Measure**. The map fills pose by pose: green is measured, a red cross is skipped; hover it for the reason. Expect about a minute.
4. Look at the bars. A check means the value is known well enough, an amber warning that it is not: either there is too little to see yet, or different directions disagree about it. The arrows over the wide view show how far each match was off before (gray) and after (colored); after should be dots.
5. Press **Apply** to save the values with a check. The others keep their saved value. Until then nothing is stored, and **Stop** keeps what was measured.

If you moved or refocused anything during the run, measure again.

### Vergence and the known range

A scene of unknown depth cannot show whether the eyes converge slightly wrong: that looks the same as everything being a little nearer. **Vergence** then shows a wide band and a ring, and Apply keeps its saved value.

To measure it too, put a flat, textured target in the **center of the wide view**, at least 3.5 m away and wider than about 5 cm per meter of distance. Measure the distance from the rig to the target with a tape, along the view axis, and enter it in meters before you press **Measure**. Farther is better: one centimeter of error at 2 m shifts vergence by 0.5 mrad, more than Apply accepts, and at 5 m by less than 0.1 mrad.

### When Apply stays gray

| Shown | Meaning | Do |
| --- | --- | --- |
| `drift_unobservable` | Too few poses or matches, too little of the field, or no value known well enough; the tooltip says which | More texture and light where poses are crossed out, then measure again |
| `matches_disagree` | The matches do not agree with one correction | Look for motion or a repeating pattern in the scene |
| `drift_jump` | The change is larger than drift should be | Redo [Extrinsic](./calibrate-extrinsic.md) |
| `no_match`, `few_features` | One direction had nothing to match | Harmless for a few poses |
| `halted` | The mirror output was switched off | Switch it on and measure again |

## What can go wrong

- **Derived Drift reads N/A / Update button greyed out:** that eye is not locked on its marker. Check the marker input for **✗**, improve lighting or marker placement, and let the tracker re-acquire.
- **Update button greyed out with a lock present:** the live drift is within noise of the saved value — there is nothing meaningful to commit.
- **Drift keeps growing between sessions:** a small daily touch-up is normal; a large or fast-growing drift suggests the mirror geometry itself has moved — re-run [Extrinsic Calibration](./calibrate-extrinsic.md) and verify with the [Distortion check](./calibrate-distortion.md).
