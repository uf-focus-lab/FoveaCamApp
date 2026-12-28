# Core integration tests

Standalone, numbered TypeScript programs that exercise the built `core` native
addon (Aravis, Vision, Pipe/Shm, Controller, Recorder, …) end to end — the
native-side counterpart to the app's `vitest` session harness. Each file is an
independent program with its own `main`; there is no test framework and no
shared runner state. They are numbered in rough historical/dependency order,
not by suite.

The fast CI gate runs them with `CI_FAST=1`, less those that `scripts/ci-skip.json`
lists; the full CI run flies all that need no rig. They are also the bench/rig tool: you run
the one you're working on (or the whole hardware-free sweep) by hand against a
freshly built addon.

## Running

1. Build the addon first (the tests load the compiled `.node` via the `core`
   package):

   ```bash
   cd core && make build
   ```

2. Run a test directly with plain Node — modern Node (>= 23.6, and the version
   this repo targets) **strips TypeScript types natively**, so no `ts-node` is
   needed:

   ```bash
   cd core
   node test/07-regression.ts
   ```

   > Ignore the `#!npx ts-node` shebang at the top of every test — run with
   > `node` (native type-stripping handles the types).

3. Or use the runner (`test/run.mjs`):

   ```bash
   cd core
   node test/run.mjs 07        # run 07-regression.ts
   node test/run.mjs 01        # a bare number matching several files runs all
   node test/run.mjs 01-frame  # pass more of the name to narrow
   node test/run.mjs           # run EVERY hardware-free test, report all failures
   node test/run.mjs all       # same as no argument
   node test/run.mjs --rig 01-frame  # a rig test: opens the real devices
   ```

   The runner never builds core and never runs the rig tests in its `all`
   sweep. It runs `<this node> <file>.ts` per test with a 3-minute timeout,
   keeps going past a failure, and lists every failure at the end. A real-time test that fails while
   the host withholds the processor, within the section that failed, exits with 75 and is flown
   again, 6 times at most; every flight is printed, and it never passes for that.

## The split: hardware-free vs rig-gated

A test that needs the physical bench says so in its header, right after the
license block:

```ts
// rig: live camera
```

The runner reads that line; there is no central list to keep in sync. Such a test
opens real devices, so the runner refuses it by name and skips it in a sweep
unless it is given `--rig`. Its first import is `./support/rig.ts`, which refuses
the same way when the file is started without the runner.

### Rig-gated — need the physical bench

These call `Camera.list()` on a **real** Aravis camera (no `enableFakeCamera`
fake) or drive the Teensy controller over a **real** serial port. They no-op or
fail with no hardware attached, so the runner excludes them from `all`. Today
these carry the tag:

| Test | Needs |
|---|---|
| `01-camera-capture` | live camera |
| `01-frame-grab` | live camera |
| `02-serial-protocol` | Teensy over a real serial port |
| `03-ArUco-detector` | live camera |
| `04-ArUco-detector-stream` | live camera |
| `05-calibrate-camera` | live camera |

### Hardware-free — run anywhere with a built addon

Everything else. Four families, all self-contained:

- **Fake-camera pipe/brick tests** — inject synthetic frames through the native
  `enableFakeCamera`/test-source hooks, then exercise the convert / undistort /
  fovea / scale / stereo / heatmap / composite / raw / compress / pair / flip
  bricks, SHM ring, fan-out, topology, and lifecycle/teardown paths (e.g.
  `11`–`38`, `41`, `54`).
- **Pure-algorithm tests** — no camera, no serial: projection, regression, KCF,
  IMM predictor, ring payload math, bayer channel order, mcap writer, recorder
  brick, MatView zero-copy vision (`06`–`10`, `31`, `37`, `39`, `40`, `42`–`44`,
  `48`).
- **PTY-serial controller tests** — open a pseudo-terminal `Device` against a
  scripted serial peer, **not** real hardware: reply handling, stale-reply
  floods, the open-time drain, close, hang-up, overflow and pipelining (`57`), decoding, the native link, the
  keep-alive and close (`58`), and the halt and disarm of an environment that
  ends (`126`).
  Tests `47`, `49`, `50` and `52` drive the firmware simulator
  (`test/build/fovea-fw-sim`, built with `cd test && make build`) for the
  handshake and lease, DAC quiescence, strobe idle levels and request
  pipelining.
- **Worker environment lifetime tests** — reader/writer constructors survive
  other workers exiting (`14`, `16`), and pending native async Vision work
  survives forced worker termination (`56`). Test `56` uses a child process
  with a 60-second watchdog because a native regression aborts the process.
  It checks 16 worker terminations with 128 pending success/error tasks,
  byte-correct async results in the surviving environment during/after
  teardown, ordinary Promise rejection, and natural process exit. It prints
  RSS samples as lifetime diagnostics; they are not a portable leak bound.
  Two further terminations synchronize inside a result `shape` setter and a
  Promise-resolution `then` getter. Throwing versions of both hooks must reject
  with the original error object in a live environment.

### Serial request lifetime under Electron

The numbered suite runs `57` against a scripted PTY. For the longer opt-in
regression, build the native addon and firmware simulator first, then run
from the repository root on macOS.

```bash
ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/Electron.app/Contents/MacOS/Electron --expose-gc core/test/fixtures/serial-electron.cjs
```

The simulator answers a million STATE requests with 16 in flight.
The test checks the replies and their `AsyncLocalStorage` context while forcing
GC every 512 requests. It requires a drained pending map and natural exit.
Set `FOVEA_SERIAL_TEST_ADDON` to an absolute path to test a preserved Electron
addon from the same runtime.

### Async worker teardown regression under Electron

The numbered runner automatically includes `56` in its hardware-free sweep.
Run the same child/watchdog fixture with the app's exact Electron runtime:

```bash
ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/Electron.app/Contents/MacOS/Electron core/test/56-async-worker-context-safety.ts
```

For a before/after check without overwriting the current build, set
`FOVEA_ASYNC_TEST_ADDON` to an absolute path to a preserved native `.node`
addon built for that runtime. The worker queues the actual
`Vision.gaussianAsync` API and blocks JS callbacks with `Atomics.wait`, then
the parent calls `Worker.terminate()` as soon as it receives the queue
acknowledgement. No camera/controller, timing sleep, or test-only native hook
is needed; both successful Mat conversion and native-error completion remain
pending during environment teardown.
