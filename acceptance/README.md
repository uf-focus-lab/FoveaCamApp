# Acceptance

Whole apps, checked locally through the [Agent API](../docs/spec/orchestration/agent-api.md). An agent runs these rows; the local gate runs `every-app-opens`, and no CI job runs any.

```sh
node acceptance/run.mjs                     # every script
node acceptance/run.mjs mirror-link opens   # those named
```

Needs a built checkout (`FOVEA_CHECKOUT` names another than this one). Results, pictures and the app's log go to `.worker-logs/acceptance/<time>/` (`FOVEA_ACCEPTANCE_OUT` moves them); delete a picture that shows a person.

A rig run works on a copy of the owner's calibration in a throwaway profile, deleted at the end. It holds the quiet lock, refuses to start beside another FoveaCam, turns the output off before each app closes, and fails if the owner's store changed. `kills` starts an app of its own, last. In a calibration app never press Apply, Save, Update or Clear.

**no rig**: synthetic cameras and simulated firmware. **rig**: cameras, controller and mirrors, one user at a time, lit strip in view. **eye**: someone judges a picture or sets something up.

## Rows

| App | Mark | Launch, act | Expected | Read |
|---|---|---|---|---|
| Every app that opens cameras | no rig | `every-app-opens`: open, use, close; again with foveas left armed, refused, held | a picture each, nothing left, the camera at fault named | printed visits |
| Every app | no rig | `visits`: launch each on the development build, which may touch no device | a process of its own with its session alone; another app's is refused by name | `instances`, `sessions` |
| Every app | rig | `opens`: launch, choose a camera where the app asks | a picture from each camera, no error, closes | `system.perfSnapshot`, `status.error` |
| MirrorLink | rig | `mirror-link`: scan 10 s | every exposure Ok, no underrun or fault | `perf.motion.exposures`, `controller.motion` |
| MirrorLink | rig | drag amplitude 6 s; 50, 40, 50 Hz | no underrun or fault, exposures go on | the same |
| MirrorLink | rig | record; edit amplitude twice | `null`, then the new revision, per eye | `inForce` in the file |
| MirrorLink | rig | `mirror-link-edges`: a refused amplitude, then a good one, at once and 2 s later | the scan goes on, nothing stays red | `scan_refused`, `perf.motion` |
| MirrorLink | rig | steer in steps, `finishSteer` | vergence runs, and ends at its deadline | `auto_vergence` |
| MirrorLink | rig | vergence, scan, Stop | the scan's centre and the pose after Stop are the eyes' own, within 0.5 V | `volt` |
| MirrorLink | rig | output off while it scans, then on | no scan, no exposure | `perf.motion`, `scan` |
| MirrorLink | rig | scan at another gain, close the app while it scans | all three cameras run free with the gain, exposure and rate they had | `views` of `manage-cameras`, frame counts |
| MirrorLink | rig | `write-path`: Auto vergence stopped by hand and by its timeout | no volt step above 0.5 V | `volt`, `vergence_dof` |
| MirrorLink | rig | patch Verge while it tracks; hold, drag for 0.5 s, wait 1 s, release | the loop goes on from the value given, Shift stays | `vergence_dof` |
| MirrorLink | rig | record, scan with Auto vergence engaged | the settings state the Verge flown | `set.verge` in the file |
| MirrorLink | rig, eye | `mirror-link-views`: three patterns, Rectify on and off, Snake lock on, while it scans | every view's frames go on; no picture is blank | node counts, `mirror-link-<pattern>-<view>.jpg` |
| MirrorLink, Verge slider | eye | right-click it while the loop tracks; press Stop while it still hunts | reset, then it converges again; no jump | the page, `volt` |
| Multi-Fovea | rig | `multi-fovea`: tour two objects, add a ring, move one | visits go on, every exposure Ok | `rolling` |
| Multi-Fovea | rig | output off, Start | refused | the command's reply |
| Disparity Scope | rig | `disparity-scope`: point away, back, three times | locked within 4 s, verge within 0.15 deg for 20 s | `vergence_lock`, `vergence` |
| Disparity Scope | rig | `disparity-scope`: output off right after the opening, Verge by hand, a drag, a pinned pose, reload, close, output off, KCF for Hybrid, triggered pairs | the eyes follow once it is on again, the pose stays as asked, a reload keeps the pin and closing drops it, the drag's eyes are parallel, halted while off, the new tracker finds, pairs above 5 Hz | `pids`, `fault`, `tracker_bbox`, `trigger` |
| Disparity Scope | rig | triggered pairs on, record, close the app while it records | it closes, the file reads back, every camera runs free in Manage Cameras | the file |
| Disparity Scope | eye | arm on a moving dot, drag for 5 s, let it follow, cover the dot | the tile never blanks and stays on the dot; covered: lost, the eyes stay there | `tracker_lost`, `aim` |
| Drift | rig | `calibrate-drift`: output off, on, another marker chosen, Follow | the servo waits until Follow; `saved` is the stored drift | `motion_status`, `saved` |
| Split Tracking | rig | `split-tracking`: output off and on right after the opening, steer L; arm KCF at four places | L alone moves; both eyes track for 3 s | `volt`, `servo`, `tracking` |
| Manual Control | rig | `manual-control`: output off and on right after the opening, steer; steer, capture, save PNG and TIFF | the mirrors move, files are written | `volt`, the files |
| Manual Control | rig | `write-path`: output off, on, three refused writes, `splitEye` L, steer | nothing moves; then L alone; then both | the replies' codes, `volt` |
| Manual Control, Split Tracking, Disparity Scope, MirrorLink | rig | `visit-rig`: steer, reload the window; MirrorLink again while it scans | the same process, no volt step, the scan goes on | `instances`, `volt`, `perf.motion` |
| Manual Control, MirrorLink scanning | rig | crash the page while it records | mirrors disarmed, Welcome back, the file reads back | `instanceExits`, the file |
| Split Tracking, Manual Control | rig | 50 switches, output on before each | ready within 1.3 s; disarmed and released before the next has the controller | the launch, `instanceExits` |
| Manual Control, Split Tracking, MirrorLink, Disparity Scope | rig | `halt`: output off, on; wait; name one eye, then the other | nothing moves by itself; the other eye within 0.05 V until it is named | `volt` |
| MirrorLink | rig | `halt`: foveas made to answer as Timed ones; output off while a pulse edit arms the left one; on; trim L | R stands and plays no scan; `KNOWN`, not a failure, on heads before `step6/halt-once` | the motion stream's `poseAt`, `probe` |
| MirrorLink | rig | output off, the controller's link closed and opened, on, trim L; a halt, Start | R stands while the calibration loads again; the scan starts | `volt`, `perf.motion` |
| Manual Control | rig | `planner-edge`: each eye from 0 V to its edge on X, Y and the corners, in both profiles | there within 120 ms, within 0.05 V, no fault, no clamp; skipped where the core has no `edgeVolts` | the motion stream's `poseAt`, `probe` |
| Manual Control, MirrorLink, Split Tracking, Extrinsic, Drift | rig | `fly-at-edge`: a still target past the range, on each axis, one eye and both; another range meanwhile; output off, on; capture, scan and arm there | at the edge within 0.05 V, the shortfall told and gone when it ends; the scan and Drift's move are refused | `short`, `volt`, the lease's `shortfall`, the capture |
| Manage Cameras | rig | `moved-apps`: close it in a trigger test of the foveas | every camera runs free | frame counts |
| Multi-Fovea | rig | close it while it tours and records | disarmed and released, the file reads back | `instanceExits`, the file |
| Mirror Dynamics | rig, eye | close it as far on as the light lets it: Scan needs one LED in a dim room | disarmed and released, every camera runs free; the row names the step | `step`, frame counts |
| Seven apps on the rig | rig | another process holds a fovea; open; it lets go; Retry | the failure is named, then it opens | `status`, `ready` |
| Any two apps | eye | switch while the first one's output is on | the closing window does not flash "Mirror output is off" | the window |
| Manual Control | rig | `kills`: close its window, kill its process, three times each; quit | acked, or `died` and the janitor disarms; Reopen starts it with the output off | `instanceExits` |
| Any app | eye | open it while another program has the controller; free it; Home; open again | the failure is named, then it opens | the page |
| Split Tracking, MirrorLink | rig | `measure-writes`: 10 s on Kp and on the amplitude slider | figures, no limit: messages a second, worst gap, bytes | the control meter |
| Split Tracking | rig | two peers patch different gains at once; one that claims is killed | figures; the claim ends | the peers' answers, `status.claims` |
| Recording, in the four apps above but Multi-Fovea | rig | record 5 or 10 s | nothing dropped, the file reads back | `recordingStreams` |
| Every app | eye | look at the run's pictures | sharp, upright, right colours, no overlap | `<app>.jpg` |
| Mirror Dynamics | eye | one LED lit, dim room; Start, Next up to Fit; no Save | a fit for each axis | the page |
| Intrinsic, Extrinsic, Distortion, Whole Rig | eye | hold the target or marker in view | it is detected | `detection` |
| Split Tracking, Hybrid | eye | arm on a moving dot, 30 s | no hop, not lost | `tracking`, `tracked` |
| Whole Rig | rig, eye | note a camera's exposure, gain and rate in Manage Cameras; strip in view; Start, Stop after the second mirror visit, close; no Apply | the same exposure, gain and rate as before | `views` of `manage-cameras` |
| Manage Cameras | rig | `testTrigger`, close the app within 1 s, open it again | it closes, every camera runs free, a picture from each | `status.error`, `system.perfSnapshot` |
| Viewer | eye | open a recording | three pictures mid-file | the window |

