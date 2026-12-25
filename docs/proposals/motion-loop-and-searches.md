# Asynchronous searches, then scans the firmware repeats

Status: the searches are done and need no flash. Repeated scans are built on
`arch/motion-loop` and proven in virtual time. They need protocol 4.5.0:
**requires a flash, on the owner's go-ahead.**

## Searches off the caller's thread

Done; the rule is in [the spec](../spec/orchestration/motion-stream.md#claims).

**The lease.** With one patience of 1.5 s for the host, a lease shorter than
3 s is possible. It is a constant in `Protocol/Limits.h`: a flash, and the
kill test on the rig first.

## Scans the controller repeats

The rules are in [the spec](../spec/orchestration/motion-stream.md#laps) and
[the protocol](../spec/controller/serial-protocol.md#repeat).

**Why repeats and not a loop flag.** The first plan was a flag and a count on
SEGMENTS, played round and round. It needs a lap number in every reply, a lap in
every address, a grant of laps with its own expiry, and per-lap copies in the
journal and the joiner. A request that queues laps by reference has none of
that: the queue stays a queue, so it runs dry when nothing is granted, every
segment of every lap has its own number, and a lost packet is the Gap it is
today.

One period of what the apps draw (`motion-periods`; the ring holds 4096):

| Scan, lifted profile | Period | Segments | Of the ring |
| --- | --- | --- | --- |
| Ellipse, 20–100 Hz | 10–50 ms | 7–24 | 1 % |
| Sawtooth, 20–50 Hz | 20–50 ms | 16–30 | 1 % |
| Sawtooth, 1 Hz | 1 s | 487 | 12 % |
| Snake, 8 rows | 160 ms | 139 | 3 % |
| Snake, 64 rows | 508 ms | 341 | 8 % |
| Snake, 256 rows (owner's) | 1.96 s | 1283 | 31 % |

**On the rig, once flashed.** What virtual time cannot show is listed in
[the spec](../spec/orchestration/motion-stream.md#virtual-time).

1. Flash, power-cycle the drivers, run the controller self-test; `VERSION`
   reads 4.5.0.
2. MirrorLink sawtooth 1° 50 Hz for 10 minutes: probe `program.laps` is
   "repeated", `underruns`, `restarts`, `tickJitterUs` and `maxLateWriteUs` as
   before; the coded strip decodes at the same rate as on 4.4.0.
3. Drag the size and the frequency: no blank period, the window as wide as
   before, the image still in the sweep after 10 minutes.
4. Stop the planner for 1.5 s (`stall`), then kill the app while it scans: the
   mirror rests within 1.1 s and the rail drops at 3 s.
5. Compare step 2 with `repeatedDepthUs: 0`, which streams every lap on the
   same firmware.
