# Asynchronous searches, then programs that loop in the firmware

Status: the searches are done and need no flash. The loop is on
`arch/motion-loop`; it needs a protocol bump and a flash.

## Searches off the caller's thread

Done; the rule is in [the spec](../spec/orchestration/motion-stream.md#claims).

**The lease.** With one patience of 1.5 s for the host, a lease shorter than
3 s is possible. It is a constant in `Protocol/Limits.h`: a flash, and the
kill test on the rig first.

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
