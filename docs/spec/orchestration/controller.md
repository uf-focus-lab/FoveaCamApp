# Controller & actuation nodes — behavior spec

Behavioral contracts for the MEMS controller thread node and its actuation model.
Source pointers are per section; the code carries only load-bearing invariants inline.

## Controller node {#controller-node}

Source: `app/orchestrator/controller-node.ts`

One long-lived singleton — the graph node id `nodeId.controller()` ("controller") —
created at orchestrator startup. It binds/unbinds the active `Controller` (serial
device) as the controller session connects/disconnects, so PID-node edges registered
before the device connects stay stable.

Native-free by construction: it takes type-only `Controller` imports, so sessions and
vitest never pull the addon (same idiom as `UndistortPipeSeam`).

### Push actuation model (absorbs `startActuationLoop`)

`openPosition(name, { from, initial })` opens a position-stream input. Sessions push a
pose at their own natural cadence (kernel result / pointer / servo tick / paced timer);
the node transports it to the device:

- v2 firmware — each input maps 1:1 to an MCU `CMD_STREAM` (created lazily on first
  update against a live controller, `StreamUpdateGate`-gated fire-and-forget updates,
  terminated on close, recreated on a controller swap). Free-run DAC-follow is
  firmware-defined (CREATE drives).
- v1 firmware — ONE node-level paced loop awaits `actuate()` over the most-recent
  pushed pose (single-input assumption holds via app exclusivity today).

`update()` runs `predictVolts` and returns the predicted volts synchronously — sessions
use the return for telemetry / homography feeders. A pose enters the mirror history only
once the stream write was accepted (`StreamHandle.update()` did not return false). When
the gate dedupes, paces or drops a write, the input records the last pose actually sent
at the current time, so a held pose stays a hold in the history instead of becoming a
ramp to the next step. The first push records the CREATE pose once CREATE resolves; a
pose that changed during CREATE is force-updated at once and recorded. Optional
`onApplied(volts, actuateMs)` delivers the v1 awaited readback. When no controller is
bound, while the operator switch is off, or for a non-finite pose, the last predicted
value is returned and nothing is sent or recorded.

### Trajectory ownership (v2.2.0 CMD_TRAJECTORY, MirrorLink) {#trajectory-ownership}

`node.openTrajectory(spec, { name })` uploads `spec` (`Controller.uploadTrajectory`) and
resolves to the node's handle
`{ name, id, state, start(atHostNs?, cycles?), stop(), close(), onFrame(cb),
onStateChange(cb), reupload() }`.

- **Gate.** It requires a bound `v22Capable` controller (firmware 2.2+) and rejects
  otherwise. Shared two-eye trajectories remain exclusive. Firmware 2.3+
  (`v23Capable`) also supports `leftOnly` and `rightOnly` trajectories, which may
  coexist on disjoint eye lanes. An `openTrajectory` that overlaps an existing
  trajectory's eyes is refused even while that trajectory is uploading, never
  queued. Firmware 2.2 supports only the single shared two-eye trajectory.
