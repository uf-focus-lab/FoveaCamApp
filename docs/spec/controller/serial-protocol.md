# FoveaCam controller protocol 4.5.0

The host requires firmware 4.5.0 exactly. The host streams each mirror's path
as timed cubic segments and schedules camera triggers ahead of time. The
controller plays the segments from a fixed-rate tick, fires the triggers,
enforces the electrical limits and brakes when data runs out.

Packed little-endian layouts are defined in
[Packet.h](../../../lib/Protocol/Packet.h), calibration records in
[Calibration.h](../../../lib/Protocol/Calibration.h) and every limit in
[Limits.h](../../../lib/Protocol/Limits.h). Native code exports the limits to
JS as `Protocol.Limits`.

## Framing

USB serial carries COBS-encoded packets with a zero delimiter. A decoded
packet is at most 254 bytes: a little-endian `u16` CRC, a header byte, a
little-endian `u16` sequence and up to 249 payload bytes. The CRC is
CRC-16/CCITT-FALSE (polynomial 0x1021, initial value 0xFFFF, no reflection,
no final XOR) over every byte after it. It rejects every error of up to three
bits and every burst of up to 16 bits, and two frames merged by a lost
delimiter except with probability 2⁻¹⁶. A request that fails the CRC is
answered Malformed and has no effect. A frame still incomplete 100 ms after
its first byte is dropped (FrameTimeout fault), so a cut frame never swallows
the request after it. The header's high nibble is the method,
the low nibble the property.

| Method | Value | Use |
| --- | ---: | --- |
| GET | 0x10 | Read request |
| SET | 0x20 | Write request |
| ACK | 0x30 | Success reply |
| REJ | 0x40 | Refusal reply |
| SYN | 0xF0 | Push from the controller, sequence 0 |

Replies echo the request's property and sequence. Requests with sequence 0
are silent: the controller acts but never replies. Clients may keep several
sequences outstanding; replies arrive in request order.

REJ carries one `Status` byte followed by a UTF-8 diagnostic. Clients branch
on the byte only.

| Status | Value | Meaning |
| --- | ---: | --- |
| Ok | 0 | Completed (EXPOSURE only) |
| Malformed | 1 | Wrong length, CRC or field encoding |
| Unknown | 2 | Unknown property, operation, record or role |
| Disabled | 3 | Needs the drivers enabled, or cancelled by a disarm |
| Busy | 4 | Needs the drivers disabled, or a resource is in use |
| Range | 5 | A value outside the limits of the active profile |
| Late | 6 | A deadline is too close or has passed |
| Full | 7 | No capacity left |
| Timeout | 8 | A strobe never completed |
| Stale | 9 | A store revision or index that is no longer current |
| Slew | 10 | A control-polygon leg exceeds the slew cap |
| Acceleration | 11 | A segment exceeds the acceleration cap |
| Join | 12 | Velocity step at the join with the previous segment |
| Gap | 13 | Sequence or start time does not continue the queue |
| Cancelled | 14 | Dropped by HALT, an underrun or a replacement |
| Throttled | 15 | Rate-limited command repeated too soon |
| SafeMode | 16 | Refused in safe mode |
| Storage | 17 | The store failed or a record is invalid |
| Overlap | 18 | A trigger shares a camera with an overlapping trigger |

## Properties

| ID | Property | Requests | Reply |
| ---: | --- | --- | --- |
| 0x01 | VERSION | GET | `Version` |
| 0x02 | STATE | GET | `State`. Also pushed on every autonomous disarm |
| 0x03 | ENABLE | SET `Enable` | `EnableReply` |
| 0x04 | BIAS | SET `Bias` | Echo |
| 0x05 | LOG_LEVEL | SET `LogLevel` | Echo |
| 0x06 | SEGMENTS | SET header and segments | `SegmentsAck` |
| 0x07 | TRIGGERS | SET header and triggers | `TriggersAck` |
| 0x08 | HALT | SET, empty | `HaltAck` |
| 0x09 | EXPOSURE | SYN | `Exposure` push |
| 0x0A | FAULT | SYN | `Fault` push |
| 0x0B | STORE | GET LIST, READ. SET WRITE, COMMIT, DELETE, FORMAT, RELOAD | Per operation |
| 0x0C | BIND | SET `Bind` | `BindReply` |
| 0x0D | DIAG | GET. SET `Diag` | `DiagReport`. Echo, then the action |
| 0x0E | REPEAT | SET `Repeat` | `SegmentsAck` |
| 0x0F | LOG | SYN | UTF-8 text |

GET requests carry an empty payload, except STORE.

## Units

- Time: controller microseconds, `u64` absolute. The clock is monotonic from
  boot and never wraps. A reboot starts a new clock domain.
- Position: `d`, one signed 16-bit value per axis. The electrode pair of an
  axis is driven at `bias + d` and `bias - d` in DAC codes, where 0 is 0 V and
  65535 is 200 V. `d = Vdiff × 65535 / 400`.
- Lanes: 0 is the left mirror, 1 the right.
- Cameras: mask bits 1, 2 and 4 select C, L and R.

## Limits

