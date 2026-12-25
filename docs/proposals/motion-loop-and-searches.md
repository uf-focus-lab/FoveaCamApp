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

Flash, power-cycle the drivers, run the controller self-test; `VERSION` reads
4.5.0.

**The first ten minutes**, the baseline profile first, then the lifted one:

1. HALT in the middle of a lap, then start again: at rest within 100 ms, no
   `clamps`, no step on the probe.
2. Kill the app while it scans: at rest within 1.1 s, the rail off within
   3.1 s.
3. 1° at 50 Hz on both eyes for 2 minutes: `program.laps` "repeated", no
   underrun, late tick or clamp, the strobes 20,000 ± 50 µs apart, the residual
   no worse than streamed.
4. Edit the amplitude and the phase live: no window missed, the peak below
   170 V.

Settings, Settled scans is Streamed until changed: fly it so first, then
Repeated.

Any clamp, a visible step, 170 V or more, or a rail still on after the lease:
roll back, which is to flash the 4.4.0 firmware (sha256 `ec0741b1…`) and run the
4.4.0 app.

**Then:**

1. MirrorLink sawtooth 1° 50 Hz for 10 minutes: probe `program.laps` is
   "repeated". The same 10 minutes with Settled scans on Streamed, on the
   same firmware, are what to compare with: `underruns` and
   `restarts`, the coded strip's decode rate, and the phase against the
   emitter.
2. A long lap (the owner's snake) for 2 minutes: `tickJitterUs` and
   `maxLateWriteUs` while 256 segments are copied at a time, against
   Streamed.
3. After those 10 minutes edit the size, then the frequency, then the phase of
   one eye: no blank period, the window as wide as before, the image moved in
   the sweep by the edit alone, and not at all on the other eye.
4. Stop the planner for 1.5 s (`stall`): the mirror rests within 1.1 s, the
   fault `plannerSilent` is told, and the scan resumes. Then kill the app
   while it scans: at rest within 1.1 s, the rail off at 3 s.
