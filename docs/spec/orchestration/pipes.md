# Pipe broker & brick nodes — behavior spec

Behavioral contracts for the SHM pipe broker session and the session-owned native
brick nodes. Source pointers are per section; the code carries only load-bearing
invariants inline.

Common invariants across brick nodes:
- Seam-injected: brick nodes never import native core. `index.ts` wires the real
  `Aravis.attach*`/`detach*`/param setters; vitest drives fakes and never loads the addon.
- Consumer gate: a chained brick runs only while someone reads its output pipe
  (refcount on `connectPipe`).
- Variable-size slot sizing: variable-size outputs (slice/scale) over-provision the ring slot.

## Pipe broker session {#pipe-session}

Source: `app/orchestrator/pipe-session.ts`

Advertises typed SHM pipes, brokers the one-time `connectPipe`/`disconnectPipe`
handshake to the native `core.Pipe` publisher (refcount consumers), and
materializes/tears down composed nodes on renderer demand. Nothing per-frame passes
through here.

Compose is two-mode:
- `camera/`-rooted ids: refcount semantics — compose = ensure-materialized + ref
  (idempotent across windows; two windows composing the same fovea share one brick);
  decompose = unref; refs→0 = teardown via the brick's materializer (fovea:
  detach+drop; convert/undistort have no materializer — pre-advertised, refs are
  bookkeeping and the consumer gate parks them naturally).
- `win/<windowId>/`-rooted ids: window-owned, exclusive — the id must sit under the
  caller's authoritative windowId (`hub.windowIdOf(channel)`; a renderer cannot
  spoof it) and is torn down with the window.

`connectPipe` takes the `maxHz` the consumer can use and `disconnectPipe` releases
it. **`usePipeFrame` gets every frame; `usePipeView` states the display's rate and is
for pictures only.** Anything that feeds a decision (gain, vergence, a count) reads
`usePipeFrame`, or frames it needs are shed. The rate (`display-rate.ts`) is measured
over 12 animation frames every 5 s while a view is open, at least 60 Hz, and a view
moves its connection to a new rate. A hidden window cannot tell and says 120 Hz. See
[demand](./core-streams.md#demand).

Window close (`hub.onWindowClosed` — fires on DESTROY, not reload) auto-unrefs
everything that window composed and tears down its win/ nodes. The broker +
materializers + window hooks are injected.

## Undistort pipe {#undistort-pipe}

Source: `app/orchestrator/undistort-pipe.ts`

Sessions advertise a first-class `camera/<serial>/undistort` SHM pipe alongside the
registry's `camera/<serial>/convert` one. Session-scoped (not registry-scoped) because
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

## Raw pipe acquisition {#raw-pipe}

Source: `app/orchestrator/raw-pipe.ts`

A single process-wide owner for the full-bit-depth `camera/<serial>/raw` (unpacked
16-bit container) and `camera/<serial>/raw12p` (packed verbatim wire) pipes:

- ONE advertise per pipe id EVER (a second advertise of a live id would clobber the
  segment out from under an already-connected consumer).
- Refcounted attach: the first acquirer advertises + attaches the native producer; later
  acquirers of the same id bump the count and share it.
- Refcounted release: the last release detaches the producer + unadvertises. Idle = the
  id is fully retired and can be re-advertised with fresh geometry on the next acquire.

Both payload kinds are distinct ids (`.../raw` vs `.../raw12p`), each owning its own
refcount + native attach/detach fn (kind-routed through the seam). Multiple sessions
share ONE registry so their independent capture-vs-recording policy guards still apply,
but a clobber is structurally impossible: two acquirers of a live id share the same
segment instead of racing two advertises.

A raw ring has 4 slots: recorders and the compressor tap the producer in process, so
the ring only serves latest-wins readers. A capture burst, which reads the ring in
order, asks for `CAPTURE_RING_DEPTH`.

## Scale pipe {#scale-pipe}

Source: `app/orchestrator/scale-pipe.ts`

A general-purpose session-owned native chained brick (`ScaleStream`) that resizes a
source pipe's frames and publishes them as its own variable-size pipe. The param is
reactive (`retune`, applied on the next frame, no re-attach) and is exactly one of:
`{ ratio }` (out = in × ratio), `{ dwidth }` (fixed width, height follows aspect),
`{ dheight }` (fixed height, width follows aspect), `{ dsize }` (exact w×h).

Output dims are recomputed per frame from the params + that frame's active input dims
(variable-size sources — e.g. a slice pipe — just work). The source frame's crop origin
is forwarded UNSCALED (source full-res coordinates): consumers un-scale their local
coords with the ratio they commanded, then add the origin. disparity-scope puts one in
front of each template-match input so the match kernel does no resizing.

## Slice pipe {#slice-pipe}

Source: `app/orchestrator/slice-pipe.ts`

A general-purpose session-owned SLICE node: a named reuse of the native fovea crop brick
— a live-steered ROI copy of a source pipe's frames, published as its own
variable-size pipe (every frame carries its active dims + frame-bound crop origin in the
v4 slot header — the property downstream consumers use to lift local coordinates back to
the source frame). It is the session-owned sibling of `createFoveaMaterializer`
(pipe-session.ts): same advertise + attach + steer + retire mechanics, but named ids
(`nodeId.slice(serial, name)`) outside the renderer-composed numbered slot space — a
session's crops (disparity's match strip / display tile) never churn through the compose
protocol.