| Limit | Value |
| --- | --- |
| Lease | 3 s |
| Range of `d` | ±27,852 (170 V differential) |
| Bias | 27,852–37,683, boot default 29,490 (90 V) |
| Slew cap | 1,310 d/ms (8 V/ms differential); lifted: 2,621 d/ms (16 V/ms) |
| Acceleration cap | 1,310 d/ms² (8 V/ms²); lifted: 983 d/ms² (6 V/ms²) |
| Join velocity step | 65 d/ms; lifted: 49 d/ms (the acceleration cap over one tick) |
| Tick | 20 kHz; late after 25 µs |
| Guard step per tick (baseline) | 66 d |
| Lane capacity | 4,096 segments |
| Segments per packet | 1–16 |
| Minimum splice lead | 200 µs |
| Trigger capacity | 256 |
| Triggers per packet | 0–15 (0 truncates) |
| Trigger tolerance | 100 µs |
| Strobe margin | 5,000 µs |
| Baseline filter | 120 Hz, FCLK = 60 × filter |
| Lifted filter | At most 5,000 Hz |
| Lifted overshoot | 5 % past the static travel at a Mirror record's voltage limit |
| ENABLE, BIAS, store commit, BIND | At most every 500, 100, 100, 100 ms |
| Watchdog | 2 s, warning at 1.5 s; store ignored after 3 consecutive resets |
| Store | 16 records of at most 512 bytes |
| LOG | Bursts of 16, 200 lines/s |

## State and power

`State`, 91 bytes:

| Field | Type | Meaning |
| --- | --- | --- |
| enabled | u8 | Drivers powered |
| disarm | u8 | Latest disarm reason: 0 none, 1 host, 2 lease, 3 crash, 4 watchdog, 5 fault |
| safe_mode | u8 | Running in safe mode |
| store_ignored | u8 | Store and lifted profile ignored after repeated watchdog resets |
| watchdog_resets | u8 | Consecutive watchdog resets |
| bias | u16 | DAC code |
| now | u64 | Controller time at handling |
| profile | u8 | 0 baseline, 1 lifted: the running ENABLE's; baseline while disabled |
| grant | u8 | Reason for the profile, see below; NotRequested while disabled |
| lanes[2] | 15 bytes each | `playing_seq` u32, `tail_seq` u32, `free` u16, `flags` u8 (1 moving: commanded speed of at least half a step per millisecond, 2 braking), `x` i16, `y` i16 |
| triggers_free | u16 | Free trigger slots |
| max_loop_gap_us | u32 | Longest main-loop pass |
| tick_jitter_us | u32 | Largest tick deviation from its period |
| max_late_write_us | u32 | Longest DAC write delay behind its tick |
| tx_dropped | u32 | Replies and pushes dropped because the host was not reading, since boot |
| store_revision | u32 | Raised by every store change |
| manifest_digest | u32 | CRC-32 of the manifest |
| envelope_peak[2] | u16 each | Lifted profile: per lane, the largest bound of a rescue the guard relied on, in 1/1000 of the envelope; 0 in the baseline profile |
| max_tick_busy_us | u32 | Longest tick interrupt, entry to exit |
| max_tick_playback_us | u32 | Longest tick from entry to the end of playback (DAC write and guard model step) |
| max_trigger_busy_us | u32 | Longest trigger alarm interrupt |
| filter_hz | u16 | Filter cut-off the filter clock is set to now, Hz; 120 while disabled |

`max_loop_gap_us`, `tick_jitter_us`, `max_late_write_us`, `envelope_peak`,
`max_tick_busy_us`, `max_tick_playback_us` and `max_trigger_busy_us` are
maxima since the previous STATE GET, which resets them; a pushed STATE resets
nothing. `tx_dropped` counts since boot and never resets. The interrupt times
come from the CPU cycle counter, rounded up to whole µs. `playing_seq`
is the segment being played and `tail_seq` is one past the last queued
segment. They are equal on an idle lane.

`x`, `y` is the lane's tail pose in `d`: P3 of the last queued segment; on a
lane with nothing queued, the rest pose of the active brake, or the held pose
when no brake is active. A brake's rest pose is fixed when the brake starts and
is exactly the pose the lane then holds. The tail pose is P0 of the next
SEGMENTS append on an idle lane.

### ENABLE

`Enable` is `enable` u8 and the requested `profile` u8. `EnableReply` is
`enabled` u8, the granted `profile` u8 and `grant` u8. Enabling programs the
bias, starts the filter clock, re-initialises the DACs and raises the driver
rail. Safe mode refuses enabling with SafeMode.

| Grant | Value | Profile |
| --- | ---: | --- |
| Granted | 0 | Lifted |
| NotRequested | 1 | Baseline |
| NoMirrorRecord | 2 | Baseline: a valid Mirror record is missing for L or R |
| NoBind | 3 | Baseline: no BIND in this connection |
| BindMismatch | 4 | Baseline: a BIND role did not match, or no Binding record |
| StoreIgnored | 5 | Baseline: store ignored after watchdog resets |
| Unsupported | 6 | Baseline: the firmware has no lifted profile (not sent by this firmware) |
| MirrorModel | 7 | Baseline: the guard cannot model a Mirror record |

