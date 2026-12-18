# FoveaCam controller protocol 3.4.0

The host requires firmware 3.4.0 before enabling the mirror drivers. The Teensy
owns the timing of mirror updates and camera edges. The packed little-endian
layouts and shared limits are defined in [Packet.h](../../../lib/Protocol/Packet.h)
and [Limits.h](../../../lib/Protocol/Limits.h). Times and durations use microseconds.

## Framing and correlation

USB serial carries COBS-encoded packets with a zero delimiter. A decoded packet
starts with a checksum byte, a header byte and a little-endian uint16 sequence.
The XOR of the complete decoded packet is zero. The header's high nibble is the
method (GET 1, SET 2, ACK 3, REJ 4, FIN 5, SYN 15). Its low nibble is the property.

| ID | Property | Request and successful response |
| ---: | --- | --- |
| 1 | SYS_INFO | GET → device name UTF-8 |
| 2 | SYS_VERSION | GET → major, minor and patch as three bytes |
| 3 | SYS_RESET | SET type byte → ACK echo. 0 reboots after disarm, 1 refreshes the DACs |
| 4 | SYS_ENABLE | GET or SET → enable byte, 0 or 1 |
| 5 | CFG_LOG | GET or SET → level byte. 0–4 select off, error, warn, info and verbose |
| 6 | CFG_LPF | GET or SET → frequency uint16. The only setting is 120 Hz |
| 7 | CFG_BIAS | GET or SET → neutral bias as a uint16 DAC code |
| 8 | CMD_POSE | SET left and right MirrorPosition → commit ACK echo |
| 9 | CMD_CAPTURE | SET camera mask byte, pulse uint32, settle uint32 → ACK then FIN or REJ |
| 10 | SYS_STATE | GET → current state. SYN → autonomous disarm |
| 12 | SYS_TIMESTAMP | GET → uint64 MCU time, sampled at request handling |
| 14 | CMD_TRAJECTORY | SET op-tagged operation → operation-specific ACK. SYN → playback event |
| 15 | LOG | SYN UTF-8 log line |

GET takes an empty payload. Responses echo the request property and sequence.
REJ carries a one-byte code followed by a UTF-8 diagnostic. Clients use the
code for control flow. SYN pushes have sequence zero. Requests with sequence
zero receive no replies. Capture requires a nonzero sequence.

| Code | Meaning |
| ---: | --- |
| 0 | Malformed packet or field encoding |
| 1 | Unknown property, operation or identifier |
| 2 | Disabled drivers or cancellation on disarm |
| 3 | Busy resource |
| 4 | Resource owned by another operation |
| 5 | Value outside the allowed range |
| 6 | Missed deadline |
| 7 | Capacity exhausted |
| 8 | Strobe timeout |
| 9 | Stale state, missing upload data or invalid digest |
| 10 | Closed run or immutable upload |

### Pipelining

Clients can have several sequences outstanding. The MCU continues processing
requests while a capture waits for its strobe. Capture occupies its sequence
until FIN or REJ. A pose ACK confirms the requested pair is applied. A repeated
pose can acknowledge without a redundant DAC write. Silent poses received in
one pass coalesce to the latest target.

### Clock

Use repeated SYS_TIMESTAMP probes to estimate host-to-MCU clock offset. The
clock stays monotonic across driver power cycles, DAC refresh and capture
cancellation. A reboot starts a new clock domain.

## Drive and safety

A MirrorPosition holds four uint16 DAC codes. Code 0 represents 0 V and
65535 represents 200 V. Each differential pair (channels 0/1 and 2/3) must
sum to twice the configured bias within two DAC codes. The boot bias code
is 29490, approximately 90 V. Changing the bias requires disabled drivers
and idle captures. The MCU validates host poses, complete trajectory uploads
and every paired DAC write. An invalid playback write causes disarm before
the sample reaches the DAC.

The MCU programs the bias and starts the filter clock before raising the
driver rail. SYS_STATE is seven bytes: enabled byte, owner byte, visit run
uint32 and last disarm reason byte. Owner 0 is pose, 1 periodic, 2 visit.
The visit run ID is zero when no visit is open. Disarm reasons are 0 none,
1 host disable, 2 lease expiry, 3 reboot, 4 voltage envelope failure and
5 crash.

An acknowledged request renews a three-second host lease. The orchestrator
can renew it with SYS_STATE or SYS_TIMESTAMP probes. Silent poses do not
renew it. Expiry drops the trigger lines and driver rail, parks the DACs at
bias and stops the filter clock. Host disable, reboot and crash use the same
sequence. The MCU cancels pending captures and playback and frees trajectory
tables. An autonomous disarm sends a SYS_STATE push. A later disable while
idle preserves the recorded reason.

