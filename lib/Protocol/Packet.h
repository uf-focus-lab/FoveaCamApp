// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstddef> // offsetof (wire-layout static_asserts below)
#include <cstring> // std::memcpy (Trajectory::View::as)

#include <COBS/TX.h> // COBS::MaxPacketSize (Trajectory::CHUNK_SAMPLES)

#include "Protocol.h"

namespace Packet {

inline Protocol::RawPacket
reject(const std::string &reason,
       Protocol::Property p = Protocol::Property::NONE, uint16_t seq = 0) {
  Protocol::RawPacket packet(Protocol::REJ, p, seq);
  packet.setData(reason.c_str(), reason.size());
  return packet;
}

namespace Log {

typedef Protocol::StringPacket<Protocol::Property::LOG> Log;

inline Protocol::RawPacket create(std::string message) {
  auto packet = Log::Prototype::Create::SYN(0);
  Log::Prototype::deflate(message, packet);
  return packet;
}

} // namespace Log

namespace System {

typedef Protocol::StringPacket<Protocol::Property::SYS_INFO> Info;

FIXED_SIZE_PACKET(Version, SYS_VERSION) {
  uint8_t major;
  uint8_t minor;
  uint8_t patch;
};
END_PACKED

FIXED_SIZE_PACKET(Reset, SYS_RESET) {
  // SOFT/HARD reboot the MCU (single-phase ACK, then reset). MEMS is a targeted
  // DAC recovery: re-init the AD5664R DACs in place without rebooting or
  // dropping the session (see firmware Protocol.cpp HANDLE_SET(System::Reset)).
  // Wire layout is unchanged (one uint8_t); an unknown type on older firmware
  // is REJected.
  typedef enum Type : uint8_t { SOFT = 0, HARD = 1, MEMS = 2 } Type;
  Type type;
};
END_PACKED

FIXED_SIZE_PACKET(Enable, SYS_ENABLE) { uint8_t enable; };
END_PACKED

// Clock-calibration surface. GET replies the MCU's wraparound-corrected uint64
// microsecond clock (Global::time), stamped AT PACKET PARSE/HANDLE TIME — not
// at reply serialization — so a host
// calibration ping's jitter stays at the serial-latency floor. SET resets the
// counter to the payload value (normally 0) and echoes the fresh clock back.
// Single-phase (ACK/REJ, no FIN). Same clock domain and units as
// Command::Timestamp (FrameResult t_trigger/t_exposure).
FIXED_SIZE_PACKET(Timestamp, SYS_TIMESTAMP) { uint64_t microseconds; };
END_PACKED

static_assert(sizeof(Timestamp) == 8, "Timestamp payload is uint64 µs");

} // namespace System

namespace Config {

FIXED_SIZE_PACKET(Log, CFG_LOG) {
  typedef enum Level : uint8_t {
    OFF = 0,
    ERR = 1,
    WARN = 2,
    INFO = 3,
    VERB = 4,
  } Level;
  Level level;
};
END_PACKED

FIXED_SIZE_PACKET(LPF, CFG_LPF) {
  // Low Pass Filter cutoff frequency in Hz
  uint16_t frequency;
};
END_PACKED

FIXED_SIZE_PACKET(Bias, CFG_BIAS) {
  // Bias voltage in 16-bit unsigned integer
  uint16_t voltage;
};
END_PACKED

} // namespace Config

namespace Command {

PACKED(MirrorPosition) { uint16_t ch[4]; };
END_PACKED

typedef uint32_t Microseconds;
// Wide MCU-clock timestamp (µs); wraps only at the firmware's uint64 counter
// limit, keeping wrap handling entirely firmware-side (see Global::time).
typedef uint64_t Timestamp;

FIXED_SIZE_PACKET(Actuate, CMD_ACTUATE) {
  MirrorPosition left;
  MirrorPosition right;
  union {
    Microseconds settle_time;   // Time to wait after mirror movement
    Microseconds complete_time; // Timestamp when action is complete
  };
};
END_PACKED

FIXED_SIZE_PACKET(Trigger, CMD_TRIGGER) {
  union {
    Microseconds duration;  // Duration to trigger
    Microseconds timestamp; // Timestamp when trigger starts
  };
};
END_PACKED

static_assert(sizeof(Trigger) == sizeof(Microseconds));

// Bitmask for Frame::cameras. Bit i = firmware Board::camera[i]. All three
// cameras are triggerable on the V0.1 controller board (Line3 trigger, Line2
// strobe cabled on each); a mask of 0 means the default CAM_L | CAM_R, so C
// is captured only when asked for. Bits outside C|L|R are REJected.
typedef enum CameraMask : uint8_t {
  CAM_NONE = 0,
  CAM_C = 1,
  CAM_L = 2,
  CAM_R = 4,
} CameraMask;

// SET request: create/update/terminate a named, continuously-updatable
// mirror-position target. Single-phase (ACK/REJ only, no FIN). UPDATE is
// normally sent with seq == 0 (fire-and-forget, ~1kHz). Named `MirrorStream`
// rather than `Stream` to avoid colliding with Arduino's own `Stream` class
// (firmware/src/*.cpp transitively include <Arduino.h>).
FIXED_SIZE_PACKET(MirrorStream, CMD_STREAM) {
  typedef enum Op : uint8_t { CREATE = 0, UPDATE = 1, TERMINATE = 2 } Op;
  Op op;
  uint8_t id;                   // stream id, host-chosen (0..N-1)
  MirrorPosition left;          // target; ignored by TERMINATE
  MirrorPosition right;
};
END_PACKED

// GET request: triggered-capture. Two-phase — ACK (queue position, this
// revision's FrameAccepted payload) then FIN (FrameResult) or REJ at either
// phase (duplicate stream, unknown/out-of-range stream, queue full, strobe
// timeout).
FIXED_SIZE_PACKET(Frame, CMD_FRAME) {
  uint8_t stream;        // stream the mirrors follow during this exposure
  uint8_t cameras;        // CameraMask bitmask; default CAM_L | CAM_R
  Microseconds pulse;    // trigger pulse width
  // Trigger SETTLE HOLD (µs). Applied ONLY when this request SWITCHES the
  // active stream (the mirror is commanded to a new location): the firmware
  // moves the mirror, waits settle_time, THEN asserts the trigger. Independent
  // of `pulse` — it is NOT subtracted from the exposure window. 0 = no hold.
  // The 2-point mirror averaging + strobe machinery runs afterward.
  Microseconds settle_time;
};
END_PACKED

// Compile-time lock on the CMD_FRAME request layout (mirrors the
// FrameAccepted/FrameResult asserts below): stream(1)+cameras(1)+pulse(4)+
// settle_time(4). Enforced on BOTH host and MCU (shared header) so a field
// reorder or a lost `__packed__` can never silently desync the request.
static_assert(sizeof(Frame) == 10,
              "Frame request = stream(1)+cameras(1)+pulse(4)+settle_time(4)");

// ACK payload for Frame: position in the per-stream FIFO queue (0 = next).
PACKED(FrameAccepted) { uint8_t queue_position; };
END_PACKED

// FIN payload for Frame. Timestamps are latched at their physical edges;
// left/right are the mirror position AVERAGED over the exposure (see below).
PACKED(FrameResult) {
  uint8_t stream;
  // Firmware-monotonic capture counter (1-based; 0 = none). Stable frame
  // identity: flows FIN -> host -> recorder per-frame metadata -> UI, bound to
  // the camera frame via the t_exposure/timestamp pairing. Distinct from the
  // uint16 protocol `seq` (which is per-request and wraps at 65536).
  uint32_t frame_id;
  Timestamp t_trigger;  // MCU us: trigger rise
  Timestamp t_exposure; // MCU us: strobe rise = line asserted (exposure start)
  // Exposure-AVERAGED mirror position: per-channel round-half-up mean of the
  // DAC target latched at strobe rise (exposure start) and at strobe fall
  // (exposure finish).
  MirrorPosition left;
  MirrorPosition right;
};
END_PACKED

// Compile-time locks on the CMD_FRAME two-phase wire layout, enforced on BOTH
// host and MCU since they share this header — so a field
// reorder, a lost `__packed__`, or padding creep can never silently desync the
// FIN payload. Runtime counterpart: core/test/10-frame-result.ts.
static_assert(sizeof(FrameAccepted) == 1, "Frame ACK payload is one byte");
static_assert(sizeof(FrameResult) == 37,
              "FIN payload = stream(1)+frame_id(4)+t_trigger(8)+t_exposure(8)"
              "+left(8)+right(8)");
static_assert(offsetof(FrameResult, stream) == 0);
static_assert(offsetof(FrameResult, frame_id) == 1); // right after stream
static_assert(offsetof(FrameResult, t_trigger) == 5);
static_assert(offsetof(FrameResult, t_exposure) == 13);
static_assert(offsetof(FrameResult, left) == 21);
static_assert(offsetof(FrameResult, right) == 29);

// ============================================================================
// v2.2.0 — timestamped keyframes (CMD_SCHEDULE) and uploaded trajectories
// (CMD_TRAJECTORY). Both run in the MCU Global::time µs domain (same clock as
// SYS_TIMESTAMP and FrameResult). spec: docs/spec/controller/serial-protocol.md#schedule,
// docs/spec/controller/serial-protocol.md#trajectory.
// ============================================================================

// SET request: append one keyframe to an EXISTING stream's time-ordered
// schedule ring (firmware Streams.cpp, depth Streams::SCHEDULE_DEPTH). The
// stream's target becomes `left`/`right` once Global::time >= t_apply; with
// INTERPOLATE the target ramps linearly from the previous keyframe (or, for a
// keyframe arriving into an empty schedule, from the stream's current target
// at arrival) to this one, re-evaluated every loop tick. A late keyframe
// (t_apply <= now) applies on the next tick; one older than the last APPLIED
// keyframe is dropped and counted. CMD_STREAM UPDATE clears the schedule.
// Single-phase: ACK echoes the payload; seq == 0 is fire-and-forget (silent,
// drops still counted). REJ: system disabled, unknown stream, schedule full,
// stale keyframe, a running trajectory owns the DAC.
FIXED_SIZE_PACKET(Schedule, CMD_SCHEDULE) {
  typedef enum Flag : uint8_t { NONE = 0, INTERPOLATE = 1 } Flag;
  uint8_t stream;    // CMD_STREAM id (must exist)
  uint8_t flags;     // Flag bitmask
  Timestamp t_apply; // MCU µs at which the keyframe takes effect
  MirrorPosition left;
  MirrorPosition right;
};
END_PACKED

static_assert(sizeof(Schedule) == 26,
              "Schedule = stream(1)+flags(1)+t_apply(8)+left(8)+right(8)");
static_assert(offsetof(Schedule, stream) == 0);
static_assert(offsetof(Schedule, flags) == 1);
static_assert(offsetof(Schedule, t_apply) == 2);
static_assert(offsetof(Schedule, left) == 10);
static_assert(offsetof(Schedule, right) == 18);

// Timestamped sample: v2.5 additionally permits a final t_offset == period
// one-sided terminal endpoint (first sample must be phase zero).
// One trajectory table sample: the mirror target at `t_offset` µs into the
// period. Offsets are strictly increasing and < period (checked at COMMIT).
PACKED(TrajectorySample) {
  Microseconds t_offset;
  MirrorPosition left;
  MirrorPosition right;
};
END_PACKED
static_assert(sizeof(TrajectorySample) == 20,
              "TrajectorySample = t_offset(4)+left(8)+right(8)");

// CMD_TRAJECTORY SET is op-tagged and VARIABLE-size: byte 0 is the Op, byte 1
// the table id, then the op's fixed fields below; DATA additionally carries
// `count` TrajectorySamples right after its header. Every op is single-phase
// (ACK/REJ); the ACK echoes the op's fixed header (DATA: header only, no
// samples). Results are NOT request-bound: each marker capture pushes
// `SYN CMD_TRAJECTORY` (seq 0) with a TrajectoryFrame payload.
PACKED(TrajectoryBegin) { // allocate (or re-allocate) table `id`
  uint8_t op;             // Trajectory::BEGIN
  uint8_t id;
  uint16_t sample_count; // samples the table will hold (>= 1)
  Microseconds period;   // cycle length, µs (> 0)
  uint8_t flags;         // Trajectory::Flag bitmask
};
END_PACKED
PACKED(TrajectoryData) { // fill samples [first_index, first_index + count)
  uint8_t op;            // Trajectory::DATA
  uint8_t id;
  uint16_t first_index;
  uint8_t count; // 1..Trajectory::CHUNK_SAMPLES samples follow
};
END_PACKED
PACKED(TrajectoryMark) { // place (cameras != 0) or clear (cameras == 0) marker
  uint8_t op;            // Trajectory::MARK
  uint8_t id;
  uint8_t marker;        // 0..MAX_MARKERS-1 (firmware Trajectory.h)
  Microseconds t_offset; // trigger phase inside the period (< period)
  uint8_t cameras;       // CameraMask
  Microseconds pulse;    // trigger pulse width, µs (> 0)
};
END_PACKED
PACKED(TrajectoryStart) {
  uint8_t op; // Trajectory::START
  uint8_t id;
  Timestamp t_start; // MCU µs of phase 0, cycle 0 (0 = now)
  uint32_t cycles;   // cycles to run (0 = forever)
};
END_PACKED
PACKED(TrajectoryRef) { // COMMIT / STOP / DELETE
  uint8_t op;
  uint8_t id;
};
END_PACKED

static_assert(sizeof(TrajectoryBegin) == 9);
static_assert(sizeof(TrajectoryData) == 5);
static_assert(sizeof(TrajectoryMark) == 12);
static_assert(sizeof(TrajectoryStart) == 14);
static_assert(sizeof(TrajectoryRef) == 2);
static_assert(offsetof(TrajectoryBegin, sample_count) == 2);
static_assert(offsetof(TrajectoryBegin, period) == 4);
static_assert(offsetof(TrajectoryBegin, flags) == 8);
static_assert(offsetof(TrajectoryData, first_index) == 2);
static_assert(offsetof(TrajectoryData, count) == 4);
static_assert(offsetof(TrajectoryMark, t_offset) == 3);
static_assert(offsetof(TrajectoryMark, cameras) == 7);
static_assert(offsetof(TrajectoryMark, pulse) == 8);
static_assert(offsetof(TrajectoryStart, t_start) == 2);
static_assert(offsetof(TrajectoryStart, cycles) == 10);

// SYN CMD_TRAJECTORY push payload: one per marker crossing (a capture's
// completion, or BUSY), plus one run-level push (marker = NO_MARKER) when the
// run ends (ENDED) or is cut (CANCELLED). `result` is the same
// exposure-averaged FrameResult CMD_FRAME's FIN carries, with result.stream =
// the trajectory id on EVERY push and result.frame_id the firmware-monotonic
// capture counter shared with CMD_FRAME on every capture's push (OK,
// STROBE_TIMEOUT, marker-level CANCELLED; 0 on BUSY and the run-level
// pushes). The full result only when status == OK; STROBE_TIMEOUT and a
// marker's CANCELLED keep stream, frame_id and the timestamps latched
// (t_trigger; t_exposure if a strobe rose, else 0), the positions zero; BUSY,
// ENDED and the run's CANCELLED carry stream and t_trigger only (see Status).
// Spec: docs/spec/controller/serial-protocol.md §trajectory.
PACKED(TrajectoryFrame) {
  typedef enum Status : uint8_t {
    OK = 0,
    STROBE_TIMEOUT = 1, // no complete strobe within pulse + margin
    // Capture engine busy at the marker phase — not triggered; t_trigger =
    // the marker's DUE time (t_start + cycle x period + t_offset).
    BUSY = 2,
    // System::Enable(false). Marker-level: that in-flight capture was cut
    // (pushed inside the disable handler, ahead of its ACK). Run-level
    // (marker = NO_MARKER, cycle 0): the run itself was cut, t_trigger = the
    // MCU time of the loop pass that cut it (after the ACK).
    CANCELLED = 3,
    // Finite run completed: marker = NO_MARKER, cycle = cycles, t_trigger =
    // t_start + cycles x period.
    ENDED = 4,
  } Status;
  static constexpr uint8_t NO_MARKER = 0xFF;
  uint8_t id;
  uint8_t marker;
  uint32_t cycle; // crossing cycle, 0-based (ENDED: cycles; run CANCELLED: 0)
  uint8_t status; // Status
  FrameResult result;
};
END_PACKED
static_assert(sizeof(TrajectoryFrame) == 44,
              "TrajectoryFrame = id(1)+marker(1)+cycle(4)+status(1)+"
              "FrameResult(37)");
static_assert(offsetof(TrajectoryFrame, cycle) == 2);
static_assert(offsetof(TrajectoryFrame, status) == 6);
static_assert(offsetof(TrajectoryFrame, result) == 7);

// The CMD_TRAJECTORY packet type: op-dispatched, variable size, so it is NOT a
// FixedSizePacket. validate() only requires op + id (the handler REJects a
// wrong per-op length with a specific reason); inflate() returns a view of the
// raw payload. Plugged into the firmware dispatch with the same CASE_SET macro.
class Trajectory : public Protocol::Packet<Protocol::Property::CMD_TRAJECTORY> {
public:
  using Prototype = Trajectory;
  typedef enum Op : uint8_t {
    BEGIN = 0,
    DATA = 1,
    MARK = 2,
    COMMIT = 3,
    START = 4,
    STOP = 5,
    DELETE = 6,
    BEGIN_UNIFORM = 7, // v2.4: same BEGIN header, one eye, rounded uniform grid
    DATA_UNIFORM = 8, // same DATA header, packed MirrorPosition samples (8B)
  } Op;
  typedef enum Flag : uint8_t {
    NONE = 0,
    LEFT_ONLY = 2, // v2.3: independent left-eye clock
    RIGHT_ONLY = 4, // v2.3: independent right-eye clock
    STEP = 1, // hold each sample until the next (default: linear interpolation)
  } Flag;
  // Samples per DATA chunk: the largest count whose packet (header + DATA
  // header + samples) still fits one COBS frame (COBS::MaxPacketSize).
  static constexpr uint8_t CHUNK_SAMPLES = static_cast<uint8_t>(
      (COBS::MaxPacketSize - sizeof(Protocol::Header) -
       sizeof(TrajectoryData)) /
      sizeof(TrajectorySample));

