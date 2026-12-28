# The virtual core {#virtual-core}

> Source of truth: `test/virtual-core/`, `test/virtual/world.h`, `core/test/support/world.ts`.

A second build of the core addon for tests. A core test runs on it unchanged, with the real
firmware in the same process, in a virtual time that a busy machine cannot disturb: the same test
puts the same bytes on the wire and the same words on the DACs in every run.

- Build it in `core/` with `node scripts/make.cjs virtual`; only what changed is compiled again.
  The gate's `virtual-build` does so in its `native` tier.
- A test whose header says `// virtual` runs on it through `core/test/run.mjs`.
- `node test/virtual-core/js/run.mjs <test.ts>` runs any test on it and prints the digest of the
  wire and the DACs. `TRACE=<file>` keeps them, for `cmp`.

## What is virtual {#seams}

| Seam | Where | What stands behind it |
| --- | --- | --- |
| Clock and serial port | `HostClock::steady()`, `SerialOpen`, `SerialWrite` (`addon.cpp`) | The [stepped world](./motion-stream.md#virtual-time): firmware, wire, link and planner on JavaScript's thread |
| Threads | `stepped.h`, included before every core source | `std::thread`, mutexes, condition variables, sleeps, `yield` and `steady_clock` |
| JavaScript | `js/clock.mjs`, `stepped-worker.h` | Timers, `Date.now`, `performance.now`, `hrtime`. Every `Napi::AsyncWorker` works on JavaScript's thread between two passes, 5 ms after it was queued |

**One thread runs at a time, JavaScript's included, and time passes only when every core thread
waits.** A thread passes the turn on when it waits, sleeps, yields or finds a lock taken; threads
take turns in the order they were woken. Core threads read the clock and never move it. Time moves
when JavaScript has nothing left to do, waits in a native call, or burns it. A file it reads or
writes stops time until it is done; a socket or a child process does not, so a test that waits for
one is not repeatable. Nor does a core thread that blocks in the system: `40-recorder-brick` fills a
FIFO until a write blocks, so it stays on the shipped addon. A test in which no virtual time goes by
fails.

If a thread keeps the turn for 30 s of real time, or JavaScript waits 60 virtual seconds for
something that never comes or where no time can pass, the process ends and names each thread, what
it waits for and who holds that lock.

A test must not poll a clock in a loop, because the clock stands still while JavaScript runs. Use
`block(ms)` of `support/sim.ts`; a loop that polls gets an error that says so.

## Timed waits {#timed-waits}

Every timed wait and every `steady_clock` read of the core's own sources is virtual, since
`stepped.h` replaces the names. That covers the planner's inbox, exposure and port queues, async
iterators, `FIFO` with a timeout, the recorder's drain, `settled`, clock calibration, the IMM
predictor, trackers, `test-track`, `test-source`, `test-raw`, the pipe exerciser and the thread
meters. The build fails when a core source uses a means that is not taken over
(`raw-threads.cmake`): `std::async`, a shared mutex, a semaphore, a raw libuv request. What stays real:

| Wait | Why |
| --- | --- |
| `arv_stream_timeout_pop_buffer` (`Aravis/Stream.cpp`) and Aravis's fake camera | Threads and sleeps inside `libaravis`. A node that takes an image can use `test-source`, whose clock is virtual |
| `poll` in `ControllerLink.cpp` | Called with no wait; the world hands the bytes over first |
| `haltLast().wait_for` (`MotionStream.cpp`), `discardStaleInput`, `HostClock.cpp`, `Serial.cpp` | Not reached: they belong to the threads and the port that the world replaces |

## The world's verbs {#verbs}

`world` in `core/test/support/world.ts` is all that a test may do besides calling the core.

| Verb | Effect |
| --- | --- |
| `burn(ms)` | JavaScript holds its thread; everything else goes on |
| `camera(cam, { strobe, readoutUs })` | A camera's strobe after each trigger, and its readout |
| `wire(rule)` | Drops, corrupts, holds or refuses the next matching requests, replies or pushes |
| `stall(who, ms)` | Stops the host's threads, the controller's processor with its interrupts, or only its main loop |
| `skew(ppm)` | The controller's clock runs faster from now on |
| `controller()`, `controllerUs(hostNs)` | The firmware's queues and rail; its true clock |
| `log(from)` | Every frame that entered the wire, decoded, with its fate |
| `played(lane, atUs)` | What a lane's DAC held |

## What it cannot show {#limits}

The virtual core is not the addon we ship:

- The serial link and the planner are not threads. `rxLoop`, `discardStaleInput` and `Stream::run`
  never run, and the planner's searches and every `AsyncWorker` share JavaScript's thread.
- No two threads ever run at once, so there are no data races, no lock-order inversions under
  preemption and no lost wakeups between two instructions.
- `SerialWrite` always takes everything: no short writes, no full tty queue, no unplugging.
- Computing costs no virtual time but a set cost per clock read of the planner. Thread meters read
  no load.
- The host's 1 ms rounds keep their phase to the USB poll, so the clock estimate stays up to 0.7 ms
  off, within its own `errorUs`. Accuracy better than that is a wall-clock matter.
- One JavaScript environment only. No workers, no second controller, and no Aravis camera, so
  no node that takes a `camera` input, such as `multi-track` (`80-multi-track-links`).

These tests therefore stay on the shipped addon, in wall-clock time, nightly:

| Test | What it guards that the virtual core cannot |
| --- | --- |
| `36-stream-close-deadlock` | Lock order between a stream's fan-out and a close, under real preemption |
| `52-serial-pipelining` | A full tty queue and the transmit tail that drains by itself |
| `57-serial-lifecycle` | Stale input at open, a hang-up, an overflow and cleanup with requests in flight |
| `70-motion-stream` | The planner as a thread: its wakeups, its depth and its halt on close |
| `72-motion-sim` | The planner's real computing cost against a firmware that does not wait for it |
| `97-motion-stalls-sim` | A planner thread that sleeps while the link's thread goes on |
| `125-worker-churn` | Workers that load the addon while others end |
| `126-cleanup-order` | An ending environment that halts the mirrors and joins its threads |