## Which rows

| Change | Run |
|---|---|
| Any session or node | `every-app-opens`, that app |
| State, commands, claims | `write-path`, `measure-writes` |
| Halt, steering, planner limits | `halt`, `planner-edge`, `fly-at-edge`, `write-path` |
| How an app opens and closes | `moved-apps`, `visit-rig`, `kills` |
| MirrorLink's scan or vergence | `mirror-link`, `mirror-link-edges`, `write-path` |
| Process, window or switch | `visits`, `opens`, `visit-rig`, `kills` |
| Motion, firmware, controller | `mirror-link`, `multi-fovea`, `manual-control`, Mirror Dynamics |
| Camera, Aravis, frame path | `every-app-opens`, `opens`, `mirror-link`, `split-tracking` |
| Tracker, matcher, OpenCV | `split-tracking`, `disparity-scope`, Hybrid, target detection |
| Recorder, file format | `mirror-link`, `manual-control`, Viewer |
| Window, view | `opens`, its pictures |
| Release | everything |

## A checkpoint of several heads

One checkout is built per head, and this folder runs against each: `FOVEA_CHECKOUT=<checkout> node acceptance/run.mjs <scripts>`. A row that needs more than a head has prints `SKIP` and why; one that fails for a reason a later head mends prints `KNOWN` and does not count. Stop at the first head that fails. The minutes are estimates until a run prints its own.

