# serial protocol — firmware handler behavior

The wire format (COBS framing, packet header byte layout, Method/Property tables,
`Sequence` semantics) is the CONTRACT and lives at `lib/Protocol/Protocol.h` +
`lib/Protocol/Packet.h` — that is the authoritative source, not this file. This
spec records the FIRMWARE-side runtime behavior in `firmware/src/Protocol.cpp`
that isn't visible from the wire headers. Version history: `lib/Protocol/Version.h`.
The code carries `// spec:` pointers.

## fire-and-forget {#fire-and-forget}

`Sequence == 0` marks a fire-and-forget request: the firmware performs the action
but sends NO ACK/FIN/REJ. `Protocol::send()` short-circuits on `seq == 0` (only
applies to responses routed through that helper — LOG SYN pushes bypass it
entirely). Used by high-rate MirrorStream updates (multi-kHz — see
[rate limits](#rate-limits)); never queued behind an awaited request
([pipelining](#pipelining)).

## two-phase actuate/trigger {#two-phase}

`Command::Actuate` and `Command::Trigger` are two-phase: an immediate ACK, then a
FIN after a timed delay, instead of blocking in `delayMicroseconds()`.
`Protocol::tick()` (called from `loop()` alongside `Streams::tick()` /
`Capture::tick()`) advances the completion timers and emits the FIN when
`now >= due`. Only ONE of each may be in-flight at a time — an overlapping second
request is REJected instead of silently queued (it matches the physical constraint
that a second request cannot arrive until the first's delay elapses). Callers
wanting overlap use `CMD_STREAM`.

Pending actions are cancelled (REJected) on `System::Disable`.
Both are REJected while a trajectory runs ([trajectory](#trajectory)): it owns
the DAC and the trigger lines.

## pipelining and in-flight limits {#pipelining}

**Short answer: no command waits for the previous command's ACK.** Requests are
pipelined: any number can be in flight, each one is matched to its response by
`Sequence`, and a seq-0 stream UPDATE is written at once, never behind an
unanswered request. That was already mostly true of the native transport before
board V0.1. What actually limited the link were rate floors, a stream "fairness"
deferral, and how a burst larger than the kernel queue failed. Each hop is
described below, with what was true before the V0.1 work and what is true now.
Symbols are named rather than given as line numbers, which drift.

### hop by hop

| Hop | Before (d238edd) | Now |
|---|---|---|
| JS `Controller` (`app/orchestrator/controller.ts`) `set`/`get`/`frame`/`StreamHandle.update` | Each call writes synchronously through the native `Device` and returns its promise. Nothing queues on an ACK. Only `ready` awaited its four config requests one by one, costing 4 RTT at connect. | Same, and `ready` writes disable, bias, LPF and log level back to back with `Promise.all`. Wire order is the call order, so Enable(false) still lands before Bias. |
| native `Device` (`core/src/Controller.cpp`) `DeviceObject::send` | Registers a `PendingRequest` (keyed by seq, with its own ACK/FIN futures), writes it, and returns. Nothing waits. | Unchanged in shape. `sequence()` now skips values still pending, because a 16-bit wrap could otherwise overwrite a parked two-phase or zombie entry and hand its late response to the new request. |
| shared `SerialWriteSeam` (same file) | One mutex held for one non-blocking `::write`, never across a wait. A short write was tailed, but the tail only flushed on the **next** write, so a lone request could sit half-sent until the 30 s sweep. A frame that could not start was dropped, and for a request the synchronous throw was **eaten**: the still-live `PendingRequest`'s destructor cleared the pending JS exception, so the caller got a bare `undefined`. Measured against the sim with the pre-change build: a 3000-request burst into a frozen device gave 860 promises and **2140 `undefined`**. | Two write policies. **Reliable** (ACK-backed requests): a full kernel queue appends the whole frame to the seam tail (`kTailCap` = 256 KB), and the rx thread polls `POLLOUT` while the tail is non-empty and drains it (`drainTail`). The same 3000-request burst now gives 3000 promises, all fulfilled in order. Past the cap, or on a hard fd error, the request's own promise **rejects** ("TX queue full"), so a failure is never silent. **LatestWins** (seq 0): a frame that cannot start is dropped and counted in `txSoftFail` (the governor's backoff signal). A LatestWins frame never overtakes a queued request. |
| rx thread `DeviceObject::rxLoop` / `handleRawPacket` | `poll` + `read` of 256 B chunks, COBS-decode, match by seq, then dispatch the settle task to the JS thread. Retirement happened after the dispatch, so `inFlight` could briefly count a settled request. | The entry is retired before the dispatch. The pending sweep runs on every wake (it limits itself to once per second) instead of only on idle timeouts. |
| POSIX fd (`core/src/Serial.cpp`) | `O_NONBLOCK`, raw 8N1, no `tcdrain`, one `write` per frame (no coalescing). `cfset*speed(115200)` was given the integer rather than `B115200`, which fails with EINVAL on Linux. That was harmless: see below. | `B<rate>` constants. Still no coalescing: each request is one URB, which is cheap on high-speed USB. |
| native MirrorSink gate (`MirrorSink::push`) | **Fairness reserve ON** (`fairnessMs` 5, `maxDeferMs` 100). While any request had been pending for 5–100 ms, every native stream UPDATE was dropped. In trigger-sync capture a two-phase `CMD_FRAME` waits exposure-long for its FIN almost continuously, so the mirror stream was starved behind it. Hard 1 ms floor (`kMinIntervalNs`), 1 kHz ceiling. | Reserve **OFF by default** (`fairnessMs` 0 means off) and still settable. On a FIFO, full-duplex link a request is already on the wire, or queued ahead of every later frame, when it becomes pending, so updates written after it cannot delay it or its response. The floor is now `minIntervalUs`, default 200; see [rate limits](#rate-limits). |
| firmware `loop()` (`firmware/src/Firmware.cpp`) | Each iteration drains every byte `Serial.available()` reports, and each handler (`Protocol.cpp`) answers synchronously from inside `handle()`. Stream UPDATEs only stage the target. `Streams::tick()` commits the latest one to the DAC once per iteration, so a burst coalesces and the last one wins. | Idle batching is unchanged. While a trajectory is armed/playing or capture work is pending, explicit passive reads yield after one completed packet or 64 decoded-input bytes. Once any state-changing/unknown packet is handled, the remainder of the **original availability snapshot** drains without intermediate playback, preserving UPDATE coalescing and queued START/STOP cancellation. Newly arriving bytes do not extend that pass. |

The passive-read whitelist is empty-payload GET of `SYS_INFO`, `SYS_VERSION`,
`SYS_ENABLE`, `SYS_TIMESTAMP`, `CFG_LOG`, `CFG_LPF`, and `CFG_BIAS` only.
`GET CMD_FRAME` starts a capture and is never treated as passive. Partial COBS
frames survive service passes. This bounds passive decode/handler work between
playback/capture ticks, not elapsed execution time: a single handler, synchronous
reply/SYN write, or interrupt can still delay service. Mutation batches retain
their previous full-snapshot behavior. There is no new fixed DAC update rate,
phase accumulator, catch-up burst, or change to the configured scan epoch.

### Mirror filter policy

The shared mirror driver uses the 120 Hz setting. The host sends `CFG_LPF`
after disable and verifies the acknowledged value before publishing a controller.
Firmware rejects changes while enabled, during a reserved visit run or for a
value other than 120. Multi Tracking reads the setting back before arming.
An older controller reporting a wider setting must be disabled and idle before
the host restores 120 and confirms the readback. A failed check inhibits motion.
This value reports the configured clock ratio. It does not measure the filter
response or establish either mirror's mechanical limits.

### the in-flight limits that do exist

These limits are physical or firmware-level. None of them is an ACK wait in the
transport. Each is enforced by a fast REJ, not by blocking:

- **One Actuate, one Trigger in flight** (`HANDLE_SET(Command::Actuate)` /
  `(Command::Trigger)`, [two-phase](#two-phase)). An overlapping request is
  REJected.
- **CMD_FRAME**: at most one pending frame per stream ("Stream already has a
  pending frame request"), and 1 active + 8 queued in total (`Capture.cpp`
  `QUEUE_CAPACITY`). The host `RoundRobinFrameScheduler` (`scheduler.ts`) keeps
  to both: one request per stream (`activeStreams`), and `maxInFlight` ≤
  `FRAME_QUEUE_CAPACITY`. Requests on *other* properties are not affected by a
  pending frame.
- **v1 firmware only**: `ControllerNode.ensureV1Loop` (`controller-node.ts`)
  runs one awaited `actuate()` at a time, because v1 has no streams and
  REJects an overlapping Actuate. On v2 every input is a fire-and-forget
  stream.
- **Blocking firmware handlers**: `System::Enable` holds the loop for about
  1 ms (rail settle `delay(1)`) plus the MEMS init words; `System::Reset`
  SOFT/HARD waits 100 ms and then reboots. These run on connect, disconnect
  and recovery only.
- **Device→host back-pressure**: a firmware `Serial.write` stalls only if the
  host stops reading. The rx thread reads continuously.

### transport: USB CDC, not a UART

The Teensy 4.0 is a 480 Mbit/s high-speed USB CDC-ACM device. The "baud"
(115200 in `SerialOpen`, `Serial.begin(115200)`) is a no-op: bytes move at USB
speed. Nothing may assume UART timing such as 87 µs per byte at 115200. Never set
134 baud, which Teensy treats as "reboot to the bootloader". What a packet costs
is per-packet latency, not bits:

- **Wire size:** a CMD_STREAM UPDATE is 4 B header + 18 B payload, plus 1 B COBS
  overhead and a 0 delimiter, for **24 B**. A payload-less GET is 6 B, and a
  Timestamp ACK is 14 B. 5 kHz of UPDATEs is 120 KB/s, about 0.2 % of
  high-speed USB.
- **Host→MCU:** one bulk OUT transfer per `write` (512 B max packet),
  scheduled within one 125 µs microframe.
- **MCU→host:** Teensyduino's `usb_serial` coalesces TX until its flush
  timer (about 75 µs, `TRANSMIT_FLUSH_TIMEOUT`; not checked against the
  installed core), then the next IN token. A pipelined burst of responses
  shares USB packets.
- **RTT:** derived as about 0.15–0.5 ms on hardware. Not yet measured on the
  V0.1 rig; `Device.stats.ackRttMs` reports it live. In the simulator (pty, 50 µs
  loop sleep) it measures 0.16–0.28 ms.

### measured / derived per-packet cost

- **Host + sim, pipelined** (core test `51` §1): 128 GETs issued back to back take
  about 1.5–3.5 ms, against about 21–36 ms awaited one at a time. That is about
  12–25 µs per request of host and simulator handling, against one RTT each.
  `fw-sim-check` stage D (wire-level, no core addon): 128 GETs pipelined take
  about 1–4 ms against about 23 ms sequential. GETs issued behind a pending
  two-phase FRAME ACK about 0.2–0.4 ms later, while that FRAME's FIN arrives at
  about 60 ms.
- **Firmware per UPDATE** (derived for a 600 MHz Cortex-M7):
  - The byte loop costs 24 × `Serial.read()` at about 60–100 cycles each, so
    about 2.4–4 µs.
  - COBS RX, the XOR checksum, two small heap copies (`RX::pop`, `RawPacket`),
    `inflate` and `Streams::update` add about 0.5–1 µs.
  - That gives **about 3–5 µs per UPDATE packet**. A bulk `Serial.readBytes`
    would cut the byte loop several-fold; this is a possible firmware
    follow-up, not needed for the limits below.
- **DAC commit** (once per loop iteration, latest-wins):
  - Old bus: 9 words × 32 clocks at 2 MHz is 144 µs, so **about 150 µs**.
  - V0.1 dual-bus driver: 4 frames × 24 clocks per device, with both buses
    concurrent, is 96 clocks: **about 10 µs** at 10 MHz and about 5 µs at
    20 MHz.

### rate limits {#rate-limits}

The firmware loop can sustain one DAC-committed update per
`decode + commit + loop overhead`:

| DAC bus | per committed update | sustained ceiling |
|---|---|---|
| 2 MHz shared (old) | 4 + 150 + 1 µs | about 6.4 kHz |
| 2 × 10 MHz (V0.1 default) | 4 + 10 + 1 µs | **about 65 kHz** |
| 2 × 20 MHz | 4 + 5 + 1 µs | about 100 kHz |

Anything faster than the loop rate is not an overload: UPDATEs coalesce, and only
the newest target is committed. So the host-side floor protects loop *duty*, the
share of the MCU loop spent on updates, which sets the timing jitter of
`Capture::tick`, `Protocol::tick` and the strobe path:

- **Floor = 0.2 ms (5 kHz)**: `STREAM_MIN_UPDATE_INTERVAL_MS` (JS gate) and
  `GovernorParams::minIntervalUs = 200` (native gate). At the 10 MHz bus that is
  5 k × 15 µs ≈ **7.5 % duty**, half of what the old 1 kHz × 150 µs (15 %)
  cost. Even on the old bus, 5 kHz only coalesces. Tunable:
  `Controller.streamMinIntervalMs` is read live by the JS gate and handed to
  native sinks as `minIntervalUs` at creation, and `MirrorSink.setGovernor({
  minIntervalUs })` sets the native gate directly.
- **Governor** (`GovernorParams`): `ceilingHz` 5000 (= 1 / floor), `stepHz` 125
  (halving from the ceiling recovers in about 20 evaluations ≈ 2 s, as with the
  old 25 Hz step from 1 kHz). `floorHz` 60, `evalMs` 100, `outqLow`/`outqHigh`
  256/1024 B and `rttInflation` 2 are unchanged. It still halves on any
  `txSoftFail`, outq or RTT-inflation signal, which now includes Reliable
  request queueing, so it still protects the device under USB back-pressure.
  Its ceiling is not the bottleneck: the session lowers it to the producer's
  `prediction_rate_hz`.
- **What still caps the rate in practice:**
  - The producers. JS pacers tick on `setTimeout(1)`, so JS inputs run at
    ≤ 1 kHz.
  - The app's `prediction_rate_hz` clamp (60..1000, `app/lib/config-schema`)
    bounds the native IMM → compose → sink path.
  - Raising that clamp toward the 5 kHz floor is an app-level follow-up. The
    link and the firmware now allow it.

### tests

- `test/fw-sim-check.cpp` **stage D** (runnable, no addon): checks the firmware
  side of pipelining.
  - N requests are answered in seq order at about one RTT.
  - seq-0 UPDATEs interleaved with requests stay silent, and the last one wins.
  - Requests behind a pending two-phase FRAME are not held until its FIN.
- `core/test/52-serial-pipelining.ts` (core `Device` against the sim, which is
  frozen with SIGSTOP so in-flight counts are deterministic):
  - `stats.inFlight === N` while the sim is frozen, and all N resolve in seq
    order at about one RTT rather than N.
  - Fire-and-forget does not wait behind a pending GET or a two-phase FRAME.
  - A burst past the kernel queue queues (`stats.txQueuedBytes`) and drains
    with no follow-up write.
  - Overflow past the tail cap rejects; no request is lost.
- `core/test/46` §1 asserts that the reserve is off by default and checks the new
  defaults. §3 still exercises the opt-in reserve.
- `app/test/controller-pipelining.test.ts` checks the JS layer with every awaited
  request left unanswered.

## clock semantics {#clock}

The MCU clock (`Global::time`, wraparound-corrected uint64 µs) is the same clock
that stamps `FrameResult` `t_trigger` / `t_exposure`. Every clock mutation is
EXPLICIT:

- `System::Enable` (v1.1): enabling does NOT reset `Global::time`. An implicit
  reset here would silently invalidate the host's controller clock calibration on
  every enable, breaking the "timestamps between nodes are always trusted"
  invariant.
- `System::Timestamp SET` is the ONLY clock reset (`Global::time.reset(payload)`,
  normally 0). After it, any host-side offset calibration is invalidated and must
  be re-run.
- `System::Timestamp GET` is the calibration ping: it stamps the clock FIRST, at
  packet parse/handle time (`handle()` dispatches synchronously as the request
  leaves the COBS decoder), never at reply-serialization time, so the reading's
  jitter stays at the serial-latency floor.

## reset / DAC recovery {#reset}

`System::Reset` (`SYS_RESET`) carries a one-byte `Type`:

- `SOFT` (0) / `HARD` (1): reboot the MCU. Single-phase — ACK, a 100 ms grace
  delay, then the reset (breakpoint / `_reboot_Teensyduino_`). No FIN.
- `MEMS` (2), **v2.1.0**: targeted DAC recovery for the right-fovea freeze. Re-runs
  the full `MEMS::enable()` re-init — **intentionally including the AD5664R software
  RESET** — to unwedge a DAC latched into power-down, but does NOT cycle the
  `Board::enable` rail or clear the stream table, so the live session survives.
  Afterwards `Streams::touch()` marks the active stream dirty and the next
  `Streams::tick()` re-commits the current targets. Single-phase ACK (echoes
  the type). **REJects** if the system is not enabled. Unknown types REJ, so an
  older firmware safely rejects `MEMS`. The re-init train is unchanged
  (`0x280001`, `0x380001`, `0x20000F`, `0x300000`, bias `WRITE_UPDATE_DAC`
  all-channels); since the V0.1 board each word goes out on BOTH DAC buses in
  the same lockstep frame, and the re-commit is the normal position update
  (per mirror 3× `WRITE_IREG` A/B/D + 1× `APPLY_IREG` C — see
  `spec/controller/rig.md` § MEMS bus).

## MEMS config re-assertion {#mems-refresh}

None periodic. The V0.1 board's dedicated MEMS SPI buses are bench-verified for
signal integrity, so the firmware never re-sends DAC configuration on its own:
while enabled and idle, the DAC sees no traffic. The only re-commit path is
recovery — `SYS_RESET` type `MEMS` re-runs the full `MEMS::enable()` train and
`Streams::touch()` re-commits the current DAC owner's targets (the active
stream, or a trajectory's driven/held position) on the next tick.

::: details History
Protocol 2.1.0 to 2.2.1 on the old board: while enabled, `loop()` called
`Streams::housekeeping()`, which at ~1 Hz (cadenced off `Global::time`) re-sent
the three idempotent AD5664R setup words (`DAC_POWER 0b1111`, `INT_REF_SETUP 1`,
`LDAC_SETUP 0`) to both mirrors via `MEMS::refresh()` — 3 lockstep frames, no
RESET and no value/bias write, so the mirror never moved — then `touch()`ed the
DAC owner so targets re-committed within one tick. It turned a corrupted-SPI-word
DAC wedge from permanent into a ≤1 s glitch. Retired on the V0.1 board; the
host never observed it, so the protocol version did not change.
:::

## disable {#disable}

`System::Disable` does NOT let streams survive. The MCU clock resets on the next
enable, invalidating any host-side clock-delta calibration anyway, so keeping stale
stream targets buys nothing. Disable cancels all in-flight/queued frame requests
(`Capture::cancelAll`), clears streams (`Streams::clear`), cancels pending
actuate/trigger, then powers down in the reverse of the enable order (Mirrorcle
guide p27/p31): drops the driver enable line (MEMS_EN) first, parks the DACs at
V_BIAS, and stops FCLK. Enable runs DAC init + V_BIAS, starts FCLK, and raises
MEMS_EN last.

## camera lines and strobe polarity {#camera-lines}

`CMD_FRAME` (and the legacy `CMD_TRIGGER`) drive the cameras through
`Board::camera[]` (`firmware/include/Board.h`, V0.1 board). Index `i` is
`CameraMask` bit `1 << i`: 0 = C, 1 = L, 2 = R.

- **Lines.** All four FLIR GPIO lines are cabled on all three cameras.
  Triggering uses the non-isolated pair: `trigger` (Teensy OUTPUT) drives
  camera **Line3** (the BFS's input-only non-isolated line, 2.6..3.6 V high),
  asserted HIGH for `pulse` µs; `strobe` (Teensy `INPUT_PULLUP`) reads camera
  **Line2**, whose open-drain output the host programs as `ExposureActive`.
  The opto pair (`opto_trigger` → Line0, `opto_strobe` ←
  Line1) stays cabled but is never driven or read by Capture.
- **Polarity.** `Board::STROBE_ACTIVE_LEVEL` (LOW: with host
  `LineInverter=true` the open-drain Line2 output idles released and pulls
  the pulled-up line low while exposing; bench 2026-10-22) is the level
  `strobe` reads while the camera exposes. Capture keys every edge on it: exposure
  start = line becomes asserted (latches `t_exposure` + the start position),
  exposure finish = line becomes released (latches the finish position). A
  request FINs once every requested camera has been asserted and released
  again. The host matches this constant through `LineInverter`
  (`OPTO_STROBE_ACTIVE_LEVEL = LOW` assumes the opto Line1 has the same
  shape; unmeasured); nothing on the wire changes.
- **Timeout.** No complete assert/release within `pulse + 5 ms` → REJ with a
  reason starting `Strobe timeout`. If a requested line still reads asserted
  at that point the reason says `line stuck at active level` — the signature
  of a polarity mismatch (`LineInverter=false` holds the BFS output ON, LOW,
  while idle) or a camera holding Line2 low for another reason. An unplugged or unprogrammed line
  idles at the pull-up (released) and fails as a plain `Strobe timeout`.
- **Camera mask.** `cameras` may be any non-empty subset of `CAM_C | CAM_L |
  CAM_R`; `0` means `CAM_L | CAM_R` (pre-V0.1 behavior: C is captured only
  when asked for). Other bits REJ (`Invalid camera mask`). Strobe ISRs run on
  all three cameras; edges from a camera outside the request are ignored.
- **Pin directions / VAUX.** `Capture.cpp` static-asserts that `trigger` is
  an output and that `strobe` and the opto pins are not (and
  `Board::Pin::write()` cannot compile on an input), so nothing can drive
  against the camera's open-drain output. Line3 is also the camera's 8-24 V
  VAUX power input and a Teensy pin is 3.6 V abs. max: never power a camera
  through its GPIO cable on this rig (the Teensy's own 3.3 V trigger drive is
  within Line3's input spec).


## timestamped keyframes — CMD_SCHEDULE {#schedule}

**v2.2.0**, property nibble `0x0D`. For closed-loop control (disparity-scope PID,
tracking) where the host keeps computing targets but wants each one applied at an
exact MCU instant rather than on arrival.

Payload (`Packet::Command::Schedule`, packed, 26 bytes, `static_assert`ed):

| offset | field | type | meaning |
|---|---|---|---|
| 0 | `stream` | u8 | an existing `CMD_STREAM` id |
| 1 | `flags` | u8 | bit 0 `INTERPOLATE` |
| 2 | `t_apply` | u64 | MCU µs (`Global::time`, the `SYS_TIMESTAMP` domain) |
| 10 | `left` | MirrorPosition | 4 × u16 DAC words |
| 18 | `right` | MirrorPosition | 4 × u16 DAC words |

Semantics (`firmware/src/Streams.cpp`):

- Each stream owns a time-ordered keyframe ring, `Streams::SCHEDULE_DEPTH = 32`
  deep (stable insertion, so equal `t_apply` keeps arrival order; monotonic
  appends never shift).
- `Streams::tick()` (every `loop()`) pops every keyframe with `t_apply <= now`
  into the stream's target — latest wins. A **late** keyframe therefore applies on
  the next tick.
- While the ring's head keyframe carries `INTERPOLATE`, every tick writes the
  linear interpolation (per channel, round-to-nearest) between the **anchor** and
  the head into the target: the anchor is the previously applied keyframe (its
  `t_apply` and position) or — for a keyframe arriving into an EMPTY ring — the
  stream's current target at the arrival instant. The DAC is rewritten only when
  the interpolated word changes, so the ramp runs at DAC write rate.
- A keyframe **older than the last applied one** is dropped and counted; so is one
  arriving into a full ring. The cumulative counts are reported in a `WARN` LOG
  (rate-limited to one line per second) and readable firmware-side
  (`Streams::droppedStale()` / `droppedFull()`).
- `CMD_STREAM UPDATE` keeps meaning "now, latest wins" and **clears** the stream's
  ring (as do CREATE and TERMINATE). The schedule targets the stream, not the DAC:
  an inactive stream's target advances too and takes effect when it is activated.

Single-phase: ACK echoes the payload; `seq == 0` is fire-and-forget (silent —
drops are still counted). REJ reasons: `Cannot perform action: system is not
enabled`, `Unknown stream id`, `Schedule full (32 pending keyframes per stream)`,
`Keyframe older than the last applied one (dropped)`, `A trajectory owns the DAC
(STOP it first)`.

Host: `StreamHandle.scheduleAt(hostNs, pos, { interpolate })`
(`app/orchestrator/controller.ts`) converts host-steady ns to MCU µs through the
calibrated clock offset (`(hostNs - clockOffsetNs) / 1000`, rounded) and sends
fire-and-forget; gated on firmware `>= 2.2.0` (`v22Capable`). Sessions use it
through a controller-node position input's `updateAt` (mirror history,
supersede rule: `docs/spec/orchestration/controller.md#scheduled-inputs`).

## uploaded trajectories — CMD_TRAJECTORY {#trajectory}

**v2.2.0** (atomic table swap: **v2.2.1**), property nibble `0x0E`. The MirrorLink
case: the mirror runs a pre-computed periodic pattern and cameras trigger at exact
phases of it. Upload once, run on the MCU: steady state is zero bytes host→MCU and
one small push MCU→host per trigger.

### Wire layout

SET only, op-tagged and **variable size** (`Packet::Command::Trajectory`, not a
`FixedSizePacket`): byte 0 = op, byte 1 = table id, then the op's fixed fields.
Every op is single-phase; the ACK echoes the op's fixed header (DATA: without its
samples).

| op | struct (bytes) | fields after `op, id` |
|---|---|---|
| `BEGIN` 0 | `TrajectoryBegin` (9) | `u16 sample_count, u32 period_us, u8 flags` (`STEP` = 1) |
| `DATA` 1 | `TrajectoryData` (5) + n × 20 | `u16 first_index, u8 count`, then `count` × `TrajectorySample` |
| `MARK` 2 | `TrajectoryMark` (12) | `u8 marker, u32 t_offset_us, u8 cameras, u32 pulse_us` |
| `COMMIT` 3 | `TrajectoryRef` (2) | — |
| `START` 4 | `TrajectoryStart` (14) | `u64 t_start` (MCU µs, 0 = now), `u32 cycles` (0 = forever) |
| `STOP` 5 / `DELETE` 6 | `TrajectoryRef` (2) | — |

`TrajectorySample` = `u32 t_offset_us + MirrorPosition left + right` (20 bytes).
DATA chunks carry at most `Trajectory::CHUNK_SAMPLES = (COBS::MaxPacketSize − 4 −
5) / 20 = 12` samples, so a full chunk (249 bytes) fits one COBS frame.

Push: `SYN CMD_TRAJECTORY`, seq 0, payload `TrajectoryFrame` (44 bytes):
`u8 id, u8 marker, u32 cycle, u8 status, FrameResult result`. `result` is the
CMD_FRAME FIN payload with `result.stream` = the trajectory id on EVERY push, and
`frame_id` the firmware-monotonic counter shared with CMD_FRAME on every push of a
capture (any status but `BUSY` and the run-level ones). `status`:

- `OK` 0 — the marker's capture completed: the full FIN result.
- `STROBE_TIMEOUT` 1 — no complete strobe within `pulse + 5 ms` of the trigger:
  `t_trigger` (the edge), `t_exposure` (the strobe rise if one was latched, else
  0), `stream` and `frame_id`; the positions are zero.
- `BUSY` 2 — the capture engine was busy at the marker phase, no trigger:
  `t_trigger` = the marker's DUE time (`t_start + cycle × period + t_offset`),
  `frame_id` 0, the rest zero.
- `CANCELLED` 3 — the system was disabled. Marker-level (`marker` = its index,
  `cycle` its cycle): the in-flight capture was cut; the fields as for
  `STROBE_TIMEOUT`. Run-level (`marker = 0xFF`, `NO_MARKER`): the run itself was
  cut — `cycle` 0, `t_trigger` = the MCU time of the loop pass that cut it (the
  pass after the disable), `frame_id` 0, the rest zero.
- `ENDED` 4 — a finite run completed (run-level, `marker = 0xFF`): `cycle` =
  the run's `cycles`, `t_trigger = t_start + cycles × period` exactly (the
  original `t_start`, whatever swaps happened), `frame_id` 0, the rest zero.

### Limits (`firmware/include/Trajectory.h`, one place)

`MAX_TABLES = 4` (ids 0..3), `MAX_SAMPLES = 4096` total across tables (pool in
Teensy DMAMEM, 80 KB, first-fit), `MAX_MARKERS = 8` per table.

### Semantics (`firmware/src/Trajectory.cpp`)

- `BEGIN` allocates (or re-allocates) table `id`; `DATA` fills indices while the
  table is loading; `MARK` places a marker (`cameras = 0` clears it; allowed until
  START); `COMMIT` validates — every index present, offsets strictly increasing and
  `< period` — and seals. Uploading another table while one runs is allowed.
- `START` claims the DAC (`Streams::Owner::TRAJECTORY`). Before `t_start` the
  mirror pre-positions at phase 0. Then at time `t`: `k = (t − t_start) / period`,
  `φ = (t − t_start) mod period`; the DAC follows the table at `φ` — linear
  interpolation between neighbouring samples (wrapping last → first across the
  period boundary), or step/hold with `STEP`. `t_start` in the past joins the run
  in progress (only future marker phases fire).
- A marker fires when `φ` crosses its `t_offset_us`, once per cycle (only the
  latest crossing per marker counts — a stalled loop never bursts a backlog; the
  run also records, per marker INDEX, the next cycle that may fire, which only
  binds across an atomic swap below),
  through the Capture engine: the same strobe tracking, exposure-averaged
  positions (start/finish latches see the trajectory-driven DAC) and
  `pulse + STROBE_MARGIN_US` timeout as CMD_FRAME. It needs an idle engine; a
  marker that finds a host CMD_FRAME in flight pushes `BUSY`. After a missed
  strobe the engine stays busy until that timeout (pulse + 5 ms after the
  trigger), so a next marker due within 5 ms of the previous marker's window end
  pushes `BUSY` too.
- A finite run ends holding phase 0 and pushes `ENDED`. `STOP` holds the last
  position (the last DAC write: a `STOP`/`DELETE` handled in the same loop
  iteration as its `START`, before the run's first drive, holds where the mirror
  already was). After either, the mirror stays put (`Owner::HOLD`; a MEMS recovery
  re-commits the held position) until the next stream write — UPDATE, an applied keyframe,
  a CREATE that takes the DAC, or a CMD_FRAME activation — takes the DAC back.
- While a trajectory runs (armed or playing) it owns the DAC: `CMD_STREAM UPDATE`,
  `CMD_SCHEDULE` and (v2.2.1) `Command::Actuate` are REJected (`A trajectory owns
  the DAC (STOP it first)`; silent for seq 0), and (v2.2.1) it owns the trigger
  lines: the legacy `Command::Trigger` REJs `A trajectory owns the trigger lines
  (STOP it first)`. Both work again once the run is over (`HOLD` after STOP/ENDED
  is not running — an Actuate there writes the DAC and, from v2.2.1, becomes the
  hold position, which a MEMS recovery re-commits). Conversely (v2.2.1), `START`
  REJs `A trigger is pending (legacy Trigger) — wait for its FIN` while a legacy
  `Command::Trigger` is pending: its
  FIN would drop the trigger lines mid-way through a marker's pulse. A host
  `CMD_FRAME` is still accepted: it cannot re-point the DAC, so it exposes at
  the trajectory's current position (and reports it), and any marker crossing
  while it is in flight pushes `BUSY`. `DELETE` stops a running table first;
  deleting a free id is a no-op ACK. `System::Enable(false)` cancels an in-flight
  marker capture and halts the run, in that wire order: the capture's
  marker-level `CANCELLED` push goes out INSIDE the disable handler, ahead of the
  Enable ACK; the run's `CANCELLED` (`NO_MARKER`) follows on the next loop pass,
  after the ACK. Uploaded tables survive.
- **Atomic swap (v2.2.1).** `START {id = b, t_start, cycles}` while table `a` runs
  (armed or playing) is ACCEPTED iff `b ≠ a`, `b` is committed, `b.period ==
  a.period` and `t_start == a`'s recorded `t_start` exactly (µs; `t_start = 0`,
  "now", never matches). The firmware then switches the playing table to `b` IN
  PLACE: the phase clock (`t_start`, the marker crossing window) and every marker's
  crossing state carry over BY MARKER INDEX — no HOLD, no pre-position, no DAC
  re-claim, no push; the next tick drives `b` at the same phase (a run still armed
  keeps pre-positioning, now at `b`'s phase 0). Marker `m` of `b`
  fires from the first cycle in which marker `m` has not fired yet (a `b` marker
  later in the cycle than `a`'s already-fired one waits for the next cycle — never
  twice per cycle; one earlier than the current phase first fires next cycle —
  never late at a wrong phase); markers `b` lacks are simply gone. The new `cycles`
  replaces the budget, still counted from the original `t_start` (a budget already
  spent ends the run on the next tick: phase-0 hold + `ENDED`). `a` stays committed
  (the host `DELETE`s it); a capture `a`'s marker already started completes and
  pushes with `a`'s id after the swap's ACK, so the host keeps `a`'s id routed for a
  grace period (max pulse + strobe margin + slack) and does not reuse it meanwhile.
  Any other START while running REJs `A trajectory is already running (STOP it
  first)` and leaves `a` running — the same text as before 2.2.1, so a host that
  gets it (older firmware) falls back to `STOP(a)` + `START(b, original t_start)`
  back to back, which joins in progress (markers due between the two are lost).
  Host: `TrajectoryHandle.replace` (`app/orchestrator/controller.ts`). Guarded by
  `test/fw-sim-check.cpp` stages C5 (swap mid-capture, `b`'s marker later), C6
  (`b`'s marker earlier than the swap phase; `b` with more markers than `a`) and
  C6c (a swap while armed pre-positions at `b`'s phase 0; a swap whose `cycles`
  is already spent ends with a phase-0 hold + `ENDED`).

REJ reasons: `Trajectory id out of range (max 4 tables)`, `Trajectory is running
(STOP it first)`, `Trajectory needs at least one sample`, `Trajectory too long (max
4096 samples total)`, `Trajectory period must be > 0`, `Unknown trajectory flags`,
`Trajectory pool full (max 4096 samples total; DELETE a table)`, `Unknown
trajectory id (BEGIN first)`, `Trajectory already committed (BEGIN again to
reload)`, `DATA chunk must carry 1..12 samples`, `DATA chunk past the end of the
table`, `Marker index out of range (max 8 markers per table)`, `Marker offset must
be < period`, `Marker pulse must be > 0`, `Unsupported camera mask for a marker`,
`Trajectory incomplete: every sample index must be uploaded`, `Sample offset must
be < period`, `Sample offsets must be strictly increasing`, `Trajectory not
committed (COMMIT first)`, `A trajectory is already running (STOP it first)`,
`A trigger is pending (legacy Trigger) — wait for its FIN` (START),
`Cannot perform action: system is not enabled` (START), plus the per-op length
checks (`Bad BEGIN length`, `Bad DATA length …`, …) and `Unknown trajectory
operation`.

Host: `Controller.uploadTrajectory({ samples, periodUs, markers, step })` →
`{ id, start(atHostNs?, cycles?), stop(), dispose(), onFrame(cb), replace(spec) }`
(`app/orchestrator/controller.ts`), gated on `>= 2.2.0`. Core delivers the pushes
through `Device.onPush(Protocol.Command.TrajectoryFrame, cb)` — the generic
non-LOG SYN dispatch in `core/src/Controller.cpp`. Sessions use it through
`controllerNode().openTrajectory` (one at a time, input holding, FIN routing,
detach on reconnect: `docs/spec/orchestration/controller.md#trajectory-ownership`).

### Independent eye trajectories (v2.3.0)

`BEGIN.flags` adds `LEFT_ONLY = 0x02` and `RIGHT_ONLY = 0x04`.
Exactly one selects an independent eye lane; neither preserves the existing
synchronized two-eye trajectory. Both together are rejected. `STEP = 0x01`
remains composable with either flag. Packet layouts and all operation codes
are unchanged. Hosts must gate eye lanes on reported firmware >= 2.3.0;
older firmware rejects the new flags.

Each lane has its own START timestamp, period, cycle budget, marker crossing
state and atomic-swap state. A lane only drives its selected mirror, retaining
the current opposite mirror target. Left and right can run concurrently with
arbitrary supported periods. A synchronized trajectory is exclusive with both
lanes. The four-table / 4096-total-sample pool is shared, permitting two active
lane tables and two replacement tables. Same-lane atomic replacement retains
the existing same-period / exact-start-time requirement.

Marker captures can overlap when their camera masks are disjoint. Each has
independent trigger, timeout, strobe rise/fall and exposure-position latches;
capture IDs remain global and each push retains its original table, marker
and cycle. A camera-mask overlap reports BUSY rather than retriggering a
camera already exposing. Legacy frame requests remain serialized and exclude
marker capture overlap. STOP/DELETE affect their addressed lane and hold its
last mirror position; an already triggered capture completes with its original
identity. Disabling the system cancels all captures and lanes. Resetting the
MCU timestamp cancels all captures and lanes before changing the clock.

### Compact uniform eye tables (v2.4.0)

Reported protocol version >= 2.4.0 adds `BEGIN_UNIFORM = 7` and
`DATA_UNIFORM = 8` on `CMD_TRAJECTORY`. Hosts use
`Controller.uniformTrajectoryCapable` before selecting this representation;
`TrajectorySpec.uniform = true` requests it. An unsupported version selects a
legacy timestamped table at compilation time. Upload, transport, validation or
START failures must remain visible rather than silently changing formats.

`BEGIN_UNIFORM` uses the existing nine-byte `TrajectoryBegin` header. Exactly
one of LEFT_ONLY/RIGHT_ONLY is required; STEP still selects hold interpolation.
The count is 1..2048 and `period >= count` microseconds ensures unique grid
positions. Sample j occurs at `round(j * period / count)` microseconds,
rounding half up, for j=0..count-1. Sample zero is phase zero. There is no
repeated endpoint: the closing segment runs from the last sample to sample
zero at the full period. Both host compilation and MCU playback use this
rounded grid, including non-divisible/odd periods. The period describes the
full waveform rather than one sample interval.

`DATA_UNIFORM` uses the five-byte `TrajectoryData` header followed by count
packed `MirrorPosition` values: four little-endian uint16 DAC channels, eight
bytes per sample, belonging to the selected eye. It carries 1..30 samples in
one COBS packet; timestamps and the opposite eye are omitted. ACK echoes only
the fixed header. DATA and DATA_UNIFORM must match the table's BEGIN format;
missing indices prevent COMMIT. MARK/COMMIT/START/STOP/DELETE, result pushes,
independent epochs, and same-period hot replacement keep their existing
semantics. A marker pulse may cross the end of a waveform period; it is not
clipped by this representation, and camera overlap still reports BUSY.

Storage is four fixed 2048 x 8-byte compact slots: two per eye for an active
table and its replacement, 65536 sample bytes total. All representations share
four table IDs. The existing 4096 x 20-byte legacy pool is retained separately
(81920 sample bytes), so compact and timestamped tables may coexist without
charging compact points to that pool. The compact allocation rejects a third
table for an eye. The nonuniform protocol remains available for sharp return
segments such as the existing sawtooth's one-microsecond return.

Compact lookup computes a segment index directly from absolute elapsed time,
with at most one correction for rounded grid boundaries. A shared Q32
interpolation fraction drives all four channels; channel interpolation uses
multiply/shift and signed direction, avoiding the legacy per-channel signed
64-bit divisions. Q32 quantization adds at most one DAC count versus exact
rational interpolation. Uniform hold uses the same rounded boundaries.
Playback still samples the MCU absolute clock in the existing main loop;
this format does not establish a fixed output rate or hardware commit deadline.
The existing 10 MHz GPIO transport remains selected. Scheduler/transport
qualification and real capture-loaded timing measurements are separate work.

### One-sided terminal endpoints (v2.5.0)

Timestamped `BEGIN`/`DATA` tables may include one final sample whose
`t_offset == period`. It is the incoming, one-sided terminal value of the
waveform. Such a table requires at least two samples and its first sample at
phase zero; `[0, period]` is a valid two-sample ramp. Offsets remain strictly
increasing, every preceding offset remains below the period, and offsets
beyond the period are rejected. The wire layout and operation codes are
unchanged. Compact uniform tables exclude the terminal sample.

For linear playback, the last interior segment approaches the terminal value
for `phase < period`. At the next period boundary, modulo phase is zero and
the target resets directly to sample zero. There is no added one-microsecond
return segment or duplicate-endpoint dwell. This is a zero-duration reset in
the commanded waveform; physical mirror settling remains governed by the
hardware. STEP playback continues to hold each interior sample until the next
boundary, then selects sample zero at the wrap. Tables without an explicit
terminal endpoint keep their previous interpolation back to sample zero.

Markers still require offsets in `[0, period)` and preserve the original
phase/cycle identity. Exposure pulses may cross the reset boundary. Same-period
hot replacement retains the original epoch and consumed-marker state, and an
already triggered capture completes under its original table ID. Left and
right eye clocks and their paired DAC publication remain independent of this
representation change.

Hosts use `Controller.terminalTrajectoryCapable` (reported firmware >= 2.5.0)
when selecting a zero-duration-reset representation. `TrajectorySpec.samples`
expresses the final endpoint directly with `tOffsetUs === periodUs`.
`uploadTrajectory` and running replacement reject such a spec on older firmware
before sending table packets. The new validation does not silently downgrade
it to a finite return. A host choosing the existing one-microsecond legacy
return must declare that representation explicitly in its compiler metadata.

## Finite visit extension for Multi Tracking {#rolling-visits}

**Firmware 2.6.x.** An installed 2.5.0 controller can play a fixed repeating
tour. Rolling execution requires a controller reporting at least 2.6.0,
the native `Protocol.Command.Visit` transport and a successful
`SET CMD_TRAJECTORY` probe with payload `09 01` (STATUS, layout 1). Treat a
rejection or unknown response as unsupported. No automatic firmware upload or
fallback to periodic table swaps occurs.

The extension uses operation tags 9 through 17 on the existing property.
`firmware/include/Visit.h` defines the packed little-endian layout and
`app/orchestrator/visit-controller.ts` implements the host codec. Execution
times are absolute MCU microseconds. Sample times and marker offsets are
relative to the start of their visit.

| Operation | Contract |
| --- | --- |
| 9 STATUS | The 64-byte reply includes run ID, active, queued, staged, last accepted and finished visit IDs, event count, fault, clock, capacities and last committed DAC pair. Zero IDs mean absent. |
| 10 BEGIN | Open a run with a strictly increasing uint32 ID and predecessor 0, or prepare the spare bank with the last accepted visit as predecessor. Visit IDs increase within the run. Replacing an unreserved stage is allowed. |
| 11 DATA | Send 1–11 paired samples per packet in index order. Times increase from zero to the explicit terminal endpoint. Each bank holds 2–2,048 samples. |
| 12 MARK | Send 1–8 ordered, non-overlapping L, R or stereo pulses strictly inside the visit. BEGIN, DATA, REUSE and MARK acknowledge the operation, run and visit. |
| 13 SEAL | Validate counts and the incremental FNV-1a 32-bit digest of BEGIN, the DATA packets or one REUSE, and MARK payloads, including headers. This checksum detects transfer errors. |
| 14 QUEUE_NEXT | Repeat the digest. Reserve both mirrors before the absolute start. The first point must exactly match the predecessor's handoff sample or endpoint, or the physical DAC command held at admission. Retrying the most recent accepted key and digest is idempotent. |
| 15 STOP | Fence further submissions for that run. Clear the future bank, suppress remaining triggers and allow an active visit to finish its motion and drain the current exposure. Check STATUS until closed. |
| 16 DISCARD | Drop an unreserved stage by run and visit ID. An abandoned first upload expires at its scheduled start. Explicitly discarding it allows 10 seconds to stage the next target in the same run. |
| 17 REUSE | With STATUS flag `0x10` (2.6.3), send the 9-byte key followed by the source visit ID and its seal digest, both little-endian uint32. This replaces all DATA packets between a fresh BEGIN and MARK. |

The firmware caches the six most recent complete uploads of up to 512 samples
in FIFO order within one run. A successful first seal inserts the immutable
sample table. Reusing a table or repeating a seal leaves the FIFO unchanged.
Discarding an unreserved stage leaves its cached samples intact. Each reference
requires matching ID, digest, count and duration, and an empty stage. The
controller copies the samples into that stage. New markers and absolute start
time receive a fresh seal and all normal QUEUE_NEXT checks. Opening a run
clears the cache. Hosts send full DATA on controllers without the flag.

The two banks share the existing 4,096-sample pool. Release streams, periodic
tables and outstanding camera commands first. Maximum duration and lead are
each 10 seconds. An empty successor slot leaves the last commanded endpoint
held, with triggers off and exclusive ownership retained. A later visit may
continue from that point. STOP releases ownership. Clock reset and system
disable immediately release active trigger lines, identify interrupted markers
as disabled and cancel outstanding reservations.

### Direct mirror handoff

Firmware 2.6.1 advertises `SPLICE` in STATUS byte 2 (mask `0x04`).
When this bit is clear, schedule the next visit at or after the previous
table ends. With the bit set, the successor can start at any exact paired
sample from the last marker's scheduled falling edge through the endpoint.
The first DAC words must match that sample on both sides. The next planner
inherits the outgoing angular position and velocity at that sample.

Firmware 2.6.2 also advertises `MIRROR_LEAD` (mask `0x08`). To compensate for
measured mirror delay, the host may advance the handoff by up to 5,350 µs.
The final trigger must have started at least 1 ms or one lateness tolerance
earlier, whichever is longer. The successor's first trigger must be at
least 2 ms after the previous pulse's scheduled end. The previous bank
retains ownership of the trigger and both strobes until capture completes.
An early strobe fall cannot shorten the requested pulse. If the fall leads
the scheduled release by more than the tolerance, the visit faults.

The terminal segment remains in the table. It brings the mirrors to rest
if a reservation misses the deadline or STOP drops the queued visit.
Once the successor takes over, STOP lets it finish its motion.

During handoff the controller advances the new trajectory while the old
visit owns the outstanding exposure. STATUS can still identify the former
visit as active during this interval. The controller publishes MARKER,
FINISHED and then STARTED after the strobe drains. The reported poses
can already be partway into the transfer. Use the reserved start time for
trajectory reconstruction and the reported strobe edges for frame timing.
The new marker must wait for capture to become idle within its tolerance.

SYN pushes use an 88-byte record starting with `0xF0`. The independent 44-byte
periodic frame format is unchanged. Visit events identify the run and visit,
and report start, marker, finish, cancellation or fault. A marker records the
controller frame ID, both trigger edges and each eye's separate strobe edges.
Zero timestamps mean unavailable. A controller frame ID alone cannot establish
the identity of a saved camera image. The host reconciles an uncertain QUEUE
acknowledgement with STATUS on the same ordered link. If reconciliation also
fails it fences submission, requests STOP and reports the uncertainty.

The host must validate calibrated travel, voltage, slew and camera timing.
Firmware checks start and service lateness, missed triggers, pulse timing and
strobe completion. A fault cancels a dependent successor and holds the applied
pose until STOP. The 1–5,000 µs tolerance is an explicit admission parameter.
Serial processing yields after one request or 64 bytes per visit service pass.
The physical three-target test checks the controller's trigger and strobe
reports against recorded timestamps. These timing checks cannot measure
optical settling or actual DAC output.

Run `rolling-trajectory` from the CMake test build for deterministic reset,
strobe, handoff and fault checks. From `app/`, run
`../node_modules/.bin/vitest run -c vitest.soak.config.ts test/multi-visit-rolling-soak.ts`
with `FOVEA_VISIT_SIM` set to the rebuilt simulator executable to exercise
the native bridge, live eye reassignment and JSONL journal.
