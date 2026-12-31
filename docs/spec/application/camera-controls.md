# Camera controls

Exposure and gain of a camera are set where its picture is: in the menu of any tile that shows one
camera, in every rig app. The saved value is the camera's own setting, the one every app starts from
and the one Unify copies in Manage Cameras. There is no second store.

## Session

Source: `app/orchestrator/sessions/cameras.ts`, `app/orchestrator/camera-values.ts`.
Contract: `app/lib/orchestrator/camera-contract.ts`.

The `cameras` session runs in every app instance, like `controller` and `pipes`, and does nothing
until asked. It takes no camera lease: it reaches a camera only while the app holds it.

| Command | Answer |
|---|---|
| `cameraValues({ serial })` | per key `value`, `min`, `max`, `auto`, `timedBy` (what is timed by it now), `holder`; also `synced` and the pixel `format`; null for a value with no row here, and for a camera that is not open |
| `setCameraValue({ serial, key, value?, auto? })` | writes the running camera, saves it, answers as above; refused while the app sets the value |
| `setFoveaSync({ on })` | saves the setting; writes no camera |

Exposure is in µs, gain in dB. A value is clamped to the camera's range and takes the camera out of
auto. `auto` is the camera's own mode: `Once`, `Continuous`, or `Off`, which alone keeps the value the
camera found. Edits are saved 300 ms after the last one, and at the end of the session. Unify saves
pending edits before it copies; Reset Config drops those of its camera.

### Under trigger sync {#trigger-sync}

One pulse times both foveas, so meanwhile their exposure is one value, set by hand.

