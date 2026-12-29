# The typed stream node graph

> Source of truth: `core/lib/Graph` (the engine), `core/src/Graph.cpp` (its one
> N-API file), `core/dist/Graph/index.d.ts` (the description's types),
> `app/orchestrator/graph.ts` (sessions' entry), `app/orchestrator/pipe-session.ts`
> (discovery), `app/lib/orchestrator/graph-contract.ts` (`nodeId`, the drawn topology).

## The declared graph {#description}

A session does not build and tear down producers. It applies a **description**, plain
data that names the nodes it needs, and the engine makes the running graph equal the
sum of all descriptions.

```ts
Graph.apply("manual-control", {
  nodes: {
    [warped]: { kind: "undistort", inputs: [convert], params: { homography: true }, output, expose: {} },
  },
  holds: [{ pipe: warped, maxHz: 60, by: "win/manual-control/display", port: "L" }],
  services: { "win/manual-control/display": { kind: "display", transport: "worker" } },
  labels: { "camera/24155467": "R" },
});
```

- **Reconcile.** Same id, kind, inputs, `output` and `expose`: the params are patched
  live; anything else replaces the node and what depends on it.
- **All or nothing.** A description that names an unknown kind, input, port, param or
  field, feeds a port a format it does not accept, makes a cycle, or whose build fails
  throws and changes nothing.
- **Ownership.** A node lives while an owner names it, or a live node or hold reads it.
  Two owners may name one node with the same spec; a different spec throws.
- **Teardown.** Applying `{}` ends an owner; the engine retires holds, then consumers,
  then producers. No session orders disposers. When the JS environment ends, every
  owner ends.
- **One declaration.** Owners that name the same node declare it identically, its ring depth
  included: a second depth is refused, not merged, because a merged depth would replace the
  running ring under its readers. The raw builders of `graph-nodes.ts` give every owner the
  depth of a capture burst, so a capture and a recording share one node.
- <a id="geometry"></a>**Camera geometry.** Camera geometry and format are read once per
  lease (`orchestrator/camera-geometry.ts`; again after a write of the pixel format). A
  graph change never talks to a camera unless it starts or stops one, so an edit does not
  wait on USB, and a camera that dropped off cannot fail the removal of a node.
- <a id="replacement"></a>**Replacement.** A node that anything else reads is replaced
  only by relinking every reader in the same apply; if a reader cannot be relinked, the
  apply is refused and changes nothing. The readers and what becomes of them:

  | Reader | On replacement |
  |---|---|
  | a node that names it as input | replaced too; a tracker moves to the new source and keeps its results |
  | a recorder tap | moves when the pipe spec is equal, else the apply is refused |
  | a port link (a pose, a measurement) | moves to the port of the same name, else refused |
  | a worker or a view reading its ring | gets the new ring (`inputsOf(by, moved)`, the pipe list); the old one reads as closed |
  | an iteration over a result node | refused: end the node first |
- **Expose.** A node has a shared-memory ring only with `expose`; without it, only
  nodes and recorders in this process can read it.
- **Holds.** A hold keeps a pipe producing for a reader outside the graph. `maxHz` is
  the rate its ring is written at; 0 is for a reader that taps the frames in process.
  `by` and `port` draw it as that service's input. The rates a pipe's readers state
  bound the [demand](./core-streams.md#demand) on its producers.
- **Services and labels** are only drawn: workers, controllers, recorders and trackers
  that run outside the engine, and the display names of nodes.
- **Params** are stated in full: a field left out has its default. `Graph.patch(owner,
  id, params)` steers one node without planning the graph; it returns false where only
  an apply can do it.

`Graph.apply` returns `{ id: { epoch, shmName? } }` of the owner's nodes, of the
pipes it holds and of every node it replaced. `Graph.report()` returns the live graph with its meters, for a slow
poll; after an owner ends it equals what it was before.

`app/orchestrator/graph.ts` is the only caller. `ownGraph(scope, owner)` ends the owner
when the activation drains; `releaseNodes()` ends the nodes of every owner before the
camera registry closes all cameras. In vitest a graph in memory stands in, planned by
the native engine (`Graph.check`), so a session's test asserts what it declared, needs no brick
fakes, and fails on what the engine would refuse. `acceptance/apps/every-app-opens.mjs` opens every
app on the real one, with synthetic cameras.

### Node kinds {#kinds}

A kind is one C++ file: its name, its ports with the formats each accepts, its params with
their types, whether they patch live, whether it follows a replaced source, and how to
build it, in one `Graph::Kind::Add`. `core/scripts/code-gen.cjs`, which every core build runs,
writes `core/dist/Graph/kinds.d.ts` from the registered kinds, so a description is
type-checked against the C++. The engine has no N-API and no list of kinds; its tests
(`test/stream-graph.cpp`, `test/stream-lifetime.cpp`) run under ctest without Node.

The kinds `kcf`, `hybrid`, `multi-track` and `target` make results instead of frames. The
session reads them by node id (`Tracker.tracker`, `Tracker.multiTracker`,
`Vision.targetDetector`); an iteration ends when its node does.

A `camera` node hands an open `Camera` to its readers and has no output of its own; the
[registry](./orchestrator-runtime.md) still opens and closes cameras.

## 1. Model

Every producing endpoint is a **node** with a unique **path-like id = its
output stream id**. `nodeId` (graph-contract) is the single spelling
authority — never inline the strings:

```
camera/<serial>                     raw source (native Arv stream)
camera/<serial>/raw                 UNPACKED 16-bit container tap (recorder src)
camera/<serial>/raw12p              PACKED verbatim wire payload tap, dtype U8
                                    (recorder src)
<sourceId>/zlib                     per-frame zlib compression sibling
                                    (the compress brick; `pixelFormat` gains
                                    `/zlib`)
camera/<serial>/convert             RGBA8 converted pipe
camera/<serial>/undistort           undistorted pipe (native remap)
camera/<serial>/undistort/fovea/<n> dynamic fovea crop pipe (crop of undistort)
camera/<serial>/undistort/slice/<name>  SESSION-owned named crop (same brick as
                                    fovea, outside the composed slot space)
<sourceId>/scale/<name>             reactive resize pipe (ScaleStream brick;
                                    nests under its source — that IS its input)
stereo/<name>                       two-input SGBM join (StereoStream brick;
                                    F32 disparity out — a root: a cross-camera
                                    join belongs to neither camera; its
                                    left/right edges carry the wiring)
camera/<serial>/kcf-multi           native multi-target KCF track stream
camera/<serial>/undistort/kcf       chained KCF on the undistort brick (§3.5)
camera/<serial>/detect              native marker detector stream
camera/<serial>/target              native calibration target detector, on raw frames
win/<windowId>/...                  window-composed nodes (kernels, …)
```

A node has **multiple named input ports but exactly one output**, typed by
the `StreamType` harness (`frame` with pixelFormat+dtype · `track` · `detect`
· `analysis` with a named schema). Shared resource bricks live under
`camera/`; window-composed nodes live under `win/<windowId>/` and tear down
with their window (`processes.md` §3). A format access modifier
(`@<PixelFormat>`) appears in the last segment only when a second
simultaneous format of the same stream exists.

**Edge rule:** wiring lives only on edges (producer → named input port).
The graph renders the PHYSICAL edge — e.g. a fovea node's id nests under
`/undistort/` (it crops undistorted space) but its physical input is the raw
camera stream (the native producer fuses map-ROI + remap in one pass), so the
edge is camera→fovea.

## 2. Transports

| Transport | What | Where |
|---|---|---|
| `native` | C++ thread → C++ thread, in-process | capture sink → converter |
| `pipe` | SHM seqlock ring, readable cross-process | converter/undistort/fovea outputs |
| `port` | worker_thread MessagePort | vision kernel results |
| `channel` | orchestrator↔renderer session channel | frame topics, telemetry |
| `js` | a result handled by JavaScript in the orchestrator | taps, solvers |
| `worker` | a result handled by a JavaScript worker | vision kernels |
| `sink` | consumes only | renderer views, recorder |

`report()` names each edge's transport: `ring` for a hold that reads shared memory, `js`
where either end runs JavaScript, else `native`.

### Control paths {#control-paths}

**No JavaScript runs between a sensor sample and the mirror command or recorded frame it
causes.** `jsControlEdges` (`app/orchestrator/control-path.ts`) walks back from every
`mirror-out`, `controller` and `recorder` and lists the `js` edges on the way.
`app/test/control-edges.test.ts` builds every app's declared graph without hardware and allows
none. JavaScript may read results for a display, for telemetry and in a calibration solver.
`OwnedGraph.tap(id, use, read)` is how: `read` gets a node's newest result, a busy loop misses
some, and the node never waits.

The graph shows only what is declared in it, so the test also reads the sources. Every file of
`app/modules` and `app/orchestrator` that taps a node, gives frames to a worker, iterates a
result stream or sends an `observe…` command from a window is on `JS_READERS`, with what for of
each such call; one more or one less fails the test. One
on whose result a mirror depends is `control` and has an entry in **`CONTROL_DEBT`**: app, edge, where it
happens, and until when it stays. The entry fails once its call is gone. What the test cannot
see is a reader that names a wrong use, or a measurement in a window's command of another name.

A **control node** (`core/include/ControlNode.h`) turns results into results on the thread that
brings them. Each input is one in-process link that keeps only the latest result; a replaced
source is linked before the old one is let go. A node being read cannot be replaced.

| Kind | Reads | Emits |
|---|---|---|
| `servo` | `track`, and the mirror pose linked to its `pose` port | the eye's own angle, by the law in `core/include/EyeServo.h`; no app declares one |
| `marker-servo` | the eye's `marker`, the wide camera's `marker`, and the linked pose | the eye's own volts or angle; [the law](../application/calibration.md#marker-servo) |
| `marker-aim` | the wide camera's `marker` | one angle for both eyes |
| `template-match` | needle and strip | `match`; [the kernel](./vision.md) |
| `vergence` | both eyes' `match`, and a `track` that may come and go while it runs | `steer`, both eyes' aims; [the law](../application/disparity-scope.md#control-law) |
| `mirror-out` | an aim, a track, or one `eye` of a `steer` | the same, to the lane [the lease](./controller.md#motion-lease) drives with it |

**`mirror-out` passes on nothing older than `maxAgeMs` (200)**, counted from the frame's own
stamp: the eye holds and the node's fault says `stale` until a fresh sample comes. When nothing
at all arrived for that long, and for twice the time between the last two aims, its state is `starved`.

**SHM pipes** are the frame backbone: a C++ publisher thread owns the
seqlock/memcpy off the JS loop; `PipeSpec` declares format/dtype/dims/
`bytesPerFrame` up front (no shape inference). Correctness invariants: the
seqlock uses both acquire/release fences (V8 — a torn frame can validate
cleanly on ARM64 without them) and slot metadata is copied inside the
validated window (V9). Dynamic pipes (fovea) allocate a **max-footprint
ring**; each frame carries its own active w/h (+ crop origin), and every
re-advertise of a dropped id bumps its **epoch** so consumers detect reuse and
reconnect. Advertising a live id with a different spec throws, and a disconnect
names the epoch it connected, so a stale consumer never releases a newer epoch
(`core-pipe.md#epoch`). Ring layout v6 records each slot's active bytes, so a
read copies only the active frame (`core-pipe.md#sizing`). Consumers **reuse pre-allocated buffers** from a transfer pool —
never per-frame allocation.

## 3. Bricks

Each brick is a [node kind](#kinds).

| Brick | Impl | Output |
|---|---|---|
| camera source | Arv stream thread (`core`) | raw frames (native) |
| converter | `ConverterStream` — one thread per (camera × format) | `camera/<serial>/convert` pipe |
| undistort | `UndistortStream` — remap maps built natively at attach from the persisted calibration | `camera/<serial>/undistort` pipe |
| fovea crop | `FoveaStream` — a ChainedStream taking a plain ROI crop of its upstream brick's frames (the undistort brick, or convert for raw crops); undistortion happens ONCE upstream and N foveas share it | `camera/<serial>/undistort/fovea/<n>` pipe |
| scale | `ScaleStream` — ChainedStream `cv::resize` with reactive params (`ratio`/`dwidth`/`dheight`/`dsize`); out dims recomputed per frame from the active input dims; origin forwarded unscaled | `<sourceId>/scale/<name>` pipe |
| stereo (SGBM) | `StereoStream` — the first TWO-input chained brick: SGBM over a left/right tap pair (latest-wins; ticks on left arrivals), F32 disparity out in left-frame coords; parked unless demanded (the on-demand SGBM view) | `stereo/<name>` pipe (F32) |
| compress | `CompressRunner`/`CompressBinding` (`CompressStream.cpp` — no class named `CompressStream`) — taps any frame brick, republishes each frame as an INDEPENDENT zlib blob (seekable) into a `/zlib` sibling pipe; ring-v5 `payloadBytes` carries the variable length. Driven by the app-level `record_compression` setting: under `"zlib"` the generic recording facility (`raw-recording`) routes ALL its raw streams here; multi-fovea keeps per-stream toggles that gate WHICH streams use it. Its input is a queue of 8 that never blocks the producer: a frame shed from it is reported to the recorder as `droppedUpstream` | `<sourceId>/zlib` pipe |
| KCF tracker | native thread, latest-frame-wins; a CHAINED variant (`camera/<serial>/undistort/kcf`) tracks the undistorted view on its own thread | track results (async generator + meter) |
| marker detector | kind `marker` (native); `detector.stream` where only a solver reads it (Intrinsic) | detection sets |
| target detector | kind `target` (native, `core-frame-bricks.md#target`) | the calibration target's named dots |
| vision kernels | per-session `worker_thread` (`vision-worker.ts`), dispatched by kind | results + derived frames over MessagePort |

Producers are **consumer-gated**: a pipe with zero connected consumers parks
its producer thread (refcount on the broker's connect/disconnect); production
resumes on the next connect. Consumers also state the rate they can use, and
display-only chains run no faster ([demand](./core-streams.md#demand)). Camera exclusivity, lease refcounts, and the
gate all live in the orchestrator broker — workers and renderers only ever
receive segment names.

## 4. Consumption

- **Views:** `usePipeView(pipeId)` hands the ring to the window's
  [frame surface](./frame-surface.md), which draws it in a worker.
- **Renderer measurements:** `usePipeHeld(pipeId)` hears of every frame; the
  [surface worker](./frame-surface.md#protocol) keeps the pixels.
- Both find the advert in the `pipes` session state, `connectPipe` once for a handle, reconnect
  on epoch bumps, clear on close, and release exactly the handle (epoch) they connected,
  including one that lands after a newer bind. Pipes appear and disappear at runtime.
- **One-shot:** the composable capture facility (`capture-helper.ts` →
  `capture-node.ts`'s capture worker) reads a held pipe's latest SHM slot
  on demand — pinned to the latest seq at read time, so a steer-then-capture
  pass can never grab a pre-steer frame; a read timeout fails the pass loudly.
- **Workers:** vision workers SHM-read pipes directly (reader addon path
  passed by the host) — read-only; the broker/gate stays orchestrator-side.

## 5. Discovery

The `pipes` session publishes every pipe that has a ring, with its epoch, after each
applied description, and connects renderers to them by channel
([broker](./pipes.md#pipe-session)). Renderers cannot declare nodes.

## 6. Observability

`graph-topology.ts` folds `Graph.report()` and the meters of JS services into `PerfSnapshot.graph` on the same
1 Hz profiler poll — exact `bytesPerSec` from bytesTotal deltas per
(id, epoch), and one sink per pipe for readers the graph does not name
(`<pipeId>/consumers`). Meters are keyed by node id where pipe-backed (`metering.md`). The
profiler's graph panel renders it with layout keyed on (id, epoch) membership
— stats refreshes never move nodes; composition churn re-layouts
(`app/src/profiler/GraphPanel.vue`). A renderer-side derivation
(`graph-view.ts deriveTopology`) remains as fallback for an orchestrator
without the builder injected.
