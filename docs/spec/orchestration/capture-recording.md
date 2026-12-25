# Capture & recording nodes — behavior spec

Behavioral contracts for the capture and recorder worker nodes. Source pointers
are given per section; the code carries only load-bearing invariants inline.

## Capture node {#capture-node}

Source: `app/orchestrator/capture-node.ts`

The capture node is a worker thread (vision-worker host pattern — the worker runs
`core/Vision`) that performs the bursty stack/wrap/diff/slice capture math at full
bit depth off the orchestrator main JS loop. The held `pending` resources (16-bit
RGBA foveae, sliced center, diff) live in-worker until `save()`/`discard()`.

### On-demand pipes

Unlike the recorder (one long-lived connection), the capture node is idle between
captures — it holds no pipe consumer connection while parked. `capture()` connects
the raw L/R producers on demand (the injected `acquireStreams` seam:
advertise+attach the `camera/<serial>/raw` producer, refcount++ the broker → the
consumer gate fires → the capture-thread subscriber is created; see
`core/lib/Aravis/RawPipe.cpp`), drains the burst, then releases (refcount-- → gate
parks → subscriber destructs → zero capture-thread cost). The center pipe (undistort,
or convert without one) is connected for the length of the shot too, so an idle
capture node costs nothing.

### Capture worker entry

The orchestrator starts `capture-worker.js` alongside its own bundle. The
entry is registered in `app/electron/node-entries.json` and checked by
packaging verification. The parent passes the native module locations via
`workerData`. Capture tests bundle the same TypeScript entry for a real
worker thread. The golden capture test checks preview, manifest and output
file hashes, including full-depth PNGs.

### grabBurst loss contract {#grabburst}

Grab up to `count` consecutive fresh frames in FIFO order, returning the number
actually delivered (`< count` iff the pipe closed early or the deadline passed).
The state machine reuses recorder-node's loss contract, bounded to the burst:

- `null` (torn seqlock read) → retry the same seq
- Closed → stop (producer closed mid-burst — return short)
- NotYet → back off (waiting for the next fresh frame)
- Gone → account `oldest − want` drops, jump to `oldest`
- Ok → deliver, `want = seq + 1`, until `count` delivered

Pure over `cfg`; drives production and the unit tests identically. Write length =
the reader's actual payload length when reported (ring v5), else the advert
fallback — recorder-node parity, so a packed/variable-length payload is byte-exact
and never dim-derived.

### Frames from after the request {#start-bound}

A shot can name, per stream, the earliest frame timestamp it may use
(`CaptureShot.notBeforeNs`, host steady ns). Earlier frames and frames without a
timestamp are skipped. A frame is stamped when its exposure ends, so a session that
wants only exposures starting after a request adds the exposure time to the request's
time. The metadata of such a shot lists the frames each image was made of:
`frames: [{ seq, timestamp_ns }]`. A shot that runs out of time fails with the code
`no_frames`.

### Burst timeout

