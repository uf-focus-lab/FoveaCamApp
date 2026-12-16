# core frame bricks (Converter / Raw / Stereo)

Behavior spec for the Aravis frame-processing bricks. This file records the
runtime invariants the code carries `// spec:` pointers to.

## converter {#converter}

`ConverterStream` (`core/lib/Aravis/ConverterStream.h`) is the per-stream format
converter thread. A dedicated
thread per (camera × target format) runs the SHARED `convertFrame` (raw→display,
incl. the >8-bit down-scale) OFF the capture thread; a thin B-owned `Subscriber`
offers the converted bytes to C's pipe `FrameSink`. Both auto-park when the pipe's
consumers drain (the `Stream` base parks on empty subscribers — no lifecycle
code).

## reuse-contract {#reuse-contract}

`ConvertedFrame.mat` IS the ConverterStream's REUSED buffer (a header over it),
valid ONLY during the synchronous dispatch to subscribers — the existing onView
view-tap contract ("the Mat is the reused buffer; copy out to retain"). The single
pipe subscriber's `offer()` copies it into the ring inline, before the next frame
overwrites the buffer. Any future BUFFERING consumer of a ConverterStream MUST
copy. `ConvertedFrame.format` is stamped so in-process taps can carry the frame's
typing without consulting the producer. `originX/originY` are the fovea crop origin
in SOURCE coordinates, FRAME-BOUND to this product (a JS rect echo races); they
flow through `FrameInfo` into the v4 slot header.

## owned-frame {#owned-frame}

`OwnedFrame` is the OWNED element type of the
in-process brick→brick Leaky tap. Unlike `ConvertedFrame` (a header over the
producer's REUSED buffer), an `OwnedFrame.mat` OWNS its heap buffer — the tap
publisher deep-copies at publish time, so ownership transfer (shared_ptr) retires
the reuse-contract hazard: a downstream brick may retain/consume it on its own
thread at its own pace. Allocated ONLY while ≥1 downstream tap is subscribed (zero
cost otherwise — no TapPublisher, no copy). `seq` is a monotonic per-tap sequence;
downstream meters latest-wins drops from the gaps (`seq - lastSeq - 1` frames were
overwritten unconsumed).

## raw-pipe {#raw-pipe}

The recorder and capture nodes subscribe to full-depth sensor data through
`Aravis.attachBrick("raw", pipeId, { camera })`. Use `"raw12p"` for the original
packed bytes. `Aravis.detachBrick(pipeId)` removes the binding. The brick row
in `Topology.report()` carries its ingest and offer counts.

**extract-before-release:** the subscriber runs on the camera CAPTURE thread, in
the Stream base's synchronous fan-out; it extracts `frame->raw` and copies it into
the ring (`sink->offer`) BEFORE the Frame is released. The synchronous dispatch
satisfies the hard "extract before release" invariant (the `Frame::Ptr` is alive
for the whole push). CONSUMER-GATED: no recorder/capture attached → the
subscriber does not exist → zero capture-thread cost.

**12p container:** `Arv::Frame` UNPACKS packed 12p into a 16-bit (CV_16UC1)
container at construction (`Frame.h fromArvBuffer`), then `Stream.cpp` immediately
recycles the ArvBuffer — so by the time ANY `Frame::Ptr` subscriber runs, the
literally-packed bytes are already gone. The raw pipe therefore carries
`frame->raw` = the FULL-BIT-DEPTH container (16-bit for 12p/Mono16, 8-bit for
Mono8), which is what the recorder needs. `pixelFormat` = the sensor format string;
`dtype` (U8/U16) follows the container width. Truly-packed preservation (the
raw12p pipes) taps the ArvBuffer BEFORE Frame
construction via `Arv::Stream::BufferTap` and publishes the verbatim packed wire
payload.

## stereo {#stereo}

`StereoStream` (`core/lib/Aravis/StereoStream.h`) matches each left frame
with the newest available right frame. Once a right frame arrives, it can be
reused across left ticks. The left input supplies the output timestamp and
origin. Both taps follow downstream demand.

**compute**: BGRA→GRAY both sides, then a
SWAPPABLE matcher — `cv::StereoSGBM` (mode SGBM / 3WAY / HH) or `cv::StereoBM` —
optionally matched at 1/matchScale resolution (window scaled with it) and
optionally WLS-refined (`cv::ximgproc`, compile-guarded). Output stays CV_32F
disparity with VALUES in full-res LEFT-frame pixel units (scaled matching
multiplies back by matchScale); map DIMENSIONS are emitted at match scale (advert/
reader carry actual dims — consumers must not assume full-res). Input dims must
match (unequal → drop + `meter_.drop`, the transient during steer/retune). Reactive
params (validated NAPI-side, applied on the brick thread): the matcher is rebuilt
when a pending parameter changes.
