# Motion stream units {#motion-stream}

> Source of truth: `core/src/Motion*.cpp`, `core/include/Motion*.h`,
> `core/include/HostClock.h`; tests `test/motion-units.cpp` (each unit alone)
> and `test/motion-virtual.cpp` (all of them with the firmware, in virtual
> time).

What the motion stream does for its callers is in [controller.md](./controller.md#motion-stream).
This page says which unit does what. The stream thread runs all of them but
the searches and links; other threads read the journal. A unit is given the
times it works on (the triggers ask their host for them), so a test sets them.

| Unit | Rule |
| --- | --- |
| <a id="clock"></a>Clock — `HostClock.h` | Every time the stream and the serial link read, every sleep and every job they hand to another thread goes through the link's one `HostClock`: the monotonic clock in production, a world stepped with the firmware in tests. A thread waiting on its own inbox or port waits outside it; a stepped world runs that thread's work itself. |
| <a id="settling"></a>Clock pair — `MotionClock.h` | **Nothing starts from rest, and no exposure request is taken, until the pair is off by less than the lead and the trigger freeze, 4 ms**: a trigger that is later than that reaches the controller after it fired. `errorUs` bounds it by some sample: how far the fitted line misses it, half its round trip, and the drift since. Until then the stream asks for STATE without a pause; after 500 ms it reports `clockSettling`, and the probe says `settling` until the pair is tight or nothing waits. A single exposure waits no longer: it ends as a `Cancelled` record, as it does by a halt; repeating ones and the programs start once the pair is tight. |
| <a id="planner"></a>Planner — `MotionPlanner`, `MotionInputs` | Turns the accepted programs into segments from a splice on, and keeps what flies when it cannot. |
| <a id="feeder"></a>Feeder — `MotionFeeder`, `MotionQueues` | Keeps each lane planned past the lead by its reserve, and sends its packets in order as far as the controller has room, a replacement's head alone and its continuations without waiting for the reply. |
| <a id="delivery"></a>Delivery — `MotionDelivery` | Sends what it is given and posts what became of it to the inbox; it reads nothing of the planner. |
| <a id="replies"></a>Replies — `MotionReplies` | Take what the controller answered or reported into the planner's state; motion leaves only by the next service. |
| <a id="repair"></a>Repair — `MotionRepair` | A packet whose reply is lost, and any refused behind it, holds its lane until a later acknowledgement or a STATE says which of them the controller holds; the rest go again while still ahead of playback, or the lane goes back before its splice, or starts again from rest. |
| <a id="triggers"></a>Triggers — `MotionTriggers` | The controller's trigger queue follows the plan one chunk at a time, except for what opens within the freeze. It asks its host (`TriggerSchedule::Host`) questions, sends and publishes through it, and changes one thing in it: `keepStill`, a lane must hold its command over a window. |
| <a id="records"></a>Records — `MotionRecords`, `MotionReports` | An exposure's record is what its trigger was planned on, what the controller reported of it, and what the journal and the aims say of its window. |
| <a id="journal"></a>Journal — `MotionJournal` | Holds what the controller plays: the acknowledged segments, cut by each replacement and ended by each brake, and the mirror path reported under them, for 5 s. After a brake the mirror path runs until the plant has settled. A disarm ends the plan: up to the first STATE without the drivers on, at most 50 ms after it, the journal holds the plan, then a brake to 0/0, where the lanes stand until the next plan. The real brake is in it only when a HALT went first, as when the operator switches the output off or the app lets go. Of an underrun just before, only the plan is kept. |
| <a id="searches"></a>Searches — `MotionSearch` | Find what a lane draws of a scan or a visit, once per calibration, profile and request, off the caller's thread. |
| <a id="limits"></a>Limits — `MotionLimits` | A host whose probes go unanswered is lost once and let back in by one answer; a tour ends at its third underrun with no two seconds clean between; a sample stamped ahead is told of once until a good one comes; restarts in a row wait twice as long each, a second at most; a head refused as late goes again under twice the lead, 50 ms at most, until one is held. |
| <a id="tracks"></a>Tracks — `MotionTracks` | A sample past what the lanes take is drawn at the edge of it, or held back for the one before, and refused only where a lane cannot reach at all. |
| <a id="scan-times"></a>Scan times — `MotionScanTimes` | While any eye scans, host times are converted by the pair the first scan took, so a scan keeps its phase through drift and through a new period. |
| <a id="links"></a>Links — `MotionLinks` | Feed tracks and setpoints in, and exposures and poses out, on the threads of the ports they join. |

Calls go one way: inputs, replies and the service call the planner, the
planner fills the queues, the queues go out through delivery, and what comes
back is an event in the inbox.

## Searches and newer requests {#claims}

`scan` and `visits` answer with a promise. What was found before is posted
within the call; anything else is searched for on a worker first. Each call
claims its eyes, and so does everything that says what an eye does next:
`follow`, `scan`, `visits`, `halt`, `hold`, `close`, a host gone stale and a
closed link. **A search posts only for the eyes no later claim has taken**, so
none that ends late starts motion again; with no eye left its promise rejects
as `Superseded`. A visit list flies both eyes or neither. **A halted eye moves
only on a command issued after the halt**: not on a list still on trial, nor on
a command that was waiting when the planner halted by itself. The planner keeps,
per eye, the claim of its last halt or hold and judges every producer by it; a
native source claims nothing, so its setpoint carries the claims as they were
when it arrived. An `expose` waits for no search: it is scheduled on what the
lanes do when it is made. A calibration or profile that changes under a search
starts it over; a track that moves on under it changes nothing, for a request
is judged on the tracks as they were when it was made.

The host is stale once a probe has waited 1.5 s for its answer, whatever it is
busy with. A planner that is stuck, or in one long cycle, cannot say so: when the mirrors
brake on empty queues 150 ms or more after it last served them, the link's
thread reports `plannerSilent` with the length of that silence. The controller drops the drivers after a 3 s lease on its own.

**A follow takes only finite targets; a non-finite one is refused as Range and
the eye holds.** This does not cover a scan's centre, a tour, or a later sample
of a track being followed, which reach the lane another way.

**A still target past the edge is flown at the edge; the result says how far
short.** The edge is one number (`LaneConfig::edge`), applied in one place
(`Lane::toEdge`): to answer the call (`Followed::shortVolts`: command volts
asked less flown, per eye and axis), to draw the program, which keeps the target
asked for, and to state the shortfall of now (`Stream::shortfall`). This does not
cover a scan's centre, a visit, a track or a linked setpoint past the range: those
are refused, or for a track's later samples moved inward.

**Named limit: the shortfall is that of the last follow accepted at its call.**
One the planner then refuses from the lane's motion (a "plan" fault) still counts,
though the eye goes on with the program before it, until the next command. A stop
of the planner's own (`hostStale`, `closed`)
ends it like a halt, before its fault is told, and no setpoint
claimed before a stop brings it back.

**A halt, a hold, `hostStale` and `closed` end the setpoint links of their eyes:
after one only a command or a new link moves them** (`Stream::stop`). This does not
cover a disarm of the controller's own, which keeps the links;
the app halts on a disarm. A servo that went on
sending while the host was stale moves nothing once the host answers; its app
links it anew.

**After a stop of its own (`hostStale`, `closed`) the planner takes nothing until
the host has handled the fault** (`Stream::stopSeen`, called once JS has run its
handler). A stalled host's overdue timers run before it hears of the stop: until
then a follow, a scan or a visit list is refused as `Superseded`, a setpoint is
dropped, and a setpoint link made meanwhile ends with the acknowledgement.

**A follow is judged by the profile last asked for, a scan by the one the planner
has taken.** The planner takes a follow after the profile asked for before it, so
that one's edge is the edge it is flown at. The controller's own word on its profile
overtakes both. A scan is searched for a lane as it is
and drawn again if the profile changes meanwhile (`Stream::request`).

**A track is taken only if its stamp is not ahead of the host clock; one stamped
ahead is refused with a named fault and the eye holds.** Ahead means by more than
`POSE_MATCH_NS`, 2 ms, which a frame's stamp may be off by anywhere else too.
`trackAhead` is reported once until a sample is taken, or the track is dropped or
linked anew. A setpoint stamped ahead, which says nothing of a path, is taken but
holds back none after it.

**A track's sample that is not finite is refused with a named fault and the eye
holds.** `trackNotFinite` covers the direction, the velocity and the distance (an
infinite distance is parallel eyes) of every source, and is reported as
`trackAhead` is.

**A follow of a track with no sample taken holds the eye where it is until the
first one.** This does not cover a scan about such a track, which is drawn about
the centre of the range until then.

## Laps of a settled scan {#laps}

A scan on a still target draws the same lap every period. **Once the lane has
landed on it, and if `laps` is "repeated", one whole lap is cut at the period,
and from then on the lane repeats that lap to the bit** (`Lane::lapSegments`); the controller is sent
REPEAT requests of segments it still holds. Anything planned anew ends the
laps, and the next ones begin a period after its landing: a drag streams, and
a settled scan costs a few packets a second.

- **`laps` is "streamed" unless asked**: every lap is then sent as it is drawn.
  The app asks for "repeated" unless its Settings (`scan_laps`) say otherwise.
  Only MirrorLink's scan takes it: it is the one app that calls `scan`; Multi
  Fovea and Mirror Dynamics draw their shapes in tours, which are streamed. For it
  on the rig both flew without an underrun and within 5 µs of the period, at
  2.4 % against 4.3 % motion CPU and 36 against 119 packets/s, and a 0.5 s stall
  left a 0.4 s gap streamed, none repeated
  (`.worker-logs/2026-12-25-arch/rig-13/results.md`, §6).
  `setLaps` changes it live: a repeating lane goes on from the end of a lap, a
  streaming one begins with the next whole lap, and the queue never runs dry in
  between. Probe
  `program.laps` tells what a lane does; the profiler shows it, and MirrorLink's
  captures and recordings keep it with the setting (`scan_provenance.laps`).
- **The controller plays only the laps it was granted.** Only the planner's
  service grants them, 0.75 to 1 s ahead (`repeatedDepthUs`). A planner stalled
  for less disturbs nothing; past that the lane brakes as on any queue that ran
  dry, and starts again when the planner does. The link's keep-alives renew the
  lease but grant no laps.
- A lap is made of ordinary segments with their own sequence numbers and times.
  Replies, losses, replacements, the journal, exposures and records treat them
  as such.
- A scan is sent lap by lap as it is flown when a lap takes more segments than
  the ring holds (probe `program.laps`: "too long"), when its caps cannot
  follow it, so no lap is drawn as the last, or without a mirror record.
  Tours and scans on tracks are streamed.
- Repeating exposures are queued as far ahead as the laps are granted, or as
  [the trigger queue](#trigger-horizon) allows.

## A scan's phase {#anchors}

The controller's clock keeps a scan's phase. **While any eye scans, scans
convert host times by the pair of times the first of them was anchored at**, so
an edit of the phase or the lock step moves the phase by exactly what it says,
on either eye, however far the clocks have parted; a repeating exposure on a
scan opens as far from its anchor as the host asked, at the whole number of its
periods nearest its time. Motion and windows so move together or not at all.

**A new period is stated, not computed, by the caller**: `carryPhase` names the
old and the new one, and the stream moves the anchor so that the scan is as far
through its period as before at the instant the edit is accepted. The caller
cannot: it knows the host's time, which the scan left behind by the drift since
its first anchor. The answer's `phaseAnchorNs` is the anchor to expose by, and
the one the other eye joins.

## Tracks under a new shape {#recoast}

A track sample is coasted no further than what is drawn on it can brake
inside the range. A program or tour that draws a new shape on a track takes
the last sample again under that rule.

## A stall is remembered {#reserve}

A moving queue holds 1.5 times the longest recent planner stall and reply wait
together, at most 150 ms, and forgets half of it every 10 s. **One stall
therefore deepens the queues, and ages the samples drawn on a track by some
10 ms, for tens of seconds after it**; `planning.reserveUs` and `replyUs` in
`probe()` tell. A stall past 150 ms underruns, and the tour restarts by itself.
**A starved host ends in one named fault, never an endless restart loop**: five
restarts in a row end the tour with a `restart` fault, and three underruns on a
full reserve, each within 2 s of the one before or of the restart after it, with
a `lead` fault; only the caller starts it again. By design one or two such
stalls, or any the reserve covers, end nothing.

## Windows ahead {#trigger-horizon}

**The trigger horizon is the queue divided by the window rate, at most 1 s**:
the windows of repeating exposures are queued as far ahead as the motion is
planned, and together fill at most three quarters of the controller's 256
triggers, shared evenly. Two requests at 50 Hz reach the full second, 64 of
them 60 ms. `probe()` tells the shortest as `triggerHorizonUs`. A planner
stalled for longer loses the windows that open meanwhile: one `windowsMissed`
fault a stall, with their number.

## Virtual time {#virtual-time}

`motion-virtual` runs the real stream, link, serial framing and firmware on one
thread. The host's clock advances by a set cost at each read the stream thread
makes, and the controller and the link's receive side run through that time;
nothing sleeps. A scenario therefore puts the same bytes on the wire at the
same times in every run: each runs again in a new process and the two digests
(frames, records with their paths and samples, faults, counters) must agree.
`--record <dir>` keeps the transcript, and two of them are compared with
`cmp`. The suite flies only the scenarios of the ctest target
`motion-joint`; on a developer's machine the native tier of the gate flies them all,
once each, when the motion code changed (`MOTION` in `scripts/gate-paths.mjs`):
about 2.5 minutes. CI skips that stage and says so.

**At the range's edge a filtered track may miss by 5 px, and by 8 px on a slow
host**, whose samples are 44 ms old instead of 32 (40 seeds: 3.7 to 4.5 px and
5.4 to 6.9 px). The difference is the tracking filter's velocity error: with the
true velocity the slow host keeps the 5 px.

Every scenario ends with the stream closed and the host dead: the mirrors must
be at rest within 100 ms and the driver rail off within the lease.

What a virtual run cannot show: the operating system's scheduling, thread
races, USB timing, partial reads and unplugging, real planning cost, N-API, and
the analog mirror. `READ_US` sets the cost of a clock read, `DRIFT_PPM` how much
faster the controller's clock runs, `SCANS=repeated` has the
controller repeat settled scans in every scenario.

## Rules worth a second look {#open-rules}

- **`Lane::leavesRange` and `Lane::coast` judge a track from its stamp on,**
  never before it.
- **`trackSeries` and `Track::at` extrapolate back from the stamp without a
  bound.**
- **A lane whose path is refused while it is drawn brakes along that path, to
  its value there within the range** (`Lane::pin`, `Lane::stopBlend`), not to
  where the eye was.
- **A lost trigger chunk is assumed queued, a lost segment packet unknown.**
  A trigger chunk replaces by ID, so sending it again is harmless and it goes
  once more, blind; a segment packet that the lane already plays would be
  refused, so it waits for a STATE. A chunk never queued shows as the Gap of a
  later one.
- **A SEGMENTS request damaged on the wire restarts its lane from rest,**
  while one that vanishes is sent again without a trace in the motion: the
  controller's `Malformed` does not say whether the wire or the planner is to
  blame, and a packet the planner gets wrong must not go again for ever. Every
  one of a tour's heads damaged in a row ends the tour by name.
