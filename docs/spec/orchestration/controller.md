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
- `poseAt(hostNs)` is the commanded and modelled mirror pose at a host time (while a lost link is taken down, the last command; null once the stream is closed),
  in d, volts and own angles; `angles` are the current eye model's inverse of
  the volts, drift included, and null for an identity eye.
- `onExposure` / `onFault` fan out every record and fault of the stream.
- `probe()` reads the motion probe at most every 200 ms, so concurrent readers
  share one window of maxima.
- `operator(false)` and an autonomous disarm halt every program, so nothing
  resumes on re-enable; leases get an actuation fault `{kind: "halted"}`.
- `unbindController()` disables, then closes the stream; leases get an
  actuation fault `{kind: "closed"}`.
- `quiesce()` latches the drivers off, disables, then closes the stream.

## Motion stream {#motion-stream}

Source: `core/src/Motion*.cpp` ([its units](./motion-stream.md)), `lib/Motion/`,
types in `core/dist/Motion/index.d.ts`

The native planner thread behind the motion node. Inputs are posted to it and
return at once; records and faults arrive through `onExposure` / `onFault`.

### Programs and refusals {#motion-programs}

- Each lane runs one program: `follow`, `scan`, or both lanes on one tour
  (`visits`). Probe `lanes[].program` gives `kind`, `revision` (programs the
  lane accepted) and, for a scan, its `timing`.
- The plan fixes geometry and timing; the planner flies the closest path the
  lane's caps allow in that time; what it could not achieve is reported as a
  residual, never refused. One rule (`Lane::closest`) draws a scan or a visit's
  shape: as asked where that holds its tolerance; else with turns that may
  leave more ringing, up to bang-bang arcs at the caps; else, where those do
  not fit the time, at the largest size that does, about the same centre. The
  turns are the ones that ring least at that size.
  `ScanTiming` and the exposure records carry what is left: `reach`, the size
  drawn as a part of the size asked, and the mirror's predicted path error.
- **A still target past the edge is flown at the edge; the result says how far
  short.** The edge is `edgeVolts`, on each axis of each eye. The program
  keeps the target asked for, so another profile or calibration takes the eye to
  its own edge. The lease's `shortfall` states that target against the edge of
  now, so it changes then too, without a command: command volts asked less
  flown, per eye and axis; zero inside, without a still target, and for an eye
  that stands. A motion session hands each change to its `shortfall` option as
  it happens (`onShortfall`: a command, a halt, a fault that stopped an eye, a profile, a calibration, the
  release), and `shortBy` turns it into what a pad shows: degrees for a target in angles, asked less flown, and volts for one in volts, since no angle was measured past the edge. Only the stream sees a linked
  setpoint taken: the session looks again when its `answered` hears of one.
- What still stops a program is physical or malformed. A scan, a visit, a track
  and a linked setpoint are checked against the lane's range before they are
  accepted, never clamped, and no target may be other than finite:
  `follow`, `scan` and `visits` throw with a `PlannerFault` `code` (Range, or
  Shape for a malformed one), the `lane` and, for visits, the offending
  `index`. A lane without a mirror record also refuses (Slew) a ring it could
  never catch up with. Linked setpoints past the range
  are refused (below), which keeps the servo behind them from winding up.
