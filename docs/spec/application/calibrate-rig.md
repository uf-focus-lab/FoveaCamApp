# Calibration run {#calibrate-rig}

Sources, in `app/modules/calibrate-rig/`: `capture-sequence.ts` (the run), `capture-plan.ts`, `aim.ts`, `looks.ts`,
`session.ts` (cameras and mirrors), `rig-solver.ts` (thread), `evidence.ts`, `apply.ts`, `view.ts` and `RigPanel.vue` (the window)

One run captures the [calibration target](./calibration.md#target-display) with all three cameras and solves the
whole rig from it, by the [unified calibration](../../proposals/unified-calibration.md). It writes nothing
until [Apply](#apply) is pressed. Its window is called **Whole Rig**.

```text
idle ─ start ─> showing ──> capturing ──> waiting ─ nextPlacement ─> showing …
                   │            │            │
                   └────────────┴── stop, a run fault, or the last placement ──> solving ──> idle
```

| Command | Does |
| --- | --- |
| `start { placements? }` | One whole run; resolves with its result when it is solved. 3 placements with a platform, 6 without, at most 12 |
| `nextPlacement` | Continue: the display stands in its new place, or what interrupted the run is over |
| `stop` | Ends the capture and solves what it has; while solving, ends the solve |
| `status` | The run as `telemetry.run` has it |
| `apply` | Saves the result as one set; not offered to accessories |
| `revert` | Puts back what the last `apply` replaced; not offered to accessories |

`start` is refused with `no_cameras`, `no_controller`, `no_lens`, `no_display`, `not_ready`, `halted`, `busy`, `ambiguous_platform`, `invalid_args`, or
`unavailable` with the platform's own reason, such as "Not homed".

## Rules {#rules}

- **Placement.** The target is drawn for 3 m, then once more for the distance the wide camera sees when that is off by more than a quarter; nobody is asked for a distance.
- **Waiting.** After a placement the platform goes home, the target stays on the display, and the run waits for `nextPlacement`; `run.next` says whether to move, turn or tilt the display.
- **Frames.** Only a frame exposed wholly after the last thing that changed counts: the drawing plus the panel delay, the mirrors at rest, a new exposure.
- **Picture.** A picture is the mean centroid of each dot over 4 detector results that all have it, out of at most 8; the detector's `shift` is recorded nowhere and used nowhere, for the solver takes the tilt's part from the radius.
- **Rest.** The wide camera starts once its dots move less than 0.05 px from frame to frame, and looks again after the visits: a pose that moved more is left out as `rig_moving`.
- **Display.** Each picture ends with `target.describe`; a covered or changed display, or a wide frame of another revision, voids the picture, the target is drawn again and the picture is taken again once; a second fault ends the placement.
- **Detector.** Any other fault, and any fault of a fovea frame, leaves out that eye's visit, or the pose when the wide camera has it.
- **Platform.** Any fault of a platform move ends the capture with that fault's code; [the rest](#platform) is about what it says of itself.
- **Output off.** The run waits (`run.next` is `resume_output`) and sends nothing, to the mirrors or the platform, until `nextPlacement` after the output is back. Only the step it interrupted is done again: a visit, or a move of the platform; everything captured before stays. `nextPlacement` is refused with `halted` while the output is off.
- **End.** However the capture ends, what it has is solved; `result.ended` names why it ended early, `stopped` for the operator and for a caller that leaves. A pose cut short keeps its pictures.
- **Again.** A placement that ended before its first pose does not count, and `nextPlacement` tries it again; `run.repeat` says so.
- **Warnings** of the display (`display_scaled` and the others) are passed on and stop nothing.

## Platform {#platform}

Sources: `app/modules/calibrate-rig/carrier.ts`, `app/orchestrator/platform-link.ts`

- **Prior.** Platform angles are a prior, never a measurement: they seed the solve and its tolerance comes from what the platform reports.
  - The solver is given the pose the platform reached: the answer of `moveTo` with `snap: "full"` (pan, tilt, and roll from its zero), else pan and tilt of the `describe` after the move, else the angles asked for.
  - Sigma of pan, tilt and roll is `0.3 mrad × max(1, S / 5.24 mrad)`, where `S = 2π × microsteps / perRev` of the crank with the largest full step and 5.24 mrad is the full step of a 6:1 motor. It is 6 % of a full step, a crank's step being taken for the same turn of the platform, and never less than 0.3 mrad, for play does not shrink with the step. A pose off by more than `max(S, 5.24 mrad) / 2` in any angle the platform told, roll included, is a `platform_slip`; it warns and does not block Apply, for the dots judge the run, not the platform.
  - A platform that tells no steps keeps 0.3 mrad for pan and tilt and 0.05 mrad for roll.
- **Snap.** A snapped pose is one of a stable discrete set for as long as the datum is unchanged, not a guaranteed detent: the driver's electrical phase is not read. A platform without `steps`, or one that answers `unsupported` or `invalid_args`, is moved as before and noted as `snap_unsupported`; a full step out of its range is one plain move.
- **Datum.** Poses of one run are comparable only under one datum. `describe.datum` is read as the run starts and with every pose; once its `count` or `at` differs from that of the first pose, the angles of every later pose count for nothing, as if a hand had placed the display, and `datum_changed` says so. Those poses still pin the lens and the eyes; the axes and the lever come from the poses before.
- **Unknown datum.** A platform that has a datum and does not answer `describe` leaves that pose out, by the fault's code.
- **Identity.** `describe.id` is recorded with the run and shown; another id during the run is another platform and ends the capture with `platform_changed`. No id is allowed and noted as `unidentified`: such a platform cannot be told from another.
- **Standstill.** A picture is taken only after the move has answered, which a platform does at standstill. A run that ends waits up to 10 s for the answer of `stop`.
- **Another driver.** The run yields to another driver: a superseded move is sent again once; superseded again, the run pauses with `superseded` (`run.next` is `release_platform`) and moves nothing until the operator continues. What was captured stays, and the same pose is approached anew.
- **Range.** The range of the poses comes from `limits`. ±12° and ±8.4° are where the mirrors still reach the display, not the platform's.
- **None.** Nothing here is needed: without a platform, or with one that tells none of this, a run is what it was.

`run.platformId` and `run.platformNotes` hold the id and the three notes.

## Plan {#plan}

| | With a platform | Without |
| --- | --- | --- |
| Placements | about 1.5 m, about 3 m, then upside down where it stands | 6 poses of the display by hand |
| Poses of each | 7 × 7 within ±12° pan and ±8.4° tilt and the platform's limits, on 1.2° steps, rows walked the same way, the first one again at the end; upside down 3 × 3 | 1 |
| Visits of each pose | 5 per eye, both eyes at once: the centre, then four points at 0.72 of the panel's half size | the same |
| At half the exposure | the first, middle and last pose of the first placement | the first pose |

A pan of 1.2° is whole full motor steps at 3:1, 4.5:1, 6:1 and 9:1, so the poses of a row have the same microstep
error. The last move to every pose is a pan of 1.2° or more to the right, so backlash is the same everywhere. Half the exposure shows bloom: `run.bloomPx`
is how far the dots moved, and does not reach the solver. The display upside down turns a panel ripple against the rig.

## Aim {#aim}

- The wide dots, the lens and the steering in force give the volts for a display point; mirrors are commanded in volts.
- Each sighting corrects its eye's next aims, so a stale calibration costs nothing after the first one.
- An aim beyond 98 % of the mirror's range moves to the edge of the range while that still looks at the panel, and is left out otherwise or when it repeats another.
- A visit that finds itself more than 3 dots from its aim is left out as `off_aim`, for one misread marker names another place; before its first sighting an eye may be further off if it sees two markers that agree.

The volts of a visit are the modelled ones at the middle of its exposures.

## Exposure {#exposure}

- Exposures are 2, 4 or 6 refreshes of an assumed 60 Hz display, then gain, until the median dot peaks at 0.5-0.8 of full scale.
- Dots too bright at the shortest exposure halve the display's `level`.
- The cameras' own settings are recorded before the first change and written back when the capture ends, as in every app that overrides them; `not_restored` names what did not land.

## Codes {#codes}

`run.faults` counts what was left out, by code; `result.skipped` is its final value.

| Code | Left out |
| --- | --- |
| `target_changed`, `display_covered`, `wrong_revision` and `revision_mixed` of a wide frame, and every fault of `target.show` | the picture; the second time, the placement |
| `wrong_revision` and `revision_mixed` of a fovea frame, `no_target`, `too_few_dots`, `identity_conflict`, `overexposed`, `off_aim`, `refused`, `timeout`, `no_pose`, `no_frames` | a visit; a pose when the wide camera has it |
| `no_corner_marker`, `rig_moving` | the pose |
| `display_changed`, `not_ready`, `peer_gone`, `platform_changed`, the platform's own | the rest of the capture |
| `evidence_lost`, `not_restored` | nothing |

## Solve {#solve}

The solver runs in a thread of its own. Every pose updates `run.preview` (value, sigma, tolerance and verdict of each
quantity) and `run.coverage`; the end is one solve of everything. Without a platform its axes, its zero and the
display's place are unobservable, and `no_platform` says so.

`test/rig-capture-soak.ts` runs the sequence over a hidden rig whose frames are rendered and go through the real
detector; `test/rig-fault-soak.ts` does so while something goes wrong. What each hand-made plan pins:

| Plan | Pinned | Lens focal length, 1 sigma | Eye z, 1 sigma |
| --- | --- | --- | --- |
| One display by hand, facing the rig | lens centre and distortion, eye x and y, baseline: 11 of 36 | 39 px, unobservable | 18 mm, unobservable |
| Two, 1.5 m and 3 m, both facing | all but the mirror's gains | 1.0 px | 0.5 mm |
| Four, turned 20° to either side, at 1.5 m and at 3 m | all | 0.10 px | 0.4 mm |
| Six, tilted, 1.5 m to 3 m | all | 0.07 px | 0.37 mm |
| Platform, 1.5 m and 3 m | all but how square its axes are | 0.07 px | 0.18 mm |

By hand, distance and focal length part only when the display turns or moves: a single facing view cannot tell them apart.
The counts leave out what needs a platform. The two- and four-pose rows use computed dots, the others rendered frames.

## Evidence {#evidence}

`<default save folder>/<time>.calibrate-rig/captures.jsonl.gz`: one JSON line per event, each its own gzip member, so a
run cut short still reads. `python3 scripts/rig-solve.py run FILE` solves it again, without the poses marked `byHand`. A full run with a platform is about
23 MB, six displays by hand 2 MB.

| `kind` | Holds |
| --- | --- |
| `run` | baseline, whether a platform carries the rig, its first `describe` (id, datum, steps) as `accessory`, and its full step (rad) |
| `placement`, `target` | the planned poses; what was drawn, and the exposures then |
| `picture` | role (`wide`, `visit`, `half`, `after`), camera, pose, visit, command (rad), volts, exposure, and the 4 results: time, revision, middle, ids, centroids, sigma, peak |
| `pose` | whether its pictures count, the fault, the angles asked for, the platform's answer to `describe` and to a snapped move (`reached`), and `byHand` after a change of the datum |
| `result` | the solve |

## Apply {#apply}

Apply writes the lens, both eyes and the baseline they were solved with as one set, or nothing. After a solve the
session compares the result with the calibration in force and publishes `telemetry.apply`: each number, old and new,
`held`, and the `fault` that refuses the write.

- **Pinned.** Every quantity with a tolerance in the lens and the eyes must be pinned, and the baseline too when the display or a board gave the millimetres; `held` names the others.
- **Baseline.** With `scale` `baseline` the one written is the one the run was captured with, unchanged. It is never read again at the press.
- **Judged.** The judgement uses a solve that did not see the spared pictures; the result that is applied is solved on all of them. Spared are one pose in seven, and in a placement whose spared poses show an eye nothing, one of that eye's mirror visits. The new records may not point worse than the calibration in force, for either eye, by more than 0.2 mrad, the tolerance of an eye's attitude. `<eye>.pointing` gives both numbers.
  - The new calibration is judged at every placement: its records are made for 3 m, and how far off they are at another depth follows from the solve and is taken out.
  - Of the calibration in force that is not known, so it is judged at the placement nearest to 3 m, with any other within 10 % of its depth, and none more than a factor of 1.5 away. Without a picture to judge an eye by, `not_judged` refuses the write. Only a rig without a saved lens is not judged.
  - The verdicts, `held` and what Apply writes are of the solve of all pictures. When the two solves are apart in a judged quantity by more than its tolerance and 5 sigma of the judging solve, the judgement is of another rig: `solves_disagree` refuses the write.
- **Refusals.** `nothing_solved`, `busy` during a run or another write, `solve_diverged`, `solves_disagree`, `not_pinned`, `not_judged`, `worse_than_saved`, `baseline_changed` when the stored baseline, on this computer or the controller, is not the one the run began with, and `already_applied`.
- **Records.** The lens is an Intrinsic record; each eye is an Extrinsic record of a 13 × 13 grid over ±150 V of a marker facing the rig at 3 m, computed from the solved model. All are [marked `computed`](./calibration.md#calibration-records).
- **Reset.** Drift returns to zero, roll included: the new steering contains it. Settle time, zoom override, delays and the other rig values stay.
- **Mirror Dynamics.** Nothing is written: the controller's Mirror records stay bound and in use, and the drive mode with them. The window marks them `stale`. A host profile names the steering it was measured with and reads as stale with another.
- **One write.** The host's documents, the snapshot for [Revert](#revert) and the records owed to the controller are [one commit](../orchestration/store.md#commit): a crash leaves the old set, or the new one at the next load. Once its journal is written the run counts as applied; another press completes that write and starts no new one. Closing the app waits for a write in progress, and a new visit starts after it.
- **`saved.controller`** is `saved`, `pending` until the mirror output is off, or `local` when the controller refused, got a newer set from elsewhere (`newer_on_controller`) or is not connected (`refusal`). A set owed to the controller [counts as stored](../orchestration/calibration-store.md#loading-order): every app uses it, also after a restart. `resend` sends it again, also over a newer set; a newer Apply or Revert replaces what waits.

### Carried, not judged {#carried}

These have a prior but no limit of their own. They are small, and what they do to the pointing is covered by the check
at the pictures the solve did not see. They are part of what is written, and the window lists them as `carried`.

| Of each eye | |
| --- | --- |
| `ex`, `ey` | decentre of the fovea camera, prior 1 mm |
| `s` | the mirror's surface from its pivot, prior 0.5 mm |
| `k` | fovea distortion |
| `Tx2` to `Tx8`, `Ty2` to `Ty8` | second- and third-order terms of the mirror's turn, prior 0.01 rad at 155 V |

The seven terms of the display's shape are neither judged nor written.

### Revert {#revert}

The commit of an Apply holds a snapshot of what it replaces in the store, `["calibration-previous", <run>]`: the lens and
eye records in use, the triple's configuration, and the controller's Steering, Camera C and Rig records as text. It is
written once for each Apply and never replaced. `revert` writes it back the way Apply wrote.

- **Offered** only while everything Apply wrote is still exactly what is stored: the three records, the drift with its roll, the baseline, and the controller's records, waiting ones included. Any difference withdraws it with `changed_since`, which names what differs; `saved.held` is checked again at the press. It is also withheld with `no_controller` while the controller is not connected.
- **Restores** the lens, both eyes, the drift with its roll and the baseline, on this computer and on the controller. The mark of the mirrors returns to what it was, unless they were measured since.
- **Cannot** go back further than the last Apply, or restore an incomplete controller set as incomplete: the controller then gets a complete one, equal to what was in force.
- The run's records stay in the store without a camera. Other settings changed since stay.

## The window {#the-window}

One screen that never changes its layout between states; `node scripts/preview-calibrate-rig.mjs` shows every state.

- **Next action.** One phrase with its state, and the reason where the phrase does not say it; empty while only Start is left to press: what runs, or what the operator does. The distance asked for is the one of 1.5 m and 3 m that the last placement was not at. Every refusal names its way on, which is what blocks Start while something does; a press that failed puts `Refused` before the phrase. What is owed to the controller comes before Start, also after a restart.
- **Start** is also blocked while no page shows the canvas, every page is hidden, or the page's own controls cover it. Display warnings such as `display_scaled` stop nothing. Over an unsaved result it takes a second press.
- **Progress.** One segment for each placement; one that gave no pose is hatched, and **Continue** reads **Repeat**. Continue works only while the display is clear and the mirror output on.
- **Facts.** Platform or "no platform", what sets the millimetres, every fault in words with its count, the evidence path. None is ever cut: the ones without room are counted as `+n`, listed in its tooltip. `fit` warns above 1.5 σ, `check` above 0.2 mrad or 0.6 px, which is 0.2 mrad in the wide picture. `saved` is the day of the last written set (`saved.at`), with `reverted` or `changed` where it is no longer in force; the numbers in force are only known with a result (`apply.changes`).
- **Cameras.** The live view from the camera's existing pipe with the dots of its last picture (`telemetry.seen`, sent once per picture, never per frame), the coverage map in its corner, and one line of dots, exposure, bloom and pinned quantities.
- **Quantities.** 14 rows for each camera and one for the terms without a limit; the wide camera's hold the lens, the baseline, the axes, the lever and the display distance known worst. The bar fills as sigma shrinks, on a log scale, and its mark is the tolerance. `fold` is shown from its nominal 0 or 180°. A lock marks what holds the set back.
- **Display.** The [TeleCanvas readout](../orchestration/orchestrator-runtime.md#telecanvas-readout) without the choice of server, locked during a run.
- **Saved numbers.** Old and new; `=` when the value stays, struck through while the set is held. `aim` is what the saved and the new calibration miss the unseen pictures by, mrad rms; it follows from the others and is not saved, and warns whenever the new one is worse, allowed or not. Nothing is checked off once something was changed since the save. `mirrors` turns `stale` with the new steering.
- **Low window** (up to 700 px). The display and the saved numbers fold into one line, the display's state and the changes of `aim` and the baseline, beside Apply and Revert; its arrow opens them over the tables, which scroll.
- **Narrow window** (down to 800 px). The facts take two lines: what the run found, whole; then the faults and the end of the evidence path. Under the pictures the bloom goes without its name, so that `halted` leaves the count whole.
- **Apply** lists in its tooltip what it writes and what it resets. It reads **Resend** while the controller has not taken its copy. **Revert** asks first; disabled, its tooltip says why. At most one of them is highlighted, the one the next action names.

`start` is also blocked in `telemetry.blocked` by a platform that is not ready; `telemetry.platform` has its own reason.
