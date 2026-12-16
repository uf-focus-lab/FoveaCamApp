# Periodic execution benchmark

The optional `firmware/src/PeriodicBenchmark.cpp` sketch measures the actual
Cortex-M7 DWT cycle counter. Build it with:

```sh
cd firmware
pio run -e teensy40-benchmark
```

This command only compiles. The sketch has no `Board::init`, MEMS enable, SPI
transmit, camera configuration or capture calls. Running or uploading it is a
separate operator action. No measured timings from this standalone sketch are claimed here; capture-loaded measurements are reported separately below.

The sketch prints CPU clocks, compiler version, period (100003 us), table size
(2048), and min/median/p95/max cycles for 2048 absolute-phase evaluations per
case. It warms the code and RAM2 table before each case. Two distributions
are emitted: interrupts masked only around each timed invocation, and
interrupts enabled. The enabled case measures background Arduino/USB interrupt
interference on that sketch; it is not the application's capture workload.

The candidates are H=8,16,32 harmonic recurrence and the production compact
LUT segment/interpolation implementation in `UniformTrajectory.h`. Recurrence
is reseeded with sinf/cosf of each absolute phase, followed by recurrence over
harmonics. It never advances phase by callback count. The table contains the
H=32 reference curve sampled at exactly the rounded uniform timestamps.

`evaluate` times the candidate evaluator and an observable checksum. LUT
already returns four uint16 channels; recurrence returns x/y. These evaluator
columns consequently describe different intermediate representations.
`compose-encode` provides the useful end-to-end CPU comparison per eye:
recurrence evaluates x/y, applies an explicit benchmark affine map, splits
voltages about a 90 V bias, clamps/quantizes four DAC channels using the host
voltage conversion convention, then encodes the actual AD5664R A/B/D/C words.
LUT performs lookup/interpolation and the same four-word encoder, because
calibration/composition/quantization are already represented in its samples.
The affine map is a stated benchmark workload, not a model of the user's
nonlinear calibration. No nonlinear calibration is deployed to the MCU.

Cycle readings include timer barriers, branching and checksum overhead. No
empty-loop subtraction is applied. A compiler barrier retains all four
encoded words. SPI edge generation, queueing, USB requests, marker crossings,
exposure latching and dual-eye scheduling are excluded. Capture-loaded
worst-case service latency, cache misses, transport commit latency, output
jitter and correctness against the host-calibrated waveform still require
measurements on hardware before selecting an output cadence or driver.

Deterministic math verification without hardware:

```sh
/usr/bin/clang++ -std=c++20 -Ilib test/uniform-trajectory.cpp -o /tmp/uniform-trajectory
/tmp/uniform-trajectory
cmake --build test/build --target fovea-fw-sim fw-sim-check -j 4
(cd test && ./build/fw-sim-check)
```

The math test checks odd/non-divisible and full uint32 periods, one through
2048 samples, rounded boundary selection, the closing wrap segment, and
quantized interpolation against a double reference. Firmware simulation checks
both legacy and compact independent lanes, different periods, marker overlap,
STOP/reset, same-epoch replacement, compact slot limits and legacy coexistence.

## Paired production commits and exact deadline math

The production loop now evaluates every active trajectory against one sampled
MCU time, composes the selected eyes into one target pair, commits it once,
and only then processes markers. An armed eye contributes phase zero; a
stopped eye retains its held position; finite playback retains its existing
phase-zero final position. A MEMS recovery refresh joins that paired commit
while trajectories run, rather than writing the previous pair first.
`Streams::drive` publishes its capture-visible pair through a synchronous
hook inside the final APPLY falling-edge critical section: both lane GPIO
stores complete, the pair is published, and only then are interrupts restored.
Exposure interrupts before that edge see the previous pair; the first pending
interrupt after the edge sees the new pair. Only the final edge's critical
window grows by this bounded publication, not the entire transfer. No asynchronous commit or cancellation lifecycle
has been introduced.

The GPIO-decoding simulator measured two continuously changing eye lanes:
prior behavior issued eight 24-bit words per eye per writing loop; paired
behavior issues four. One observed run counted 722 writing loops / 5776
words per eye before and 1134 loops / 4536 words per eye after. This is a 50%
reduction in per-loop bus words. Host loop throughput and elapsed simulator
times are not MCU timing measurements. `busstats reset` / `busstats report`
provide per-loop counts; `fw-sim-check` asserts exactly four words per eye.