- Tracks: a track's coast (`maxAgeUs`, then the brake) is shortened, on
  every lane, so the command, and the controller's brake from it moving,
  stays a stop's room (2 %) plus the exposed tolerance inside the range
  through the brake, with every shape the lane draws on the track around it:
  a lane follows a track at most to the range less a stop's room, never
  past it, which leaves the fitted cubics and the transfers onto later
  samples room. The brake's velocity is a blendStep of order 8, smooth
  through every derivative the stiffest mirror model inverts (a baseline
  Bessel filter and the resonance). A track whose samples stop (a tracker
  that lost its target) holds where its brake came to rest: the lanes
  following it, and the visits of a tour on it, go on flying that held aim,
  each record's `track.ageUs` growing, until a sample comes back; nothing
  faults, restarts or leaves the tour. On the simulated rig the Multi
  Tracking app's tracked strip, its dot lost for 1.4 s every 4 s, keeps
  flying through each loss within 1e-9 rad of one aim (test 100). A measurement (`setTrack`, `linkTrack`)
  at a position the lanes following it (its program or a visit of the tour
  aims at it) reach, but whose path or shape would leave the range, is
  moved back toward where the sample before it has taken them, the least
  they take (within 2e-5 rad): along one axis where that is enough, at its
  own velocity or else held still; where neither is taken the previous
  measurement stays. Probe `trackShifts` counts them; none is a fault: the
  lanes go on flying on the freshest sample they can. Each exposure record
  drawing a moved sample carries `track.shiftRad`, where it was measured
  less where it was drawn: on the simulated rig a line along the strip
  flies its centre out to 915 px of the wide camera on L (the line's
  half-length, its turn and brake past the row's end and the stop's room),
  so at the strip's 963 px end it is drawn up to 48 px short, by its
  shift. A first sample, or one whose position lies out of the range of
  a lane following it, is refused with a plan fault (Range, with the
  visit's `index`) and the previous measurement stays; a lane that does
  not follow it never faults on it.
- Shapes on a track: a ring or raster aimed at a track is drawn in the
  track's moving frame (its centre the track's position predicted at each
  instant, row direction fixed). Its fastest turns, within 85 % of the slew
  and acceleration caps to leave the track's own motion room, draw wherever
  in the range the track may carry it: they are found again where the ones
  found so far draw too fast, so a sample is moved inward only where the
  shape leaves the range. Its turns blend rather than being commanded. An update
  is checked with the shape where the sample sits and
  where its coast ends. During a tour an update is bound late: the tour keeps
  its timing and triggers, and the sample moves the visits not yet left for,
  planned and to come. A
  binding refits the queues from its splice to their depth; it takes at most
  a third of the planner thread, its refill included, and samples arriving
  sooner supersede the one waiting (rig runs 33/34: a tracked strip fed at
  60 Hz beside a ring and a fixed strip bound every sample, 63 replans/s, and
  starved the planner). A sample never alters a window that is open or
  opens before the splice (about 8 ms ahead): it moves the next visit. The one the
  lane is on its way to takes it only where it still lands when it was to; a
  later visit may use its whole gap, or, where the target jumped too far for that,
  land inside its own window, which its residual then shows. A window aimed
  elsewhere always opens landed: a sample that would delay it goes behind it. For
  a request on a followed track only the window open at the splice is left
  alone. Simulated strips and objects on a 60 Hz track fly samples 40-45 ms old
  at the median and 54 ms at most; lines on a target at 1280 px/s about 10 ms
  staler than when a sample could cut into a window (sim 98); a transfer onto a track that
  moved more than it can follow lands later from where the lane is; a shape
  the lane still cannot follow draws on a frame moving at half the track's
  speed, down to still, coasting no longer than the track. Before any of
  these, a segment the next cannot join or turn from (the baseline filter's
  inverse ripples the command through each blend onto a moved sample) is
  fitted again, unsent, in segments half as long; so is one the shortest
  segment cannot leave at the end of a draw, before it is sent. A draw with
  no knot before its horizon is never cut shorter than the shortest
  segment: it ends at the time asked or one shortest segment on. A sample
  that lands so soon after a sent tail that nothing can join it begins two
  shortest segments later, where the segment before it can be fitted again. A landing or
  slowing these put in is never held back, which would only undo it. A visit on a track with no sample yet is checked
  with the track still at the wide camera's centre and waits for the first
  sample, which brings it into the tour. Each exposure on a track reports
  the sample it was drawn on (direction at the window's middle and age).
- `residualRad` on a modelled lane compares the modelled mirror over the window
  with the path asked for: a visit's shape on the sample it was drawn on, so a
  visit replanned off its line shows it. A scan edited live is compared with the
  plan that blends between its edits.
- Brakes: no accepted segment commands outside the range or lets the
  controller's underrun or halt brake (shaped lifted, capped baseline) rest
  outside it, and a blend's modelled mirror stays inside it too, as does a
  turn back from any of its commands onto a new target (a join step, then
  the acceleration cap, over the shortest segment); a path that
  would is refused (Range), at the call when the planner meets it there. A
  shape is refused, and a track sample's shape moved inward, where a brake
  from its command would rest outside the range.
- Run-ups: a modelled lane enters a raster's first row from rest, its rate
  eased in over two periods of the slowest modelled resonance or the lane's
  shortest blend (longer for a row too fast to ease within a quarter of the
  acceleration cap, and until the fitted cubics follow its inverted command
  within the caps: about 9.5 ms behind the baseline profile's 120 Hz
  filter). The run-up reaches back from the row's start by half that time at
  the row's rate (about 9 V for the rig's 1100 px lines at 2.9 V/ms, about
  13 V in the baseline profile) and stays inside the range; it never runs on
  along the row's line toward the range. A commanded transfer onto a row
  lands on the row's line and rides it while the mirror settles, unless the
  mirror settles longer than the run-up eases in (the baseline profile: about
  18 ms): then the turn comes to rest where the run-up starts, the mirror
  settles there, and the run-up follows, overlapping the settling's tail.
- Blends from a raster: a transfer blending from a raster fits through the
  raster's knots (its turns' corners) up to its landing, and carries the
  ringing of each commanded turn that ends inside it. The planned path drops
  that ringing where the turn ends (the plant's own response, it inverts to
  no command), so a blend leaving the path there would step its command by
  it. Rig defaults on the simulated rig: the baseline default tour faulted
  with Accuracy about 5 times in 100 s in the transfer from the strip's row
  onto the ring and the object; the lifted one, its strip's axis anywhere in
  ±90°, with Accel about twice a minute in the transfer from a swung row onto
  the object, the fitted cubics bending across the turn's corners.
  A window's edges are knots only where no kink lies within the shortest
  segment: one there pushed the turn corner after it out of the fit (the
  baseline default tour, a strip window closing 1.4 ms into the back turn
  165 µs before its next corner, faulted with Accel after 61 s).
- A transfer takes the shortest blend that keeps the margins. From 64 ms on, one
  may instead use 5 % more than the paths it joins do: the fitted segments keep
  the caps and fly it as closely as they can. A shape drawn at the
  caps leaves a blend across it no margin at any length; judged by the margins
  alone each transfer onto or off it took its longest, 2 s, and a replan drew
  seconds of motion. The same rule judges every transfer: a tour's, a retracked
  landing's and a stop's.
- A tour leaves a modelled lane for a point visit only once a run-up onto a
  row or a blend onto a point has landed: a blend leaving either midway
  compounds its curvature past the caps and the fitted cubics' snap. The visit's landing would wait up to a second for one that can
  follow (the baseline default tour's object after each re-send of the
  list), or a blend from a blend onto the same object would fault (Accel,
  lifted). Nor does it leave a raster in a turn or within four shortest
  segments of a row's end: it leaves at the next row's start, so the blend
  starts on the row's line, not between the turn's corners (the lifted
  default tour left a swung row 1 ms into its back turn, 228 µs before its
  next corner, and faulted with Accel at 2 s).
- Curves too bent for the fitted cubics (the baseline profile's rows and
  landings on a moving track): where no fit holds the tolerance inside the
  caps, the segment flies as near to the path as they allow and returns to it
  at the soonest (`FitOptions::nearest`). The lane plans on; the departure
  shows in the visit's `residualRad`.
- Stops: a stop rests where a blend of its length carries the path it
  leaves, the path's mean under the blend's rate: half the rate times the
  blend on a line, toward a curve (a ring) rather than along its tangent. It
  is clamped to the range less a stop's room (2 %), or no farther out than
  the lane's last sent command. A lane whose pose lies outside its range (a
  firmware brake, a narrowed calibration) plans back from there: segments
  may start outside and move inward.
