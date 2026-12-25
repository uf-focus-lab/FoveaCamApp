# Motion stream units {#motion-stream}

> Source of truth: `core/src/Motion*.cpp`, `core/include/Motion*.h`,
> `core/include/HostClock.h`; tests `test/motion-units.cpp` (each unit alone)
> and `test/motion-virtual.cpp` (all of them with the firmware, in virtual
> time).

What the motion stream does for its callers is in [controller.md](./controller.md#motion-stream).
This page says which unit does what. The stream thread runs all of them but
the searches and links; other threads read the journal. A unit gets its times
from its caller, so a test sets them.

| Unit | Rule |
| --- | --- |
| <a id="clock"></a>Clock — `HostClock.h` | Every time the stream and the serial link read, every sleep and every job they hand to another thread goes through the link's one `HostClock`: the monotonic clock in production, a world stepped with the firmware in tests. |
| <a id="planner"></a>Planner — `MotionPlanner`, `MotionInputs` | Turns the accepted programs into segments from a splice on, and keeps what flies when it cannot. |
| <a id="feeder"></a>Feeder — `MotionFeeder`, `MotionDelivery` | Keeps each lane queued past the lead by its reserve, sending packets in order as far as the controller has room, a replacement's head alone and its continuations without waiting for the reply. |
| <a id="repair"></a>Repair — `MotionRepair` | A packet whose reply is lost holds its lane until a later acknowledgement or a STATE says which of them the controller holds; the rest go again while still ahead of playback, or the lane goes back before its splice, or starts again from rest. |
| <a id="triggers"></a>Triggers — `MotionTriggers` | The controller's trigger queue follows the plan one chunk at a time, except for what opens within the freeze. |
| <a id="records"></a>Records — `MotionRecords` | An exposure's record is what its trigger was planned on, what the controller reported of it, and what the journal and the aims say of its window. |
| <a id="journal"></a>Journal — `MotionJournal` | Holds what the controller plays: the acknowledged segments, cut by each replacement and ended by each brake, and the mirror path reported under them, for 5 s. |
| <a id="searches"></a>Searches — `MotionSearch` | Find what a lane draws of a scan or a visit, once per calibration, profile and request, on the caller's thread. |
| <a id="links"></a>Links — `MotionLinks` | Feed tracks and setpoints in, and exposures and poses out, on the threads of the ports they join. |

## Virtual time {#virtual-time}

`motion-virtual` runs the real stream, link, serial framing and firmware on one
thread. The host's clock advances by a set cost at each read the stream thread
makes, and the controller and the link's receive side run through that time;
nothing sleeps. A scenario therefore puts the same bytes on the wire at the
same times in every run: `--record <dir>` keeps the transcript, and two of them
are compared with `cmp`. A scenario marked `open` is a known defect: it fails
the suite once it passes.

What a virtual run cannot show: the operating system's scheduling, USB timing
and real planning cost. `READ_US` sets the cost of a clock read.

## Rules that are not one sentence yet {#open-rules}

Kept as they were by the split into units:

- **Which cut withdraws a visit.** A replan drops visits from its splice plus
  the command lead, or, once queued, plus the splice lead and the freeze if
  that is later; a lane off its plan drops them from now, or, queued, from
  the freeze; a lane taken back drops those planned since its snapshot,
  except queued ones inside the freeze, which it reports off plan. The last
  alone looks at the clock itself. One rule, "a visit goes unless it is queued
  and inside the freeze", would cover all three.
- **A lost trigger chunk is assumed queued, a lost segment packet unknown.**
  The chunk goes again once, blind; the packet waits for a STATE. A chunk that
  was never queued is found by the Gap of a later one, which truncates the
  whole queue to learn its next ID.
- **The lead doubles in two places** for a head too late: in the planner when
  the plan overran, and in delivery when the controller refuses it.
- **A SEGMENTS request damaged on the wire restarts its lane from rest,**
  while one that vanishes is sent again without a trace in the motion.
- **A lost packet found held by a later one's reply** (`Verdict::TakenBefore`)
  cannot happen while replies arrive in order: no run reaches it.
- **`retrackOnly`** says that a pending replan only binds track samples; every
  input that asks for more has to clear it.
