# Controller & motion nodes — behavior spec

The MEMS controller connection, the motion node that owns the planner stream,
and the helpers that read the modelled mirror pose. Source pointers are per
section.

## Controller {#controller}

Source: `app/orchestrator/controller.ts`

`Controller` wraps one `core/Controller` `Device`.

- Connecting checks the exact [protocol version](../controller/serial-protocol.md),
  reads the state, subscribes to the device's state, fault, log and closed
  callbacks, sends DISABLE (a surviving controller may still be enabled within
  its lease) and sets the log level. Each step has a 750 ms deadline. A
  mismatch fails the connect.
- `enable(profile?)` requests `lifted` (`REQUESTED_PROFILE`) unless told
  `baseline`. The
  reply's `{profile, grant}` is kept as `grant` and announced through
  `onGrant`. The controller grants `lifted` only with a valid mirror record and
  binding; otherwise it falls back to `baseline` and names why.
- `enabled` reads true from the moment ENABLE is sent until a DISABLE is
  acknowledged. A DISABLE whose reply lands after a newer ENABLE leaves it true.
- The device keeps the lease alive by itself. A pushed state with the output
  off while `enabled` reports one autonomous disarm through `onDisarmed(reason)`
  with the controller's `DisarmReason`.
- `setBias(volts)` converts with the protocol's DAC limits and returns the
  applied volts. `bias` reads the last state in volts.
- `onDisabled` fires on every acknowledged DISABLE and every autonomous disarm;
  the calibration store writes its deferred records then.
- `close()` is idempotent; the device sends a silent ENABLE off before closing.

`activeController()` is the connected controller; only the controller session
sets it.

## Controller session {#controller-session}

Source: `app/orchestrator/sessions/controller.ts`

Commands: `connect`, `disconnect`, `enable`, `disable`, `setBias`. Connect waits
for the hardware-clear gate and is serialized with disconnect.