### MEMS refresh

SYS_RESET type 1 reinitializes the DACs and reapplies the current pose.
It requires enabled drivers and pose ownership. The driver rail and filter
clock stay on. SYS_RESET type 0 parks and disarms before acknowledging and
rebooting.

### Rate limits

The foreground loop samples both periodic eyes at one time and commits both
mirrors in a paired GPIO transfer. The 10 MHz bus uses four 24-bit words per
paired update. USB, interpolation and interrupt work count toward service
time. During playback and capture, a passive serial pass handles at most one
packet or reads 64 bytes. A state-changing command can drain the remainder of
the original serial availability snapshot. See the
[periodic benchmark](./periodic-benchmark.md) for measured timing.

## Capture {#two-phase}

Camera flags 1, 2 and 4 select C, L and R. Supply a nonempty mask and a
positive pulse width. CMD_CAPTURE works with the mirror drivers disabled.
Periodic and visit playback reserve the camera engine. The MCU queues up to
eight host requests behind an active capture. ACK returns the zero-based
queue position as one byte. A trigger waits for the requested interval
after the most recent committed pose change, including changes made while
the capture is waiting. A host request that has not triggered within its
requested settle interval plus 100 ms from acceptance returns Timeout and
never fires. This deadline includes time in the capture queue.

The trigger drives camera Line3. The strobe reads Line2 ExposureActive.
Exposure starts at the first requested strobe assertion and ends after all
requested strobes have asserted and released. An early exposure end can
shorten a host or periodic trigger. Visits preserve the requested pulse.
A missing or stuck strobe produces a timeout after the pulse plus 5000 µs.
See [the rig guide](./rig.md) for wiring and polarity.

FIN carries the 36-byte CaptureResult below. The frame counter is shared with
periodic and visit markers. The two mirror positions average the DAC commands
at exposure start and exposure finish.

| Offset | Field |
| ---: | --- |
| 0 | Frame ID (uint32) |
| 4 | Trigger rise (uint64) |
| 12 | First strobe assertion (uint64) |
| 20 | Left MirrorPosition |
| 28 | Right MirrorPosition |

## Trajectory

Each periodic table drives one eye. The eyes can run concurrently with
independent phases and periods. START claims a free eye and prepositions it
at phase zero until its start time. The MCU then evaluates the elapsed time
modulo period. A past epoch starts at the current phase and skips earlier
marker crossings. STOP holds the applied position. An already triggered
marker can finish under its original table ID. Stop and drain before starting
a different run on the same eye.

| Op | Payload after the op byte |
| ---: | --- |
| 0 BEGIN | ID byte, sample count uint16, period uint32, flags byte |
| 1 DATA | ID byte, first index uint16, count byte, then 20-byte samples (offset uint32, left and right MirrorPosition) |
| 2 MARK | ID byte, marker byte, offset uint32, camera mask byte, pulse uint32. A zero mask clears the marker |
| 3 COMMIT | ID byte. Requires all samples, valid offsets and safe DAC codes |
| 4 START | ID byte, start uint64, cycles uint32. Start 0 means now. Cycles 0 means indefinitely |
| 5 STOP | ID byte |
| 6 DELETE | ID byte. Stops the table if running and frees its storage |
| 7 BEGIN_UNIFORM | Same header as BEGIN |
| 8 DATA_UNIFORM | Same header as DATA, then eight-byte samples for the selected eye |
| 18 TRIM | ID byte, cycle uint32, signed delay in ns int32. ACK echoes the ten bytes |

TRIM adjusts the end of the named current cycle of an indefinitely repeating
cubic table. Positive values delay the next cycle. The controller accepts
at most one change within ±300,000 ns before the last 17 ms. The table must
contain markers, have a period of at least 30 ms and leave 18 ms clear after
the last pulse. A smoothstep time shift from 17 ms to 1 ms before wrap
preserves endpoint speed and carries forward sub-microsecond rounding error.
Allow 2.82% slew headroom in the flyback. A missed deadline never transfers
the correction to a later cycle.

ACK echoes the fixed header without samples. Flags are STEP = 1 (hold
instead of interpolating), LEFT_ONLY = 2, RIGHT_ONLY = 4 and CUBIC = 8. Select
exactly one eye. Each periodic table supports 256 markers. Queued visits retain their eight-marker limit. Four table IDs share a
4096-record timestamped pool. Each ID has a 2048-point uniform slot. A packet
carries up to 12 timestamped samples or 30 uniform samples.