`PeriodicDeadline.h` separately computes absolute grid points as
`epoch + cycle * period + round(index * period / count)`. `window()` selects
the newest due point and first strictly future point directly from elapsed
time. Obsolete points are skipped, with no callback-count phase, catch-up
burst or `now + interval` re-anchoring. It handles armed runs, independent
epochs, long delays and crossing the 32-bit micros() boundary. This helper is tested
and compiled by the timing sketch; it does not select the live output cadence
or establish a hardware commit deadline.

```sh
cmake -S test -B test/build
cmake --build test/build --target paired-commit-boundary paired-commit-state uniform-trajectory fovea-fw-sim fw-sim-check -j 4
./test/build/paired-commit-boundary
./test/build/paired-commit-state
./test/build/uniform-trajectory
(cd test && ./build/fw-sim-check)
```

## FlexIO and DMA preparation

```sh
pio run -d firmware -e teensy40-flexio-prepare
```

This opt-in standalone sketch uses the installed FlexIO_t4 library and actual
Board pin map: left CS/SCLK/MOSI 2/3/4 maps to FlexIO1 D4/D5/D6; right
9/12/11 maps to FlexIO2 D11/D1/D2. It checks two timer and two independently
DMA-routable shifter reservations per controller, prints request assignments,
and releases the reservations. It constructs independent, 32-byte-aligned
RAM2 transmit/receive buffers for each eye, packs the four real AD5664R
24-bit A/B/D/C words, performs cache maintenance and inspects per-frame RAM
DMA descriptors. Each descriptor has one 32-bit memory beat carrying one
24-bit word. Descriptors are deliberately unlinked: automatic four-word
chaining would not provide the required per-frame SYNC-high gaps.

The sketch performs no board initialization, pin mux, peripheral enable,
DMAChannel allocation, DMA arming or bus transmission. It can inspect this
preparation on an operator-selected device later; this change only compiles
it. It is preparation, not a hardware DAC transport backend.

The installed FlexIOSPI supports 24-bit words and DMA, but its high-level
begin path mandates a mapped MISO pin and replaces pad controls; the DAC buses
have no MISO. Its asynchronous interface lacks a public abort/drain contract,
a coordinated dual-controller start and a per-word GPIO SYNC sequencer. These
prevent treating a successful library compilation as a qualified driver.

Before selecting FlexIO/DMA, the implementation must demonstrate:

- Four separate 24-clock, mode-1 SYNC-low frames and all required SYNC-high,
  setup/hold and inter-frame margins on both buses, with the final C APPLY
  edge aligned and drained before publishing positions or firing markers.
- Independent DMA resources and cache-owned buffers under real capture load;
  no underruns, overruns, premature completion or stale RX cache data.
- Stop, disable, clock reset and retune cancellation with generation checks
  that prevent a prior transfer or callback from committing after cancellation.
- Preserved board pad controls, measured inter-eye skew, worst-case service
  latency and output jitter, and cable signal integrity at the chosen clock.

Production remains the 10 MHz GPIO driver. A 20 MHz setting requires separate
scope qualification; neither it nor DMA is enabled by this work.

The terminal-endpoint regression test advances the real firmware through a
manual simulation clock. It checks exact `P-1` and `P` target publication,
legacy wrap compatibility, a cycle crossing the 32-bit `micros()` boundary,
independent opposite-eye playback, a marker exposure crossing reset, and
same-epoch replacement retaining the retired capture's original identity:

```sh
cmake -S test -B test/build
cmake --build test/build --target terminal-trajectory -j 4
./test/build/terminal-trajectory
```

The ordinary simulator continues to use its steady clock; only this native
test enables the deterministic clock seam.

For an existing firmware build tree, the current `file://../lib` dependency is
a copied PlatformIO cache. After changing shared protocol headers, refresh that
generated copy before rebuilding so the device advertises the matching protocol:

```sh
cp -R lib/. firmware/.pio/libdeps/teensy40/lib/
pio run -d firmware -e teensy40
```

A first build installs the dependency normally. These commands only compile;
they do not flash hardware.

## Foreground query fairness and passive timing diagnostics

Production keeps its existing absolute-phase LUT evaluator and synchronous
10 MHz paired APPLY. While trajectories or captures are active, the foreground
RX service yields after one explicit passive query or 64 input bytes. A handled
state-changing/unknown packet latches full draining of the original availability
snapshot; UPDATE and START/STOP batches therefore keep their motion-coalescing
semantics. Idle query throughput remains unchanged. The passive whitelist and
limits are in `SerialService.h` and the serial protocol spec. Single handlers,
serial replies/SYN writes and interrupts remain unbounded in elapsed time.