## Stereo disparity pipe {#stereo-pipe}

Source: `app/orchestrator/stereo-pipe.ts`

The first TWO-INPUT chained brick (`StereoStream`) — SGBM over a left/right pair of frame
pipes, publishing a single-channel CV_32F disparity map as its own variable-size pipe
(`pixelFormat: "Disparity32F"`, `dtype: "F32"`). Ticks on every LEFT arrival paired with
the LATEST RIGHT frame (latest-wins on both taps — no cross-camera seq comparison);
disparity is in left-frame coordinates and the left frame's timestamps/origin are
forwarded. Params are reactive (`retune`, next tick, no re-attach). On-demand (the
ChainedStream contract): the brick runs iff its pipe has consumers (or a downstream
tap subscribes); parked, its SGBM cost is exactly zero.

## Heatmap pipe {#heatmap-pipe}

Source: `app/orchestrator/heatmap-pipe.ts`

A native chained brick (`HeatmapStream`) that colormaps a 1-channel source pipe (CV_32F
or CV_8U — the stereo disparity map is the flagship input) to an RGBA8 pipe
(COLORMAP_TURBO). Normalization is reactive (`retune`): explicit `{min, max}` bounds, or
absent → per-frame min/max auto-normalize. Active dims + origin + timestamps forwarded
from the source (trusted-time). On-demand: while it runs its tap keeps the upstream
(stereo) brick awake — the renderer connecting/disconnecting this one pipe starts/stops
the whole SGBM chain.

## Composite pipe {#composite-pipe}

Source: `app/orchestrator/composite-pipe.ts`

A two-input native brick (`CompositeStream`) — a per-pixel BGRA op (anaglyph / L-vs-R
difference) over a left/right pair of frame pipes, publishing an RGBA8 pipe. Ticks on
every LEFT arrival paired with the LATEST RIGHT frame (latest-wins); output is in
left-frame coordinates and the left frame's timestamps/origin are forwarded. The mode is
reactive (`retune`). On-demand: the brick runs iff its pipe has consumers — selecting the
center view IS the demand.

## Compress pipe {#compress-pipe}

Source: `app/orchestrator/compress-pipe.ts`

A core-free wrapper over `Aravis.attachCompressPipe`: the native thread taps an
already-advertised source brick (raw12p / raw / convert / …) and republishes each frame as
an INDEPENDENT zlib blob (per-frame, so the container stays seekable) into a sibling output
pipe advertised here. The output advert carries the source format with the `/zlib` suffix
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

## Anaglyph style setting {#anaglyph-style}

Source: `app/orchestrator/anaglyph-style.ts`

The app-level anaglyph style setting, orchestrator side. Reads the configured
left-eye/right-eye color arrangement from the shared `["config"]` document — the same
store-hub read pattern `record-compression.ts` uses (NOT `@lib/config`, which pulls Vue
into this Vue-free process). Unlike the recording method (read once at recording start),
the style is LIVE: `subscribeAnaglyphStyle` rides the store-hub's in-process broadcast so a
Settings change retunes the composite brick without a reconnect. The style union +
validation live in `docs/schema/anaglyph.ts` (the single source of truth, Vue-free) —
imported directly here so it cannot drift.
