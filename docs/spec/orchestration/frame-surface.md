# Frame surface — behavior spec

Sources: `app/lib/surface/`, `app/src/components/FrameView.vue`

**A window may own a frame surface (ring reads, display-only GPU stages); it never owns
a device or a control decision.** One worker per window reads the rings and draws every
view of that window. No live pixel reaches the page or Vue; the page places canvases,
overlays and pointer input.

The worker is a web worker with Node (`nodeIntegrationInWorker`, only for windows with
the `renderer` preload), because it loads the ring reader addon. The page stays isolated
and without Node. The worker loads nothing else native, which `npm run check:boundaries`
enforces. A window without a reader (the viewer) uses the same surface for page pictures.

## Messages {#protocol}

Source: `app/lib/surface/protocol.ts`, `client.ts`

The page opens *sources* (a ring, or a picture it owns) and attaches *views* (a canvas,
its size in device pixels, one or two sources and the [stages](#stages)). The worker
answers with the first frame's size, meters twice a second, the display rate, and the
renderer's name. **Nothing is sent per frame.** `usePipeView(id)` gives a view its
`FrameFeed`, which changes only with the ring or the picture size.

A page picture (viewer frame, still) is copied once per new picture and transferred.
A capture asks for a `snapshot`: one copy of the frame that is up, with its metadata.

Consumers that measure pixels in the page (detection, strip axis, stereo adjust, the
Multi Tracking tiles) still use `usePipeFrame` / `usePipeSamples`; the worker serves
those reads over a port, off the page's thread.

## Loop {#loop}

Source: `app/lib/surface/engine.ts`

Each animation frame the worker reads the newest frame of every open ring once, into the
back one of two buffers, and draws the views whose picture or stages changed. A ring that
many views show is read and uploaded once. The loop stops while no ring is open.

- **A replaced ring keeps its last picture until the new one delivers.** The page binds
  the successor first and closes the old source on its first frame, or after 1 s.
- Ten failed reads in a row are reported once.
- The display rate is measured from the loop and is what the window states as `maxHz` when
  it [connects](./pipes.md#pipe-session).
- **Frame Age** in the inspector is the sensor time to the moment the frame is drawn, on
  the worker's clock.

## Stages {#stages}

Source: `app/lib/surface/stages.ts` (definition and CPU form), `renderer.ts` (shader)

In order: crop, mix with a second picture (anaglyph, difference, beside), channel, range,
gain, gamma, colors, invert, scale. An absent stage changes nothing. They change what is
shown and never what is recorded, measured or captured.

The range is in the picture's own units, so the SGBM view shows the disparity map itself.
A shrunk picture averages up to 8 × 8 samples per pixel; `nearest` keeps texels as squares.
Difference and anaglyph pair the newest left with the newest right frame.

`npm run test:surface` (from `app/`) draws fixed pictures on the real GPU and compares them
with the CPU form: equal without scaling, within 1 of 255 for gain, gamma and scale. It
needs a display session, so it is not part of the unit suite; `surface-stages.test.ts`
covers the CPU form and `surface-engine.test.ts` the loop.

## Renderers {#renderers}

Source: `app/lib/surface/renderer.ts`

| Name | Draws with | When |
| --- | --- | --- |
| `webgl2` | One WebGL2 context for the whole window; each view gets its picture as an image bitmap | Normally |
| `2d` | The CPU stages and a 2D canvas, in the worker | WebGL2 is missing, or a lost context is not back within 2 s |

One context per view reached the browser's limit at five views. The inspector's `Drawn By`
names the renderer. A lost context keeps the last picture and redraws when it is restored.

## Coordinates {#coordinates}

Source: `app/lib/surface/coordinates.ts`

Overlays and pointer events use frame pixels: the picture is centered in its box at its own
aspect, and `framePoint` is the inverse of that placement.