Two build-only A/B environments add identical `FOVEA_TRAJECTORY_TIMING`
instrumentation: `teensy40-timing` (bounded active reads) and
`teensy40-timing-unbounded` (pre-change RX drain). Normal `teensy40` compiles
these diagnostic hooks away. None of these environments selects a fixed output
cadence, increases SCLK, or arms a timer/DMA engine. Protocol version remains
2.5.0 because no wire layout changes; identify measurement images by HEX hash
and the RX mode in the report.

One measurement window resets on the first whole-run START. An independent eye
joining or an atomic replacement retains it. Armed pre-position evaluations and
commits are counted separately. Actual APPLY timestamps are latched using DWT
inside the existing final paired APPLY critical section; aggregation occurs
after the bus returns. Sample age starts just before reading the absolute phase
clock. The statistics separate paired evaluations, changed-pair commits and
coalesced no-ops, plus handler/TX maxima and bus preparation versus post-encoding
cost. Post-encoding includes setup, GPIO transmission, publication and interrupts;
it is not pure wire time.

After both lanes stop and pending captures drain, exactly ten existing LOG
packets tagged `TT1 w=<window>` report the frozen window, at most one per service
pass. There is no periodic logging while scanning. INFO or VERB logging must be
enabled; a suppressed report waits. Every line carries the window ID, and a
nonzero `dropped` count identifies a frozen report overwritten before draining.
Require a complete set of ten lines from one window when comparing runs.

Cycle distributions report count/min/max/sum and 16 histogram buckets, with upper
bounds `2^8` through `2^22` CPU cycles and then infinity. Convert using the
reported CPU Hz; histogram-derived quantiles are bucket bounds, not exact p95.
Intervals spanning a whole DWT wrap are counted as `long_gap` and omitted instead
of aliasing them into a short cadence sample. Both diagnostic images add the same
instrumentation overhead, so diagnostic throughput is not a production capacity
claim. Hold scan profiles, calibrated aim, CPU clock, LPF/bias, camera load and
read-only request load constant for A/B measurement.

The deterministic native foreground experiment runs the real firmware handlers,
trajectory playback and capture engine with explicitly synthetic costs (2 µs per
received byte, 7 µs per handler and 10 µs per service pass). Its 256-query
`SYS_INFO` flood reduces the modeled worst playback/capture service gap from
4874 µs to 29 µs, while paired marker snapshots, independent periods and backlog
STOP/disable remain correct. Those are workload-model results, not MCU timings.
The unchanged full firmware simulator check also retains its C4 cancellation and
D1–D3 batching/order guarantees.

## Observed capture-loaded v2 comparison (2026-11-13)

A matched v2 diagnostic campaign ran quiet/load windows on each firmware image,
with identical scan profiles, phases, gains, exposure windows, decoder/rectify
settings, targets and center voltages. Both loaded windows completed 6,016
read-only System.Info queries in 188 bursts over about 20.08 s. Each of the four
TT1 windows has all ten records, consistent histogram totals, no dropped report
and no excluded long interval. The original pre-v2 preliminary window is not
included.

| Observed timing | Unbounded RX | Bounded active reads |
| --- | ---: | ---: |
| Quiet maximum APPLY interval | 24.747 µs | 24.872 µs |
| Loaded mean APPLY interval | 19.333 µs | 19.376 µs |
| Loaded maximum APPLY interval | 169.655 µs | 31.255 µs |
| Loaded intervals >27.307 µs | 1,334 / 1,036,123 | 528 / 1,033,814 |
| Loaded intervals >54.613 µs | 171 | 0 |
| Loaded maximum sample→APPLY age | 21.345 µs | 21.417 µs |

The observed loaded maximum gap decreased by 81.6%, while average cadence,
sample-to-APPLY age and bus means changed little. This is evidence of a smaller
rare inter-commit tail under the tested controlled reads, not a fixed cadence or
arbitrary-load hard bound. Histogram p99.9 locates only the buckets
(27.307, 54.613] µs unbounded and (13.653, 27.307] µs bounded. Bus postencode is
not pure wire time.

The bounded running-end snapshots each reported 1,500 OK capture outcomes with
zero timeout/busy/other/unmatched outcomes. The unbounded loaded snapshot had
1,497 OK, one timeout and two unmatched R frames. These finite-window counts do
not establish a general reliability guarantee. No physical optical smoothness,
QR pitch uniformity or mirror transfer function was measured by this campaign.
One quiet/load pair per image was run in unbounded-then-bounded order, without
repeated/randomized trials; production excludes diagnostic overhead.

The generated
`campaign-context.json` and `proof-file-hashes.json` pin logs, measurements,
window copies, firmware/source manifest and parser/plotter artifacts. Protocol
remains 2.5.0; waveform, exact knee/reset, 10 MHz GPIO configuration and
absolute-phase evaluation remain unchanged.
