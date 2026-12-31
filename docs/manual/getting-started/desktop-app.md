# Getting Started

FoveaCam Duo is the desktop control application for the stereo/fovea camera rig. It runs as a single app with one window per task: a **Welcome** launcher and one **app window** at a time for whatever you are doing (managing cameras, capturing, tracking, calibrating). This chapter covers launching the app, the launcher, and the chrome every app window shares, so the per-app chapters can focus on their own controls.

**Prerequisites:** the rig cameras connected and powered. The MEMS controller and calibration data are only needed by specific apps (noted in their chapters).

## Launching the app

Start FoveaCam Duo the way you launch any desktop application. On first open you land on the **Welcome** window. The app keeps one launcher and, at most, one working app window open at a time — opening a second app closes down the first (see [Switching apps](#switching-apps)).

## The Welcome window

The Welcome window has two panes.

**Left — the rig.** A model of the rig that you can turn: drag to orbit, scroll to zoom, double click to go back. A part has a glow of its colour around it when it is connected and is a pale ghost when it is not. Each has a card: the camera's model, serial number, the calibration in force and whether the controller was last seen with the same one. (A build without the model shows a picture of the rig in its place, with the same cards.) Point at a card (or reach it with Tab) to find its part, or at a part to find its card. The controller itself is only looked for, not asked: a row with a clock is as an app last saw it, and pointing at it gives the date. The Welcome window is **status-only** — it opens no cameras of its own, so entering an app is instant (there is nothing to release first). What is connected comes from a small background process that only *enumerates* connected devices; it runs no camera and leaves the controller alone.

Along the bottom is the status row:

- A status dot and text. The text reads **connected — N cameras** (green dot) when cameras are found, or **no cameras** when none are detected. When a part of the rig is missing, a warning sign takes the place of the dot, and the text counts the cameras of the rig and names the gap: `2/3 · R`, or `3/3 · no controller`. (There is no longer an "orchestrator down" state — the launcher does not depend on the working engine, which only exists while an app is open.)
- Beside it, the serial of each connected camera that has no role of its own yet (set it in [Manage Cameras](./manage-cameras.md)).
- When the connected cameras form a complete L / C / R triple that has a **nickname** set (in [Settings → Device config](../workflows/settings.md#nickname)), that nickname is shown at the right — a quick confirmation of which bench you're on. It updates live if you edit the nickname while Welcome is open.

**Right — the launcher.** Buttons are grouped under three headings:

- **Applications** — the main working apps.
- **Calibration** — the four calibration routines.
- **Utilities** — **Manage Cameras** and **Settings**. (The performance **Profiler** opens from inside a running app — see its button in the [title bar](#title-bar) — because it binds to that app's live session.)

An app that needs a missing part is dimmed, and pointing at it names the part; it still opens.

Click any button to open that app in its own window. The Welcome window reappears automatically whenever you close the working app window and no other app is open.

### App inventory

| App | Group | What it does |
|---|---|---|
| [Manage Cameras](./manage-cameras.md) | Utilities | Discover connected cameras, assign roles, and tune each camera's frame rate, black level and pixel format. |
| [Single Capture](../workflows/single-capture.md) | Applications | Pick one camera and watch its live view. |
| [Manual Control](../workflows/manual-control.md) | Applications | Hand-drive the MEMS mirrors and foveate the scene manually. |
| [Tracking - Multi](../workflows/multi-fovea.md) | Applications | Multi-fovea tracking — follow several targets at once. |
| [MirrorLink](../workflows/mirror-link.md) | Applications | Scan and read a light source with the foveal mirrors. |
| [Disparity Scope](../workflows/disparity-scope.md) | Applications | Stereo disparity / depth inspection. |
| [Intrinsic](../workflows/calibrate-intrinsic.md) | Calibration | Per-camera intrinsic (lens) calibration. |
| [Extrinsic](../workflows/calibrate-extrinsic.md) | Calibration | Mirror/stereo geometry calibration — fits the voltage↔angle model for each eye. |
| [Distortion](../workflows/calibrate-distortion.md) | Calibration | Validation view of fovea→wide alignment (inspection only — not lens distortion, despite the name). |
| [Drift](../workflows/calibrate-drift.md) | Calibration | MEMS drift calibration. |
| [Whole Rig](../workflows/calibrate-rig.md) | Calibration | Wide lens, both eyes and baseline in one run from a display. |

See [Calibration overview](../workflows/calibration.md) for how the four calibration apps fit together.

## Shared window chrome

Every app window carries the same title bar and overlays.

### Title bar

The title bar shows **FoveaCam Duo** followed by the app's name (for example, `FoveaCam Duo - Manage Cameras`). Click the app title to go **back to Home** — this closes the current app window and brings back the Welcome launcher. The empty stretches of the bar are draggable for moving the window.

On the right side of the bar are these controls (present in every app, though some are inactive where an app does not support them):

- **Update** arrow — appears only when a newer release exists; the tooltip names its version. Click it to open the release page in your browser.
- **Connector** plug — accessories and other programs that control the app. Hollow is off, solid is on, blue with a number means that many accessories are connected, amber with a warning sign means that the network or code access can reach the app. Click it to switch the connector on, copy its address, see what is connected and read the log of every operation. See [Connector](../workflows/connector.md).
- **Record** button — a circle outline. See [Recording](#recording).
- **Capture** button (camera icon, tooltip **Capture preview**) — opens or closes the app's capture-preview sub-window. It is greyed out and unclickable in apps that do not offer single-shot capture. See [Capture](#capture).
- **TeleCanvas** button (television icon, tooltip **Open TeleCanvas window**) — opens the **TeleCanvas** window, which casts the app's projection overlay (calibration markers and the like) to a secondary display, tablet, or TV. See [Settings › TeleCanvas](../workflows/settings.md#telecanvas) for the two ways it can send that image (push to a remote server, or serve its own).
- **Profiler** button (chart icon, tooltip **Open profiler window**) — opens the performance diagnostics window.
- **Controller calibration** glyph — the validity of the calibration stored on the controller: a check when valid, a warning when a camera was reassigned, an error when invalid, a hollow circle when unknown or disconnected. The tooltip names the failing camera and the reason. See [Settings › Controller calibration](../workflows/settings.md#controller-calibration).
- **Controller** indicator — red when the MEMS controller unit is disconnected, green when connected with the mirror drivers off, cyan while they are on, amber in safe mode (the controller refuses to enable until it is reset). A small corner dot shows the drive profile once the drivers have been enabled: filled for the lifted profile (no hardware filter), a hollow amber ring for the 120 Hz baseline fallback. The tooltip names the firmware, the reason a lift was refused and the cause of the last disarm. Hover it to open the connect/disconnect panel.

### Spin-up Progress Monitor

When an app window first opens (or when a new session starts up), the working area is briefly covered by a dimmed overlay listing the start-up steps. Each step shows its state:

- **Pending** — dimmed, with an hourglass.
- **Active** — brighter, with a spinner.
- **Done** — green, with a checkmark.

The overlay clears itself once start-up finishes. If it lingers, hover over it: a **Dismiss (show the app)** button (×) appears in the top-right corner, letting you reveal the partially loaded app underneath. A fresh start-up re-shows the overlay even if you dismissed the previous one.

### Crash banner

If the background engine stops unexpectedly, a red bar (**Orchestrator crashed**) appears under the title bar; the page below it is dimmed and its controls do nothing, though it still scrolls, opens its drawer and shows its hover text, and the controller chip shows a grey **?**. FoveaCam Duo runs a cleanup worker that attempts to stop camera acquisition and disable the MEMS controller. If it cannot confirm the mirrors are off, **Not disarmed** stands in every title bar until a later attempt succeeds; hover it for the reason, and check that the rig is idle before you handle it. Then click **Reopen app**: the app window and its session are replaced in place and reconnect once the cleanup has finished. If the reopen fails, the button shows a warning; hover it for the reason.

The banner also carries a collapsed **Diagnostics** section (click to expand). It shows the last lines of the engine's output in a scrollable box and, when available, a **Log** and a **Dump** row — each a **Reveal in Finder** button that opens the saved crash log (or native minidump) in your file browser. These files live under the app's data folder (`crash-logs/` and `crash-dumps/`); attach them when reporting a problem.

### Recording

The **Record** button is active only in apps that support recording (it is disabled in Single Capture and Manage Cameras). To record:

1. Click the **Record** button. A **Select Recording Destination** panel opens.
2. Set the **save directory** (the field is pre-filled with a default) and the sequence name shown after the `/`. If the path is not writable or a file already exists there, the field outline turns red and **Start** stays disabled.
3. Click **Start** (or press Enter). The record button begins blinking red while recording.
4. While recording, hover over the blinking button to see a live per-stream table (published, written, fps, size, and dropped-frame counts).
5. Click the button again to stop.

`Cmd/Ctrl-R` starts or stops recording directly, using the current default destination without opening the panel. Recorded files are written as `.fcap` recordings; see [Recording and Capture](../workflows/recording-and-capture.md).

### Capture

Apps that support single-shot capture enable the **Capture** button (camera icon). Click it — or press `Cmd/Ctrl-S` — to toggle a separate capture-preview window where you review the shot and save it. See [Recording and Capture](../workflows/recording-and-capture.md). In apps without capture (for example Single Capture), the button is greyed out.

### Debugger sub-windows

Some apps open their own extra sub-window — for example, Disparity Scope's match-strip and correlation-heatmap **Debugger**. These sub-windows are owned by the app that opened them: they close automatically when you close that app window.

## Opening a recording

Press `Cmd/Ctrl-O`, or use **File ▸ Open Recording…**, to open a saved `.fcap` (or legacy `.fovea`) recording. Each file opens in its own standalone **Viewer** window, independent of any running app. Selecting several files opens one Viewer each; re-opening a file that is already open focuses its existing window. See [Viewer](../workflows/viewer.md).

## Menus

The application menu bar carries:

- **Check for Updates…** (the **FoveaCam Duo** menu on macOS, the **File** menu on Windows/Linux) — looks for a newer release now. The daily check is a [setting](../workflows/settings.md#application-settings).
- **File ▸ Open Recording…** (`Cmd/Ctrl-O`) and **Close** (`Cmd/Ctrl-W`, closes the current window).
- **Edit** — standard editing commands.
- **View ▸ Toggle Full Screen**. The title bar stays visible in full screen.
- **Apps** — the same launcher entries as the Welcome window, grouped Applications / Calibration / Utilities, so you can switch apps without returning Home.
- **Window** — standard window commands.

## Switching apps

Only one working app window is open at a time, and **each app runs its own private engine** — opening an app starts a fresh engine for it; closing or switching away disposes that engine entirely. Opening another app (from the Welcome launcher or the **Apps** menu) safely drains the current app — releasing its cameras and disarming the MEMS — before switching. You never need to close an app manually first.

Because the new app's engine is a brand-new process, it can begin loading immediately while the previous one shuts down; it only waits to *acquire the cameras and MEMS* until the previous app has fully released them (the cameras are exclusive to one process at a time). If that hand-off takes a moment, the new app shows a **"waiting for previous session to release hardware…"** step in its spin-up progress so you can see why it is pausing.

The most important consequence: because a closing app is disposed with its whole process, **a teardown problem in one app can never wedge the launcher or the next app.** The Welcome window keeps responding no matter what the app you just left is doing on its way out.

## Quitting

Closing an app window returns you to the Welcome launcher — and disposes that app's engine (draining its sessions, releasing its cameras, and disarming the MEMS). Closing the last window behaves by platform:

- **On macOS**, the app stays running with its menu bar available. After a normal close, only the background camera enumeration process remains, with no hardware leases. Re-activating the app from the Dock brings the launcher back. Opening an app starts a fresh engine on demand.
- **On Windows/Linux**, closing the last window quits the app.

On a normal quit, each live engine drains its sessions, releases the cameras, and disarms the MEMS controller. If an engine exits before completing shutdown, FoveaCam Duo starts the same cleanup worker used after a crash. Verify the rig is idle before handling it.
