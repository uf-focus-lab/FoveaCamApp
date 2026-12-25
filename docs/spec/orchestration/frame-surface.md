# Frame surface — behavior spec

Sources: `app/lib/surface/`, `app/src/components/FrameView.vue`

**A window may own a frame surface (ring reads, display-only GPU stages); it never owns
a device or a control decision.** One worker per window reads the rings and draws every
view of that window. No live pixel reaches the page or Vue; the page places canvases,
overlays and pointer input.

A window without a reader (the viewer) uses the same surface for page pictures.

## Isolation {#isolation}

Source: `app/electron/preload-surface.ts`, `surface.worker.ts`, `helpers.ts`

**The page has no Node and cannot create a worker.** In a window that shows rings,
workers have Node (`nodeIntegrationInWorker`, which Electron can only set for a whole
window), because the surface worker loads the ring reader addon. So the preload creates
that one worker before the document exists, tells it which addon to load, and the
[page policy](../application/windows.md#page-policy) forbids every later one. The page
asks for a port (`fovea:surface-port`) and gets nothing else.

- The addon's path comes from the preload; no message of the page carries a path.
- The page's own helper workers (stereo match, LED detection, the Mirror
  Dynamics reader) are started by the surface worker, **by name from a fixed table**.
- **The worker opens only rings that the orchestrator connected for this window.** Each
  connection has a second port that ends in the preload, never in the page. The orchestrator
  sends the ring's name on it when it answers `connectPipe` or sends a session frame, and the
  preload tells the worker (`ring-grants.ts`). A request that arrives before its grant waits,
  at most 1 s, and is then refused by name.
- A dev run has the same policy as the built app: `/@worker/…` of the dev server serves each
  worker as one file (`devWorkers` in `vite.config.ts`), because the page's policy would also
  refuse the module imports of a worker that the preload started.

`npm run check:boundaries` refuses Node, the orchestrator, `new Worker` and a second
native module in anything a page or the worker reaches. `npm run test:isolation` attacks
every window, built and on a dev server, and injects markup through the TeleCanvas preview.

## Messages {#protocol}

Source: `app/lib/surface/protocol.ts`, `client.ts`

The page opens *sources* (a ring, or a picture it owns) and attaches *views* (a canvas,
its size in device pixels, one or two sources and the [stages](#stages)). The worker
answers with the first frame's size, meters twice a second, and the display rate. **No live
pixel is sent, and nothing at all per frame of a view.** `usePipeView(id)` gives a view its
`FrameFeed`, which changes only with the ring or the picture size.

A page picture (viewer frame, still) is copied once per new picture and transferred.
A capture asks for a `snapshot`: copies of the frames that are up, with their metadata. The
frames of one request are taken together; no new frame lands between two of them.

**A page that must choose among frames holds a ring** (`usePipeHeld`): the worker reads every
frame, keeps the last few and names each to the page, with its metadata and no pixels. The page
then gives one to a still source (`pick`), or asks for its brightness or its pixels
(`measure`). A frame that was picked, or is no longer among the last few, answers null, so a
measurement is asked for before the pick. Multi Tracking's tiles work this way
([routing](../application/multi-fovea.md)).

Who gets pixels: the matching worker, by transfer and only while a target verges by itself;
LED detection and the strip axis, a snapshot of the shown wide view ten times a second at most,
and only while they run. **The page thread passes pictures on; it converts none.**

## Loop {#loop}

Source: `app/lib/surface/engine.ts`

**A frame is drawn when it arrives and shown at the next refresh the compositor still takes.**
The worker looks at every open ring at each animation frame and once a millisecond between
them, reads a new frame into the back one of two buffers, and draws the views whose picture or
stages changed, each at most once between two animation frames. A ring that many views show is
read and uploaded once. The loop stops while no ring is open; without animation frames, in a
hidden window, only held rings are read: the loops that measure go on.

Medians for three 1440x1080 views at 120 Hz with 97 fps sources, from a Chromium trace: capture
to hand-over 5.1 ms (per view: read 0.2, upload 0.2, draw 1.5, hand-over below 0.1), then **7.7 ms
in the compositor**, which waits for its own deadline and the refresh after it. That part is
Chromium's. Capture to screen is 13.1 ms; it is 17.4 when rings are read at animation frames only.

- **A replaced ring keeps its last picture until the new one delivers.** The page binds
  the successor first and closes the old source on its first frame, or after 1 s.
- Ten failed reads in a row are reported once.
- The display rate is measured from the loop and is what the window states as `maxHz` when
  it [connects](./pipes.md#pipe-session).
- **Frame Age** in the inspector is the sensor time to the animation frame after the draw, on
  the worker's clock. The screen shows the picture up to one refresh later, which a worker
  cannot measure.

## Failures {#failures}

**A picture that is not live says so.** The tile's header has a reserved slot for a warning
sign: with the seconds since the last frame once a stream is late for its own rate, or
alone, with the reason as its tooltip, when the view is not drawn.

- One ring that cannot be read, or one view that cannot be drawn, leaves the others going.
- The meters age on the page's clock, so they grow old even when the worker is dead.
- A worker that throws, or has been silent for 5 s, starts over once with the open rings;
  a second failure marks every tile until the window is reopened. Both go to the error tray.
- Without WebGL2, or 2 s after a lost context, nothing is drawn and every tile says so;
  the pictures return with the context. There is no drawing on the CPU: at a tile's full
  size it would take longer than a frame and hold up every other view.

## Stages {#stages}

Source: `app/lib/surface/stages.ts` (definition), `renderer.ts` (shader)

In order: crop, mix with a second picture (anaglyph, difference, beside), channel, range,
gain, gamma, colors, invert, scale. An absent stage changes nothing. They change what is
shown and never what is recorded, measured or captured.

The range is in the picture's own units, so the SGBM view shows the disparity map itself.
A shrunk picture averages up to 8 × 8 samples per pixel; `nearest` keeps texels as squares.
Difference and anaglyph pair the newest left with the newest right frame.

`npm run test:surface` (from `app/`, and part of the unit suite) draws fixed pictures on the
real GPU and compares them with the CPU reference in `test/helpers/surface-reference.ts`:
equal without scaling, within 1 of 255 for gain, gamma and scale. Both also equal what the
CPU bricks they replaced drew, and OpenCV's Turbo table (`test/fixtures/surface-stages.cpp`).

**A raw 12-bit mosaic is developed on its way to the GPU** (`bayer12p`): a pass demosaics it and
applies the exposure's digital gain about its black level at full precision, before 8 bits; the
stages then see an ordinary color picture. The matching worker does the same on the CPU
(`raster.ts`), and `test:surface` compares the two.

Two raw 1440x1080 eyes at 30 Hz each cost the renderer process 5 % of a core this way and 75 %
when a worker demosaiced them for the page (60 Hz: 10 % and 160 %).

## Renderer {#renderers}

Source: `app/lib/surface/renderer.ts`

One WebGL2 context for the whole window; each view gets its picture as an image bitmap.
One context per view reached the browser's limit at five views. A lost context keeps the
last picture and redraws when it is restored.

## Coordinates {#coordinates}

Source: `app/lib/surface/coordinates.ts`

Overlays and pointer events use frame pixels: the picture is centered in its box at its own
aspect, and `framePoint` is the inverse of that placement.
