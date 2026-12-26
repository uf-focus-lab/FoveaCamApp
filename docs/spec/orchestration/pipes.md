# Pipe broker & brick nodes — behavior spec

Behavioral contracts for the SHM pipe broker session and the session-owned native
brick nodes. Source pointers are per section; the code carries only load-bearing
invariants inline.

Common invariants across brick nodes:
- A session declares a brick as a [graph node](./stream-graph.md#description) and patches its
  live params with `setParams`. `app/orchestrator/graph-nodes.ts` builds the nodes,
  `app/orchestrator/pipe-spec.ts` the specs of the pipes they publish.
- Consumer gate: a chained brick runs only while someone reads its output pipe
  (refcount on `connectPipe`).
- Variable-size slot sizing: variable-size outputs (slice/scale) over-provision the ring slot.

## Pipe broker session {#pipe-session}

Source: `app/orchestrator/pipe-session.ts`

Publishes the pipes that have a ring and brokers the one-time `connectPipe`/
`disconnectPipe` handshake to `core.Pipe`, which counts consumers. After every applied
description `sync()` compares the native list with the published one: a new epoch
replaces the advert and forgets the connections to the old one. Nothing per-frame
passes through here.

`connectPipe` takes the `maxHz` the consumer can use and `disconnectPipe` releases
it. **`usePipeHeld` gets every frame; `usePipeView` states the display's rate and is
for pictures only.** Anything that feeds a decision (gain, vergence, a count) reads
`usePipeHeld`, or frames it needs are shed. The rate (`display-rate.ts`) is the one the
window's [frame surface](./frame-surface.md#loop) measures, at least 60 Hz, and a view
moves its connection to a new rate. Nothing connects before it is measured. See
[demand](./core-streams.md#demand).

**A window nobody can see asks for no pictures.** Minimized or fully covered, it releases
the connections made at a display rate and keeps its last pictures; the rings stay open, so
they go on as soon as it shows again. Multi Tracking's windows run unthrottled and always
count as seen, because their gain and vergence loops measure every frame.

A channel that closes (reload, crash, window close) releases every connection it held.

## Undistort pipe {#undistort-pipe}

Source: `undistortNode` in `app/orchestrator/graph-nodes.ts`

Sessions declare a first-class `camera/<serial>/undistort` SHM pipe alongside the
`camera/<serial>/convert` one. Session-scoped (not registry-scoped) because
the producer needs the center calibration only the session loads
(`triple.undistort.calibration`). The native undistort brick chains on the shared
converter (source = the convert brick's pipeId — BGRA in, never raw Bayer; demand
propagates: the undistort running keeps the converter awake) and is gated by the pipe's
own connectPipe refcount.

Two variants (per camera):
- CENTER: classic intrinsic undistort (`{ cal }` — cached remap maps built natively
  from the plain persisted calibration JSON).
- L/R (mirror-steered fovea cams): `{ homography: true }` — per-frame `warpPerspective`
  with H of the [pose link](#pose-link). A brick without one uses H samples pushed with
  `pushHomography` (the brick's ParamRing, looked up at the frame's
  [exposure midpoint](#exposure-midpoint)). No H
  passes the frame through untouched (metered as `passthrough`).

Encoding: id `camera/<serial>/undistort` exactly parallel to `.../convert`;
pixel format lives in `spec.pixelFormat` (RGBA8 first), NOT in the id. A future second
format of the same stream is a separate pipe id with an `@<format>` suffix.

### Pose link {#pose-link}

Source: `core/include/MotionPose.h`, `core/include/SteeringMap.h`,
`core/lib/Aravis/UndistortStream.h`, `Stream::linkPose` in `core/src/MotionStream.cpp`

`MotionLease.linkPose(eye, pipeId)` links a homography undistort brick to one eye of
the motion stream. Each frame is warped on the brick's thread, with no JS per frame:

- The time is the middle of the frame's exposure. When the frame's `deviceTimestamp`
  falls within 2 ms of a firmware exposure window of that eye's camera (the rule of the
  exposure-matched bricks), the window's own middle; otherwise the frame's
  [exposure midpoint](#exposure-midpoint).
- The pose is the eye's modelled mirror pose (`poseAt(t).mirror`) at that time.
- H is the steering chain of the calibration in force: `v2a(volts) + drift`, then the
  `a2h` quadratic per element (terms x² xy y² x y 1), in double precision. The motion
  node hands it over in each eye model's `a2h`, built from the triple's A2H fit when
  that fit is quadratic, and again with every calibration change. It matches the
  host's `A2H(V2A(volts))` to double rounding.
- No pose (lane idle, before the clock is known), no `a2h` (identity or another
  expansion), a non-finite H, a released link or a closed stream: the frame passes
  through. A stale H is never used.
- The link holds a view, not the stream: either side may close first. The lease
  relinks after a reconnect and unlinks on release.

### Exposure midpoint {#exposure-midpoint}

Source: `exposureMidpointNs` in `core/lib/Aravis/Frame.h`, `Camera::refresh_frame_exposure`

A frame's `deviceTimestamp` marks roughly the end of its exposure (rig, fw 4.3.0:
timestamp − strobe rise ≈ pulse − 75…200 µs). Frames carry the exposure the camera
applied to them (`exposureUs`, stamped at the source next to the timestamp and
forwarded unchanged through every brick), and the midpoint is
`deviceTimestamp − exposureUs / 2`. No fitted constant: the residual wanders about
±100 µs with the camera clock model.

- `exposureUs` is the camera's Timed `ExposureTime`, cached on the camera on every
  exposure write and at stream start, never read per frame.
- 0 (unknown) under `TriggerWidth`, where each trigger pulse is its frame's exposure,
  and under a continuous auto exposure; the midpoint is then the timestamp. Frames
  matched to a firmware exposure record take the record's own window instead.
- Frames keep `deviceTimestamp` unchanged; consumers read the midpoint and never
  correct it again. JS frames expose `exposureUs` and `exposureMidpoint`.

## Raw pipes {#raw-pipe}

Source: `rawNodes` in `app/orchestrator/graph-nodes.ts`

The full-bit-depth pipes of a camera: `camera/<serial>/raw`, the unpacked 16-bit
container, and `camera/<serial>/raw12p`, the packed wire bytes. A capture and a recording
may declare the same one: the graph shares it, and refuses a second geometry while
another owner reads the first.

A raw ring has 4 slots: recorders and the compressor tap the producer in process, so
the ring only serves latest-wins readers. A capture burst, which reads the ring in
order, asks for `CAPTURE_RING_DEPTH`.

## Scale pipe {#scale-pipe}

Source: `scaleNode` in `app/orchestrator/graph-nodes.ts`

A general-purpose session-owned native chained brick (`ScaleStream`) that resizes a
source pipe's frames and publishes them as its own variable-size pipe. The param is
reactive (applied on the next frame) and is exactly one of:
`{ ratio }` (out = in × ratio), `{ dwidth }` (fixed width, height follows aspect),
`{ dheight }` (fixed height, width follows aspect), `{ dsize }` (exact w×h).

Output dims are recomputed per frame from the params + that frame's active input dims
(variable-size sources — e.g. a slice pipe — just work). The source frame's crop origin
is forwarded UNSCALED (source full-res coordinates): consumers un-scale their local
coords with the ratio they commanded, then add the origin. disparity-scope puts one in
front of each template-match input so the match does no resizing.

## Slice pipe {#slice-pipe}

Source: `cropNode` in `app/orchestrator/graph-nodes.ts`

A general-purpose session-owned SLICE node: a named reuse of the native fovea crop brick
— a live-steered ROI copy of a source pipe's frames, published as its own
variable-size pipe (every frame carries its active dims + frame-bound crop origin in the
v4 slot header — the property downstream consumers use to lift local coordinates back to
the source frame). Its named id (`nodeId.slice(serial, name)`) is outside the numbered slot
space of the fovea crops a session composes per target.

An optional second input `track` moves the crop natively: while the param `track: {follow, width,
height}` names a run (`follow` ≠ 0), the crop has that size around the object the tracker found
last in that run. Before the first find, and without `track`, it is `rect`. A miss leaves it
where it is. The tracker may come, go or be replaced while the crop runs.

## Stereo disparity pipe {#stereo-pipe}

Source: `stereoNode` in `app/orchestrator/graph-nodes.ts`

The first TWO-INPUT chained brick (`StereoStream`) — SGBM over a left/right pair of frame
pipes, publishing a single-channel CV_32F disparity map as its own variable-size pipe
(`pixelFormat: "Disparity32F"`, `dtype: "F32"`). Ticks on every LEFT arrival paired with
the LATEST RIGHT frame (latest-wins on both taps — no cross-camera seq comparison);
disparity is in left-frame coordinates and the left frame's timestamps/origin are
forwarded. Params are reactive (applied on the next tick). On-demand (the
ChainedStream contract): the brick runs iff its pipe has consumers (or a downstream
tap subscribes); parked, its SGBM cost is exactly zero.

## Compress pipe {#compress-pipe}

Source: `compressedNode` in `app/orchestrator/graph-nodes.ts`

The native thread taps a source node (raw12p / raw / convert / …) and republishes each frame as
an INDEPENDENT zlib blob (per-frame, so the container stays seekable) into a sibling output
pipe. The output advert carries the source format with the `/zlib` suffix
baked into `pixelFormat` (offline readers split on "/" and decompress right-to-left), the
same dims/significantBits as the source, and `maxBytes` sized to the zlib worst case. The
recorder consumes the output pipe with zero extra config (advert-verbatim socket).
Consumer-gated: the output pipe's 0→1 connect edge spins the native runner up (connects the
source); →0 parks it.

**It compresses every frame in order, or says how many it could not.** Its queue
holds 8 frames and never blocks the camera; when it is full the oldest frame is
shed, and the next blob carries the count to the recorder (`droppedUpstream`).
**A stop closes the source, drains what is queued, then finalizes.** Frames that
arrived before the stop are waited for up to `DRAIN_TIMEOUT` (2 s); one that is not
delivered counts as `droppedUpstream`.