For linear and step playback, timestamped offsets increase strictly. A final
offset at the period is a one-sided terminal endpoint and requires at least
two samples with the first at zero. At the cycle boundary the commanded
target returns to phase zero.
Uniform sample i is at round(i × period / count), half up. The period must
be at least the sample count. The closing segment returns to sample zero.

CUBIC uses BEGIN and DATA with STEP clear and 2–2048 records per table.
Each cubic Bézier segment uses two consecutive records. The first holds the
start timestamp and control points P0 and P1 in the left and right fields.
The second holds the end timestamp and P2 and P3 in those fields. Both
records apply to the eye selected in BEGIN. The first segment starts at
zero and the last ends at the period. Every segment has positive duration.
The end timestamp of each interior segment equals the next start timestamp,
and its P3 equals the next P0. The last P3 equals the first P0. The MCU
evaluates the curve at the current elapsed phase using each segment's
duration. START prepositions the selected eye at the first P0.

If service skips several crossings of a marker, only its latest due crossing
is handled. Captures on disjoint cameras may overlap. Each 44-byte SYN carries
an ID byte, marker uint16, cycle uint32, status byte and CaptureResult. Marker
65535 identifies the run itself. Status 0 is OK, 1 STROBE_TIMEOUT, 2 BUSY,
3 CANCELLED and 4 ENDED. BUSY records the marker due time in the trigger field.
Run-level events use that field for the end time. Marker timeout and
cancellation preserve the frame ID and available timestamps.

## Visits {#rolling-visits}

Visit operations use CMD_TRAJECTORY tags 9–17 and the shared Packet::Visit
layouts. A visit reserves both eyes and the capture engine. Its banks require
the periodic pool to be empty. Each visit's samples and marker offsets are
relative to its absolute MCU start time.

| Op | Contract |
| ---: | --- |
| 9 STATUS | Send bytes 09 01. ACK returns the 56-byte status |
| 10 BEGIN | Open a run with a strictly increasing ID or stage a successor. The first predecessor is zero. A successor names the last accepted visit |
| 11 DATA | Send up to 11 paired samples per packet in order. The 2–2048 samples span offset zero to duration |
| 12 MARK | Send 1–8 L, R or stereo pulses in nondecreasing start order inside the visit |
| 13 SEAL | Validate completeness, voltage and the FNV-1a digest of BEGIN, DATA or REUSE, and MARK payloads |
| 14 QUEUE_NEXT | Reserve the sealed visit before its start. Retry of the most recent accepted key and digest is idempotent |
| 15 STOP | Send op and run uint32. Fence submissions, cancel future triggers and let active motion and exposure drain |
| 16 DISCARD | Drop the staged visit. An abandoned first upload expires at start time. Explicit discard allows another ten seconds to stage |
| 17 REUSE | Copy a sealed path with matching source ID, digest, sample count and duration into a fresh stage |

BEGIN, DATA, REUSE and MARK echo a nine-byte key (op byte, run uint32 and
visit uint32). Other operations return status. Its first four bytes are op,
flags, fault and reserved. CLOSED and STOPPING are flag bits 1 and 2. Seven
uint32 values follow: run, active, queued, staged, finished, accepted and
event count. Finally come the uint64 MCU time and the left and right committed
MirrorPosition. Zero identifiers indicate an empty slot.

Pulses that share a camera must be strictly separated. Independent left and
right pulses can overlap or share a start time, with a separate frame ID and
release for each. A stereo marker triggers both cameras together and has one
frame ID and one release. Marker completions may arrive out of marker order.

The run caches six sealed paths of up to 1024 samples in FIFO order.
Discard keeps a sealed sample array available for reuse. A new run clears
the cache. Maximum duration and start lead are each ten seconds. Explicit
lateness tolerance is 1–5000 µs.

The first sample must equal the committed DAC command or the predecessor's
exact handoff sample. A successor can move up to 5350 µs before the last
predecessor pulse ends, after at least 1 ms or the visit tolerance has elapsed
since the latest predecessor trigger, whichever is greater. Its first trigger must leave a
2000 µs gap after the predecessor pulse. At a splice the new motion advances
while the old bank owns its exposure. MARKER and FINISHED for the old visit
precede STARTED for the new one. With no successor, the visit holds its
endpoint and retains ownership until STOP or disarm.

Each 88-byte event SYN starts with 0xF0. The event identifies the run, visit,
kind and firmware frame ID. A marker includes both trigger edges and separate
rise/fall edges for each eye. A zero timestamp is unavailable. Positions are
the committed DAC commands at event emission. A fault cancels dependent work
and holds the last position until STOP or disarm.