- **Enable lifecycle.** The trajectory holds an actuation lease from open to close
  ([actuation arbiter](#actuation-arbiter)). A failed upload frees the slot.
- **States.**
  - `uploading` → `ready` ⇄ `running` → `detached` → `closed`.
  - `start()` enters `running` before START goes out. The run ends on a STOP ack, on
    the run-level `ENDED` push, or on `CANCELLED` (system disabled).
  - `start()` refuses while running, uploading, detached or closed.
- **Input holding.** While the trajectory is `running`, every position-input push
  is held locally. Nothing is sent (the firmware would REJ it:
  a running trajectory refuses stream UPDATEs, keyframes, `Actuate` and the legacy
  `Trigger` — `serial-protocol.md#trajectory`) and nothing is recorded. The input
  returns its last predicted value.
  - When the run ends, each input re-takes the DAC with its latest pose: the held one,
    or its pre-run target. The node sends it as a FORCED UPDATE that bypasses the
    gate's dedupe, because the firmware HOLDs the trajectory's last position until the
    next stream write, even an identical one. The pose is recorded at send time.
  - Native inputs are not held. Their seq-0 UPDATEs are silently ignored by the
    firmware while the trajectory runs.
- **Reconnect.** On `unbindController`, or a `bindController` swap to another device,
  the handle goes `detached`. `onFrame` stops, `id` is null, and no wire traffic is
  sent (the table went with the device).
  - Re-upload is never automatic. A later bind reports
    `onStateChange("detached", { controllerAvailable })`, and the session decides
    whether to `reupload()` (same spec, back to `ready`) or `close()`.
- **Teardown.** `close()` STOPs a running trajectory and DELETEs the table. Both are
  best-effort: a dead device never throws out of `close()`. It then resumes the inputs,
  retires the graph input, and releases its actuation lease.
  - **Order matters for the idle pose.** The resume after STOP re-asserts each position
    input that is still OPEN. A session that closes its idle position input first and
    then stops (or closes) the trajectory leaves nothing to resume: the firmware HOLDs
    the trajectory's last position. A session that wants the mirror back at its idle
    input's pose (MirrorLink: the center) must stop the trajectory BEFORE closing that
    input. The node does not reorder this for the session.

**Retired ids.** Firmware DELETE stops playback, but a marker capture already in flight
finishes later and pushes with the old id, at the latest `pulse + STROBE_MARGIN_US`
(5 ms, `firmware/src/Capture.cpp`) after its trigger. On `dispose()` the controller
handle therefore keeps the id routed to its (now empty) listener set for
`trajectoryGraceUs(spec) = max(marker pulseUs) + 5 000 µs + 50 000 µs`
(`app/orchestrator/trajectory-grace.ts`; 0 for a spec without markers or a table that was
never STARTed). Inside the grace the id is not allocated to a new table; when every id is
held or in grace, an allocation waits for the earliest grace to run out. Past the
deadline a straggler is dropped and the id is free again.

**Concurrency.** On the controller handle, `start` and `stop` run one at a time, in call
order, on one chain. `dispose()` marks the handle disposed and waits for the chain; ops
still queued then refuse ("disposed").

**Push routing.**

- Every push reaches the handle's `onFrame`.
- Non-OK statuses (`STROBE_TIMEOUT`, `BUSY`, `CANCELLED`, `ENDED`) go to `onFrame`
  only. They are logged at most once per status per second (`RateLimitedLog`).
- **History feeding.** Each OK push records its exposure-averaged position at its
  exposure host time (`tExposure`). While the MCU owns the DAC, that is the only
  trustworthy mirror position.

**Graph and telemetry.** While a trajectory is open:

- The graph shows a `controller/trajectory` node (kind `trajectory`) with an edge into
  `controller` on port `name`.
- `node.trajectorySnapshot()` (`TrajectoryStat`, published as the controller session's
  `trajectory` telemetry) reports:
  - id, state, running, period, marker count;
  - cycles seen, per-status push counts, last marker / cycle;
  - held pushes;
  - `lastLatenessUs`, the lateness of the last OK push: `t_trigger` −
    (`t_start` + cycle·period + marker offset). It is exact only when `start(atHostNs)`
    named the instant (`latenessExact`). A "now" start uses the host's send-time
    estimate, so the figure includes the serial latency. The start instant is held in
    host ns under the offset in force at the start and re-based by the difference when
    a re-ping moves `Controller.clockOffsetNs`, so the figure never steps with it.
- `node.statsSnapshot()` adds the per-input hold counters.

### Actuation arbiter {#actuation-arbiter}

Source: `app/orchestrator/actuation.ts`

One owner decides whether the MEMS drivers are energized. Every change runs on one
serialized chain. The drivers are wanted on while the operator switch is on, the process
is not quiescing, and at least one lease has asked to energize.

- **Leases.** `node.lease(kind)` (`pose | native | trajectory | visit`) returns
  `{ energize(), release() }`. Every position input, native input and trajectory holds
  one from open to close and energizes it lazily. Actuation paths outside the node take
  a `visit` lease (Multi Tracking tours, mirror dynamics calibration), register its
  release before energizing, and release it on stop or on a failed restore. `energize()`
  resolves only once ENABLE was acknowledged; a lease that never energized does not keep
  the drivers on. The last energized lease out disables a device that is possibly on,
  and its `release()` rejects when that disable was not acknowledged (Multi Tracking then
  ends in fault). Node inputs and trajectories tolerate the rejection on close; the
  failure is already reported. `release()` is idempotent.
- **Possibly on.** `Controller.enabled` is true from the moment ENABLE is written until
  a DISABLE is acknowledged, so a lost ENABLE reply still counts as on and is disabled.
  A DISABLE reply that arrives after a newer ENABLE was written leaves it true.
  The arbiter keeps its own acknowledged-on flag to decide whether to send ENABLE again;
  a repeated ENABLE is harmless.
- **Bounds.** ENABLE and DISABLE are each bounded at 750 ms. DISABLE is retried once; a
  failure is reported (`Mirror disable failed: …`) and retried on the next reconcile.
- **Operator switch.** The controller session's `enable`/`disable` commands call
  `node.operator(on)`. Off sends DISABLE to a connected device whatever `enabled`
  reads, drops every MCU stream and native sink (the
  firmware forgets them on disable), latches every later enable off, and rejects when
  the disable is not acknowledged. Only operator on clears the latch; inputs then
  re-create their streams and native inputs re-attach. `enable` permits energizing; the
  drivers come on when a lease asks for them.
- **Quiesce.** `node.quiesce()` latches every enable off for good and disables. It
  returns true only for an acknowledged disable, or when nothing could be energized.
- **Unbind.** `unbindController()` disables first, then drops streams and native sinks
  (TERMINATE best-effort, bounded at 250 ms). It returns whether the disable was
  acknowledged. A device unplugged while possibly energized leaves quiesce unconfirmed.

### Link loss and reconnect {#link-loss}

Source: `app/orchestrator/sessions/controller.ts`, `core/src/Controller.cpp`

- Connect, disconnect and link-loss teardown run on one queue in the controller session;
  a connect after shutdown began is refused. `quiesceController()` stays off the queue
  so it never waits behind a connect blocked on `ready`.
- The native receive loop ends on a hard read or poll error, `POLLNVAL`, or a 0-byte
  read with `POLLHUP`/`POLLERR`. It rejects every pending request with
  `serial port closed: <reason>`, marks the device disconnected, and fires
  `Controller.onClosed` once on the JS thread (never after `release()`).
- `onClosed` queues a teardown: unbind (disable), clear the `controller` clock
  calibration row, release the device, stop the probe and clock sync, and fail the
  session with "Controller disconnected (USB unplugged?)". `connect` tears a dead
  controller down before reconnecting, so the drift baseline starts fresh.
- The session posts `{ type: "controller:port", path }` to main on connect, and
  `path: null` only after an acknowledged disable on disconnect or link loss, so a
  possibly energized port stays on main's janitor list.
- The final disable written on `release()` flushes the queued tail for up to 50 ms; a
  partial frame still queued is closed with a `0x00` delimiter, then the disable frame is
  written with its own 100 ms deadline and drained.

### Native position input {#native-position-input}

A session pipes a native volts
producer (the compose brick's `volt_out`) into the sink's `pos_in` whenever one
attaches. Attach requires a bound v2 controller — the node creates the MCU stream
(ACK-backed) + native sink lazily on open or on a later `bindController`, and detaches
(sink released + stream TERMINATEd best-effort) on unbind/close. Enable/disable
lifecycle matches the JS inputs: each native input holds an actuation lease. The native
`MirrorSink` counts and drops non-finite volts before the gate.

## PID node {#pid-node}

Source: `app/orchestrator/pid-node.ts`

A graph-visible PID controller node: control math that would otherwise run inline in a
module (e.g. disparity-scope's `stepVergence`) becomes a first-class node in the stream topology.
It consumes an upstream analysis result (e.g. the scope's projected fovea centers) and
produces a command for a downstream node (the MEMS `controller/<port>`). This is NOT
per-frame JS work — it runs scalar controllers at the upstream RESULT rate, so the
thin-coordinator rule holds: the node forwards a final result, it does not micro-manage
frames.

Two responsibilities beyond holding PIDs:

1. Topology — on creation it registers a `registerGraphWiring` entry (the graph-wiring
   shim) so the node + its scope→pid and pid→controller edges show in the profiler
   graph; `dispose()` retires it. `report()` returns the equivalent `NodeReport`.
2. Override — a renderer-driven slot (`usePidOverride` proxy → module command → here)
   that PINS the output. Semantics: while engaged, `step()` SKIPS the control fn
   and RESETS every named controller each tick (state held at zero, so windup can't
   accumulate behind the override); the output IS the override value. On `release()`
   the caller-supplied `seed(lastOverride)` reseeds the controllers from the last
   override — with the velocity-form integrator that gives output CONTINUITY (no jump),
   reproducing "resume control from where the drag left the mirrors".

## Homography feeder {#homography-feeder}

Source: `app/orchestrator/homography-feeder.ts`

While a triple session is active, each L/R homography undistort brick needs a steady
stream of `{hostNs, H}` samples in its native ParamRing so the undistort thread can warp
every frame with `H(mirrorAt(frameHostNs))`. This helper runs a modest fixed-rate timer
(~200 Hz — well under the ring's ~1 kHz design ceiling, dense enough that the ring's
linear interpolation between neighbors tracks the ~1 kHz actuation trajectory) that:

1. reads the newest mirror sample from the orchestrator-wide `mirrorHistory` (written by
   the controller node's update path),
2. derives H for its side via the injected `computeH` seam,
3. pushes it via `Aravis.pushHomography(pipeId, hostNs, h9)` with hostNs = the SAMPLE's
   time (not push time) — the brick matches frames against when the mirror was there.

`computeH` returning null = no push (empty history, uncalibrated rig, or a
deliberately-unwired v1 seam) — the brick meters `passthrough`. Everything is injected
(history/clock/push) so vitest drives the cadence with fake timers and never loads core.

## Prediction compose {#compose-reference}

Source: `core/src/ComposeStream.cpp`

The prediction-compose feed-forward runs in the native `ComposeStream` brick, piped imm →
compose → controller: `V(t) = V_pid + J·(p_pred(t) − p_meas(t_pid))`, with `J` the
session's finite-difference Jacobian at `p_meas`. The shared vectors in
`docs/schema/codec/compose-vectors.json` pin its per-tick math, as
`docs/schema/codec/imm-vectors.json` pins the IMM brick.

## Serial-latency compensation {#serial-latency}

Source: `app/orchestrator/serial-latency.ts`

The per-triple `delay_compensation_ms` is a FIXED lookahead; the serial hop's contribution
varies with queue depth / host load. With the pressure sensors it becomes adaptive:
`serialLatencyMs = EMA(ackRttMs.p50) / 2` (one-way ≈ half the ACK round trip; EMA smoothing
so RTT jitter never whips the predictor). The disparity-scope session polls the estimate at
its stats throttle and pushes `imm.setParams({ delayMs: fixed + (enabled ? latency : 0) })`.
Gated by the GLOBAL `serial_latency_comp` config key (default OFF). Off / no controller / no
RTT samples yet = byte-identical fixed behavior. Vue-free (store-hub read/subscribe); the EMA
is a pure class, unit-tested.

## Mirror history {#mirror-history}

Source: `app/orchestrator/mirror-history.ts`

Short memory of mirror positions vs host time. The fovea/L-R undistort homography needs the
mirror position AT THE FRAME'S (past) exposure time — commands are issued up to ~1 kHz while
frames arrive at ~60 fps, so the orchestrator keeps a small ring of `{hostNs, left, right}`
and answers `mirrorAt(hostNs)` with linear interpolation between the two neighbors. Writers
(controller-node.ts — the ONE trajectory place): every accepted position update records its
`predictVolts` result, and a deduped or dropped one records the last sent pose as a hold;
the v1 awaited `actuate()` path records the readback; a running uploaded trajectory's
OK pushes record their exposure-averaged position at `tExposure`
(see [trajectory ownership](#trajectory-ownership)). Honesty note:
these are command positions. FIN gives the exposure-averaged command when present.
The filter cutoff alone cannot predict the optical delay. On Duo 19160280 at
120 Hz LPF, a pulsed LED and ±0.1° triangular sweeps measured about 5.4 ms
from the scheduled trajectory to the optical response on the straight segments.
The reversal was rounded. Calibrate for the rig and trajectory before using this
estimate for exposure alignment. A stationary target's settling time is a separate setting.

## Prediction-rate setting {#prediction-rate}

Source: `app/orchestrator/prediction-rate.ts`

The GLOBAL prediction-rate setting, orchestrator side: ONE app-wide key `prediction_rate_hz`
(default 600, clamped 60..1000) that drives the native IMM brick's free-running emit rate.
Edited from BOTH Settings → Global config AND the disparity-scope drawer slider — they write
the SAME `["config"]` document, so the session subscribes here and live-applies via
`imm.setParams({ rateHz })`. Vue-free (store-hub read/subscribe, mirroring anaglyph-style) —
imported by a session, so it must not pull `@lib/config` (Vue). The doc path, default, and
clamp bounds are the shared Vue-free `@lib/config-schema` constants (same ones `@lib/config`'s
AppConfig defaults consume), so the renderer and this reader can never drift.

## Controller clock sync {#clock-sync}

Source: `app/orchestrator/sessions/controller.ts` (`startControllerClockSync`),
`Controller.setClockOffsetNs` / `noteClockPingMissed` / `clockCalibrated`.

The MCU↔host offset is calibrated by the JS-driven `System.Timestamp` ping
(`pingControllerOffset`, 10 bracketed reads, min-filter). The controller session starts
the sync on connect and stops it on disconnect:

- One round at once, then one every `CLOCK_REPING_INTERVAL_MS` = 30 s, the cameras'
  re-latch cadence. Rounds never overlap.
- Each round is RACED against `CLOCK_PING_TIMEOUT_MS` = 3 s. Pre-v1.1 firmware REJects
  the unknown property with seq 0, which is dropped, so the read would otherwise hang
  until Device teardown.
- A landed round writes the `controller` calibration row (drift ppm vs the previous
  one) and swaps the offset in with `setClockOffsetNs`. The swap is atomic for outcomes
  decoded after it; FIN and push timestamps already surfaced keep the offset they were
  decoded with. A run anchor already sent to the MCU (`t_start`, MCU µs) is unaffected.
- **`Controller.clockOffsetNs`** is a read-only getter for the installed offset (host
  ns at MCU µs 0, `0n` before calibration). A consumer that holds a host-ns view of an
  MCU-anchored instant, such as MirrorLink's scan start for lateness, re-bases it by
  the difference after a re-ping. Pushes decoded after the swap use the new offset.
- **`Controller.clockCalibrated`** is true once a round landed. It turns false again
  after TWO consecutive missed rounds (timed out or failed; `noteClockPingMissed`).
  The last offset stays installed but is no longer vouched for. The next landed round
  restores it. A miss streak is reported once (`report("time-align", …)`), not every
  30 s.
- The session publishes it as `clockCalibrated` in the controller telemetry (false
  while disconnected) and republishes whenever it flips. MirrorLink refuses to scan
  while `activeController()?.clockCalibrated` is false: the scan's start instant and
  every marker timestamp ride this offset.

## Clock-metrics bridge {#clock-calibration}

Source: `app/orchestrator/clock-calibration.ts`

JS side of the clock-metrics channel. The hardware owner THREADS own calibration — initial at
device init + incremental drift every 30s, entirely native (ClockCalibration.cpp). There is
NO JS calibration driver (a second latch driver would race the owner thread on the
TimestampLatch device register); and no per-brick offset push (owner-applied dt makes every
surfaced timestamp trusted at the source). This module just BRIDGES the owner's pushed metrics
into the JS-side registry (`time-align.ts`) that feeds perfSnapshot.clocks / telemetry:
`Aravis.onClockMetrics` is the CallbackSlot channel — a lock-free armed flag native-side means
the owner threads skip the uv dispatch entirely until this registration happens.
