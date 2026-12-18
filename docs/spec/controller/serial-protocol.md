# FoveaCam controller protocol 4.0.0

The host requires firmware 4.0.0 exactly. The host streams each mirror's path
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
packet is at most 254 bytes: a checksum byte, a header byte, a little-endian
`u16` sequence and up to 250 payload bytes. The XOR of the decoded packet is
zero. The header's high nibble is the method, the low nibble the property.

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
| Malformed | 1 | Wrong length, checksum or field encoding |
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
| Slew cap | 1,310 d/ms (8 V/ms differential) |
| Acceleration cap | 1,310 d/ms² |
| Join velocity step | 65 d/ms |
| Tick | 20 kHz; late after 25 µs |
| Guard step per tick | 66 d |
| Lane capacity | 4,096 segments |
| Segments per packet | 1–16 |
| Minimum splice lead | 200 µs |
| Trigger capacity | 256 |
| Triggers per packet | 1–15 |
| Trigger tolerance | 100 µs |
| Strobe margin | 5,000 µs |
| Baseline filter | 120 Hz, FCLK = 60 × filter |
| ENABLE, BIAS, store commit, BIND | At most every 500, 100, 100, 100 ms |

## State and power

`State`, 73 bytes:

| Field | Type | Meaning |
| --- | --- | --- |
| enabled | u8 | Drivers powered |
| disarm | u8 | Latest disarm reason: 0 none, 1 host, 2 lease, 3 crash, 4 watchdog, 5 fault |
| safe_mode | u8 | Running in safe mode |
| store_ignored | u8 | Store and lifted profile ignored after repeated watchdog resets |
| watchdog_resets | u8 | Consecutive watchdog resets |
| bias | u16 | DAC code |
| now | u64 | Controller time at handling |
| profile | u8 | 0 baseline, 1 lifted |
| grant | u8 | Reason for the profile, see below |
| lanes[2] | 15 bytes each | `playing_seq` u32, `tail_seq` u32, `free` u16, `flags` u8 (1 moving, 2 braking), `x` i16, `y` i16 |
| triggers_free | u16 | Free trigger slots |
| max_loop_gap_us | u32 | Longest main-loop pass |
| tick_jitter_us | u32 | Largest tick deviation from its period |
| max_late_write_us | u32 | Longest DAC write delay behind its tick |
| tx_dropped | u32 | Replies and pushes dropped because the host was not reading |
| store_revision | u32 | Raised by every store change |
| manifest_digest | u32 | CRC-32 of the manifest |

The four loop counters are maxima since the previous STATE read. `playing_seq`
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
| BindMismatch | 4 | Baseline: a BIND role did not match |
| StoreIgnored | 5 | Baseline: store ignored after watchdog resets |
| Unsupported | 6 | Baseline: the firmware has no lifted profile |

The lifted profile is granted only with valid Mirror records for both mirrors
and a BIND in this connection that matched all three roles. A disarm returns
the filter clock to 120 Hz before the next enable.

### Lease and disarm

An acknowledged request renews a 3 s lease. Expiry disarms. Disarm brakes
both lanes to rest, then drops the trigger lines and the driver rail, parks
the DACs at bias and stops the filter clock. Lease expiry and ENABLE off use
this order. A crash drops the rail immediately. Queued segments and triggers
are dropped, and pending triggers report Disabled. Every autonomous disarm
pushes STATE.

### BIAS and LOG_LEVEL

`Bias` is a `u16` DAC code, accepted only while disabled. `LogLevel` is one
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

### Playback

- A timer tick at 20 kHz evaluates both lanes at one sampled time and writes
  both mirrors in one paired DAC update.
- Every DAC value passes the guard before it is written. The guard enforces
  the range, the step per tick and the step per elapsed time. A tick later
  than its tolerance raises FAULT LateTick and brakes.
- A lane whose queue empties with zero end velocity holds its last pose.
  This is silent.
- A lane whose queue empties while moving brakes within the slew cap and
  raises FAULT Underrun. Triggers on that lane's camera are cancelled until
  new segments arrive.

### HALT

Empty SET. Brakes both lanes and drops every queued segment and trigger.
Dropped triggers report Cancelled. `HaltAck`, 28 bytes: `now` u64, `tail_seq`
u32 per lane, `tail_id` u32, tail pose `x` i16 per lane, `y` i16 per lane. A
lane's tail pose is the rest pose of the brake HALT started, or its held pose
when it was not moving.

