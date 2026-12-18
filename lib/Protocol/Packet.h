// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstddef>
#include <cstring>

#include <COBS/TX.h>

#include "Limits.h"
#include "Protocol.h"

// Wire layouts of protocol v3, shared by the firmware and the host.
// Spec: docs/spec/controller/serial-protocol.md
namespace Packet {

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

// REBOOT disarms, acknowledges and restarts the MCU. MEMS re-initialises the
// DACs in place and re-commits the current target.
FIXED_SIZE_PACKET(Reset, SYS_RESET) {
  typedef enum Type : uint8_t { REBOOT = 0, MEMS = 1 } Type;
  Type type;
};
END_PACKED

FIXED_SIZE_PACKET(Enable, SYS_ENABLE) { uint8_t enable; };
END_PACKED

// GET: the MCU clock in µs, stamped when the request is handled.
FIXED_SIZE_PACKET(Timestamp, SYS_TIMESTAMP) { uint64_t microseconds; };
END_PACKED

// Who drives the DAC.
typedef enum Owner : uint8_t { POSE = 0, PERIODIC = 1, VISIT = 2 } Owner;

// Why the MCU last disarmed itself.
typedef enum Disarm : uint8_t {
  NONE = 0,
  HOST = 1,     // SYS_ENABLE off
  LEASE = 2,    // no host request within Limits::LEASE_US
  REBOOT = 3,   // SYS_RESET REBOOT
  ENVELOPE = 4, // a playback sample left the voltage envelope
  CRASH = 5,
} Disarm;

// GET answers the current state. The MCU also pushes it (SYN, seq 0) when it
// disarms itself.
FIXED_SIZE_PACKET(State, SYS_STATE) {
  uint8_t enabled;
  uint8_t owner;      // Owner
  uint32_t run;       // visit run id, 0 when none
  uint8_t lastDisarm; // Disarm
};
END_PACKED
static_assert(sizeof(State) == 7);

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

// Only Limits::LPF_HZ, and only while disabled.
FIXED_SIZE_PACKET(LPF, CFG_LPF) { uint16_t frequency; };
END_PACKED

// Neutral bias as a DAC code, only while disabled.
FIXED_SIZE_PACKET(Bias, CFG_BIAS) { uint16_t voltage; };
END_PACKED

} // namespace Config