The lifted profile needs, checked in this order: the store not ignored; a BIND
in this connection against the current Binding record; all three roles
matched; plausible Mirror records for L and R whose IDs the Binding record
names; and records the guard can model. The first failed check is the grant,
and both mirrors run the baseline profile. A Binding record changed after the
BIND (by COMMIT or reassignment) needs a new BIND. A BIND during an enabled
session changes the grant of the next enable only.

The guard can model a record when its lifted filter setting
(`profile_hz[1]`) is at least the baseline 120 Hz and the driver filter at
that setting forgets a write within 128 ticks (6.4 ms): writes older than
that can add at most 1 d to the bound below. Both
mirrors share one filter clock: the lifted setting is the lower of the two
records' settings, capped at 5,000 Hz. The host models the filter at that
setting.

The reply follows the power sequence. Enabling parks every DAC channel at the
bias with the rail down, then sets the filter clock to the granted profile's
setting and starts it, then raises the rail 1 ms later. Every disarm returns
the clock to 120 Hz before the next enable.

In the lifted profile the arrival range is the lower of ±27,852 and the
record's `voltage_limit`, per lane, and the slew and acceleration caps the
fastest measured caps at which no hop on any axis rings more than 2 px rms
2-10 ms after landing: 16 V/ms, 6 V/ms². Faster moves ring at the mirror's
own resonance by more than the model predicts, growing steeply with speed;
the driver is not the limit (unplanned constant-rate ramps track the model up
to 37 V/ms) and neither is its filter (the same ring at lifted settings 1,000,
2,000 and 4,000 Hz). The join limit is that acceleration over one tick. A
record's `slew_volts_per_ms` is not read. A record's headroom (see Transient
headroom) lets a segment's controls pass that range by up to the headroom.

An ENABLE that changes nothing is answered at once with the active profile
and grant and is never throttled: ENABLE on while enabled, whatever profile
it asks for, and ENABLE off while disabled. The profile is chosen when the
output is switched on: changing it takes ENABLE off, then on. An ENABLE on that powers up is refused with Throttled
within 500 ms of the previous power-up or of the end of the previous disarm.
ENABLE off is never throttled.

### Lease and disarm

An acknowledged request renews a 3 s lease. Refused, silent and malformed
requests do not. Expiry disarms. Disarm brakes
both lanes to rest, then drops the trigger lines and the driver rail, parks
the DACs at bias 1 ms later, stops the filter clock and sets it back to
120 Hz. Lease expiry, a fault and ENABLE off use this order. A crash drops the
rail immediately, then parks the DACs and stops the clock at 120 Hz. Queued segments and triggers
are dropped, and pending triggers report Disabled. Every autonomous disarm
pushes STATE.

### BIAS and LOG_LEVEL

`Bias` is a `u16` DAC code, accepted only while disabled, at most every 100 ms
(Throttled). `LogLevel` is one
byte: 0 off, 1 error, 2 warn, 3 info, 4 verbose.

## Motion

### SEGMENTS

```
header   u8 lane, u8 count (1..16), u32 first_seq, u64 t_start      // 14 bytes
segment  u16 duration_us, i16 p1x, p1y, p2x, p2y, p3x, p3y          // 14 bytes
```

- A segment is a cubic Bézier from P0 to P3 over `duration_us` (nonzero).
  P0 is the previous segment's P3, so position is continuous.
- `first_seq` drops every queued segment with that sequence number or higher,
  then appends. This is the only way to replace a path. `first_seq` may not
  exceed `tail_seq`.
- `t_start` equals the end time of segment `first_seq - 1`. On an idle lane
  `first_seq` equals `tail_seq`, `t_start` is in the future, and P0 is the
  held pose.
- `t_start` less than 200 µs after `now` is refused with Late. The host
  retries with a later splice.
- On arrival, against the active profile:
  - every control point within the range of `d` (Range);
  - `3 × |ΔP| / duration` per control-polygon leg within the slew cap (Slew);
  - `6 × |P0 − 2P1 + P2| / duration²` and `6 × |P1 − 2P2 + P3| / duration²`
    within the acceleration cap (Acceleration);
  - velocity step at the join with the previous segment, including a
    replacement splice, within the join limit (Join).
- A refused packet changes nothing.
- `SegmentsAck`, 23 bytes: `lane` u8, `now` u64, `playing_seq` u32,
  `tail_seq` u32, `free` u16, tail pose `x` i16, `y` i16. The host uses it for
  flow control and clock sync.

### REPEAT

```
u8 lane, u32 first_seq, u64 t_start, u16 back, u16 count (1..256)   // 17 bytes
```

- Queues `count` segments from `first_seq` on, each the same as the one `back`
  before it, one behind the other from `t_start` on. `count` may exceed `back`:
  the segments it queues are repeated in turn.
- In every other way it is a SEGMENTS request of those segments: the same
  sequence numbers, places, refusals and reply, and the queue it leaves plays,
  runs out and is replaced as any other. **A scan therefore goes on only as far
  as the host has repeated it**, and then takes the underrun brake.
- Only the first segment is checked against the profile and the join: each of
  the others was admitted behind the one it follows here.
- The ring keeps the last 4096 segments queued, played or not. Gap when the
  first one repeated is no longer among them, or is from before the lane
  last started from a held pose (drivers enabled, HALT, a brake). A lane that
  starts from its held pose starts by SEGMENTS: a REPEAT there is a Gap too.

### Playback