Default `DEFAULT_BURST_TIMEOUT_MS` (10s), overridable per shot via
`CaptureShot.burstTimeoutMs`. On a live rig a raw producer whose gate never fired
(a prior recording released the shared `camera/<serial>/raw` ids; re-advertise
didn't restart it) leaves `read` forever NotYet — without the deadline the burst
hangs and starves the single-threaded worker (Save never enables). On expiry the
run is abandoned and rejected WITH per-port delivered counts (the stalled port is
named), the host releases the acquired pipes, and `captureBusy` clears. Per-port
progress posts are rate-limited (`PROGRESS_INTERVAL_MS`, 250ms) and go to the
orchestrator console only, never the alert tray, so a rig watcher sees which port
stalls before the timeout.

### Accumulation semantics

`accumulate`: an `indexed` (raster/multi-shot) resource accumulates as an array
(one entry per shot, in call order); an unindexed resource is a single entry that
replaces. `manifestOf` builds the resource → metadata manifest the renderer reads
(`capture_meta`), preserving insertion order (wide, fovea, center, left, right,
diff). `wide` rides the reset shot only and carries the FULL undistorted center
frame as its image (plus the wide intrinsics meta); `center` is the per-shot
crop around the target.

### Degenerate single-stream mode

Exactly one raw stream is provided.
The worker stacks that one stream full-depth (same stack math, no wrap / center
slice / diff) and holds the result as a single named resource. Used by
calibrate-intrinsic, which leases one camera at a time (never a fixed triple). The
worker dispatches on `"single" in streams`; the host forwards it opaquely.

### Channel order

The three demosaic sites (core `cvtColorCode`, viewer decode, this worker) share
ONE source (`cvBayerPrefix`, `docs/schema`) so the OpenCV↔PFNC off-by-one R/B-swap
can't drift. Held resources are honest RGBA (red = channel 0); `cv::imwrite` wants
BGR, so there is ONE honest swap at save.

### Lifecycle edge cases (host)

- `reading-done`: the burst is fully copied out — park the raw producers now (the
  worker no longer touches the pipes; the stack math finishes off the bytes).
- Worker `"error"`: mark the node stopped so a subsequent `capture()` rejects fast
  without acquiring pipes (posting to a dead worker would leave the run unsettled →
  its raw pipes never release). In-flight runs still release + reject. No respawn
  (session teardown owns that).
- `capture()` while stopped: reject before acquiring any pipes.

## Recorder node {#recorder-node}

Source: `app/orchestrator/recorder-node.ts`, `app/orchestrator/recorder/*`

The recorder node is a thin driver over the native recorder brick (`core.Recorder.*`
— `core/lib/Record/RecorderStream`). The brick owns the whole write path in C++:
producer-seam record taps on the recorded pipes (raw camera
publishers, `CompressStream` /zlib outputs, derived bricks — advert-verbatim,
byte-for-byte what the ring carries), bounded drop-oldest queues, and a free-running
writer thread hosting the hand-rolled McapWriter.
Nothing per-frame crosses JS in either direction — the host polls stats + per-frame
notices on a low-rate timer. Notices are posted for the exposure lanes, or for every
stream while an `onWritten` listener is attached.

### What the host owns

- The broker pipe connects, tap-only (`NO_RING`: the producer runs, the ring is not
  written for the recorder's sake), and their
  release ordering (tap detach is synchronous, so `removeStream` releases its pipe
  immediately — no async stream-ended dance).
- The `recorder/<session>` graph row + workload meter, fed by `foldStreamStats` over
  the brick's cumulative counters (same `StreamCounters` shape, same drop
  attribution). Each stream's `fps` is its own written frames over the elapsed time
  of the last `FPS_WINDOW_MS`; streams are never summed.
- The drained frame notices, fed to the [exposure join](#exposure-records) and `onWritten`.
- The container-layout inputs (`schema.ts` constants + advert-verbatim channel
  metadata) — passed into the brick so `docs/schema` stays the single source of truth.

The pure part (`foldStreamStats`) stays exported and unit-tested
with fakes; the native seam is injected so vitest never loads native core. `SeqRead`
stays exported for `capture-node.ts` (its bounded FIFO consumer still reads pipes in
a JS worker — a legitimate SHM/JS boundary; `core/test/29-raw-pipe.ts` is canonical).

### Exposure records {#exposure-records}

Source: `app/orchestrator/exposure-record.ts`

Every recording opens the data channel `motion/exposures` (`EXPOSURE_TOPIC`)
and subscribes to the motion node's exposure records for its lifetime.

- Each record becomes one message per fovea eye it names, in the viewer's
  `MotionExposureRecord` shape (`app/src/viewer/motion-record.ts`): exposure ID,
  stream `left` / `right`, target (the visit ID), status, trigger and release
  host times, strobe rise and fall, the command segments that drove the window
  on the host clock, the intended pose, calibration ID, profile and the track
  updates it used. Bigints are decimal strings.
- `sequence` and `logTime` are those of the recorded frame the exposure made.
  Each eye pairs its exposures and frames in order: the n-th exposure naming
  the eye meets frame `n + offset`. The offset is anchored by an exposure whose
  capture window holds exactly one frame that no other window holds. The
  capture window runs from the strobe rise to one pulse width past the fall.
- Every exposure with a strobe verifies its frame against its window. A
  failure re-anchors; a moved offset is reported once as a slip, and an
  anchor that never returns is reported at stop.
- Frames before the anchor (untriggered frames a stream starts with) and frames
  no exposure accounts for are dropped. A missing frame (a counter gap) leaves
  its exposure unmatched. A failed exposure without a strobe takes the next
  frame unless that frame lies in the next exposure's window, in which case it
  made no frame.
- An exposure still unmatched after 1 s, or at stop, is written with sequence
  `-1` and its trigger time as log time.
- Eye streams are the first recorded streams named `left…` and `right…` unless
  the caller names them; their frame notices are always on.
- Session metadata carries `formatVersion` (`RECORDING_FORMAT_VERSION`, now
  `"4"`) and `bindingRevision` / `bindingReassigned` (JSON; the connected
  controller's binding by default, `null` when none is known).
- Frames keep their original sensor bytes; exposure records only add messages.

### Calibration and roster channels {#calibration-roster}

- `motion/calibrations` carries one `RecordedCalibration` per calibration ID,
  written when the first exposure record naming it arrives, so it precedes
  every exposure that uses it. The calibration comes from the exposure source
  (`calibrationById`; the motion node keeps the last 16 it applied). Each eye
  records its V2A cubic, drift and angle → homography regression; the
  homographies ride on the calibration `motionCalibration` built.
- Raw volts (`identity`) write nothing. An unknown ID, or a cubic eye without a
  homography, writes nothing and reports a warning once.
- `motion/targets` carries one `RecordedRoster` per `postRoster` call: the full
  roster after a change. Calls after stop are dropped.
- Both channels open with their first message; a recording without one has no
  such channel.

### Counter invariants

`StreamCounters` are monotonic totals: `written + dropped == ingested`, and every
drop has one cause, so `droppedQueue + droppedRing + droppedUpstream == dropped`:

| Counter | Drop reason | Shed |
|---|---|---|
| `droppedQueue` | `queue-overflow` | while the writer was mid-encode/write |
| `droppedRing` | `ring-recycled` | while the writer was between items: a burst outran it |
| `droppedUpstream` | `compress-behind` | by the compressor, before the recorder saw it or still queued when the stop timed out |

### Two clocks

Every native frame notice carries two clocks:
- `logTimeNs` — the container time axis the frame arrived from the camera (host
  steady clock, stamped once at capture and forwarded, so time spent queued does not
  shift it; shared across every channel, so the viewer's relative-time seek domain stays
  single-clock — see `viewer/source.ts`).
- `tNs` — the frame's trusted capture time (device time when stamped, else equal to
  `logTimeNs`); the value joined against exposure records.

### Format-agnostic socket

The recorder never parses advertised format strings: `pixelFormat` (may
carry codec suffixes like "BayerRG12p/bz2"), `stride`, and `significantBits` are
copied verbatim into channel metadata, never derived from a name (a codec-suffixed
name would defeat the registry lookup). `channelMetadata` is shared by initial and
churned streams so nothing diverges.

### FoveaDescriptor pointers

Frame pointers are nullable: free-run recordings carry left/right = null
(no trigger-mode pair bound the exposure); an evicted/
unmatched key is likewise null rather than absent. Offline readers treat null and
missing identically.

### Write failures

The native recorder keeps its first write failure (`Recorder.failure(handle)`). From
then on it admits no frames, counts every queued frame and the frame in flight as
dropped (`written + dropped == ingested`), and finalize reports `failed` with the same
reason. The node's poll raises the failure once (`report` + `onFailed`), and the
recording service stops the recording on it, so a full volume ends the recording with
its reason while other streams keep running.

### Finalize deadline

`waitFinalize()` resolves `{ outcome: "ok" | "truncated" | "failed", reason, stats }`;
a non-ok outcome maps to `truncated: true`. `stop()` finalizes with a hard deadline (`finalizeDeadlineMs`, default 30 s): a
wedged writer must never hang session teardown / hardware quiescence. On expiry the
host logs, aborts the native recorder (crash-shape container left on disk — the
documented contract), releases the pipes in order, and returns truncated stats
(`truncated: true`, so the recording service surfaces it instead of publishing a clean
stop). `destroy` runs only after finalize settled; otherwise the handle is left open and
reported. Native `destroy` aborts and, when the writer has not exited, drops the last
reference on a detached thread, so the JS thread never joins a wedged writer. A writer
wedged in a syscall can still hold `process.exit`, so every orchestrator exit without
the clean ack ends in a self-SIGKILL (`windows.md#quiescence`).

Build-failure unwind: never leave a connected pipe behind a throw. The recorder's
connect loop, raw recording and the capture helper release what they connected (in
reverse order) when a later step throws. Acquiring a live raw ring with a different
geometry or format throws.

## Capture helper (composable facility) {#capture-helper}

Source: `app/orchestrator/capture-helper.ts`

Holds the capture machinery — createCaptureNode wiring, the on-demand per-shot raw L/R
advertise+connect, the captureBusy/capture_meta telemetry, the
captureShot/getPreview/save/discard command surface, and the recording-vs-capture
exclusivity guard — so any triple-holding session opts in with config (its held L/R
cameras, its center pipe id, an app-specific per-shot snapshot, and its recording
service's `active` flag).

It uses the on-demand acquire sequence with reverse-order error unwind (a mid-sequence
throw never orphans a refcount → camera-exclusivity hazard), the burst-timeout semantics
(owned by the capture NODE — the helper forwards `snapshot()`'s optional `burstTimeoutMs`),
and the exclusivity refusal (capture refused while a recording holds the shared
`camera/<serial>/raw` ids).

Naming: the contract mixin names are `captureShot` / `getCapturePreview`
/ `saveCapture` / `discardCapture` (+ `captureBusy` / `capture_meta` telemetry) —
collision-free with app-local commands (calibrate-intrinsic already has a `capture`).
Every app takes these commands from `captureRecordCommands` in `triple-app.ts`; manual-control
also offers the shot as `capture`.

`saveShot(path, { note, signal, verify })` takes one shot straight to disk on a private
worker, so the capture held for the preview window is neither replaced nor saved;
`quickCapture` is the same path without options. `verify` runs once the frames are in and
drops the shot by throwing; an aborted `signal` drops it until the files are being written.

## What accessories say {#accessories}

Source: `app/orchestrator/accessories.ts`

At each capture and at recording start, the app asks every connected accessory that
offers `describe` (in parallel, at most 500 ms each: 250 to acknowledge, 250 more to
answer) and saves the answers keyed by accessory
name. An accessory that fails is recorded as its fault:

```json
{ "version": 1, "mode": "shot", "tag": null, "note": "{\"seed\":7}",
  "requestedAt": 1798115000000, "requestedAtSteadyNs": "81234567890",
  "peers": { "strip": { "answer": { "seed": 7 } },
             "table": { "fault": { "code": "timeout", "message": "Acknowledged but not completed within 250 ms." } } } }
```

- **Capture**: `accessories.json` beside the images; a tagged raster shot saves one per
  shot under `accessories/`. `mode` is `shot`, `preview` (displayed pixels) or
  `inspection` (a frozen decoder frame, stored as `accessories` in its JSON). `note` is
  the caller's text, verbatim. Without an accessory that offers `describe` and without a
  note, nothing is written.
- **Recording**: one message `{ kind: "peers", requestedAt, requestedAtSteadyNs, peers }`
  on the `accessories` channel. The recording starts without waiting and finalizes after
  the answers are in. `{ kind: "note", note, at, atSteadyNs }` messages carry text added
  while it runs.

The answer describes the accessory when it was asked, not when a frame was exposed.
`requestedAtSteadyNs` is on the axis of the frame timestamps.

Older captures may hold `external-telemetry.json` or an `externalTelemetry` field instead.

## Recording service (composable facility) {#recording-service}

Source: `app/orchestrator/recording-service.ts`

The per-app recording controllers share ~90% of their shape: a `start`/`stop` around the
recorder NODE lifecycle, a 250ms stats poll, the `recording_active` / `recordingStreams`
telemetry (including the drop-cause split, carried verbatim in `RecorderStreamStats`),
and the acquire-then-build error-path unwind discipline. That skeleton lives
here once; each app passes config (guard, resource acquisition + node options, optional
start/stop hooks) and keeps only its own semantics (fovea binding, descriptor channels,
compression routing, path policy).

The recorder is an advert-verbatim socket, so the facility never interprets a pipe — the
app's `acquire` decides which pipes to record (advert-verbatim, /zlib siblings) and returns the assembled node options plus a `release` closure that unwinds
every acquired resource in reverse (bricks-before-raw). The facility owns exactly one
throw path: if the native recorder-node build throws after a successful acquire (worker
spawn / broker connect), it releases via that closure and rethrows — never leaving an
orphaned refcount (camera-exclusivity hazard) with the controller idle.

## Raw-recording helper {#raw-recording}

Source: `app/orchestrator/raw-recording.ts`

Shared "record the app's raw camera streams" config over the recording facility. Most apps
that gain recording (disparity-scope + the four calibrate wizards) have no per-frame fovea
binding to inject — they just want the obvious default recordable set: the full-bit-depth
`camera/<serial>/raw` sensor stream(s), advert-verbatim. This helper wraps that case so each
app opts in with a `cameras()` accessor and a `finished` notifier instead of re-deriving the
raw-pipe acquire + connect + error-unwind config.

It reuses manual-control's raw-pipe acquire (the unpacked 16-bit container, deep
recorder ring) + the significantBits connect injection. The container is the raw sensor
stream only, honest and reconstructable.

## Recording-compression setting {#record-compression}

Source: `app/orchestrator/record-compression.ts`

The app-level recording-compression setting, orchestrator side. Reads the configured method
from the shared `["config"]` document at RECORDING START (the store-hub read pattern, NOT
`@lib/config`, which pulls Vue into this Vue-free process). Applies to NEW recordings; a
running recording keeps the method it started with. The union + default + validation live in
the shared Vue-free `@lib/config-schema` (the same source `@lib/config`'s renderer half
consumes), so the two can never drift.

## Per-frame recorder metadata {#recorder-metadata}

No application writes per-frame metadata: mirror state travels in the
[exposure records](#exposure-records). The `.fovea` `telemetry` channel of
pre-format-4 recordings carried `{stream, seq, t, ...extras}` documents; their legacy
`volt`, `angle` and `affine` extras are read by `app/src/viewer/legacy/`.
