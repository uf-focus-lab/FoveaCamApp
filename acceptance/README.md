# Acceptance

Whole apps, checked locally through the [Agent API](../docs/spec/orchestration/agent-api.md). An agent runs these rows; no gate and no CI job does.

```sh
node acceptance/run.mjs                     # every script
node acceptance/run.mjs mirror-link opens   # those named
```

Needs a built checkout (`FOVEA_CHECKOUT` names another than this one). Results, pictures and the app's log go to `.worker-logs/acceptance/<time>/` (`FOVEA_ACCEPTANCE_OUT` moves them); delete a picture that shows a person.

A rig run works on a copy of the owner's calibration in a throwaway profile, deleted at the end. It holds the quiet lock, refuses to start beside another FoveaCam, turns the output off before each app closes, and fails if the owner's store changed. In a calibration app never press Apply, Save, Update or Clear.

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
| Multi-Fovea | rig | `multi-fovea`: tour two objects, add a ring, move one | visits go on, every exposure Ok | `rolling` |
| Multi-Fovea | rig | output off, Start | refused | the command's reply |
| Disparity Scope | rig | `disparity-scope`: point away, back, three times | locked within 4 s, verge within 0.15 deg for 20 s | `vergence_lock`, `vergence` |
| Disparity Scope | rig | `disparity-scope`: Verge by hand, a drag, a pinned pose, output off, KCF for Hybrid, triggered pairs | the pose stays as asked, the drag's eyes are parallel, halted while off, the new tracker finds, pairs above 5 Hz | `pids`, `fault`, `tracker_bbox`, `trigger` |
| Disparity Scope | rig | triggered pairs on, record, close the app while it records | it closes, the file reads back, every camera runs free in Manage Cameras | the file |
| Disparity Scope | eye | arm on a moving dot, drag for 5 s, let it follow, cover the dot | the tile never blanks and stays on the dot; covered: lost, the eyes stay there | `tracker_lost`, `aim` |
| Drift | rig | `calibrate-drift`: output off, on, another marker chosen, Follow | the servo waits until Follow; `saved` is the stored drift | `motion_status`, `saved` |
| Split Tracking | rig | `split-tracking`: arm KCF at four places | both eyes track for 3 s | `servo`, `tracking` |
| Manual Control | rig | `manual-control`: steer, capture, save PNG and TIFF | the mirrors move, files are written | `volt`, the files |
| Recording, in the four apps above but Multi-Fovea | rig | record 5 or 10 s | nothing dropped, the file reads back | `recordingStreams` |
| Every app | eye | look at the run's pictures | sharp, upright, right colours, no overlap | `<app>.jpg` |
| Mirror Dynamics | eye | one LED lit, dim room; Start, Next up to Fit; no Save | a fit for each axis | the page |
| Intrinsic, Extrinsic, Distortion, Whole Rig | eye | hold the target or marker in view | it is detected | `detection` |
| Split Tracking, Hybrid | eye | arm on a moving dot, 30 s | no hop, not lost | `tracking`, `tracked` |
| Whole Rig | rig, eye | note a camera's exposure, gain and rate in Manage Cameras; strip in view; Start, Stop after the second mirror visit, close; no Apply | the same exposure, gain and rate as before | `views` of `manage-cameras` |
| Manage Cameras | rig | `testTrigger`, close the app within 1 s, open it again | it closes, every camera runs free, a picture from each | `status.error`, `system.perfSnapshot` |
| Viewer | eye | open a recording | three pictures mid-file | the window |
| Any app | eye | kill its orchestrator, Reopen | mirrors off, a picture again | `app.log` |

## Which rows

| Change | Run |
|---|---|
| Any session or node | `every-app-opens`, that app |
| Process, window or switch | `visits`, `opens` |
| Motion, firmware, controller | `mirror-link`, `multi-fovea`, `manual-control`, Mirror Dynamics |
| Camera, Aravis, frame path | `every-app-opens`, `opens`, `mirror-link`, `split-tracking` |
| Tracker, matcher, OpenCV | `split-tracking`, `disparity-scope`, Hybrid, target detection |
| Recorder, file format | `mirror-link`, `manual-control`, Viewer |
| Window, view | `opens`, its pictures |
| Release | everything |

## Missing from the Agent API

The scripts do the first two through `/execute/main`, trusted code. Most rows first.

| Missing | Rows that need it | Smallest route |
|---|---|---|
| Close an app | all rig rows | `DELETE /instances/{id}`: drain as its window's close does, answer when it is gone |
| A picture of a window | six eye rows | `GET /instances/{id}/picture`: a JPEG of the app's window |
| A simulated rig for a development launch | the no-rig row; the rig rows without the rig | `FOVEA_DATA_PATH_RIG=sim`: the fake cameras and `fovea-fw-sim` of `app/test/visit-leaks/host.ts` |
| Reopen after a crash | one eye row | none new: launch the same app again, if it may replace a dead instance |