- A timer tick at 20 kHz evaluates both lanes at one sampled time and writes
  both mirrors in one paired DAC update.
- Every DAC value passes the guard before it is written (see Clamp). A tick later
  than its tolerance raises FAULT LateTick and brakes.
- The controller clock is the CPU cycle counter, so every reading is uniform
  whatever the interrupt load. The tick's phase is the earliest arrival of
  its timer interrupt: an earlier arrival takes over at once, and when every
  arrival of 20 ticks (1 ms) comes later, the phase moves to the earliest of
  them. A tick is late (tolerance 25 µs) when ticks were missed, or when it
  arrived more than the tolerance after both the phase and the previous tick.
  A steady delay of the tick interrupt is therefore not lateness: it locks
  within a millisecond, and only the tick where it starts is late.
- A lane whose queue empties with zero end velocity holds its last pose.
  This is silent.
- A lane whose queue empties while moving brakes within its profile's slew cap and
  raises FAULT Underrun. Triggers on that lane's camera are cancelled until
  new segments arrive.
- Brakes: in the baseline profile, constant deceleration at the acceleration
  cap. In the lifted profile, per axis, the velocity drops to
  K / (1 + K) of itself at once and to zero half a damped resonance period
  later, K = exp(−πζ / √(1 − ζ²)), ζ = 1 / (2Q), from the record's resonance
  and Q: the second change cancels the ringing of the first.

### Lifted guard

The rule: a command is written unchanged as long as the guard could still
rescue the mirror afterwards, by holding the command, or by going back to its
rest (the last value it could hold), from the next tick on, with the tilt
never leaving the envelope.

