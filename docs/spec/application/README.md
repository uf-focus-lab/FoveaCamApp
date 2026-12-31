# User-Facing Application Logic

Give camera tiles as much usable area as the window allows, with consistent margins between related views. Next, keep the most useful controls, status, and readouts visible without scrolling. Use overlays, plots, and direct manipulation to show relationships the operator can see. Keep text short and use it for values, units, control names, status, and recovery instructions. The [design language and component catalog](./design-language.md) document shared controls, role colors, sliders, layouts, and interaction patterns.

| Area | Specifications |
| --- | --- |
| Shared window controls | [Shared UI components](./shared-ui.md), [Camera controls and the tile menu](./camera-controls.md), [Window lifecycle](./windows.md), [projection split-view](./projection.md), [capture and recording](../orchestration/capture-recording.md), [profiler](../orchestration/profiler-graph.md) |
| Camera setup and live preview | [Manage Cameras and Single Capture behavior](./app-workflows.md), [Camera configuration store](../orchestration/store.md), [camera and controller interface](../controller/rig.md), [Manage Cameras](../../manual/getting-started/manage-cameras.md) |
| Calibration | [Intrinsic](./calibrate-intrinsic.md), [Extrinsic](./calibrate-extrinsic.md), [Calibration run](./calibrate-rig.md), [Mirror Dynamics](./mirror-dynamics.md), [data model](./calibration.md), [calibration record format](./calibration-record.md), [Distortion Check and Drift behavior](./app-workflows.md#distortion-check) |
| Steering and tracking | [Manual Control](./manual-control.md), [Tracking - Multi](./multi-fovea.md), [Disparity Scope](./disparity-scope.md) |
| Optical communication | [MirrorLink](./mirror-link.md), [scan patterns](./mirror-link.md#scan-patterns), [ring code](./ring-code.md) |
| Settings | [Preferences and calibration management](./app-workflows.md#settings) |
| Playback | [Standalone Viewer](./viewer.md) |

The [Manual](../../manual/README.md) gives operator-facing steps for each window.