While trigger sync is engaged it is the one that changes the exposure of its two cameras (`followExposure`):
it stops the repeating exposure, writes the cameras, and asks once for exposures with the pulse that fits.
The command answers two periods later (of the longer, old or new), so of a drag only the newest value
follows. The edit has settled with the first good exposure triggered after that: the mirrors' own settling can
hold the new exposures back longer. With none for ten periods it is settled all the same. A gain edit, and the save of an exposure, restart nothing: the request is the same. A frame
triggered while an edit settles that fails is not counted against the wiring nor told in the tray, only counted in the telemetry (`timeouts`, `rejects`), and none is a wiring fault before ten periods without a good
exposure since (`isSilent`, MirrorLink's rule too). Auto and Auto once cannot be switched on.

- An edit sets both foveas whatever `fovea_sync` says, which stays as saved and still decides for the
  gain; the menu shows the exposure as linked beside the button.
- If one camera refuses, the other gets its exposure back (`writeOneExposure`) and the pulse stays; the glyph
  names the camera.
- Over a pair more than 200 µs apart (the controller calls a frame short from 250 µs on), or with Auto on, trigger sync
  does not begin, and one that finds itself so ends: "Left and Right exposures differ" or "Exposure Auto
  is on" (`pairExposureReason`), in the tray once and in the capture status. It begins once that is mended.

### Both foveas {#sync}

`fovea_sync` in the `config` document, on by default, is one setting for every app. While it is on, an
edit of either fovea camera (value, Auto, Auto once) sets both in one command; `editedCameras` decides.
Turning it on writes nothing: the next edit does, and only its own key. Each menu shows its own
camera's value; a value that the other camera has differently is named beside the link button with a warning
glyph, the other value in its tooltip. `controlDifference` decides, for Unify in Manage Cameras too:
another mode, or by hand an exposure more than 1 % or a gain more than 0.1 dB apart. A value is clamped to the range both cameras have. When auto ends, both
keep the value that the edited camera found. A row is held while either camera an edit would set is
held, and both are checked before either is written. If one camera then refuses, the command fails with
its serial, the other keeps and saves the value, the menu shows what the cameras have, and the glyph's
tooltip gives the reason.
The answer's `synced` is null, and there is no toggle, for a camera that is not one of a pair.

A value cannot be claimed by a peer: claims cover the static state of a session.

## Who sets a value {#owner}

Two controls never set the same value. One rule, in `app/orchestrator/camera-settings.ts`:

- **The app has its own control for it** (`ownCameraValues(serial, keys)`, until its scope ends): the
  menu has no such row. The app may put its own control in the `menu` slot of the tile.
- **A run overrides it now** (`recordCameraSettings`: the value to put back is recorded): the row
  stays, disabled, with a lock and the app's name as tooltip. Where the trigger's width times the exposure,
  the camera has none: the row shows the recorded one.
- **Else** the row sets it.

| App | Exposure L, R | Gain L, R | Wide camera |
|---|---|---|---|
| MirrorLink | row; held while it scans | its Preview Gain and Scan Gain, the page's own values | rows |
| Tracking - Multi | no row: each target | no row: each target | no row: fields on the page |
| Whole Rig, Mirror Dynamics | row; held while a run holds the camera | the same | the same |
| every other app, trigger sync included | row | row | rows |

## Tile caption {#caption}

Source: `CameraReadout.vue`, `PairMarks.vue`, `camera-values.ts`, `trigger-status.ts` in `app/src/components/`.

- The caption of a camera's tile shows the exposure and gain in force. In a narrow tile the words of
  the marks go first (their glyphs stay), then exposure and gain together, then Fullscreen, which the menu has too, each as a whole; only then is the name cut.
  Manage Cameras has the values in its rows and not in its captions. A click opens the tile's menu. The `title` says who else sets
  a value.
- Between the foveas' tiles stand the marks of the pair: a chain while an edit of one sets both, and in the
  apps with trigger sync its state: a ring in free-run, a warning while it waits, a check while paired. The
  rate or the reason is in the `title`, and in the drawer's line (`TriggerLine.vue`), which opens the
  Left tile's menu while an exposure holds the sync back.
- The values are read every 2 s, once for all that show a camera, and at once after an edit in the menu.

## Tile menu {#tile-menu}

Source: `app/src/components/TileMenu.vue`, opened by `FrameView`. The rows are `CameraRows.vue`; only
an app window provides them (`CAMERA_ROWS`), so a projection or a recording has no camera controls.

A right click on the tile and the button in its caption open it in one place: under the picture, at its
left edge, over the pad or the controls. It always stands by its own tile, under it or beside it, and never
covers another picture, a primary button or what a page marks `data-keep-clear` (MirrorLink's Start and Stop);
free ground comes before its own picture, also where only its least width (240) fits there;
where no such place is free it covers the least of its own picture, in a low window the lower edge
(`placeByTile`). Its header names the camera that its rows set, with the
view where the tile shows a part or a mix, and the tile keeps its outline while its menu is open. It lists:

1. the tile's `info` lines, with `infoHints` as tooltips, and the camera's pixel format;
2. Exposure and Gain of the tile's camera (`cameraOf`: the serial in its pipe id), then what the app
   puts in the `menu` slot;
3. Project to window and Fullscreen, where the tile has them.

- The frame goes on under it. It is drawn outside the tile, so the tile sees the pointer leave and
  steering stops, as under a drawer. While a drag steers, no menu opens.
- One is open at a time. A press outside, with any button, or Escape closes it, and that press does
  nothing else (`swallowPress`): it steers no mirror, presses no button, resets no slider and opens
  no other menu.
- It closes when its camera goes or the session ends.
- Up and Down go between the rows; Left and Right move a slider.
- A row ends in **Auto** and **Auto once**, or in the lock while a run holds the value: its height is
  the same in every state. A value the camera lacks has no row.
- It opens once the camera has answered which rows there are, or after 200 ms without them.
- On a fovea, the link button above these rows syncs the two cameras. It governs these rows alone: what
  the app adds stands in its own section, so MirrorLink's gain rows follow the link on its page.
- `:info="false"` makes a tile without a menu.