namespace Command {

PACKED(MirrorPosition) { uint16_t ch[4]; };
END_PACKED

typedef uint32_t Microseconds;
// MCU clock, µs.
typedef uint64_t Timestamp;

// Bit i is Board::camera[i].
typedef enum CameraMask : uint8_t {
  CAM_NONE = 0,
  CAM_C = 1,
  CAM_L = 2,
  CAM_R = 4,
} CameraMask;

// SET: the one host pose target. Sequence 0 is silent and the latest wins at
// the next loop pass; a nonzero sequence is acknowledged after the DAC write.
FIXED_SIZE_PACKET(Pose, CMD_POSE) {
  MirrorPosition left;
  MirrorPosition right;
};
END_PACKED
static_assert(sizeof(Pose) == 16);

// SET: one capture. ACK carries CaptureAccepted, FIN carries CaptureResult,
// REJ may come at either phase. The trigger waits until `settle` µs after the
// last committed pose change. Allowed while the drivers are disabled.
FIXED_SIZE_PACKET(Capture, CMD_CAPTURE) {
  uint8_t cameras;    // CameraMask, nonzero
  Microseconds pulse; // trigger pulse width
  Microseconds settle;
};
END_PACKED
static_assert(sizeof(Capture) == 9);

PACKED(CaptureAccepted) { uint8_t queue_position; };
END_PACKED

// Timestamps are latched at the physical edges. Positions average the DAC
// target latched at exposure start and at exposure finish.
PACKED(CaptureResult) {
  uint32_t frame_id;    // MCU capture counter, shared by every capture origin
  Timestamp t_trigger;  // trigger rise
  Timestamp t_exposure; // first requested strobe asserted
  MirrorPosition left;
  MirrorPosition right;
};
END_PACKED
static_assert(sizeof(CaptureAccepted) == 1);
static_assert(sizeof(CaptureResult) == 36);
static_assert(offsetof(CaptureResult, t_trigger) == 4);
static_assert(offsetof(CaptureResult, t_exposure) == 12);
static_assert(offsetof(CaptureResult, left) == 20);
static_assert(offsetof(CaptureResult, right) == 28);

// ---- CMD_TRAJECTORY: periodic tables (ops 0-8) and visits (ops 9-17) --------

// A table sample: the target `t_offset` µs into the period. Offsets increase
// strictly; the last may equal the period as a one-sided endpoint. For CUBIC,
// each pair of records holds (start, P0, P1) and (end, P2, P3) for one eye.
PACKED(TrajectorySample) {
  Microseconds t_offset;
  MirrorPosition left;
  MirrorPosition right;
};
END_PACKED
static_assert(sizeof(TrajectorySample) == 20);

PACKED(TrajectoryBegin) {
  uint8_t op; // BEGIN or BEGIN_UNIFORM
  uint8_t id;
  uint16_t sample_count;
  Microseconds period;
  uint8_t flags; // Trajectory::Flag, exactly one eye
};
END_PACKED
PACKED(TrajectoryData) {
  uint8_t op; // DATA or DATA_UNIFORM; samples follow
  uint8_t id;
  uint16_t first_index;
  uint8_t count;
};
END_PACKED
// cameras == 0 clears the marker.
PACKED(TrajectoryMark) {
  uint8_t op;
  uint8_t id;
  uint8_t marker;
  Microseconds t_offset;
  uint8_t cameras;
  Microseconds pulse;
};
END_PACKED
PACKED(TrajectoryStart) {
  uint8_t op;
  uint8_t id;
  Timestamp t_start; // phase 0 of cycle 0; 0 = now
  uint32_t cycles;   // 0 = forever
};
END_PACKED
PACKED(TrajectoryTrim) {
  uint8_t op;
  uint8_t id;
  uint32_t cycle;
  int32_t delay_ns; // one-shot phase delay during this cycle's flyback
};
END_PACKED
static_assert(sizeof(TrajectoryTrim) == 10);
// COMMIT, STOP, DELETE.
PACKED(TrajectoryRef) {
  uint8_t op;
  uint8_t id;
};
END_PACKED
static_assert(sizeof(TrajectoryBegin) == 9);
static_assert(sizeof(TrajectoryData) == 5);
static_assert(sizeof(TrajectoryMark) == 12);
static_assert(sizeof(TrajectoryStart) == 14);
static_assert(sizeof(TrajectoryRef) == 2);

// SYN push for a periodic table: one per marker crossing and one per run end
// (marker NO_MARKER). The result is complete only for OK; STROBE_TIMEOUT and
// a marker's CANCELLED keep frame_id and the latched timestamps; BUSY carries
// the marker's due time in t_trigger; ENDED and the run's CANCELLED carry the
// end time in t_trigger.
PACKED(TrajectoryFrame) {
  typedef enum Status : uint8_t {
    OK = 0,
    STROBE_TIMEOUT = 1,
    BUSY = 2,
    CANCELLED = 3,
    ENDED = 4,
  } Status;
  static constexpr uint16_t NO_MARKER = 0xFFFF;
  uint8_t id;
  uint16_t marker;
  uint32_t cycle; // ENDED: the cycle budget; run CANCELLED: 0
  uint8_t status;
  CaptureResult result;
};
END_PACKED
static_assert(sizeof(TrajectoryFrame) == 44);
static_assert(offsetof(TrajectoryFrame, result) == 8);

// Op-tagged and variable-size: byte 0 is the op, byte 1 the table id (visit
// ops carry a run key instead). Every op is acknowledged; the ACK echoes the
// op's fixed header.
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
    BEGIN_UNIFORM = 7, // one eye on the rounded uniform grid
    DATA_UNIFORM = 8,  // packed MirrorPosition samples
    TRIM = 18, // tags 9–17 belong to queued visits
  } Op;
  typedef enum Flag : uint8_t {
    STEP = 1, // hold each sample instead of interpolating
    LEFT_ONLY = 2,
    RIGHT_ONLY = 4,
    CUBIC = 8, // paired timestamped records holding cubic Bézier controls
  } Flag;
  static constexpr uint8_t CHUNK_SAMPLES =
      static_cast<uint8_t>((COBS::MaxPacketSize - sizeof(Protocol::Header) -
                            sizeof(TrajectoryData)) /
                           sizeof(TrajectorySample));
  static constexpr uint8_t UNIFORM_CHUNK_SAMPLES =
      static_cast<uint8_t>((COBS::MaxPacketSize - sizeof(Protocol::Header) -
                            sizeof(TrajectoryData)) /
                           sizeof(MirrorPosition));

  struct View {
    const uint8_t *data;
    size_t size;
    Op op() const { return static_cast<Op>(data[0]); }
    uint8_t id() const { return data[1]; }
    template <typename T> T as() const {
      T out{};
      std::memcpy(&out, data, sizeof(T) <= size ? sizeof(T) : size);
      return out;
    }
  };
  using Inflated = const View &;

  // Fixed header size of a periodic op, 0 for anything else.
  static constexpr size_t headerSize(uint8_t op) {
    return op == BEGIN || op == BEGIN_UNIFORM ? sizeof(TrajectoryBegin)
           : op == DATA || op == DATA_UNIFORM ? sizeof(TrajectoryData)
           : op == MARK                       ? sizeof(TrajectoryMark)
           : op == TRIM                       ? sizeof(TrajectoryTrim)
           : op == START                      ? sizeof(TrajectoryStart)
           : op == COMMIT || op == STOP || op == DELETE ? sizeof(TrajectoryRef)
                                                        : 0;
  }
  static bool validate(const Protocol::RawPacket &packet) {
    return packet.dataSize() >= 1;
  }
  static View inflate(const Protocol::RawPacket &packet) {
    return {packet.data(), packet.dataSize()};
  }
  static void SET(const Protocol::Sequence &seq, Inflated payload);
};