- Afterwards the planner plans each new program on copies of the lanes from
  where the next replan splices: a follow or scan through its landing and one
  period, a visit list through two rounds of a repeating tour (one of a
  single pass), off the planner thread, which goes on drawing meanwhile; a
  list on trial is finished, then the newest one sent meanwhile is tried; with a calibration pending, the
  target and shape on the new calibration. A refused program is reported as a
  fault `{kind: "plan", detail: <PlannerFault>, index}` (`index`: the
  offending visit) and the accepted program, a tour included, goes on. Every
  plan fault of one lane carries `keptRevision`, the revision of the program
  that lane keeps playing.
  `planning.trialMaxUs` is the longest such trial.
- A scan or shaped visit is accepted only after its call draws it from the
  lane's commanded pose through its landing and a period (at most 200 ms) at
  the lane's limits. The real splice lands at another phase of the period, so
  it draws the scan again from there, through its landing and a period,
  before sending it. A follow or scan refused at the real splice puts back
  the lanes from before the splice, with a plan fault whose `keptRevision` is
  the revision the lane keeps; a tour it would have replaced resumes from its
  next visit. A landing never falls within 1 ms of a row's end (four of the
  fitted cubics' shortest spans): it moves to the next row, so the landing
  and the turn after it are never fitted together.
- A fastest raster visit's commanded turn leaves the line the lane draws
  where it departs. When a track sample moves that line (the visit before
  it aims at a track), the turn is found again from the line now drawn, or,
  where none lands in the planned time, the transfer blends; a turn kept
  from the old line would jump the command at the departure, which the
  fitted cubics cannot follow (rig run 32: Accuracy plan faults on a
  tracked object toured with a fixed strip).
- Limits: the protocol's (`lib/Protocol/Limits.h`: ±170 V; slew 8 V/ms and
  acceleration 8 V/ms² baseline; lifted, the fastest measured caps at which
  no hop on any axis rings more than 2 px rms 2-10 ms after landing:
  16 V/ms, 6 V/ms²), capped
  by the calibration's `limits` and by each Mirror record's `voltageLimit`.
  Probe
  `lanes[].limits` gives the active profile's `rangeVolts` and
  `slewVoltsPerMs`.
- A replacement is refilled to the buffer depth in doubling horizons, each
  sent before the next is fitted, so a long refill of dense segments never
  leaves the controller on the head alone. A tour's refill grows by one head
  horizon (8 ms) at a time, as a visit's first plan may take longer than
  the head holds.
- A replan splices one lead plus the longer of its own planning cost and the
  trials of the calls it applies ahead; a queue that would end before the
  splice is drawn on to it first. Before a call's trial the queues are drawn
  to their depth and past the trial's expected cost and the stall reserve,
  so a long trial never lets them run dry.
