# Core trackers

Behavior spec for the OpenCV tracker configuration in `core/src/Tracker.cpp`
(`makeKcf`, `asColor8`). These are load-bearing traps on OpenCV 4.13.0. The code
carries `// spec:` pointers.

## LED strip acquisition

The multi-target stream accepts `arm(id, roi, kernel)`. Omission preserves
KCF for existing native clients. Multi Tracking explicitly requests `auto`
by default. Auto runs KCF and looks for a strip segment around KCF's latest
box on every frame; the first segment found switches the target to the strip
kernel until rearmed. Each target chooses independently. Both `probe()` and the
frame batch report `strip` or `kcf`.

`trackOut(id)` returns a `"track"` OUT port carrying target `id`'s row of each
batch as a single-target result (`found` = `ok`, center = box center, the
batch's `seq` and timestamp). Each port runs a small demux stream subscribed to
the tracker only while linked, so a link keeps the tracker running without a JS
iterator and outlives the JS object. An id that is not armed delivers nothing.

`core/include/LedStripTracker.h` fits a straight bright component near the
seed, allowing small gaps between LEDs. Auto requires at least 14 pixels of
length, an aspect ratio of at least 4.5 and a midpoint within the central
ellipse of radii 26% of the patch dimensions. Forced strip tracking relaxes
these gates and keeps searching if it misses. A clipped search patch can
trigger one larger search during acquisition.

The output box preserves the seed dimensions and carries fractional
coordinates in the undistorted frame. For strip-only batches the native worker converts and remaps only the
search regions. It maps the bounds back into raw coordinates and aligns
the crop origin to even sensor pixels to preserve Bayer parity. Extra pixels
around the crop support interpolation. If any target runs KCF the worker also prepares one
shared full-frame KCF input. A failed measurement yields a null box. The
search expands after loss and checks orientation and span before reacquiring.

With OpenCV tracking installed, build and run the benchmark from the repository
root. Pass an optional background image to exercise glare and false acquisition.

```sh
cmake -S test -B test/build
cmake --build test/build --target led-strip-tracker
test/build/led-strip-tracker
```

## kcf-gray {#kcf-gray}

`cv::TrackerKCF::Params` — all three settings are required:

1. **GRAY features, not the default CN (Color Names).** Every camera here is
   monochrome, so KCF only ever sees gray-replicated pixels. CN maps those into a
   handful of achromatic color-name bins — on low-texture patches (the rig's
   needle/target scenes, or ANY smooth gradient at the disparity kernel's 64×64
   arm size) the compressed CN response is degenerate: KCF finds the target once
   (frame 2's patch still equals the model) and then NEVER again. Symptom: the box
   flashes once or never locks, UI parks on "armed". GRAY features track these
   scenes reliably.
2. **`desc_pca = GRAY` AND `desc_npca = GRAY`, `compressed_size = 1`.** The obvious
   GRAY-only configs are BROKEN in 4.13.0 — `{pca=GRAY, npca=0}` and
   `{pca=0, npca=GRAY}` both throw "Matrix operand is an empty matrix" on the
   second `update()` (same empty-response bug family as CN-on-1ch). Listing GRAY on
   BOTH descriptor slots with `compressed_size=1` is the config that survives;
   verified 29/29 sustained on 1ch AND 3ch input.
3. **`split_coeff = false`.** The split response is divided by `alphaf_den²` without a guard, so with
   our features it can turn to NaN at the seed, and the tracker then finds nothing until it is armed again.

## Learning the seed

For KCF, both single and multi-target streams create a fresh instance on
arm or reseed. OpenCV learns its initial template during the first
`update()`. Run that update on the same image as `init()` before advancing
to the next frame. Otherwise the tracker learns the next frame at the
original coordinates and retains an offset equal to the first displacement.

## ascolor8 {#ascolor8}

`asColor8` normalizes any tracker source frame to the 1-or-3-channel 8-bit layout
`cv::TrackerKCF` accepts, reusing the caller's buffer. 1ch passthrough would
suffice for the GRAY features `makeKcf` pins, but the 4-channel chained tap MUST
be reduced (KCF's gray extractor mishandles 4ch), and replicating 1ch → BGR keeps
every variant on one proven path. Callers feed 8-bit frames (center cam is Mono8;
the chained tap is RGBA8).