static_assert(Trajectory::CHUNK_SAMPLES == Protocol::Limits::CHUNK_SAMPLES);
static_assert(Trajectory::UNIFORM_CHUNK_SAMPLES ==
              Protocol::Limits::UNIFORM_CHUNK_SAMPLES);

} // namespace Command

// Visit runs: bounded, queued stereo motion with markers (CMD_TRAJECTORY ops
// 9-17). Spec: docs/spec/controller/serial-protocol.md#visits
namespace Visit {
using Command::Microseconds;
using Command::MirrorPosition;
using Command::Timestamp;

enum Op : uint8_t {
  STATUS = 9,
  BEGIN,
  DATA,
  MARK,
  SEAL,
  QUEUE_NEXT,
  STOP,
  DISCARD,
  REUSE
};
static_assert(unsigned(Command::Trajectory::TRIM) > unsigned(REUSE));
enum StatusFlag : uint8_t { CLOSED = 1, STOPPING = 2 };
enum EventKind : uint8_t { STARTED, FINISHED, CANCELLED, FAULT, MARKER };
enum Error : uint8_t {
  OK,
  LATE,
  STROBE,
  BUSY,
  PULSE,
  INCOMPLETE,
  DISABLED,
  STOPPED
};
constexpr uint8_t EVENT_TAG = 0xf0;

PACKED(Key) {
  uint8_t op;
  uint32_t run, visit;
};
END_PACKED
// STOP names only the run.
PACKED(RunKey) {
  uint8_t op;
  uint32_t run;
};
END_PACKED
PACKED(Begin) {
  Key key;
  uint32_t predecessor;
  Timestamp start;
  Microseconds duration;
  uint16_t tolerance, count;
  uint8_t markers;
};
END_PACKED
// `count` TrajectorySamples follow.
PACKED(Data) {
  Key key;
  uint16_t first;
  uint8_t count;
};
END_PACKED
PACKED(Reuse) {
  Key key;
  uint32_t source, digest;
};
END_PACKED
PACKED(Mark) {
  Key key;
  uint8_t marker, cameras;
  Microseconds offset, pulse;
};
END_PACKED
// SEAL and QUEUE_NEXT.
PACKED(Seal) {
  Key key;
  uint32_t digest;
};
END_PACKED
// ACK of STATUS, SEAL, QUEUE_NEXT, STOP and DISCARD.
PACKED(Status) {
  uint8_t op, flags, fault, reserved;
  uint32_t run, active, queued, staged, finished, accepted, events;
  Timestamp now;
  MirrorPosition left, right;
};
END_PACKED
PACKED(Edges) { Timestamp rise, fall; };
END_PACKED
// SYN push, first byte EVENT_TAG.
PACKED(Event) {
  uint8_t tag, kind, status, marker;
  uint32_t run, visit, frameId;
  Timestamp at, trigger, release;
  Edges eyes[2];
  MirrorPosition left, right;
};
END_PACKED
static_assert(sizeof(Key) == 9 && sizeof(RunKey) == 5);
static_assert(sizeof(Begin) == 30 && sizeof(Data) == 12 &&
              sizeof(Reuse) == 17 && sizeof(Mark) == 19 && sizeof(Seal) == 13);
static_assert(sizeof(Status) == 56 && sizeof(Event) == 88);
static_assert(sizeof(Data) +
                  Protocol::Limits::VISIT_CHUNK_SAMPLES *
                      sizeof(Command::TrajectorySample) +
                  sizeof(Protocol::Header) <=
              COBS::MaxPacketSize);

// FNV-1a over every BEGIN, DATA, REUSE and MARK payload of one visit, the
// digest SEAL and QUEUE_NEXT must name.
constexpr uint32_t DIGEST_SEED = 0x811c9dc5;
inline uint32_t digest(uint32_t hash, const uint8_t *bytes, size_t size) {
  for (size_t i = 0; i < size; ++i) hash = (hash ^ bytes[i]) * 0x01000193u;
  return hash;
}
} // namespace Visit

} // namespace Packet
