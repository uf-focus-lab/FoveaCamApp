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
view-tap contract ("the Mat is the reused buffer; copy out to retain"). The
pipe subscriber's `offer()` copies it into the ring inline, before the next frame
overwrites the buffer. A consumer that retains the frame calls `shared()`. `ConvertedFrame.format` is stamped so in-process taps can carry the frame's
typing without consulting the producer. `originX/originY` are the fovea crop origin
in SOURCE coordinates, FRAME-BOUND to this product (a JS rect echo races); they
flow through `FrameInfo` into the v4 slot header.

## owned-frame {#owned-frame}

**A producer copies a frame at most once, whatever the number of in-process
consumers.** The first consumer that calls `ConvertedFrame::shared()` during the
dispatch makes the copy; every other one gets the same
`shared_ptr<const OwnedFrame>`. A frame nobody taps is never copied, and the ring
write reads the producer's own buffer.

An `OwnedFrame` owns its pixels, so it may outlive the producer's buffer and the
camera's. `Pixels` (`core/lib/Aravis/Pixels.h`) carries them: it converts to an
OpenCV input and to nothing writable, so a brick that changes its input must
`clone()` first or it does not compile.

`seq` counts the frames the producer kept; a consumer meters latest-wins drops
from the gaps (`seq - lastSeq - 1`).

## raw-pipe {#raw-pipe}

The recorder and capture nodes subscribe to full-depth sensor data through
a `raw` node, or a `raw12p` node for the original packed bytes
([declared graph](./stream-graph.md#description)). The node's row in `Graph.report()`
carries its ingest and offer counts.

**extract-before-release:** the subscriber runs on the camera CAPTURE thread, in
the Stream base's synchronous fan-out; it extracts `frame->raw` and copies it for
its tappers and the ring BEFORE the Frame is released. The synchronous dispatch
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

## Target detector {#target}

Sources: `core/src/TargetDetector.cpp` (detection), `core/src/TargetStream.cpp` (node)

`Vision.createTargetDetector(camera, { layout, markerScale, name })` finds the calibration target
(`app/lib/target-pattern.ts`) in a camera's newest frame on its own thread. Its node is
`camera/<serial>/target` (`nodeId.target`), fed by the camera, not by the undistort or convert pipe:
the solver fits the lens, so it needs pixels no lens model has touched, and of a Bayer frame only
the green ones. Frames that arrive during a detection are dropped and metered. `setLayout` applies
from the next frame. `Vision.detectTarget` runs the same detection on one recorded or averaged frame.

A result carries the markers that agree on one place, the revision a corner marker names (null when
the frame shows none, as most fovea frames do), and for each dot its lattice index, `xy`, `shift`,
`sigma` and `peak`. `xy` is the centroid of the dot's image, which is what the solver compares
together with the dot's radius. A tilted circle's centroid is not the image of its center; `xy - shift`
is. Use one correction or the other. `middle` is the display point at the frame's center: compare it
with where the eye was sent, because placements look alike and one misread marker names another place.

| Fault | Meaning | Dots |
| --- | --- | --- |
| `no_target` | No marker of the layout | none |
| `wrong_revision` | A corner marker the layout does not have, and none that it has | none |
| `revision_mixed` | A corner of the layout shows another revision's marker | none |
| `too_few_dots` | Under 12 dots | none |
| `identity_conflict` | Under 70 % of the predicted dots are there | kept |
| `overexposed` | Over half of the dots saturate | the unsaturated |

`test/target-detector.cpp` compares it with the numpy reference `scripts/target-detect.py` on rendered
frames: the same names and centers.
