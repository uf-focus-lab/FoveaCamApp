# Vision kernels & workers — behavior spec

Behavioral contracts for the orchestrator's vision kernels and worker hosts.
Source pointers are per section; the code carries only load-bearing invariants inline.

## Tile-match kernel {#tile-match}

Sources: `app/orchestrator/tile-match-kernel.ts`, `app/lib/tile-match.ts`

Places a fovea frame, and features inside it, in the wide view to a fraction of a wide pixel. The
[drift self-calibration](../application/calibration.md#self-calibration) is its only user. The
template-match kernel below answers one needle at whole pixels; this one answers a batch per frame.

- Inputs `fovea` and `wide` arrive from scale nodes at one common scale, `wideScale` matching pixels
  per wide pixel. The wide input's frame-bound crop origin makes positions absolute.
- It works only on request (`sendParams({ request })`): `epoch` names the request, `skip` frames are
  dropped, `frames` are answered, then it idles. An answer whose request was replaced is dropped.
- The fovea goes through the request's homography. Both images are matched as log brightness minus
  a local mean, so exposure, gain and a brightness slope across the frame cancel.
- The kernel keeps the least value each fovea pixel had in any answered frame. With `still` it is
  subtracted first: over many mirror poses only light that skips the mirror is left in it.
- The whole frame is searched inside `look` (wide pixels its center may lie at): `frame.at`, its
  NCC `score`, and `second`, the best other peak (local maximum) outside its lobe; the slope of a
  broad peak does not count.
- With `tiles`, squares of the wide view on a fixed 20 px lattice are searched in the fovea around
  their predicted place. Both eyes take them from the same lattice, so equal ids are one feature. A
  tile needs texture on both axes, a score of 0.8 and a peak inside its search window.

## Template-match kernel {#template-match}

Source: `app/orchestrator/template-match-kernel.ts`

General-purpose template-match kernel: one `needle` pipe correlated into one `haystack`
pipe — nothing app-specific inside.

- Both inputs arrive pre-sized: a scale node in front of each input owns all
  geometry, so this kernel does NO resizing — the caller computes tile/strip sizing
  (e.g. disparity's `foveaTileSize` / `matchMagnification`) and retunes the scalers.
- Each haystack arrival drives one match tick (the needle is retained across ticks,
  refreshed whenever its pipe produces).
- A featureless needle (standard deviation below one source unit in every channel)
  scores 0 everywhere instead of an undefined CCOEFF_NORMED value
  (`Vision::matchNormalized`); the hybrid tracker refuses to arm on such a ROI.
- Output is haystack-local: `rect` (matched needle footprint in the haystack frame's
  pixels) + `score` (CCOEFF_NORMED peak) + `origin` (the haystack frame's frame-bound
  crop origin, forwarded by the slice/scale chain in the v4 slot header).
  `origin + rect-center / <caller's downsample>` lifts a match to absolute source-frame
  coordinates — the kernel never needs a target, and no app state rides its params.
- The emitted `match` heatmap is padded back to the haystack's exact dims (`emitHeatmap`):
  the correlation map is only (sh−th+1)×(sw−tw+1) placement-space pixels, but the sole
  consumer (the debugger's stacked pixel-column cross-reference) needs each heatmap pixel
  (x,y) to be the score of the needle CENTERED at haystack pixel (x,y), so it aligns
  column-for-column with the full-res strip above it. The scalar `values`
  (peak/rect/score) stay computed on the UNPADDED map (placement space).

Used by disparity-scope twice (match/L, match/R); reusable by anything that needs "where
does this tile sit in that stream".

## IMM motion predictor {#imm-predictor}

Source: `core/src/ImmPredictor.cpp`

An Interacting Multiple Model (IMM) Kalman motion predictor brick chained after the
disparity-scope tracker. The tracker emits target centers stamped with a trusted device
timestamp; by the time the PID/mirrors act on a result the target has moved. The brick
estimates the target's dynamics from the timestamped centers and emits the target's
estimated position at `t_result + delayMs` on its own free-running clock — positive ms
predicts INTO THE FUTURE (lead), negative RETRODICTS into the past (lag). The shared
vectors in `docs/schema/codec/imm-vectors.json` pin its math.

### Model set

Three models over a SHARED augmented per-axis state `[pos, vel, acc]`; they differ only by
their transition F(dt) and process-noise Q(dt), so mixing across them needs no dimension
bookkeeping:
- CP constant position — F zeros vel+acc; random-walk position noise.
- CV constant velocity — F zeros acc; white-noise-acceleration Q.
- CA constant acceleration — full kinematic F; white-noise-jerk Q.

Standard IMM cycle per step: mixing → per-model KF predict/update → likelihood →
model-probability update → combination.

### Independent axes, joint gate

Axes are filtered independently (two decoupled scalar-position IMMs). The tracker's per-axis
measurement noise is independent and image-plane motion carries no dynamic cross-axis
coupling, so decoupling keeps every matrix at most 3×3 and explicit; a 2D maneuver is still
captured because each axis detects its own acceleration. The innovation GATE (teleport /
re-arm reset) is evaluated JOINTLY across both axes so a discontinuity in either resets both
— a target teleport moves both filters together.

A measurement more than `maxGapMs` after the previous one, or more than `maxGapMs`
before it, re-seeds both filters at the measurement; a smaller backward step is
dropped as out of order. A timestamp domain switch (an uncalibrated camera clock
becoming calibrated) therefore re-seeds instead of stalling the filter.

With `frame` and `maxSpeedRadS` set, a found measurement whose angular step from
the last accepted one, in `frame` angles, is faster than `maxSpeedRadS` is
rejected: no filter update, no `motion_out` sample, and `probe().speedRejects`
counts it. A measurement more than `maxGapMs` after the last accepted one
re-seeds the filter cold at its position. An override (drag) clears the
reference.

## Core Vision surface {#core-vision}

`core/Vision` keeps only in-memory operations: no image load or save (`load`, `loadSync`
and `saveSync` are gone) and, of the geometry helpers, only `area`. `Vision.heatmap`
accepts single-channel 8U, 16U, 16F, 32F and 64F matrices and throws "Unsupported matrix
type" for anything else, including 16S. `MarkerDetector.type` reports the
dictionary the detector was built with.

## Vision worker (host + entry + protocol) {#vision-worker}

Sources: `app/orchestrator/vision-worker.ts`, `vision-worker-host.ts`,
`vision-worker-protocol.ts`, `vision-kernel.ts`

Per-session vision worker: a session-agnostic worker (its own electron build entry,
`.dist/electron/vision-worker.js`) that owns SHM I/O (the reader addon), framing, and the
MessagePort transport; the actual pixel work is a `VisionKernel` it dispatches to by
`params.kind`. Kernels run INSIDE the worker thread — they may use core/Vision + core/Tracker
synchronously (single-threaded loop, no busy-drop dance), one frame at a time awaited
sequentially, so a kernel step is naturally non-reentrant.

READ-ONLY SHM invariant: the worker `reader.open`s the parent-brokered `shmName`s and NEVER
touches the broker/gate. The main-side host (`vision-worker-host.ts`) owns connect/disconnect
(the consumer gate stays a main-thread-only, race-free single writer): a session on acquire
`connectPipe`s its camera pipes, then `createVisionWorker(...)` spawns the worker with the
shmNames + reader-addon path and pumps params/results over a MessagePort; on release
`terminate()` (tied to the session's ResourceScope). The protocol
(`vision-worker-protocol.ts`) is fork-independent (numbers + transferred ArrayBuffers only,
imports neither core nor the frame transport) so it compiles into both bundles.

## Display kernel + transport {#display-kernel}

Sources: `app/orchestrator/display-kernel.ts`, `display-transport.ts`

The shared DISPLAY vision kernel (calibration-free) runs INSIDE the vision worker,
producing tracking-single + manual-control's processed views (magnified slice,
perspective-wrapped foveae, combined diff/depth) plus multi-fovea's center relay, off the JS
event loop. Each session computes its calibration-derived matrices on the main thread and
ships them as params (fovea homographies, depth Q-matrix, slice center). The C input
is the `undistort:<serial>` pipe — frames arrive ALREADY undistorted from the native remap
producer, so there is no in-worker `new Undistort(cal)` and no cal transport; all
display ops are synchronous. `display-transport.ts` holds the fork-independent, worker-safe
transport types (numbers only).
