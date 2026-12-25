# Calibration data model — behavior spec

Behavioral contracts for the calibration record model and the calibration-data manager.
Source pointers are per section; the code carries only load-bearing invariants inline.

## Calibration records {#calibration-records}

Source: `app/lib/calibration-records.ts`

A calibration RECORD is the per-camera replacement for the flat calibration document.
Both kinds — EXTRINSIC (per-fovea datapoint array) and INTRINSIC (center-camera solve) —
share one model:

- IMMUTABLE inner data (`RecordInner`) — the raw payload the record is built from. This is
  the HASH PRE-IMAGE: the record `id` (its primary key AND store filename) is a truncated
  SHA-256 (32 hex digits — `RECORD_ID_HEX`) of a canonical, key-sorted serialization of
  `inner`. Pure + deterministic → the same payload always yields the same id, across
  sessions/platforms, so a record imported from another rig collides with an identical
  local one (import then just ADDS an association).
- MUTABLE outer metadata (`RecordMeta`) — associations (camera-instance ⇄ triple bindings),
  a creation timestamp (latest-first ordering key), an optional label, and (for aggregates)
  the source record ids. Editing the outer metadata NEVER changes the id (only the inner
  data does).

Records live in per-kind store directories, keyed by their 32-hex id: extrinsic →
`["calibrate-extrinsic", <id>]` (`EXTRINSIC_STORE`), intrinsic →
`["calibrate-intrinsic", <id>]` (`INTRINSIC_STORE`). Schema v2 removed the flat
`calibration-records/` directory; the v1→v2 migration moved every record into its per-kind
directory and truncated the id, and wrapped legacy `calibrate-intrinsic/<cameraKey>`
CameraCalibration docs as intrinsic records (see `store-migrations.ts`).

This module is PURE (no store IO, no Vue, no core/): the config window, the orchestrator
load path, and the store-migration framework all inject their own IO around these
functions, and every function here is unit-testable with plain objects. `sha256` is the
only async dependency (WebCrypto, available in both renderer and node/main).

## Calibration-data manager {#calibration-data}

Source: `app/lib/calibration-data.ts`

Calibration-data enumeration + friendly-naming for the config window's "Calibration data"
manager. Every persisted calibration document lives under one of three store directories:
`calibrate-intrinsic/<id>` (intrinsic record), `calibrate-extrinsic/<id>` (extrinsic
record), `triples/<hash>` (per-triple config doc: drift_l/drift_r, zoom_override,
baseline_mm, …).

Schema v2: both `calibrate-*` directories hold hash-keyed records. `.raw` analysis
artifacts may also sit there and are skipped. `<id>`/`<hash>` are 32-hex truncated
SHA-256; the triple hash is of the L/C/R camera keys (mirrors
`orchestrator/calibration.ts`'s `tripleConfigPath` — kept in lockstep here because that
module is Vue-free / core-importing and must not be pulled into the renderer).

The store is injected (`CalStore`) so this is unit-testable with an in-memory fake; the
config window passes the renderer `Store` client (`list`/`read`/`clear`). Reads use the
one-shot `Store.read` (no subscription) since this is a management view over many docs.

## Marker tracker {#marker-tracker}

Source: `app/orchestrator/marker-tracker.ts`

`MarkerTracker` runs its own `detector.stream(camera.stream, scale)` consumer on a raw
camera stream (the marker detector takes a raw `Frame`/`Stream<Frame>`, not a `Mat`) and
reports each detection through `onDetection`. calibrate-extrinsic, calibrate-distortion and
calibrate-drift share it.

