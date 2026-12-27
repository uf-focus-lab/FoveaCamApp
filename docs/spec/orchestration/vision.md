# Vision kernels & workers — behavior spec

Behavioral contracts for the orchestrator's vision kernels and worker hosts.
Source pointers are per section; the code carries only load-bearing invariants inline.

## Tile-match kernel {#tile-match}

Sources: `app/orchestrator/tile-match-kernel.ts`, `app/lib/tile-match.ts`

Places a fovea frame, and features inside it, in the wide view to a fraction of a wide pixel. The
[drift self-calibration](../application/calibration.md#self-calibration) is its only user. The
template match below answers one needle at whole pixels; this one answers a batch per frame.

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

## Template match {#template-match}

Source: `core/src/TemplateMatch.cpp`, node kind `template-match`

One `needle` picture found in one `haystack` picture, on the node's own thread.

- Both inputs arrive at one scale from the scale nodes in front; the node resizes nothing.
- Every haystack frame is one match against the newest needle. A needle larger than the haystack
  comes only while the scales change: that frame is skipped.
- The pictures are compared by their upright edges: grey, a 3 px Gaussian (sigma 0.8), then the
  derivative along the rows. Brightness that both have, such as an overexposed bar or a glare,
  correlates at 0.9 anywhere along itself and tells nothing of left and right.
- **Each edge counts against the edges around it**: it is divided by √(1 + e / 16²), with `e` the mean
  squared slope (8 per grey level and px) under a Gaussian of sigma 3 px. Otherwise the edges of a lamp
  outweigh all else in view, and what stands around it, which tells where along it the eyes are,
  counts for nothing. A slope well below 16, such as noise, stays as small as it is.
- The match is the peak of the normalized correlation after a 3 px Gaussian (sigma 1), refined
  below a pixel by the parabola through its neighbours. The haystack's outermost places are never a
  peak: nobody can tell whether the scores go on rising there. The rig's needle, 162 by 121 px, scores
  about 0.05 in noise and 0.3 to 0.6 on the overexposed strip, its middle and its end.
- **A score counts from 21 / √(needle area in px) on**: 0.15 for the rig's needle, 0.30 for 80 by 60 px.
  Noise peaks at up to 12 / √area.
- **`sharp`**: the score counts, and the scores fall below 85 % of the peak within a quarter of the
  needle to the left and right.
- **`tall`**: they do not fall off above and below, or come up again there: a pole, a door frame, an
  upright strip. It fixes left and right only. The match is then the best place of the middle row,
  the same row for both eyes, so a slant cancels between them; `y` means nothing.
- A needle without texture (standard deviation below one source unit in every channel) scores 0
  everywhere (`Vision::matchNormalized`); the hybrid tracker refuses to arm on such a region.
- A result is the needle's `rect` in haystack pixels, the `score`, and the haystack's crop `origin`,
  `seq` and capture time. `origin + rect center / scale` is a place in the source frame.
- With the param `heatmap` its tap also shows the scores, 8 bit and as large as the haystack: pixel
  (x, y) is the score of the needle centred there, so it lines up with the strip above it.

**`rivals`** are the other places it names. A match names every place that is a peak of its own (the
scores fall below 85 % of it before the next better one) and scores above the floor, each with its own
`sharp` and `tall`. Which of them count is for the loop that reads them.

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
and `saveSync` are gone) and, of the geometry helpers, only `area`. `MarkerDetector.type` reports the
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
