# Split Tracking

App id / session name: `split-tracking` (title "Tracking - Split", application
group).

## What it does

Two INDEPENDENT single-eye visual servos. Per eye, the user STEERS THE MIRROR
with a PosView voltage pad (manual-control's `splitEye` idiom) to bring the
desired target into the CENTER of the fovea view; on release, a switchable
tracker (KCF / hybrid, disparity-scope's engines) initializes on the FIXED
512×512 center tile and the mirror servos to keep whatever is now centered at
the center. The two sides never share state — there is no stereo/vergence
coupling (this is the distinction from disparity-scope, which drives both
mirrors from one center-camera target).

## Sources / leasing {#leasing}

`app/modules/split-tracking/session.ts` on `defineResourceSession`. Leases the
L/C/R triple via `acquireTriple` → `CalibratedTriple` (the calibration
conversions `conv.V2A`/`conv.A2V` + `undistort` feed the servo Jacobian).
`publishSerials` → `state.serials`; per-eye frame `size` published for the
overlays; L/R homography-undistort pipes advertised (`state.undistort`, convert
fallback when uncalibrated). LIFO teardown drains everything before
`releaseLeases`.

## Tracking {#tracking}

Per eye: `createChainedTracker` (kcf) / `createChainedHybridTracker` (hybrid)
from `core/Tracker`, tapping that eye's undistort (or convert) pipe. The engine
is drawer-switchable (`state.tracker_type`) with a self-contained hot swap
(release → create → consume → re-arm-iff-armed; the running type is written
back so the UI never advertises an engine that isn't live). Results drain via
`for await` into the pure `reduceResult` reducer (`tracking.ts`).

**Per-side lifecycle (independent).** Dragging a side's PosView (voltage pad)
→ `steerEye{eye,volt}`: that eye un-arms and its mirror follows the volts
(manual steering); its servo angle restarts from `conv.V2A[eye](volt)`. Releasing (drag END) → `armCenter{eye}`:
`servo.reset()`, the tracker `arm`s at `tileRect(frameCenter, tile, size)` —
the FIXED center tile — and the servo engages. Dragging one side never touches
the other. (`armEye` is the single arm helper; the swap re-arm and `setTile`
also arm at the center.)

The **tile** (`state.tile`, default 512×512, drawer-configurable
`MIN_TILE`..`MAX_TILE` = 64..1024) is the tracker template ROI, always centered
in the frame; `setTile` re-arms both armed sides live. It is drawn + labeled at
the frame center.

## Actuation {#actuation}

The session holds one motion lease on both mirrors, with the triple's steering
calibration (`loadMotionCalibration`, reloaded for a newly active controller).
Each tracker result: `errPx = trackedCenter − frameCenter`, mapped by jInv to an
angle and added to the eye's modelled mirror direction at the frame's exposure
(`lease.poseAt(deviceTimestamp)`, the planner's own angles, the `follow` space),
is the target's direction. A result with no pose at its exposure (outside the
5 s pose history, before the clock is known, or stamped ahead of now) takes no
step. Telemetry `servo[eye]` counts the results used and skipped and carries
the last result's frame age, error (px) and correction (rad), shown as the eye's status tooltip. `servoAim` moves the eye's target toward it through the
per-eye `EyeServo` (PID, default `kp` 0.5, each step within the slew clamp
`DEFAULT_MAX_STEP_RAD`, anti-windup) → one `follow(eye, { angles })`; the planner
maps it to volts. A result from a frame exposed before the previous aim landed
measures the same direction, so the loop never adds a correction twice and holds
still on a static target. Targets wait for the
calibration and are re-sent after a reconnect. `onLost` stops that eye's servo;
its mirror holds the last target. A refused target or a lane fault restarts the
eye's angle from its modelled mirror pose. A [halt](../orchestration/controller.md#motion-session)
disarms both eyes and shows `halted`; the next drag or arm steers again. No controller / no calibration →
`state.blocked` (tray-style reason). `telemetry.volt` is the modelled mirror
pose, published every telemetry tick.

### Jacobian {#jacobian}

`app/modules/split-tracking/jacobian.ts` (pure, unit-tested). A target at
fovea-pixel offset `p` sits at gaze angle `angle0 + sign · p/focal`
(small-angle pinhole), so the servo's inverse Jacobian is the diagonal
`sign/focal` (rad per px), `focal` from `deriveFoveaIntrinsics(...).f` at the
eye's current angle and the fovea magnification (`matchMagnification`: the
triple's zoom override, else the measured magnification): the homography view
keeps the fovea's own pixel density. Degenerate/uncalibrated focal → zero
matrix (servo holds). `DEFAULT_GAINS.kp` is 0.5 so a frame credited to the
mirror one aim ahead of the real one does not start a two-result oscillation.

## Capture + recording {#capture}

The shared mixins (`captureCommands/Telemetry`, `recordingCommands/Telemetry`)
+ renderer `Capture`/`Recording` facades; server `createRawRecording` +
`createCaptureHelper`/`rawTripleShot` over `left-fovea`/`center`/`right-fovea`
= `camera/<serial>/raw` (center intrinsic-convert). Capture ⟂ recording
(mutually exclusive), ported verbatim from calibrate-extrinsic.

## Renderer {#renderer}

`app/modules/split-tracking/index.vue`. L/R fovea `StreamView`s (theme L/R) +
a C context view, bound via `usePipeFrame`. Each fovea has a `PosView` VOLTAGE
pad (`:pos` = `telemetry.volt[eye]`, `:lim` = ±170 V, `@select` →
volt); a non-null steer fires `steerEye{eye,volt}`, the `null` release fires
`armCenter{eye}`. Overlays (fixed at frame center): the labeled 512² tile box,
a center crosshair, and the live tracked bbox/center. The drawer carries the
tracker-type segmented select, the tile-size input, PID gain inputs, per-eye
status (steering / tracking / lost / the motion status naming that eye, e.g.
`no controller` / idle), and capture/record
controls.

## Pure modules (unit-tested, no addon) {#pure}

- `tracking.ts` — `tileRect`, `applyJInv`, `EyeServo` (PID), `reduceResult`,
  the shared `Eye`/`TileSize`/`PidGains`/`Mat2` types + `DEFAULT_*` constants.
- `jacobian.ts` — `eyeJInv` (above).
