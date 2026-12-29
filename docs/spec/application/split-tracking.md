# Split Tracking

App id / session name: `split-tracking` (title "Tracking - Split", application
group).

## What it does

Two INDEPENDENT single-eye visual servos. Per eye, the user STEERS THE MIRROR
with a PosPad voltage pad (manual-control's `splitEye` idiom) to bring the
desired target into the CENTER of the fovea view; on release, a switchable
tracker (KCF / hybrid, disparity-scope's engines) initializes on the FIXED
512×512 center tile and the mirror servos to keep whatever is now centered at
the center. The two sides never share state — there is no stereo/vergence
coupling (this is the distinction from disparity-scope, which drives both
mirrors from one center-camera target).

## Sources / leasing {#leasing}

`app/modules/split-tracking/session.ts` on [the kit](../orchestration/orchestrator-runtime.md#rig-app). Leases the
L/C/R triple via `acquireTriple` → `CalibratedTriple` (the calibration
conversions `conv.V2A`/`conv.A2V` + `undistort` feed the servo Jacobian).
`publishSerials` → `state.serials`; per-eye frame `size` published for the
overlays; L/R homography-undistort nodes declared (`state.undistort`, convert
fallback when uncalibrated). LIFO teardown drains everything before
`releaseLeases`.

## Tracking {#tracking}

Per eye: a `kcf` or `hybrid` graph node reading that eye's undistort (or convert) pipe.
The engine is drawer-switchable (`state.tracker_type`): the session applies the graph
without the old nodes, then with the new ones, re-arms an eye that was armed and writes the
running type back, so the UI never shows an engine that isn't live.

**Per-side lifecycle (independent).** Dragging a side's PosPad (voltage pad)
→ `steerEye{eye,volt}`: that eye un-arms and its mirror follows the volts
(manual steering); the next run starts at `conv.V2A[eye](volt)`. Releasing (drag END) →
`armCenter{eye}`: the tracker `arm`s at `tileRect(frameCenter, tile, size)` —
the FIXED center tile — and a new run of the servo begins. Dragging one side never touches
the other. An eye without its servo stands where its pad or its last run left it. (`armEye` is the single arm helper; the swap re-arm and a new tile
also arm at the center.)

**Named limit: an arm sent in the same moment as a steer arms on the picture from before the move**, and the servo then undoes
the move. A click held 80 ms is fine; an instant one, as an Agent sends, is not. The fix belongs in the native servo.

The **tile** (`state.tile`, default 512×512) is the tracker template ROI, always centered
in the frame, drawn and labeled there. It is [patched](../orchestration/orchestrator-protocol.md#patch)
(`tile.w`, `tile.h`), which re-arms both armed sides live. The drawer offers 64..1024 px; the session
takes any tile from 16 px. `tileRect` cuts one larger than the frame when it arms, so the state can
hold a tile larger than the one in force.

The **gains** (`gains.kp`, `gains.ki`, `gains.kd`) are patched one by one and reach both servos
live: at least 0, without an upper limit.

## Actuation {#actuation}

The session holds one motion lease on both mirrors, with the triple's steering
calibration (`loadMotionCalibration`, reloaded for a newly active controller).
Per eye the way to the mirror is native: tracker → `servo` → `mirror-out` → motion stream.
The session arms the servo (`run`), lets its `mirror-out` aim the eye (`MotionSession.drive`)
and shows what a tap of the servo reports; it never sends a servo's aim itself. Aims wait for
the calibration, and the last one is sent again after a reconnect. No controller / no calibration →
`state.blocked` (tray-style reason). `telemetry.volt` is the modelled mirror
pose, published every telemetry tick.

### Visual servo {#visual-servo}

`core/include/EyeServo.h`, node kind `servo`, once per found result:

- The picture's error (center − frame center, px) times `radPerPx`, added to the eye's modelled
  mirror direction at the frame's exposure, is the target's direction. A frame exposed before an
  earlier aim landed measures the same direction, so no correction is ever added twice and the
  loop holds still on a still target.
- The aim moves toward that direction by a PID step per axis (`DEFAULT_GAINS`: `kp` 0.5) of at
  most 5 mrad per result; the integral does not grow while the step is clamped. dt is between
  frame stamps, and the first result of a run is proportional only.
- **A result without a mirror pose of its exposure takes no step**: outside the 5 s pose history,
  before the clock is known, or stamped ahead of now. It counts as `skipped`.
- **Ten misses in a row end the run** (`lost`); the mirror holds its last aim.
- An aim the stream refuses, or a fault of the eye's lane, restarts the next step from the
  modelled mirror, proportional only, so nothing winds up against the range.
- An arm after a pad drag starts where the eye stands: at its edge when the pad asked for more (`short`), since
  the stream refuses a servo the aim past it. Such an aim is a linked setpoint, not a still target: the eye holds and
  its pad says refused, never also how far short.
- `radPerPx` is 1 / (wide focal × the fovea's magnification, or the triple's zoom override).
  Without a wide intrinsic it is absent and the servo holds (`uncalibrated`).

`mirror-out` passes on no aim whose frame is older than 200 ms: the eye holds and the node's fault
says `stale`. A [halt](../orchestration/controller.md#motion-session) ends both runs and shows
`halted`; the next drag or arm steers again. Telemetry `servo[eye]` counts the results used and
skipped with the last one's frame age, error (px) and correction (rad), shown as the eye's status
tooltip.

## Capture + recording {#capture}

The shared mixins (`captureCommands/Telemetry`, `recordingCommands/Telemetry`)
+ renderer `Capture`/`Recording` facades; server `createRawRecording` +
`createCaptureHelper`/`rawTripleShot` over `left-fovea`/`center`/`right-fovea`
= `camera/<serial>/raw` (center intrinsic-convert). Capture ⟂ recording
(mutually exclusive), ported verbatim from calibrate-extrinsic.

## Renderer {#renderer}

`app/modules/split-tracking/index.vue`. L/R fovea `StreamView`s (theme L/R) +
a C context view, bound via `usePipeView`. Each fovea has a `PosPad` VOLTAGE
pad (`:pos` = `telemetry.volt[eye]`, `:lim` = ±170 V, `@select` →
volt); a non-null steer fires `steerEye{eye,volt}`, the `null` release fires
`armCenter{eye}`. Overlays (fixed at frame center): the labeled 512² tile box,
a center crosshair, and the live tracked bbox/center. The drawer carries the
tracker-type segmented select, the tile-size input, PID gain inputs, per-eye
status (steering / tracking / lost / the motion status naming that eye, e.g.
`no controller` / idle), and capture/record
controls.

## Pure modules (unit-tested, no addon) {#pure}

- `tracking.ts` — `tileRect`, the shared `TileSize`/`PidGains` types + `DEFAULT_*` constants.
- `graph.ts` — the graph, `radPerPx`, `frameCenter`.
