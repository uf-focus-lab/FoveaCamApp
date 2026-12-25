# Asynchronous searches, then programs that loop in the firmware

Status: proposal. Phase 2 of the motion track. The searches need no flash; the
loop needs a protocol bump and one.

## Searches off the caller's thread

`Stream::scan` and `visits` find what the lanes draw on the caller's thread,
the orchestrator's JS loop: 5 ms for an ellipse, 0.6 s for the owner's snake,
per eye, on a quiet machine. `prepareScan` and `prepareVisits` already do the
same search on a worker and leave it in the memo; MirrorLink and Multi Fovea
call them first, so their `scan` and `visits` find it there. A call that
misses the memo (dynamics calibration, a calibration or profile changed in
between) still blocks the loop. Phase 2:

1. `scan` and `visits` only look up. A miss posts the job to the stream's
   worker, and the program is applied when the search ends, as a visit list
   on trial is today; a newer call for the same eye supersedes it.
2. The result (timing or refusal) comes back as a promise. The lease methods
   become async; the callers are MirrorLink, Multi Fovea and dynamics
   calibration.
3. `searching_` and the host gate's exception go.

**The lease.** While a search runs, the gate waits a whole lease (3 s) before
it calls the host stale, instead of half of one. A controller lease of 1 s
would let the drivers drop in the middle of a legal call on a loaded machine. So: searches first,
then the exception, then the lease, each its own change. Shortening it is a
constant in `Protocol/Limits.h`: a flash, and the kill test on the rig first.

## Loops

A SEGMENTS head carries a flag and a segment count: from the packet's first
segment on, `count` segments repeat, each period starting where the last
ended. Playback wraps the play index at the loop's end and moves the slots'
start times on by the loop's length. The queue never drains, so nothing
underruns; a host that dies still loses the drivers when the lease lapses. A
replacement splices in at a time as today, addressed as (sequence, lap).

One period of what the apps draw (`motion-periods`; the ring holds 4096):

| Scan, lifted profile | Period | Segments | Of the ring |
| --- | --- | --- | --- |
| Ellipse, 20–100 Hz | 20–100 ms | 15–49 | 1 % |
| Sawtooth, 20–50 Hz | 20–50 ms | 15–30 | 1 % |
| Sawtooth, 1 Hz | 1 s | 491 | 12 % |
| Snake, 8 rows | 160 ms | 139 | 3 % |
| Snake, 64 rows | 508 ms | 340 | 8 % |
| Snake, 256 rows (owner's) | 1.96 s | 1285 | 31 % |

All fit, with room for a replacement twice the largest. A dense snake in the
baseline profile does not: 64 rows already take 2033. It is streamed.

What the host must add: cut the fit at the period (today no shape is), make
the last pose equal the first (rasters come back within 1 d, 6 mV), and
fit an ellipse to whole periods (it is cut differently in each). Exposures are
still scheduled ahead, a period at a time. The clocks drift apart, so a scan
locked to a host phase is replaced when it has moved by more than its
tolerance. Tours and tracked programs stay streamed.

**Protocol bump and flash:** the flag and count in `SegmentsHeader`, the lap in
the lane's STATE and SEGMENTS replies, and playback of loops. `test/fw-sim` and
`motion-virtual` can prove a loop, its replacement and its lease before either.