- A moving queue holds a stall of the planner loop, and the service it
  lands in, past the lead, and a late reply: no top-up follows a head
  whose SEGMENTS reply is outstanding, and none follows a lost reply until
  a STATE tells what it left queued. The reserve (probe
  `planning.reserveUs`) is 1.5 × the longer of the `reserveUs` option
  (60 ms) and the longest gap between the loop's services seen lately
  plus the longest such wait for a reply (probe `planning.replyUs`), both
  halving every 10 s, up to 150 ms. A lane is topped up once its queue ends within the configured
  lead plus the reserve (and never later than three quarters of its
  depth), and filled a quarter depth past that, at least to its depth.
  The deepest queue (200 ms of segments of at least 250 µs, or 1 s of a
  settled scan's [laps](./motion-stream.md#laps)) stays inside the controller's
  4096. A replan starts only on queues holding the
  reserve, so one that overruns its estimate keeps the previous plan flying
  while it is planned again with a longer lead: a loop held up degrades to
  older samples and a longer lag, not an underrun. The depth costs age:
  on the simulated rig's tracked line tours the samples' median age is
  54 ms at the default reserve, against 41 ms with none.
- Inputs that hold the loop for more than 4 ms are interleaved with
  top-ups. A track sample followed by a later one of its track, with no
  other input between them, is superseded unplanned; it still counts as an
  input. A new calibration under shapes takes effect once what the lanes draw
  of them under it has been found, off the loop: up to about 3 s in the
  baseline profile, through which the old one keeps flying.
- Restarts after a resync closer together than 2 s wait a backoff doubling
  from 50 ms to 1 s, so a lane that keeps faulting never restarts in a
  storm. A halt is no fault: the program after it starts without the
  backoff and is not counted in `restarts` (rig run 32: an app halting on
  every lost track and resuming on its return counted 32 restarts in about
  40 s, each return waiting up to a second).
- The stream thread, the controller link's reply thread and the threads of
  native links feeding it (`linkTrack`, `linkSetpoint`) run at the
  user-interactive QoS on macOS.
- A lane the planner faulted on goes on with the brake its fault pinned until
  its retry, so its queue never ends moving.
- A lane that stood at its rest since its last drawn segment (a restart
- Every underrun is logged with how far the lane was planned past it, its
  packets whose reply was lost, those in flight, the service gap, the reply
  wait and the reserve; every restart after a fault is logged with each
  lane's cause and the backoff.
  whose first plan was never drawn) replans from that rest: nothing planned
  after it is kept, so it takes any program it can draw from rest anywhere
  in the range.
- **A live lane has run dry when, by its plan, the mirror should have moved at least one DAC step on
  either axis since its queue's end**, seen when the host wakes: the host reports the underrun itself. The
  controller stays silent where the end's motion rounds to none, a short last segment or a slow target. It
  is the same fault, told once, with the same restart and withdrawal of the lane's visits. The controller
  suspends no trigger: one due before the host wakes still fires, on the held pose.
- A mirror that should not have moved holds its place, whether it stands or creeps, such as a target that
  drifts a step in seconds: nothing is reported, it goes on from there, and the other eye plays on. A scan
  whose queue ends at a reversal is reported once its plan is a step past it.
- A splice asked for while such a queue plays out within the lead (3 ms, up to 50 ms after late refusals)
  waits for its end, both eyes topped up: the controller refuses one that neither continues the queue nor
  starts from rest. So a live edit may wait that long. A Stop of one eye never waits.
- Known limits: a replan reads the clock again after that check, so a queue may still end within its lead;
  the controller refuses the splice (`Gap`) and the lane restarts.
- Known limits: a restart after a real stop replans without waiting for the clock pair to tighten.
- An edit that waits for the clock pair to tighten leaves the lanes on their plans, topped up.

### Scan timing {#motion-scan-timing}

`prepareScan(eye, program)` finds what `scan()` draws of a program on a worker
thread and keeps it; `scan()` of the same program then answers without a
search. `prepareVisits(list, options)` does the same for `visits()`. A stream halts once its host has been silent for `HOST_STALE_NS`, or
once a call into it has lasted a whole controller lease (3 s): a hung search
cannot keep the mirrors driven.

`scan()` returns `{left, right}` `ScanTiming` per requested eye: `periodUs`,
`rows`, `rowUs`, `turnUs` (between rows), `backUs` (after the last row),
`sweeps`, `validFraction` and `fastest`. Each sweep (`{startUs, lengthUs}`,
mirror time from the period start) is where the modelled mirror holds its
row's line within `toleranceD`, in the steady state the command settles into: on a
lane with a mirror record, the record's response to the command as fitted,
across its resonance and Q range; without one, the datasheet mirror's
response to the uncompensated command, sampled on the controller's tick
grid. Without a record the sweeps describe the datasheet mirror, not the
rig's: they hold for it only as far as its resonance, Q and delay match. A
scan's sweeps hold the least tolerance from the planner's
(`Tolerance::scan_d`, 3 d) up that keeps half of every row, a ring's its whole
period; `toleranceD` is that tolerance, and `residualD` and `residualRad` the
mirror's largest departure from the rows' lines inside the sweeps, ringing
included. `reach` is the size drawn as a part of the size asked. The first row's sweep may
start before the period; a sweep may run past its end. A ring is one sweep.
`validFraction` sums the sweeps over the period. The 2 d tolerance is the
planner's (`Tolerance::sweep_d`); at the rig's 31 px/V it is about 0.4 px.
Each corner plant other than the record's own is judged against the
record's mirror, less its steady response to that mirror's rate and
acceleration: a mirror that draws the rows a little later or larger than
the record holds them up to its calibration, and only the ringing the scan
leaves in it counts against the sweep.
The record's spread covers resonance and Q, not delay: a mirror whose delay
differs from the record's by δ sits δ × the row speed along its row from
where the sweep expects it (20 µs at a 3 V, 40 Hz sawtooth: about 1.1 d).
`fastest` replaces the raster gaps with minimum-time turns at the lane's
limits; `{periodUs}` keeps exactly that period by lengthening the rows, or,
where the turns do not fit it, by closer turns and then a smaller shape: their
ringing tolerance is raised up to 4096 times (`LOOSEST`, 0.5 d to 2048 d,
past which a turn is the bang-bang arc at the caps), then the shape shrinks to
0.98 of the largest size that draws (`EDGE_ROOM`), since at the very edge only
turns that ring many times more draw. Both values are empirical, from sims 100
and 103. A scan blends straight into one of another period when the two are
within 5 % of a period of the same phase (`IN_STEP`, empirical, from sim 107);
further apart it is a transfer onto a new path. `keepPitch` also keeps the rows
rowUs + blankUs apart: a row lengthens only into its own blank, and the flyback
keeps the rest of the period. On a lane
with a mirror record a fastest turn is the command's own: a time-optimal
parabolic bang-bang between the rows' command lines under the slew,
acceleration and range caps (less the fitted cubics' rounding), convolved
with a ZV, ZVD (extra-insensitive: the small residual at the design
resonance that leaves the least ringing across the corners) or ZVDD input
shaper. The shaper is tuned to the middle of the resonances the turning
axes' records allow, and to their mean Q. Its taps are positive, so the
shaped command keeps the caps of the base arc; between a snake's rows the
acceleration cap holds for the shaped command instead. A base arc up to two resonance periods longer than the shortest is taken
where its own timing cancels more of the mode. These finer searches (the
extra-insensitive shaper, the longer arcs, the shortest settling a pass
finds, sweeps judged against the record's mirror, blends that may use their
paths' own fitted acceleration) are a repeating scan's; a tour's lanes keep
the coarser search its replans afford (`LaneConfig::scan_turns`). The order is the one
giving the shortest turn whose residual ringing stays within 0.5 d. The
ringing is checked with each axis at every corner of its own record's
resonance and Q range (5 % and Q halved or doubled for a record without
one). The next row starts once the record's mirror is within 1 d of it.
Where no shaped turn fits, the turns are blends of the mirror path.

On a lane with a resonant record the fitted cubics' integer controls also
round to keep the resonance still. Each control is rounded down or up so
that the rounding error so far drives the mode least. Otherwise the
rounding, at most half a unit of command, rings the mirror up to Q times
that.

The limit at 80 Hz is the resonance itself. The sawtooth's fourth harmonic
(320 Hz) sits inside the records' resonance band, so the declared sweep of
a 3 V, 80 Hz sawtooth varies by eye, axis and centre between about 0.07
and 0.37 of the period. At 1 V it is 0.53 to 0.67. `scan()` keeps the fastest turns and the timing it
found per eye, calibration, profile, requested period and shape, so a scan
that moves only a volts centre reuses them. With `keepTurns` a raster of a kept period is
drawn on the rows and turns last found for its rows and period, at any centre, size or
axis, where the caps allow it: an edit in progress costs no search, and its residual
reports what its own turns would leave less of. One such scan blends into the next with
both running on (`Lane::inStep`), when they have one period, or two periods and one phase
as the blend begins; other scans are joined at the start of a row. `axisRad` rotates a snake or raster.
A ring's `cycles: [x, y]` (integers 1–16, default `[1, 1]`) and `phaseRad`
make it a Lissajous figure, x `cos 2π·x·φ`, y `sin(2π·y·φ + phase)`; `[1, 2]`
is a figure eight.

### Visits {#motion-visits}

A visit lands its eyes on a target (optionally with a shape) and opens one
exposure window. Fields beyond `target`, `shape`, `phaseAnchorNs`, `eye`,
`cameras`:

| Field | Meaning |
| --- | --- |
| `settleUs` | Wait after landing before the window may open. |
| `dwellUs` | Window length; 0 without `pulseUs` visits without a trigger. |
| `pulseUs` | One number, or `[left, right]`. Each camera gets its own trigger of its pulse, the longest opening first and the next 1 µs later; the window lasts the longest pulse or `dwellUs`. C pulses for the whole window. |
| `codePeriodUs`, `codeAnchorNs` | The window opens on the first boundary `codeAnchorNs + k·codePeriodUs` (host ns; default anchor `phaseAnchorNs`) after the eyes have settled and the cameras are free. |
| `deadlineUs` | Longest wait for that boundary. Past it the visit is skipped this round. Without it the visit waits. Needs `codePeriodUs`. |
| `fastest` | Raster only: minimum-time turns, as `scan`'s `fastest`. |
| `sweepToleranceD` | Raster only: distance from the drawn path, d, within which the row's sweep is declared. Without it, the least from 2 d up whose sweep holds one code period, or half the row of an uncoded visit. |

- The eyes of a visit land together; an eye free earlier leaves earlier, and a
  mono visit leaves the other eye free.
- A raster visit with `codePeriodUs` opens every window at the same phase of
  its sweep: the row starts a fixed time before the window's boundary, and the
  transfer lands on the moving row. `phaseAnchorNs` then only stands in for a
  missing `codeAnchorNs`. A row its transfer cannot reach by one boundary
  waits for the next, which does not count against `deadlineUs`.
- Without `phaseAnchorNs` a periodic shape is entered at a free phase: the
  first plan of a visit tries eight phases of its period, counted from the
  shape the lane leaves, and lands on the soonest; later rounds try the phase
  found and its two neighbours. A ring window opens as soon as the eye has
  landed and its cameras are free, wherever on the ring that is, and the
  eye leaves from where it closes. Only `codePeriodUs` makes a window wait
  for a phase. A call's trial plans one phase per visit: it checks that the
  tour draws, not how fast.
- A raster visit lands on the start of its first row; with `fastest` on a
  modelled lane its transfer is a commanded turn from the line the lane is
  on (a landed row) onto that row at sweep speed, lasting as long as the
  landing asks, so a one-row line visit has no flyback of its own. Its window
  opens on the row's declared sweep (centred on it when the sweep is longer
  than the window), on the code clock when asked.
- The command never leaves a window open where a replacement splices: a
  replacement starts at the close of every window open at the splice and of
  every visit trigger kept, and the tour's cameras stay busy through their
  readouts after them, whichever eye planned its window first. Triggers the controller may fire before a
  withdrawal reaches it (those opening within the lead and 1 ms of the
  splice) are kept.
- `visits(list, { repeat, jumpUs, quality })`: the gap rule. A visit's
  window opens a gap G after its eyes' previous window closes: the manual
  `jumpUs`, or in auto (`jumpUs` 0 or absent) `quality` q (0–1, default 1)
  times the auto jump, which leaves, lands and settles as above. q = 1 is
  that auto jump; q = 0 opens each window as the one before closes, so a
  tour of point visits loops at 1 / Σ exposure. With G shorter than auto,
  the eyes leave as the window closes, cutting a move short, and land by the
  open where their fitted transfer fits the caps, otherwise on their
  shortest transfer; the window opens at G regardless, the mirror still on
  its way, which is the path distortion. Only physical limits hold a window
  past G, named in the record's `jumpBound`: a camera's readout (at least
  one controller tick, 50 µs, after its release), a code boundary, a row's transfer and sweep, a
  deadline's retry. A raster's turns ring 0.5 d / q (q floored at 0.1). Each
  visit record carries `jumpUs`, the gap flown, and `strayRad`, the
  predicted distortion: the farthest a mirror at the record's spread corners
  (least damped side), driven by the planned command from at most 120 ms
  before the visit's transfer, strays from the
  intended path inside the window, less its steady lag, in rad; predicted
  every eighth round of the tour (null in the others, and where the
  prediction passes 1 rad). A window flown off its target this way stays
  `Ok`; `OffPath` keeps its rule below (the lane leaving its plan).
- A tour whose lanes restart 5 times in a row, each within 2 s of the last,
  stops with fault `restart` naming the cause.
- `setReadout({C, L, R})` sets each camera's shortest time from close to next
  open. A visit's window waits until its cameras are free, so one eye's
  readout overlaps the other eye's visit. A request (`expose`) opening inside
  a camera's readout is refused with `Overlap`.
- A single exposure names its time (`atNs`); `expose` throws without one. A
  repeating one may leave it out and starts at the first slot it can take.
- A camera without a readout is triggered as planned. A trigger of it that
  times out after opening within 10 ms of the camera's previous close is
  reported with status `Unpaced`, `reason` `"readout"`: the camera was most
  likely still reading out. Probe `unpaced` counts them.
- A reported `Ok` record on a lane that inverts its mirror record turns
  `OffPath` when the guard clamped its command; how far the modelled mirror
  leaves its path is the record's residual, never a status;
  a window that overlaps a time its lane was off its plan (from a resync to
  the restart's first command) is `OffPath` on any lane. A resync withdraws
  the lane's tour triggers that can still be withdrawn. A recalibration's
  brake rests long enough to outlast the next replan's splice and ends at
  rest. A reported
  `Ok` record turns `Late` or `Short` when a strobe rises more than 250 µs after its
  trigger or stays open 250 µs less than the pulse (`reason` gives both).
  Probe `offPath` and `strobeLate` count them.
- A trigger the controller took whose record never arrives (its packet lost
  on the wire) is reported a second past its strobe deadline with status
  `Unrecorded`, `reason` `"no record from the controller"`, and a warning;
  probe `unrecorded` counts them. One a disable or HALT took off the
  controller's queue is `Disabled` or `Cancelled` instead, whether or not its
  record came. A record arriving before its trigger left
  the queue still settles it once.
- Records report per eye the sweep tolerance (`sweepToleranceD`), the size
  flown as a part of the size asked (`reach`) and the modelled mirror's largest
  departure from the path asked for in the window (`residualRad`; null without a
  mirror record).
- A skipped visit gives one record with status `Skipped`, `reason`
  `"deadline"`, no trigger, and `plannedOpenUs` at the boundary it would have
  used; it is reported once the replan can no longer change it. Probe
  `skipped` counts them. A round that skips every visit waits for the first
  boundary one of them could keep.
- A new list of no more visits for a repeating tour in flight takes over behind
  the visits it has planned (up to 200 ms): it goes on from the tour's place in
  the list, and no planned visit, trigger or window time changes (sim test 108).
  A list of more visits brings a target in, new or back from a lost track: it
  replaces the unplanned tail at the lanes' next splice, and the target flies
  within 250 ms (sim test 100).
- A tour whose lanes plan again (a recalibration, a fault, a restart) replaces
  the unplanned tail and its queued triggers; a repeating
  tour restarts at the visit after the last one kept. Each eye leaves for the
  new list's first visit from where it is once its kept windows close: the
  pieces planned past them are dropped, so no visit departs midway through a
  transfer of one the new list dropped (simulated rig: a resend every 250 ms
  left blends of up to 1.3 s).

### Exposure records and events {#motion-exposures}

- A record carries `pulseUs`, per eye `left` / `right` with that camera's
  `pulseUs` and strobe edges, `status`, and labels `slot` / `program`: a
  request's own labels, or for a visit its list index and the list's
  generation.
- A repeating request starts once its lanes are on their path. By default it
  skips each slot a transfer would cross; with `throughTransfers` it fires
  through them until a lane faults, and `residualRad` is measured from the
  path asked for instead of the planned transfer. Such a request beside
  another of its cameras that has started, starts at once. `replaces` hands
  over from older requests: their triggers opening more than 20 ms past the freeze are
  dropped, and the new slots begin after the rest. Until one of its triggers
  went to the controller, a slot a repeating request is too late for is passed
  over without a record: the first exposure is the first slot it can take.
  Its triggers are queued as far ahead as the motion they fire on (100 ms at
  least), before a replan starts, and a lead raised for a slow plan is not
  theirs: a planner stall that motion outlasts drops no slot (rig: replans of
  a wide MirrorLink edit held the planner about 100 ms and emptied a 100 ms
  trigger queue over 150 ms of motion). Between queued inputs that take long
  the planner reads the controller's replies first, then tops up segments and
  triggers alike, so a burst of edits drops no slot either.
- Per eye, `segments` is the commanded path and `atRise` / `atFall` the
  command at the strobe edges, a staircase of 50 µs ticks: on a moving path it
  reads up to a tick's travel apart from visit to visit while `mirror` at the
  same edge does not. `intended` is the reference, target plus shape, at the
  window's middle.
- `mirror`, like `poseAt(t).mirror`, is the modelled mirror: a plant's
  response to the command as sent, in magnitude and phase. With a mirror
  record it is the record's; the planner inverts that plant, so it matches
  `intended` wherever the command can hold it, and shows the record's own
  path through flybacks, brakes and replacements. Without one the command is
  uncompensated, and it is the datasheet mirror's.
- The probe's `program.commandPeakVolts` is the largest |command| per axis
  along the segments planned for the lane's program. Without a mirror record
  it stays within the targets and shapes, transfer overshoot aside; with one,
  the inverse can exceed them.
- `linkExposures(camera, sink)` sends an `ExposureEvent` for every exposure of
  that camera that fired to a native brick (a pipe ID of a raster-stack or
  alternating brick, or an IN port of tag `motion-exposure`), with open and
  close in host ns from the strobe edges (trigger and release without them),
  the planned open and the labels. A raster stack names each frame's batch by
  the matching event, follows a program change without restarting and
  restarts on a dropped frame; an alternating brick stamps frames with the
  planned open. Unlinked bricks fall back to frame cadence. Either side may
  close first.
- `linkPose(eye, sink)` hands a homography undistort brick read access to the
  eye's modelled mirror pose and the calibration's steering of that eye; see
  [pose link](./pipes.md#pose-link).

### Lost replies {#motion-lost-replies}

- A SEGMENTS packet whose reply is lost holds that lane's later packets. A
  later ACK proves it queued; otherwise a STATE asked after the loss decides
  from the lane's tail sequence and pose: queued packets are kept, the rest
  are sent again while they still start ahead of the lead, and a lost head the
  controller never took returns the lane to before its splice and replans.
  Only what none of these can repair resyncs the lane.
- A TRIGGERS chunk whose reply is lost counts as queued and is sent again with
  the same IDs, once, and only while it still opens past the freeze; a resend
  refused as already fired confirms it. A reply held past the motion deadline
  delays every reply behind it, so a second loss sends the triggers behind
  the chunk instead of waiting on it: they would otherwise miss their sends
  and be reported Late with no fault. Triggers a
  replacement finds already fired (its controller's loop held it past the
  freeze) are reported as one `triggers` fault of value Late, `count` the
  chunks refused, when the next replacement comes or 250 ms after the
  first. The refused chunk left the controller's queue as it was: its
  triggers stay planned and go again with the next chunk, except those
  opening inside a frozen trigger the plan withdrew (or its readout) or
  inside one still open, on a shared camera: those fail Late, as the
  controller fires the old ones.
- Triggers that opened leave the planner's view of the controller's queue,
  but not those a chunk still in flight replaces: that view waits for the
  chunk's reply, so a late reply never has a later chunk overlap or reorder
  triggers the controller holds. A trigger in flight is never reported Late
  for opening before its reply, and its exposure record, when it comes
  first, is matched to it.
- A plan that took longer than its lead is not sent: the follow, scan or tour
  is planned again from the lanes as they were with the lead doubled
  (`lateRetries`), as for a head the controller refuses as late. A binding of track samples
  is bound again from the tour as it stood, keeping its timing: restarting
  the tour there cost a round of every visit (gaps of 200–400 ms on the
  simulated rig's tracked strip toured with a ring and a fixed strip). A tour's replan waits until
  every head it would follow has been sent, so a refused head always returns
  its lane to before its own splice. A lane returned so takes again a
  recalibration it had taken, and the visit triggers planned on the path it
  dropped are withdrawn, or, when the controller may fire them already,
  fly off the lane's plan (`OffPath`).
- A tour that cannot be planned in time stops with a planner `lead` fault
  (value: the plan cost or service gap, µs) and its lanes rest: a plan still
  late at the longest lead (50 ms), a head the controller refuses as late
  there, or the third underrun, each within 2 s of the last, while the
  planner's services lag past the deepest reserve (150 ms).
- A lane whose queue ends behind the lead is not drawn on from its tail: an
  active one is replanned from a splice, an idle one rests.
- A lost HALT reply sends HALT again.
- STATE reads wait a few round trips (`Patience.Motion`).

## Motion lease {#motion-lease}

Commands: `follow`, `scan`, `visits`, `expose`, `setTrack`, `dropTrack`,
`attachTrackSource`, `drive`, `linkExposures`, `linkPose`, `halt`, `setCalibration`,
`poseAt`.

- A command on an eye the lease does not hold throws. `expose` checks only the
  fovea cameras it names.
- Every accepted command energizes the drivers if they are not on; a command
  that throws leaves them as they were. A refused ENABLE arrives as an
  actuation fault `{source: "actuation", kind: "refused"}`.
- `endsPrograms(fault)` (`motion-node.ts`) names the faults that cleared every program: the
  actuation faults `halted` and `closed`, the planner faults `closed` and `hostStale`.
- Planner refusals from rest throw with the planner's `code` and `lane`; later
  refusals arrive as planner faults. `limits()` gives each lane's
  `{rangeVolts, slewVoltsPerMs, edgeVolts}` in the active profile. `edgeVolts`
  is the farthest a lane moves to as fast as anywhere: command volts per axis,
  inside the range by the room to turn back and the fitting tolerance. A still
  target past it is flown there.
- Callers report a refusal through their session's refusal state, once per
  run of refusals, and keep the last accepted target.
- Past the range the volts marker servo stops at `rangeVolts`; a still target is taken to
  the edge by the planner. The app shows on that eye's pad how far short it stops: one look
  (`MirrorPad`) in every app that steers by hand. A calibration measures only at the pose asked
  for, so Drift and Whole Rig fail a move that stops short at once (`followsFully`) with `refused`.
- `onExposure` delivers records that touch the lease's eyes or carry one of its
  request IDs. `onFault` delivers faults on its lanes, lane-free faults and
  actuation faults.
- `acquire(owner, {profile: "baseline"})` asks for the baseline profile
  if the lease switches the output on (see the [arbiter](#actuation-arbiter)). The grant says
  what the controller applied; a session that needs baseline checks it.
- Track IDs are exclusive across leases. `attachTrackSource(id, source)` links a
  native producer to a track and relinks it after a reconnect.
- `linkExposures(camera, sink)` feeds a camera's exposure records to a brick's
  `exposures` port, relinks after a reconnect, and returns the unlink; `release()` unlinks.
- `drive(eye, node)` lets a `mirror-out` node aim the eye, each sample as `follow` would,
  without JavaScript. **A halt or a hold of the eye, `hostStale` or `closed` ends the link in the stream itself**, so no
  sample moves a halted mirror; the session drives again to go on. `MotionSession.drive` holds
  that link exactly while the eye is calibrated, connected and does not stand.
- `linkPose(eye, sink)` links a homography undistort brick's `pose` port the
  same way. It needs no eye ownership. Sessions unlink before the brick
  detaches.
- Only a lease holding both eyes may set the calibration.
- `release()` drops the lease's tracks, cancels its exposure requests, unlinks its sources and rests its eyes:
  a halt when nobody else drives, otherwise a hold at the current command on
  the released eye. The last release returns the calibration to identity and
  disables the drivers. A step that throws is reported and the rest still run;
  the actuation lease always ends.
- `releaseOwner(owner)` releases every lease the owner still holds. A
  resource-scoped session calls it with its name after its scope drains, so a
  teardown that threw before its own `release()` still leaves the mirrors unleased.

### Program ownership {#program-ownership}

A scan, a visit list and a follow target are all programs of the lease that
owns the eye. Starting one replaces the eye's previous program inside the
motion thread.

## Actuation arbiter {#actuation-arbiter}

Source: `app/orchestrator/actuation.ts`

The drivers are wanted on while the operator allows it, the process is not
quiescing and at least one lease asked to energize. Every change runs in one
chain. ENABLE and each DISABLE attempt are bounded by `REPLY_TIMEOUT_MS`; a
DISABLE is retried once. **The host sends no ENABLE within 0.5 s of the last
ENABLE it sent or the last disarm it saw finish** (answered or given up; also the
one a connect does to drivers it finds on): the controller would refuse it. It
waits out the rest, and the Controller indicator's tooltip reads "Controller
enabling". A DISABLE never waits: whatever takes the drivers off ends that wait.
A failed ENABLE counts as possibly on and is disabled when the lease ends. An
unplug while possibly on leaves quiesce unconfirmed.

**The profile is chosen when the output is switched on; a lease that asks for another while it is on is
told which one it got.** ENABLE requests baseline when a lease that waits for it asked for `baseline`,
else lifted. The controller keeps its profile until ENABLE goes off, and the host does not switch off and
on for a later lease: that lease's `missed` names what it asked for, the grant what runs, and the Controller
indicator's tooltip reads "Profile: asked baseline, running lifted". The next time the output is switched on
the leases of then choose again.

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
    The profile names the volts-to-angle fits it was measured on (`staticHash`,
    from `mirrorSteeringHash`) and qualifies while both are unchanged. A new
    lens, drift, baseline, magnification or homography keeps it; a new
    extrinsic record ends the pinned profile, which qualifies again if its
    volts-to-angle fits are the same.
  - Without one, the planner models the datasheet mirror (317 Hz, Q 13)
    behind the controller's driver filter.
- The calibration ID is the triple's static mirror hash.
- `rawSteering(calibration)` zeroes every eye's drift, for measuring drift
  (calibrate-drift); its ID gains `/raw-steering`.
- An eye model carries the drift's two pointing angles. Its
  [roll](../application/calibration.md#drift-storage) stays with the host.

### Motion session {#motion-session}

Source: `app/orchestrator/motion-session.ts`

`openMotionLease({owner, triple, aim, from?, poseLinks?, adjust?})` acquires
both mirrors for a session and keeps the triple's motion calibration on the
lease: every 33 ms it loads the calibration for a newly active controller or
after an invalidation, and once it is on the lease calls `aim` for every newly
bound connected controller; `aim(eyes)` sends the targets of at least `eyes`. A new calibration re-sends them; nothing is
aimed while a load is in flight. A failed load is not retried until the
controller changes. `adjust` rewrites each loaded calibration before it reaches
the lease. `poseLinks` names the per-eye pipes the lease's pose follows.
`ready(waitMs)` waits for the calibration or fails "Mirror calibration
unavailable"; `release()` stops the watch, unlinks the poses and releases the
lease. `useMotionLease(scope, …)` registers that release on an activation
scope. Every triple-steering app uses it.

### An eye stands from a halt until a command names it {#halt-rule}

`MotionNode` keeps that one fact per eye, and every lease passes it: `follow` and `drive` reach only the
eyes that do not stand. From it follows:

| | |
|---|---|
| Output off, a disarm, a lost link, a stop of the planner's own (`hostStale`, `closed`) | both eyes stand |
| Opening (`acquire`) | a command to its eyes, if the output is permitted |
| `steerable(eye)` | **the command**: with the output on and the controller there it wakes the eye, which gets its target again |
| `follow`, a re-send after a calibration or a reconnect | only send, and wake nobody. What `aim` reaches reads `halted`, never `steerable` |
| `scan`, `visits` | refused with `Superseded` when one of their eyes stands: an edit, a tour step or a start that a halt overtook ends with the halt |
| A refused write | no command |

Steering L moves L alone (Manual Control, a trim in MirrorLink); a direction, which only both
eyes can take, waits for both. **A standing eye takes no scan, visit or follow; Start names its eyes.** An
exposure moves nothing and is not checked. Named limits: a command during a lost link can wake its eyes before the
controller is back, and a lease's own `halt()` lets no eye stand, so a re-send moves it again.

**A halt carries its cause, and one title says it in every app.** The node keeps the cause with the standing eye
(`lease.stoppedBy`): null when the drivers went off, else the kind of the planner's own stop. The drivers take the place
of a planner's stop, never the other way round. A planner's stop looks as `halted` does and says "Stopped: the app
stalled" (`stoppedTitle`), but its status is `waiting`, for the output is on and the next command is
taken. Its fault reaches the host later than the stop: a follow sent in between is refused as `Superseded` and counts
as sent to none, not as a refused target, and the node halts the stream as the fault arrives. A servo is linked again by
the command that wakes its eye; nothing links it by itself.

While the mirror output is off a session shows `halted`. **What it shows
follows the output; the mirrors wait for a command**: `halted` goes when the output is on again
(`showHalt`). The status clears with the first eye that wakes: nothing on screen says that the other still rests.
`halted(on)` reports when both stand, and a session's
`LeaseStatus` keeps `halted` over every other status until the output is on. Trigger
sync stays in free-run until then, so the fovea views keep streaming.

**A halt is every time the drivers went off while an app ran, whoever switched them off**: the
operator's switch, the controller's own disarm, a lost link, a disconnect. The controller is
disabled as it connects, so every reconnect finds them off. The switch stays on through a lost link: the
command that ends the wait also puts the drivers on, and nothing else has to be pressed. An app that
opens before the controller connects has nothing to wait for, and its first connect moves the mirrors;
so does one that is left and opened again while the link is down, for its lease is new.

Distortion, Drift and Extrinsic follow their markers by themselves, and opening them is the command
that starts it. After a halt their status goes from `halted` to `waiting` (`stands`) until the
command `follow`, which accessories and the Agent can call too. A pad press, a self-calibration, a
platform sequence and a step of the wizard are commands as well; a marker ID or a gain is not. An app opened
with the output off waits too. Multi Tracking's tour and a Mirror Dynamics run end at a halt, and only their Start
flies again: an edit of a target does not. Whole Rig [waits for Continue](../application/calibrate-rig.md#rules).

## PID override {#pid-override}

Source: `app/orchestrator/pid-override.ts`

A client pins the output of a control law and lets go of it again. The slot only holds the
value: the session gives it to the native node that runs the law, which outputs it, steps
nothing meanwhile, and goes on from it afterwards.

## Clock calibration {#clock-calibration}

Source: `app/orchestrator/clock-calibration.ts`, `app/orchestrator/time-align.ts`

Device owner threads calibrate their own clocks and stamp trusted host time at
the source. The controller clock belongs to the motion thread; the controller
session publishes its fit from each probe as the `controller` calibration
(method `stream`). The camera clock-metrics bridge copies native metrics into
the JS registry for telemetry. No JS code measures or applies a clock offset.

**A camera whose clock is not yet calibrated says so as a named fault and keeps
trying.** Its node in `Graph.report()` runs on with the error
`clockUncalibrated`, the log says it once, and the calibration is tried again
every 3 s. Its frames flow meanwhile and carry raw device time.