The envelope is the mirror's static travel at the record's voltage limit plus
5 %, and never past the record's tilt limit at its highest gain. Tilt is
counted in d of static travel (tilt over the mirror's own gain), so the
gain's uncertainty cancels: a value held at the voltage limit sits inside
the envelope whatever the gain. The delay only shifts the swing in time, so
the guard models the mirror without it.

Per axis the guard steps nine models (filter at the lifted setting, highest
Q, resonances spread evenly over the record's bounds) every tick from the
value written. With `u` written now and `r` held from the next tick on:

```
bound(u, r) = |r| + κ · (max over models √((θ − r)² + (θ̇ / ω)²) + ω_max · Σ_j |w_j − r| · T_j)
```

`θ`, `θ̇`, `ω`: each model's tilt, rate and resonance. `w_j`: the value
written j ticks ago (`w_0 = u`). `T_j`: the µs of drive such a write has yet
to deliver to the mirror through the driver filter (the integral of its
pulse response from now on). `κ = √(1 + (Q_max · gap / f_min)²)`: the steady
ringing of a resonance between two neighbouring models over theirs.

Why it holds: held at `r`, the mirror rings about `r`, and that ringing
amplitude grows at most at `ω` times the gap between the drive reaching the
mirror and `r`. The sum is all of that gap still to come, so `|r|` plus the
ringing now plus the sum bounds the tilt from now on. It also bounds the
ringing about 0, so it covers a dropped rail. Held at `r`, the bound only
falls from tick to tick, so the rest stays admitted.

### Clamp

Every tick the guard clamps each axis's command to the lane's range. Then,
in the baseline profile, to the step allowance from the previous write (the
lane's slew over the elapsed tick time, at most one tick's worth). In the
lifted profile, when holding the command fails the bound, to the value
nearest the command from which going back to the rest still keeps it within
the envelope (in closed form: the bound grows linearly in `|u − r|`). A
written value the guard could hold becomes the new rest. Playback goes on. A
clamped lane raises FAULT Clamp and marks the exposures whose strobe is open
on its eye (`clamped` in EXPOSURE). Nothing is refused, braked or disarmed
for a clamp. `envelope_peak` stays at or below 1000.

What the rule does not cover: a resonance or Q outside the record's bounds,
and a tick that stops (a firmware hang) right after a value written only
because going back would rescue it. A late tick holds the previous write
longer than the one tick the rescue counts.

### Transient headroom

A Mirror record's `headroom_volts` (u8, 0 = off) splits the voltage limit's
two jobs. `voltage_limit` stays the static limit: every rest, start, end and
hold keeps within it. The ceiling `voltage_limit + headroom_volts` (at most
200 V, and within the rails at the current bias: ±min(bias, 200 V − bias) per
electrode, 180 V differential at the 90 V boot bias) caps any single write in
the lifted profile. The baseline profile ignores it.

The guard's rule is unchanged, with the rescue's held value `r` the write
clipped to the voltage limit: a write past the limit passes when holding the
limit from the next tick keeps the tilt inside the envelope, and the rest
never leaves the limit. Nothing stops a host from repeating such a write: the
guard then holds the mirror where the bound allows, about 1 V past the limit
on the bench record (`test/fw-lifted`). The planner keeps its rests, brakes,
turns and shapes within the voltage limit and lets only the command of a
transfer between them pass it; with the headroom off it plans exactly what
it planned before (`test/motion-headroom`).

Before raising it on a rig, know: the mirror's and driver's absolute maximum
differential voltage (the record's tilt limit only bounds swing, not
voltage), and that the drive stays linear (torque ∝ bias × differential)
past the static limit, since the guard's model assumes it.

### HALT

Empty SET. Brakes both lanes and drops every queued segment and trigger.
Dropped triggers report Cancelled. `HaltAck`, 28 bytes: `now` u64, `tail_seq`
u32 per lane, `tail_id` u32, tail pose `x` i16 per lane, `y` i16 per lane. A
lane's tail pose is the rest pose of the brake HALT started, or its held pose
when it was not moving.

## Triggers

### TRIGGERS

```
header   u8 count (0..15), u32 first_id                               // 5 bytes
trigger  u64 t_open, u32 pulse_us, u8 cameras                          // 13 bytes
```

- `first_id` drops every queued trigger with that ID or higher, then appends.
  IDs are consecutive. `first_id` may not exceed `tail_id` (Gap).
- Count 0 only truncates: the queue keeps the triggers below `first_id` and
  those already fired. `tail_id` becomes `first_id`, or one past the last
  fired trigger when that is higher.
- Open times strictly increase, across the kept queue and the packet; a
  violation is refused with Malformed. A pulse is nonzero and the mask
  nonempty.
- Triggers that overlap in time on a shared camera are refused with Overlap.
- `TriggersAck`: `now` u64, `tail_id` u32 (one past the last queued),
  `free` u16.

The trigger drives camera Line3; the strobe reads Line2 ExposureActive. See
[the rig guide](./rig.md) for wiring and polarity. Trigger edges run from a
one-shot timer interrupt (GPT2) armed for the next open or release, above the
tick in priority and below the strobes; it fires up to 1 µs early and waits
out the rest, so an edge lands on its µs without holding the tick. A trigger
whose open time has passed by more than 100 µs reports Late and never fires. A strobe that
does not complete within the pulse plus 5,000 µs reports Timeout.

### EXPOSURE

One push per completed or failed trigger, 93 bytes:

```
u32 id, u32 frame_id, u8 cameras, u8 status
u64 t_trigger, t_release
per eye (L, R): u64 strobe_rise, strobe_fall, u32 seq_at_rise, seq_at_fall,
                i16 x_rise, y_rise, x_fall, y_fall
u16 max_late_write_us
u8 clamped
```

| Offset | Field |
| ---: | --- |
| 0 | id |
| 4 | frame_id |
| 8 | cameras |
| 9 | status: Ok, Late, Timeout, Cancelled or Disabled |
| 10 | t_trigger |
| 18 | t_release |
| 26 | left eye |
| 58 | right eye |
| 90 | max_late_write_us |
| 92 | clamped: camera mask of the eyes the guard clamped while their strobe was open |

`frame_id` counts fired triggers. Zero timestamps are unavailable. The
sequence numbers name the segment playing at each strobe edge and the
positions are the `d` values written at each edge. `max_late_write_us` is the
longest DAC write delay during the exposure, saturating at 65,535 µs.

## Faults

`Fault`, 20 bytes: `kind` u8, `lane` u8 (255 for none), `count` u16, `at`
u64, `seq` u32, `value` i32. Each kind and lane pushes at most once every
10 ms, so a condition that persists sends 100 FAULTs a second whatever its
rate. `count` coalesces repeats of one kind and lane since the previous push; the other fields
describe the first, except the TxDropped `value`, which is the latest, and
the Clamp `value`, which is the largest.

| Kind | Value | `value` |
| --- | ---: | --- |
| Underrun | 1 | Velocity at underrun, d/ms |
| LateSplice | 2 | Splice lead, µs |
| Clamp | 3 | Largest \|command − written\| over the lane's axes, d |
| LateTick | 4 | Lateness, µs |
| StoreRecord | 6 | Manifest index of a skipped record |
| TxDropped | 7 | Packets dropped since boot, through this burst; `count` is the packets dropped in the burst |
| LogDropped | 8 | 0; `count` is the LOG lines dropped by the LOG budget |
| FrameTimeout | 9 | 0; a request was still incomplete 100 ms after its first byte |
| UsbCount | 10 | The byte count the USB driver gave with no byte left to read |

## Calibration records {#calibration-records}

Each record is a 30-byte header followed by `length` payload bytes. Values
are `float32`; volts are differential.

```
header   u16 kind, u8 schema, u8 subject, u16 length, u8 id[16],
         u32 camera_serial, u32 crc32
```

- Subject: 0 L, 1 R, 2 C, 3 rig.
- `id` is the host's 32-hex record ID as 16 bytes.
- `crc32` is CRC-32/ISO-HDLC (zlib) over the first 26 header bytes followed
  by the payload.
- The controller checks bounds and CRC on every record. It lists records of
  unknown kinds and schemas without using them.

| Kind | Value | Subject | Payload | Bytes |
| --- | ---: | --- | --- | ---: |
| Mirror | 1 | L, R | Per axis x, y (52 bytes each): resonance Hz, Q, gain rad/V, delay µs, each value, min, max; tilt limit rad. Then the filter (12 bytes), voltage limit, slew V/ms | 124 |
| Steering | 2 | L, R | Angle-to-volts and volts-to-angle bivariate cubics (10 terms per output), drift x and y, magnification, angle-to-homography quadratics (6 terms per element of a row-major 3×3) | 388 |
| Camera | 3 | L, R, C | Width, height, fx, fy, cx, cy, k1, k2, p1, p2, k3 | 44 |
| Rig | 4 | rig | Baseline mm, zoom override, settle µs, reserved (written 0), trigger delay µs, response delay µs, ring lead µs | 28 |
| Binding | 5 | rig | Serials u32 for L, R, C; revision u32; reassigned u8 (bit per role); 3 reserved; 8 record IDs | 148 |

Mirror filter: `model` u8 (0 none, 1 fifth-order Bessel), `headroom_volts` u8
(see Transient headroom; 0 in records written before it),
`measured_hz` u16 (the setting the axis fit was measured at), `profile_hz`
u16 per profile (baseline, lifted), `corner_per_setting` f32 (the Bessel −3 dB
corner per Hz of setting). Settings are in Hz with FCLK = 60 × setting. The
lifted profile uses a Mirror record only when every value is finite, every
min ≤ value ≤ max, resonance, Q and gain are positive, delay is not negative,
tilt limit, voltage limit and slew are positive, the voltage limit plus the
headroom is at most 200 V, the model is known and a Bessel corner is positive.

Cubic term order: x³, x²y, xy², y³, x², xy, y², x, y, 1. Quadratic term
order: x², xy, y², x, y, 1. Binding record slots, in order: Mirror L, Mirror
R, Steering L, Steering R, Camera L, Camera R, Camera C, Rig. An all-zero ID
leaves the slot out. A record is at most 512 bytes with its header.

### STORE

Byte 0 of every STORE payload is the operation.

| Op | Method | Request | ACK |
| --- | --- | --- | --- |
| 0 LIST | GET | `op`, `first` u8 | `op`, `revision` u32, `digest` u32, `total` u8, `first` u8, `count` u8, then up to 7 entries |
| 1 READ | GET | `op`, `revision` u32, `index` u8, `offset` u16 | `op`, `revision` u32, `index` u8, `offset` u16, `total` u16, `count` u8, then up to 224 record bytes |
| 2 WRITE | SET | `op`, `offset` u16, `count` u8, then up to 224 bytes | Echo of the 4-byte header |
| 3 COMMIT | SET | `op`, `length` u16 | `StoreAck` |
| 4 DELETE | SET | `op`, `id[16]` | `StoreAck` |
| 5 FORMAT | SET | `op`, `magic` u32 = 0x464D5421 | `StoreAck` |
| 6 RELOAD | SET | `op` | `StoreAck` |

- A manifest entry is the record header followed by a status byte: 0 ok,
  1 bad CRC, 2 unknown schema, 3 bad length.
- READ returns a record's bytes, header first. A revision other than the
  current one is refused with Stale.
- WRITE stages bytes in RAM. COMMIT validates the first `length` staged bytes
  as one record and stores it, replacing the record with the same kind and
  subject.
- RELOAD re-reads the store, clears `store_ignored` and the watchdog count.
- `StoreAck`: `op` u8, `revision` u32, `digest` u32.
- COMMIT, DELETE and FORMAT need the drivers disabled and settled with no
  trigger pending (Busy), and come at most every 100 ms (Throttled). A flash
  write stalls the main loop for up to a sector erase and delays the tick, so
  no store write runs while the drivers are on, powering up, braking or
  parking, including compaction and the BIND reassignment. In safe
  mode only reads, FORMAT and RELOAD are served; WRITE, COMMIT and DELETE answer
  SafeMode.
- A committed Binding record that passes its checks gets the controller's
  revision, the replaced Binding record's plus one (1 with none stored), and
  no reassigned bits, whatever the host wrote; the controller recomputes its
  CRC. The binding revision therefore never falls while a Binding record
  stays stored.
- COMMIT refuses a record that fails its CRC or bounds (Storage), one over
  512 bytes (Range), a 17th live record (Full) and any write while the store
  is ignored or unreadable (Storage). DELETE of an unknown ID answers Unknown.
- A COMMIT or DELETE programs only its own entry and updates the manifest
  in RAM; it reads nothing back from the log. A compaction (when the entry
  does not fit) erases the four 4 KiB sectors of the other bank and copies
  the live records: the main loop stalls for up to the erase time (a few ms
  per bank), with the tick deferred while the flash is busy. Both happen only
  with the drivers off and no trigger pending.
- The revision rises with every COMMIT, DELETE and FORMAT and survives
  reboots. `digest` is CRC-32 over the manifest entries in order. Both read 0
  while the store is ignored.

#### Storage

The store is a log of entries in one of two banks. A bank starts with a
16-byte header (`magic` "FCS1", `generation`, `revision`, CRC-32). Each entry
is a 12-byte head (state, type, length, revision, CRC-32 over type, length,
revision and the body) and a body: a record, or a 16-byte ID that deletes one.
A commit appends an entry and writes its state byte last, so a power cut
leaves either the whole entry or one that reads as never written. When an
entry does not fit, or the log is damaged, the controller compacts: it erases
the other bank, copies the live records and writes that bank's header last;
the bank with the newest valid generation is read at boot. FORMAT writes an
empty bank the same way. Damaged entries and records are skipped, listed with
their status and pushed as StoreRecord faults.

The serial link is up before the store is read, and a damaged or unreadable
store never stops the boot.

The default backend is the last 32 KiB below the EEPROM emulation in program
flash: bank 0 at 0x601E8000–0x601EBFFF, bank 1 at 0x601EC000–0x601EFFFF
(eight 4 KiB sectors). The store refuses to run when the program image
reaches 0x601E8000. A build with `FOVEA_STORE_EEPROM` uses the EEPROM
emulation instead: two banks of 540 bytes, room for both Mirror records and
the Binding record only.

The bootloader erases only the sectors a new program image needs, so the
store should survive an upload. Rig check, drivers off: note `revision`,
`digest` and `total` from STORE LIST (commit any record first if the store is
empty), upload firmware, and compare a fresh LIST; all three must match.

### BIND

`Bind`, 14 bytes: camera serials u32 for L, R and C, `reassign` u8, `role`
u8. `BindReply`, 8 bytes: one result per role (0 match, 1 mismatch, 2 absent),
`reassigned` u8 (bit per role) and the binding `revision` u32.

Without `reassign` the controller compares the serials with its Binding
record. With `reassign`, while disabled, it writes the new serial for `role`
into the Binding record, raises the revision and sets that role's reassigned
bit. A COMMIT of a Binding record clears the reassigned bits. Record IDs do not change. Reassignment answers Unknown without a Binding
record and Range for a zero serial.

Every BIND comes at most every 100 ms (Throttled). Reassignment also needs the
drivers disabled and settled (Busy). A matching BIND lasts until the host
closes the port.

## Watchdog and safe mode

A 2 s hardware watchdog is fed by the main loop. When it has gone 1.5 s
unfed its warning interrupt (highest priority) drops the driver rail, records
a watchdog end and restarts; the hardware reset at 2 s remains for a
controller that cannot take the interrupt. After a watchdog end the
controller boots disabled with disarm `watchdog` and counts consecutive
watchdog resets in `watchdog_resets`; any other reset clears the count. From
the third consecutive reset the controller ignores the store and the lifted
profile (`store_ignored`) until STORE RELOAD or a reset that is not a
watchdog reset.

A crash drops the driver rail at once, logs and restarts into safe mode
(disarm `crash`). A CPU fault or an unclaimed interrupt does the same from
the fault handler. Safe mode serves VERSION, STATE, DIAG reads, LOG_LEVEL,
STORE reads, FORMAT and RELOAD, and ENABLE off; everything else answers
SafeMode. Closing the port restarts out of safe mode.

Every run keeps a 32-byte boot record (`magic` "BOOT", boot count u32, how
the run ended u8, consecutive watchdog resets u8, two zero bytes, CRC-32,
then the PC, LR, xPSR and CFSR a fault or the watchdog warning interrupted)
in the 32 bytes at 0x2027FF60, below the core's crash report at the top of
OCRAM. Startup neither copies nor clears that block, so it survives every
reset while powered; a power cycle scrambles it, and the bootloader
overwrites it. It is the only copy: the SNVS general purpose registers do not
keep writes on the Teensy 4.0 (they read back zero on the rig). The run
writes `running` at boot and, before every reset it causes, how it ends:
restart, restart into safe mode, fault, watchdog, or the bootloader handoff
(the 134 baud request). The next boot concludes:

| Previous end | Cause |
| --- | --- |
| handoff | upload |
| restart | restart |
| restart into safe mode, fault | crash: safe mode |
| watchdog | watchdog |
| running or no valid record, SRC_SRSR shows power-on | power-on |
| running or no valid record, SRSR shows a WDOG1 or WDOG3 reset | watchdog |
| running or no valid record, SRC_GPR5 holds the core's fault mark | crash: safe mode |
| running, SRSR shows SYSRESETREQ | crash: safe mode |
| no valid record, SRSR shows SYSRESETREQ | upload: the bootloader restarted the chip over the record |
| anything else | power-on |

Only a watchdog cause counts toward `watchdog_resets`; an upload, a restart
and a power-on clear it.

The USB reboot request of the bootloader (a 134 baud line setting) is handled
by the USB stack, never by this protocol, and works in every mode. The upload
targets the Teensy by USB VID:PID 16C0:0483, and once the new firmware's port
is back it holds the port open at 115200 baud for 100 ms so the host keeps
no 134 baud line setting ([teensy_port.py](../../../firmware/scripts/teensy_port.py)).
The controller never waits for a host: it boots, feeds the watchdog and stays
disabled whether or not the port is open.

## Diagnostics

DIAG exercises the reset paths on a rig. `Diag`, 6 bytes: `magic` u32 =
0x47414944 ("DIAG"), `action` u8 and `check` u8 = the bitwise complement of
`action`. Any other payload answers Malformed. DIAG needs the drivers
disabled and settled with no trigger pending (Busy) and is refused in safe
mode (SafeMode). The ACK is sent before the action runs.

| Action | Value | Effect |
| --- | ---: | --- |
| Hang | 1 | The main loop stops feeding the watchdog: the watchdog warning restarts 1.5 s later |
| Crash | 2 | The crash handler runs: safe mode until the port is closed |

GET DIAG, also in safe mode, answers `DiagReport`, 54 bytes: what the boot
found and concluded, read-only.

| Field | Type | Meaning |
| --- | --- | --- |
| srsr | u32 | SRC_SRSR as the reset left it (bit 0 power-on, 1 SYSRESETREQ or lockup, 4 WDOG1/2, 7 WDOG3) |
| gpr5 | u32 | SRC_GPR5 (0x0BAD00F1 after the core's fault handler) |
| wrsr | u16 | WDOG1_WRSR (bit 1 timeout, bit 4 power-on) |
| cause | u8 | 0 power-on, 1 upload, 2 restart, 3 crash, 4 watchdog |
| exit | u8 | The previous run's recorded end: 0 no valid record, 1 running, 2 handoff, 3 restart, 4 restart into safe mode, 5 fault, 6 watchdog |
| copies | u8 | 2 a valid record was found at boot, 8 the block reads back this run's latest record |
| watchdog_resets | u8 | Consecutive watchdog resets |
| boot | u32 | This run's boot count |
| stopped_pc | u32 | The PC the previous run's fault or watchdog warning interrupted; 0 for other ends |
| stopped_lr | u32 | Its LR |
| stopped_psr | u32 | Its xPSR: IPSR (bits 0-8) is the exception it was in, 0 for the main loop, 16 + n for IRQ n |
| stopped_cfsr | u32 | SCB_CFSR at that moment |
| ram[4] | u32 each | The first record words as found: magic, boot, exit and resets, CRC |
| alarm_counts_per_us | u32 | Trigger timer rate measured at boot; 0 when it does not run, and TRIGGERS then answer Busy |

Recovery never needs more than closing the port or a reset: after Crash,
closing the port; after repeated Hang, STORE RELOAD, a power cycle or an
upload clears `store_ignored`.

## Throughput {#pipelining}

Motion runs from the tick, so serial traffic never delays a DAC update.
Receive work per loop pass is bounded in bytes and packets. A pass reads until
the USB driver returns no byte and never relies on its count of waiting bytes:
a count that is too low would hold every request back by that many bytes. A
count other than zero with nothing left to read proves a wrong one, either way,
and raises UsbCount. Every queue has a
fixed capacity and answers Full. Transmit never blocks: when the host stops
reading, replies and pushes are dropped and counted in `tx_dropped` (and
pushed as TxDropped). The controller buffers at most 8 KiB of replies; the
backlog a host finds after a stall sits in its own USB serial driver. LOG lines beyond the LOG budget are dropped and counted
by LogDropped faults; FAULT pushes coalesce repeats. A frame over 254 bytes or
malformed is discarded without a reply. Only a valid acknowledged request renews the
lease.

The USB driver's flush timer sends the transmit buffer from an interrupt. The
controller holds that interrupt off while it writes a frame: a flush in the middle
of one would send old bytes of the buffer and lose the frame.

The controller writes a frame whole or not at all, so a dropped reply never
leaves a frame without its delimiter. It answers requests in the order it
received them, except ENABLE, which answers when the power sequence ends.

The host opens the port raw (`cfmakeraw`, then no flow control, 8N1,
`VMIN` = `VTIME` = 0). `IMAXBEL` in particular must be off: with it the tty
answers input overflow by writing a BEL to the controller, which corrupts the
next request. On open the host flushes the input queue and discards whatever
still arrives until the line is quiet for 20 ms (at most 250 ms), so an
earlier session's replies and pushes never reach the new one. Sequence
numbers start at a random point per open and skip any still outstanding.

A reply proves every earlier request still waiting lost, ENABLE excepted:
those fail at once with the `lost` failure. Motion-path requests (HALT,
SEGMENTS, TRIGGERS, and STATE reads issued by the motion stream) also fail
`lost` when unanswered for sixteen p95 round trips, at least 50 ms and at
most 250 ms; a corrupted frame shortens that to four round trips (at least
10 ms) for every motion request waiting. A deadline only expires once the
host has handled every byte received, so a stall on the host side never
fails a request whose reply already arrived. Other requests fail with
`timeout` after 30 s. Whether the controller acted on a `lost` request is
unknown: SEGMENTS (by `first_seq`), TRIGGERS (by `first_id`), HALT and STATE
are safe to send again; ENABLE, BIAS and STORE writes are throttled or change
revisions and are re-read before they are repeated. The sequence number of a
failed request stays out of use for 30 s, so a late reply is dropped instead
of answering a newer request. Replies no request awaits are counted (`staleReplies` in the
link stats) and dropped. A STATE push no newer (`now`) than the last one, or a FAULT
push no newer (`at`) than the last of its kind and lane, repeats old bytes: it is
counted (`stalePushes`) and dropped. Corrupted frames and lost replies are counted as
`rxCorrupted` and `lostReplies`.

A controller that answers late is a broken link. Once a request is unanswered
for 250 ms, or a motion request passes its deadline, the host reads STATE
every 250 ms, whatever else is pending. When no request is answered within
250 ms for one second, or five while a STORE request is pending, the host
sends ENABLE off and closes the link with the reason "the controller answers
late or not at all"; every pending and later request then fails `closed`.
One lost or corrupted reply never closes a link that answers. The host logs a
corrupted reply with its bytes, the size of the read it ended in and the time
since the read before, at most eight a second.

## Open

- DIAG calls `Serial.flush()` with the USB interrupt on, the one place left where
  the flush timer can meet it. It should hold the interrupt off as frame writes do.