| Order | Head | Scripts | Minutes |
|---|---|---|---|
| 1 | `step4/write-path` | every script but `planner-edge`, `halt`, `mirror-link-views`, `moved-apps` | 16 |
| 2 | `step5/app-shape` | `visits opens mirror-link mirror-link-edges mirror-link-views write-path measure-writes moved-apps multi-fovea calibrate-drift` | 16 |
| 3 | `step6/planner-edge` | `planner-edge manual-control mirror-link` | 4 |
| 4 | `step6/halt-once` | `halt write-path disparity-scope split-tracking` | 6 |

Compare the seconds per script, and the figures of `measure-writes` and of `mirror-link`'s drags, between 1 and 2. The merged head then takes every script, about 27 minutes.

## Missing from the Agent API

The scripts do all but the simulated rig through trusted code, `/execute/main` or an instance's `execute`. Most rows first.

| Missing | Rows that need it | Smallest route |
|---|---|---|
| Close an app | all rig rows | `DELETE /instances/{id}`: drain as its window's close does, answer when it is gone |
| A picture of a window | six eye rows | `GET /instances/{id}/picture`: a JPEG of the app's window |
| A simulated rig for a development launch | the no-rig row; the rig rows without the rig | `FOVEA_DATA_PATH_RIG=sim`: the fake cameras and `fovea-fw-sim` of `app/test/visit-leaks/host.ts` |
| Reload a window, or crash its page | `visit-rig` | none: a fault put in on purpose |
| How a process ended | `visit-rig`, `kills` | `GET /exits`: the main process's record |
| The motion stream's limits, poses and clamps | `planner-edge`, `fly-at-edge`, `halt` | `limits` per lane in the controller's `motion` telemetry |
| Move a control on the page | `measure-writes` | none: a patch by the Agent skips the window's own channel |
| When each message came | `measure-writes` | the worst gap per topic in `perfSnapshot`'s control meter |
| Reopen after a crash | `kills` | none new: launch the same app again, if it may replace a dead instance |