## Triggers

### TRIGGERS

```
header   u8 count (1..15), u32 first_id                               // 5 bytes
trigger  u64 t_open, u32 pulse_us, u8 cameras                          // 13 bytes
```

- `first_id` drops every queued trigger with that ID or higher, then appends.
  IDs are consecutive. `first_id` may not exceed `tail_id`.
- Open times strictly increase, across the kept queue and the packet; a
  violation is refused with Malformed. A pulse is nonzero and the mask
  nonempty.
- Triggers that overlap in time on a shared camera are refused with Overlap.
- `TriggersAck`: `now` u64, `tail_id` u32 (one past the last queued),
  `free` u16.

The trigger drives camera Line3; the strobe reads Line2 ExposureActive. See
[the rig guide](./rig.md) for wiring and polarity. A trigger whose open time
has passed by more than 100 µs reports Late and never fires. A strobe that
does not complete within the pulse plus 5,000 µs reports Timeout.

### EXPOSURE

One push per completed or failed trigger, 92 bytes:

```
u32 id, u32 frame_id, u8 cameras, u8 status
u64 t_trigger, t_release
per eye (L, R): u64 strobe_rise, strobe_fall, u32 seq_at_rise, seq_at_fall,
                i16 x_rise, y_rise, x_fall, y_fall
u16 max_late_write_us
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

`frame_id` counts fired triggers. Zero timestamps are unavailable. The
sequence numbers name the segment playing at each strobe edge and the
positions are the `d` values written at each edge. `max_late_write_us` is the
longest DAC write delay during the exposure, saturating at 65,535 µs.

## Faults

`Fault`, 20 bytes: `kind` u8, `lane` u8 (255 for none), `count` u16, `at`
u64, `seq` u32, `value` i32. Pushes are rate-limited. `count` coalesces
repeats of one kind and lane since the previous push; the other fields
describe the first.

| Kind | Value | `value` |
| --- | ---: | --- |
| Underrun | 1 | Velocity at underrun, d/ms |
| LateSplice | 2 | Splice lead, µs |
| RefusedWrite | 3 | Requested step, d |
| LateTick | 4 | Lateness, µs |
| Guard | 5 | Guard intervention in the lifted profile |
| StoreRecord | 6 | Manifest index of a skipped record |
| TxDropped | 7 | Dropped packets |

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
| Mirror | 1 | L, R | Per axis x, y: resonance Hz, Q, gain rad/V, tilt limit rad, each value, min, max. Then filter Hz, voltage limit, slew V/ms, lag µs | 112 |
| Steering | 2 | L, R | Angle-to-volts and volts-to-angle bivariate cubics (10 terms per output), drift x and y, magnification, angle-to-homography quadratics (6 terms per element of a row-major 3×3) | 388 |
| Camera | 3 | L, R, C | Width, height, fx, fy, cx, cy, k1, k2, p1, p2, k3 | 44 |
| Rig | 4 | rig | Baseline mm, zoom override, settle µs, delay compensation ms, trigger delay µs, response delay µs, ring lead µs | 28 |
| Binding | 5 | rig | Serials u32 for L, R, C; revision u32; reassigned u8 (bit per role); 3 reserved; 8 record IDs | 148 |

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
- RELOAD re-reads the store and clears `store_ignored`.
- `StoreAck`: `op` u8, `revision` u32, `digest` u32.
- COMMIT, DELETE and FORMAT require disabled drivers. FORMAT works in safe
  mode.

### BIND

`Bind`, 14 bytes: camera serials u32 for L, R and C, `reassign` u8, `role`
u8. `BindReply`, 8 bytes: one result per role (0 match, 1 mismatch, 2 absent),
`reassigned` u8 (bit per role) and the binding `revision` u32.

Without `reassign` the controller compares the serials with its Binding
record. With `reassign`, while disabled, it writes the new serial for `role`
into the Binding record, raises the revision and sets that role's reassigned
bit. Record IDs do not change.

## Throughput {#pipelining}

Motion runs from the tick, so serial traffic never delays a DAC update.
Receive work per loop pass is bounded in bytes and packets. Every queue has a
fixed capacity and answers Full. Transmit never blocks: when the host stops
reading, replies and pushes are dropped and counted in `tx_dropped`. LOG and
FAULT pushes are rate-limited. Only a valid acknowledged request renews the
lease.