`startServo(left, right, {motion, space})` visual-servos each eye toward its tracker's
target, or back toward the origin when none is visible: one graph-visible
[PID node](../orchestration/controller.md#pid-node) per eye whose output is a setpoint the
motion lease follows (`follow`). It runs once per detection, never per tick. The update is
velocity-form (`ki = kp`), seeded once from the commanded pose. While an eye's override slot
is engaged its node outputs the pinned pose; on release the integrator reseeds from the last
override. A volts setpoint stops at the lane's range; a refused one leaves the setpoint on
the last accepted one, so the integrator never winds past the range. Refusals go to
`onRefusal` (calibrate-extrinsic's per-eye `refused` telemetry), else the first of a run is
reported.

| `space` | Setpoint | Error | `kp` | No target |
|---|---|---|---|---|
| `volts` (default; calibrate-extrinsic) | volts | marker offset from the frame center, frame fraction | V per frame fraction | steps of at most `kp` V toward the origin |
| `angles` (calibrate-drift) | own angles (rad) under the lease's eye models | the session's `error(side, tracker, setpoint)`, rad | fraction of the error removed per detection | `kp` of the remaining angle toward the origin |

## Marker-calibration primitives {#marker-calibration}

Source: `app/orchestrator/marker-calibration.ts`

Small, Vue-free primitives shared by the marker-calibration sessions (calibrate-extrinsic,
calibrate-drift, calibrate-distortion): the L/C/R `MarkerTracker` triple, the
`target ? { points } : null` detection overlay, per-tracker `onDetection` wiring, teardown,
`setTargetId` retarget, and one set of tracker scale/dictionary/`internal` constants (drift
drops subpixel refinement). It is a toolkit, not a session framework: each session owns its
intrinsic/extrinsic data, motion mode, view taps and extra telemetry.

## Calibration visualizer {#calibration-visualizer}

Source: `app/lib/calibration-visualizer.ts`

Pure projection math for the extrinsic-calibration visualizer. For each recorded datapoint it
pairs the OBSERVED marker corners (as detected in the fovea image) with the PROJECTED corners
the calibration solve expects (the pinhole model's take on where those object-space corners
land). The gap is the reprojection residual the visualizer draws (observed dots vs projected
crosses + connecting error segments). Reuses the existing calibration math from
`findPinholeProjection` via the core-free `projection-geom` module (so it runs in a renderer
without native code); it does NOT re-derive camera math — it is the same construction stopped
one step earlier (observed vs the projected target, before the homography regression smooths
across poses).

## Live triple baseline {#triple-baseline}

Source: `app/lib/triple-baseline.ts`

RENDERER-ONLY composable: the LIVE per-triple stereo baseline (mm) for the calibrate-* marker
overlays. The session publishes the leased triple's config store path; this opens that same
`["triples", <hash>]` document reactively via `Store.open`, so a Settings-window edit to the
triple's `baseline_mm` reflects in the open calibration window's marker spacing live. The
resolution lives in the shared, Vue-free `resolveBaseline` (triple > 200) so renderers and orchestrator agree by
construction. Vue-importing → renderer-only; do NOT import from a session.ts.

## Drift calibration {#drift}

Source: `app/modules/calibrate-drift/session.ts`

Drift is each fovea's pointing offset in mirror angle (`PointingDrift`, rad, `app/lib/pointing-drift.ts`):
the angle the eye actually looks at minus the steering fit's raw angle. Steering applies it
as `volts = A2V(angle − drift)` and `angle = V2A(volts) + drift`, in the motion kernel's eye
model and in `useCoordinateConversions` alike. The triple config stores it as `drift_l`/`drift_r`.

The drift being measured must not steer its own measurement. The session's lease therefore
carries the triple's motion calibration with every drift zeroed (`rawSteering`, ID suffix
`/raw-steering`; `useMotionLease` with `adjust`), so every angle on that lease is a raw
own angle and the kernel alone converts it to volts. The servo runs in own angles and starts
(or restarts from the live pose) each time that calibration reaches a bound controller.

- Servo error: the marker's angular offset from where the eye looks, the
  [fovea pixel angle](#fovea-angle) of the marker center at the current setpoint minus the setpoint.
- Servo origin without a target: the raw angle that sees the center marker, `r − saved`.
- Derived drift: `r − a`, where `r` is the wide-camera angle of the center marker and `a` the
  modelled raw own angle of the mirror now (`poseAt(now).mirror.angles`). Gated on each eye's
  tracker lock.
- `telemetry.mirror` is that raw own angle per eye, `telemetry.field` half the wide camera's
  angular field (the largest own angle of its frame corners), the pads' extent.
- Pad drags pin the servo output in own angles; the renderer shows degrees.
- `telemetry.motion_status` reads `halted` while the mirror output is off, in Drift and in
  Distortion ([shared rule](../orchestration/controller.md#motion-session)); both fovea views show it.

With the mirrors on the markers, Update re-derives the stored drift. Update and Clear also hand
both eyes' Steering (the triple's fits and magnification, the new drift; ID = each camera's
latest extrinsic record) to `saveToController`; a refused controller write is a warning — the
triple config stands. Update writes only `drift_l`/`drift_r` with a key-level store-hub
`update`, so other keys of the triple document survive.

## Fovea pixel angle {#fovea-angle}

Source: `app/lib/fovea-angle.ts`

The wide-frame angle a fovea pixel looks at with the eye held at own angle `from`: the pixel
and the fovea frame center go through the fovea-to-wide homography at `from`; their difference,
divided by the wide focal length times the fovea↔wide zoom, is added to `tan(from)` per axis.
calibrate-drift's servo error uses it; calibrate-dynamics' LED alignment applies the same math.

## Marker-projection geometry {#projection-geom}

Source: `app/lib/projection-geom.ts`

Pure marker-projection geometry, extracted from `@lib/marker` so it can be shared by CORE-FREE
contexts (the renderer's calibration visualizer) as well as the core-importing `marker.ts`
(which re-exports these). Everything here is plain arithmetic over `Point2d`/`Point3d`
(type-only imports, erased at build → no `core/` at runtime): the single source of truth for
the pinhole marker model — obj-space corners, bilinear corner interpolation, relative→absolute
placement, and the rotate-and-perspective-project used to synthesize the calibration solve's
projected corners. Do NOT duplicate these — import from here.

## Coordinate conversions {#coordinate-conversions}

Source: `app/lib/coordinate-conversions.ts`

Coordinate conversions for a calibrated fovea triple — angle ⇄ voltage (per fovea,
drift-corrected), angle ⇄ wide pixel (intrinsic undistort), and angle → homography. Pure math
over the loaded calibration objects, shared by the renderer and the orchestrator control
loops. Inputs are described structurally (`ConversionInputs`) so both the renderer's
`CalibratedTriple` and the orchestrator's loaded triple satisfy it — neither side is coupled
to the other's loader types.

## Calibration overlay toggle {#calibration-overlay}

Source: `app/lib/calibration-overlay.ts`

Live cross-window state for the extrinsic-calibration overlay toggle. Rides a single store
doc (`["ui", "cal-overlay"]`) — MAIN is the config authority, so a toggle in the Settings
window is visible LIVE in a running calibrate-extrinsic view (or any StreamView for the
target camera) with no bespoke IPC. The overlay renderer is the SAME component as the
standalone visualizer; this doc only says WHICH record to draw and for WHICH camera.