Telemetry: `connected`, `pending`, `enabled`, `disarm`, `safeMode`, `firmware`,
`bias`, `grant`, `differentialVolts` (`Protocol.Limits.DIFFERENTIAL_VOLTS`, the
± envelope of voltage views, published at session start), and every 500 ms
`serialRate`, `serialPressure` and `motion` (`MotionStat`: clock fit, per-lane
queue, replans, underruns, late-splice retries, planner fault count and the last
fault's name, planning time and lead, lane owners, calibration ID, and the
controller maxima since the previous sample: loop gap, tick jitter, late write,
guard envelope peak per lane (1 at the envelope), tick busy and playback time;
the tick maxima fold every controller state since the sample, null before
one). The calibration-store telemetry and commands are in
[calibration-store](./calibration-store.md#session). `enable` / `disable` are the operator's switch on
the [actuation arbiter](#actuation-arbiter).

Teardown order on disconnect or unplug: unbind the motion node (DISABLE, then
close the motion stream), write the store's deferred records when the disable
was acknowledged, clear the controller clock, close the device.
`quiesceController` runs the same order for orchestrator shutdown.

## Motion node {#motion-node}

Source: `app/orchestrator/motion-node.ts`

One long-lived node, graph ID `controller`, created at orchestrator startup.
`bindController(c)` opens `core/Motion` on the controller's device, sets the
profile from `c.grant` and follows every later grant, applies the stored
calibration and relinks native track sources. The motion stream is the only
writer of the controller's motion commands; the node only decides who may
command and whether the drivers may be on.

- `acquire(owner, {eyes, from, type})` returns a [motion lease](#motion-lease)
  for `L`, `R` or both. Each eye has one owner; a second claim throws
  `The L mirror is held by <owner>`.
- `poseAt(hostNs)` is the commanded and modelled mirror pose at a host time.
- `onExposure` / `onFault` fan out every record and fault of the stream.
- `probe()` reads the motion probe at most every 200 ms, so concurrent readers
  share one window of maxima.
- `operator(false)` and an autonomous disarm halt every program, so nothing
  resumes on re-enable.
- `unbindController()` disables, then closes the stream; leases get an
  actuation fault `{kind: "closed"}`.
- `quiesce()` latches the drivers off, disables, then closes the stream.

## Motion lease {#motion-lease}

Commands: `follow`, `scan`, `visits`, `expose`, `setTrack`, `dropTrack`,
`attachTrackSource`, `halt`, `setCalibration`, `poseAt`.

- A command on an eye the lease does not hold throws. `expose` checks only the
  fovea cameras it names.
- Every command energizes the drivers if they are not on. A refused ENABLE
  arrives as an actuation fault `{source: "actuation", kind: "refused"}`.
- Planner refusals from rest throw with the planner's `code`; later refusals
  arrive as planner faults.
- `onExposure` delivers records that touch the lease's eyes or carry one of its
  request IDs. `onFault` delivers faults on its lanes, lane-free faults and
  actuation faults.
- `acquire(owner, {profile: "baseline"})` makes the lease's energize request
  the baseline profile (see the [arbiter](#actuation-arbiter)). The grant says
  what the controller applied; a session that needs baseline checks it.
- Track IDs are exclusive across leases. `attachTrackSource(id, source)` links a
  native producer to a track and relinks it after a reconnect.
- Only a lease holding both eyes may set the calibration.
- `release()` drops the lease's tracks, unlinks its sources and rests its eyes:
  a halt when nobody else drives, otherwise a hold at the current command on
  the released eye. The last release returns the calibration to identity and
  disables the drivers.

### Trajectory ownership {#trajectory-ownership}

A scan, a visit list and a follow target are all programs of the lease that
owns the eye. Starting one replaces the eye's previous program inside the
motion thread.

## Actuation arbiter {#actuation-arbiter}

Source: `app/orchestrator/actuation.ts`

The drivers are wanted on while the operator allows it, the process is not
quiescing and at least one lease asked to energize. Every change runs in one
chain. ENABLE and each DISABLE attempt are bounded by `REPLY_TIMEOUT_MS`; a
DISABLE is retried once. A failed ENABLE counts as possibly on and is disabled
when the lease ends. An unplug while possibly on leaves quiesce unconfirmed.

While any energized lease asked for `baseline`, ENABLE requests baseline;
otherwise it requests the default. A change of the wanted profile while on
sends ENABLE again with the new request, so the last baseline lease out
restores the default for the leases that remain.

## Motion calibration {#motion-calibration}

Source: `app/lib/motion-calibration.ts`, `app/orchestrator/calibration.ts`

- Apps before a steering fit drive raw volts: `identityCalibration()`.
- A calibrated triple gives `loadMotionCalibration(triple, controller)`: cubic
  eye models from the A2V / V2A fits and drift, the stereo baseline, and the
  mirror model.
  - A qualified local mirror-dynamics profile becomes one mirror record per
    eye. Resonance and Q carry their fit bounds. Delay is bounded by the
    profile's timing uncertainty, floored at zero. Gain is the V2A slope at
    rest. The filter is `bessel5` measured at the 120 Hz setting, with a 0.6
    corner per Hz of setting; the lifted setting drives without the filter.
  - Without one, the planner uses the ideal plant behind the rig's measured lag
    (`baselineMirrorLagUs`).
- The calibration ID is the triple's static mirror hash.

### Lease calibration {#lease-calibration}

Source: `app/orchestrator/lease-calibration.ts`

`keepLeaseCalibrated({lease, triple, aim})` keeps a triple's motion
calibration on a session's lease: `refresh()` loads it for a newly active
controller or after it was invalidated, and once it is on the lease calls
`aim` for every newly bound connected controller. A new calibration re-sends
the targets; nothing is aimed while a load is in flight. A failed load is not
retried until the controller changes. manual-control, split-tracking and
calibrate-distortion use it.

## Homography feeder {#homography-feeder}

Source: `app/orchestrator/homography-feeder.ts`

A 200 Hz timer reads `poseAt(now)` and pushes `{now, H(mirror volts)}` into the
L/R homography undistort brick's parameter ring. It uses the modelled mirror
pose, not the command. No pose for both eyes, or `computeH` returning null,
pushes nothing and the brick passes frames through.

## PID node {#pid-node}

Source: `app/orchestrator/pid-node.ts`

A graph-visible PID controller node. It consumes an upstream result (for
example a marker detection) at the result rate and produces a command for the
`controller` node, registering its edges in the graph.

- While the override is engaged, `step()` skips the control function, resets
  every controller and outputs the override.
- `release()` reseeds the controllers from the last override, so control
  resumes without a jump.

The marker servo seeds its setpoints once from the lease's pose and sends each
step with `follow`.

## Prediction compose {#compose-reference}

Source: `core/src/ComposeStream.cpp`

`V(t) = V_pid + J·(p_pred(t) − p_meas(t_pid))`, pinned by
`docs/schema/codec/compose-vectors.json`. The motion stream has no native input
port yet, so the compose output has no controller sink.

## Clock calibration {#clock-calibration}

Source: `app/orchestrator/clock-calibration.ts`, `app/orchestrator/time-align.ts`

Device owner threads calibrate their own clocks and stamp trusted host time at
the source. The controller clock belongs to the motion thread; the controller
session publishes its fit from each probe as the `controller` calibration
(method `stream`). The camera clock-metrics bridge copies native metrics into
the JS registry for telemetry. No JS code measures or applies a clock offset.