  static constexpr uint8_t UNIFORM_CHUNK_SAMPLES = static_cast<uint8_t>(
      (COBS::MaxPacketSize - sizeof(Protocol::Header) - sizeof(TrajectoryData)) /
      sizeof(MirrorPosition));

  struct View {
    const uint8_t *data;
    size_t size;
    Op op() const { return static_cast<Op>(data[0]); }
    uint8_t id() const { return data[1]; }
    // Copy-out (the payload sits unaligned inside the packet).
    template <typename T> T as() const {
      T out{};
      std::memcpy(&out, data, sizeof(T) <= size ? sizeof(T) : size);
      return out;
    }
  };
  using Inflated = const View &;

  // Fixed header size for `op` (0 = unknown op).
  static constexpr size_t headerSize(uint8_t op) {
    return op == BEGIN || op == BEGIN_UNIFORM ? sizeof(TrajectoryBegin)
           : op == DATA || op == DATA_UNIFORM ? sizeof(TrajectoryData)
           : op == MARK   ? sizeof(TrajectoryMark)
           : op == START  ? sizeof(TrajectoryStart)
           : op == COMMIT || op == STOP || op == DELETE ? sizeof(TrajectoryRef)
                                                         : 0;
  }
  static bool validate(const Protocol::RawPacket &packet) {
    return packet.dataSize() >= sizeof(TrajectoryRef);
  }
  static View inflate(const Protocol::RawPacket &packet) {
    return {packet.data(), packet.dataSize()};
  }
  // MCU-side handler (firmware/src/Protocol.cpp).
  static void SET(const Protocol::Sequence &seq, Inflated payload);
};

static_assert(Trajectory::UNIFORM_CHUNK_SAMPLES == 30, "uniform DATA = (254 - 4 - 5) / 8");
static_assert(sizeof(MirrorPosition) == 8, "compact uniform eye sample = 4 uint16 channels");
static_assert(Trajectory::CHUNK_SAMPLES == 12,
              "DATA chunk = (254 - 4 - 5) / 20 samples");
static_assert(sizeof(Protocol::Header) + sizeof(TrajectoryData) +
                      Trajectory::CHUNK_SAMPLES * sizeof(TrajectorySample) <=
                  COBS::MaxPacketSize,
              "a full DATA chunk fits one COBS frame");

} // namespace Command

} // namespace Packet
