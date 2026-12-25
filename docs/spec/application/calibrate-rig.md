# Calibration run {#calibrate-rig}

Sources, in `app/modules/calibrate-rig/`: `capture-sequence.ts` (the run), `capture-plan.ts`, `aim.ts`, `looks.ts`,
`session.ts` (cameras and mirrors), `rig-solver.ts` (thread), `evidence.ts`

One run captures the [calibration target](./calibration.md#target-display) with all three cameras and solves the
whole rig from it, by the [unified calibration](../../proposals/unified-calibration.md). It measures and writes
nothing: there is no Apply yet, and no window.

```text
idle ─ start ─> showing ──> capturing ──> waiting ─ nextPlacement ─> showing …
                   │            │            │
                   └────────────┴── stop, a run fault, or the last placement ──> solving ──> idle
```

| Command | Does |
| --- | --- |
| `start { placements? }` | One whole run; resolves with its result when it is solved. 3 placements with a platform, 6 without, at most 12 |
| `nextPlacement` | The display stands where the run may go on |
| `stop` | Ends the capture and solves what it has; while solving, ends the solve |
| `status` | The run as `telemetry.run` has it |

`start` is refused with `no_display`, `not_ready`, `halted`, `busy`, `ambiguous_platform`, `invalid_args`, or
`unavailable` with the platform's own reason, such as "Not homed".

## Rules {#rules}

- **Placement.** The target is drawn for 3 m, then once more for the distance the wide camera sees when that is off by more than a quarter; nobody is asked for a distance.
- **Waiting.** After a placement the platform goes home, the target stays on the display, and the run waits for `nextPlacement`; `run.next` says whether to move, turn or tilt the display.
- **Frames.** Only a frame exposed wholly after the last thing that changed counts: the drawing plus the panel delay, the mirrors at rest, a new exposure.
- **Picture.** A picture is the mean centroid of each dot over 4 detector results that all have it, out of at most 8; the detector's `shift` is recorded nowhere and used nowhere, for the solver takes the tilt's part from the radius.
- **Rest.** The wide camera starts once its dots move less than 0.05 px from frame to frame, and looks again after the visits: a pose that moved more is left out as `rig_moving`.
- **Display.** Each picture ends with `target.describe`; a covered or changed display, or a wide frame of another revision, voids the picture, the target is drawn again and the picture is taken again once; a second fault ends the placement.
- **Detector.** Any other fault, and any fault of a fovea frame, leaves out that eye's visit, or the pose when the wide camera has it.
- **Reported pose.** After each move the platform's `describe` is stored with the pose, and the pan and tilt in it, where the motor steps really put the platform, are what the solver is given; a platform without them is taken at its word.
- **Platform.** Any fault of a platform move ends the capture with that fault's code.
- **Output off.** Nothing is sent, to the mirrors or the platform, until the output is back; a visit it interrupted is done again.
- **End.** However the capture ends, what it has is solved; `result.ended` names why it ended early, `stopped` for the operator and for a caller that leaves. A pose cut short keeps its pictures.
- **Again.** A placement that ended before its first pose does not count, and `nextPlacement` tries it again.
- **Warnings** of the display (`display_scaled` and the others) are passed on and stop nothing.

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
| `display_changed`, `not_ready`, `peer_gone`, the platform's own | the rest of the capture |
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
run cut short still reads. `python3 scripts/rig-solve.py run FILE` solves it again. A full run with a platform is about
23 MB, six displays by hand 2 MB.

| `kind` | Holds |
| --- | --- |
| `run` | baseline, whether a platform carries the rig |
| `placement`, `target` | the planned poses; what was drawn, and the exposures then |
| `picture` | role (`wide`, `visit`, `half`, `after`), camera, pose, visit, command (rad), volts, exposure, and the 4 results: time, revision, middle, ids, centroids, sigma, peak |
| `pose` | whether its pictures count, the fault, the angles asked for, and the platform's answer to `describe`: quaternion, pan and tilt, joints |
| `result` | the solve |
