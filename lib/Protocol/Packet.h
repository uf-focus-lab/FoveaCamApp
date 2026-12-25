// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstddef>
#include <cstring>

#include <COBS/TX.h>

#include "Calibration.h"
#include "Limits.h"
#include "Protocol.h"

// Wire layouts of protocol v4, shared by the firmware and the host.
// Spec: docs/spec/controller/serial-protocol.md
namespace Packet {

static_assert(Protocol::MAX_PACKET == COBS::MaxPacketSize);
constexpr size_t MAX_PAYLOAD = Protocol::MAX_PACKET - sizeof(Protocol::Header);
static_assert(MAX_PAYLOAD == 249);

// MCU clock, µs.
typedef uint64_t Timestamp;
typedef uint32_t Microseconds;

enum Lane : uint8_t { LANE_L = 0, LANE_R = 1, LANES = 2 };
constexpr uint8_t NO_LANE = 0xFF;

// Bit i is Board::camera[i].
typedef enum CameraMask : uint8_t {
  CAM_NONE = 0,
  CAM_C = 1,
  CAM_L = 2,
  CAM_R = 4,
} CameraMask;

namespace Log {

typedef Protocol::StringPacket<Protocol::Property::LOG> Log;

inline Protocol::RawPacket create(const char *text, size_t size) {
  auto packet = Log::Prototype::Create::SYN(0);
  Log::Prototype::deflate(text, size, packet);
  return packet;
}

} // namespace Log

// ---- VERSION ----------------------------------------------------------------

FIXED_SIZE_PACKET(Version, VERSION) {
  uint8_t major;
  uint8_t minor;
  uint8_t patch;
};
END_PACKED
static_assert(sizeof(Version) == 3);

// ---- STATE ------------------------------------------------------------------

enum class Disarm : uint8_t {
  None = 0,
  Host = 1,     // ENABLE off
  Lease = 2,    // no acknowledged request within Limits::LEASE_US
  Crash = 3,    // firmware crash, now in safe mode
  Watchdog = 4, // booted from a watchdog reset
  Fault = 5,    // guard or tick fault
};

enum class Profile : uint8_t { Baseline = 0, Lifted = 1 };

// Why the active profile is what it is.
enum class Grant : uint8_t {
  Granted = 0,
  NotRequested = 1,
  NoMirrorRecord = 2, // a valid Mirror record is missing for L or R
  NoBind = 3,         // no BIND in this connection
  BindMismatch = 4,   // a BIND role did not match
  StoreIgnored = 5,   // after Limits::WATCHDOG_RESETS_SAFE watchdog resets
  Unsupported = 6,    // the firmware has no lifted profile
  MirrorModel = 7,    // the guard cannot model a Mirror record
};

enum LaneFlag : uint8_t {
  LANE_MOVING = 1,  // commanded speed of half a DAC step per ms or more
  LANE_BRAKING = 2, // braking after an underrun, HALT or a fault
};

// playing_seq is the segment being played, tail_seq one past the last queued
// segment; they are equal on an idle lane. (x, y) is the tail pose in d: P3 of
// the last queued segment, else the rest pose of an active brake, else the
// held pose. It is P0 of the next append on an idle lane.
PACKED(LaneStatus) {
  uint32_t playing_seq;
  uint32_t tail_seq;
  uint16_t free;
  uint8_t flags; // LaneFlag
  int16_t x, y;
};
END_PACKED
static_assert(sizeof(LaneStatus) == 15);

// GET answers the current state. The MCU also pushes it (SYN, seq 0) when it
// disarms itself. The loop counters, envelope_peak and the interrupt times
// are maxima since the previous GET, which resets them; tx_dropped counts
// since boot. profile and grant are those of the running ENABLE, baseline
// and NotRequested while the drivers are off.
FIXED_SIZE_PACKET(State, STATE) {
  uint8_t enabled;
  uint8_t disarm; // Disarm, the latest reason
  uint8_t safe_mode;
  uint8_t store_ignored;
  uint8_t watchdog_resets; // consecutive
  uint16_t bias;
  Timestamp now;
  uint8_t profile; // Profile
  uint8_t grant;   // Grant
  LaneStatus lanes[LANES];
  uint16_t triggers_free;
  Microseconds max_loop_gap_us;
  Microseconds tick_jitter_us;
  Microseconds max_late_write_us;
  uint32_t tx_dropped;
  uint32_t store_revision;
  uint32_t manifest_digest;
  // Lifted profile: peak modelled envelope use per lane since the previous
  // GET, in 1/1000 of the envelope; 0 in the baseline profile.
  uint16_t envelope_peak[LANES];
  // Tick interrupt from entry to exit, and from entry to the end of playback
  // (the DAC write and the guard's model step).
  Microseconds max_tick_busy_us;
  Microseconds max_tick_playback_us;
  // Longest run of the trigger alarm interrupt (edges and their timestamps).
  Microseconds max_trigger_busy_us;
  // Filter cut-off the filter clock is set to now, Hz: the baseline setting
  // whenever the drivers are off.
  uint16_t filter_hz;
};
END_PACKED
static_assert(sizeof(State) == 91);

// ---- ENABLE, BIAS, LOG_LEVEL ------------------------------------------------

// SET. Enabling re-initialises the DACs. Profile is ignored when disabling.
// An ENABLE that changes nothing answers with the active profile and grant.
FIXED_SIZE_PACKET(Enable, ENABLE) {
  uint8_t enable;
  uint8_t profile; // Profile requested
};
END_PACKED
static_assert(sizeof(Enable) == 2);

PACKED(EnableReply) {
  uint8_t enabled;
  uint8_t profile; // Profile granted
  uint8_t grant;   // Grant
};
END_PACKED
static_assert(sizeof(EnableReply) == 3);

// SET, only while disabled. DAC code within Limits::BIAS_MIN..BIAS_MAX. ACK
// echoes.
FIXED_SIZE_PACKET(Bias, BIAS) { uint16_t bias; };
END_PACKED
static_assert(sizeof(Bias) == 2);

// SET. ACK echoes.
FIXED_SIZE_PACKET(LogLevel, LOG_LEVEL) {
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
static_assert(sizeof(LogLevel) == 1);

// ---- SEGMENTS ---------------------------------------------------------------

// Cubic Bézier in d units; P0 is the previous segment's P3.
PACKED(Segment) {
  uint16_t duration_us;
  int16_t p1x, p1y, p2x, p2y, p3x, p3y;
};
END_PACKED
static_assert(sizeof(Segment) == 14);

PACKED(SegmentsHeader) {
  uint8_t lane; // Lane
  uint8_t count;
  uint32_t first_seq;
  Timestamp t_start;
};
END_PACKED
static_assert(sizeof(SegmentsHeader) == 14);

typedef Protocol::ArrayPacket<SegmentsHeader, Segment,
                              Protocol::Property::SEGMENTS,
                              Protocol::Limits::SEGMENTS_PER_PACKET>
    Segments;
static_assert(Segments::size(Segments::MAX_ITEMS) <= MAX_PAYLOAD);

// (x, y) is the lane's tail pose, as in LaneStatus.
PACKED(SegmentsAck) {
  uint8_t lane;
  Timestamp now;
  uint32_t playing_seq;
  uint32_t tail_seq;
  uint16_t free;
  int16_t x, y;
};
END_PACKED
static_assert(sizeof(SegmentsAck) == 23);

// ---- REPEAT -----------------------------------------------------------------

// SET: queues `count` segments, 1..Limits::REPEATS_PER_PACKET, from `first_seq`
// on, each repeating the one `back` before it; `count` may exceed `back`. In
// every other way a SEGMENTS request of the same segments. Gap when the lane
// no longer holds the first it repeats.
FIXED_SIZE_PACKET(Repeat, REPEAT) {
  uint8_t lane; // Lane
  uint32_t first_seq;
  Timestamp t_start;
  uint16_t back;
  uint16_t count;
};
END_PACKED
static_assert(sizeof(Repeat) == 17);

// ---- TRIGGERS ---------------------------------------------------------------

PACKED(Trigger) {
  Timestamp t_open;
  uint32_t pulse_us;
  uint8_t cameras; // CameraMask
};
END_PACKED
static_assert(sizeof(Trigger) == 13);

PACKED(TriggersHeader) {
  uint8_t count;
  uint32_t first_id;
};
END_PACKED
static_assert(sizeof(TriggersHeader) == 5);

// count 0 truncates: the queue keeps the triggers before first_id.
typedef Protocol::ArrayPacket<TriggersHeader, Trigger,
                              Protocol::Property::TRIGGERS,
                              Protocol::Limits::TRIGGERS_PER_PACKET, 0>
    Triggers;
static_assert(Triggers::size(Triggers::MAX_ITEMS) <= MAX_PAYLOAD);

// tail_id is one past the last queued trigger.
PACKED(TriggersAck) {
  Timestamp now;
  uint32_t tail_id;
  uint16_t free;
};
END_PACKED
static_assert(sizeof(TriggersAck) == 14);

// ---- HALT -------------------------------------------------------------------

typedef Protocol::EmptyPacket<Protocol::Property::HALT> Halt;

// (x, y) per lane is the tail pose after the halt: the rest pose of the brake
// it started, else the held pose.
PACKED(HaltAck) {
  Timestamp now;
  uint32_t tail_seq[LANES];
  uint32_t tail_id;
  int16_t x[LANES], y[LANES];
};
END_PACKED
static_assert(sizeof(HaltAck) == 28);

// ---- EXPOSURE ---------------------------------------------------------------

// Strobe edges of one eye with the segment playing and the d value written at
// each edge. Zero timestamps are unavailable.
PACKED(EyeStrobe) {
  Timestamp strobe_rise, strobe_fall;
  uint32_t seq_at_rise, seq_at_fall;
  int16_t x_rise, y_rise, x_fall, y_fall;
};
END_PACKED
static_assert(sizeof(EyeStrobe) == 32);

// SYN, one per completed or failed trigger. Status is a Protocol::Status:
// Ok, Late, Timeout, Cancelled or Disabled.
FIXED_SIZE_PACKET(Exposure, EXPOSURE) {
  uint32_t id;
  uint32_t frame_id;
  uint8_t cameras; // CameraMask
  uint8_t status;  // Protocol::Status
  Timestamp t_trigger, t_release;
  EyeStrobe eyes[LANES];
  uint16_t max_late_write_us; // saturates at 65535
  uint8_t clamped; // CameraMask: eyes the guard clamped while their strobe was open
};
END_PACKED
static_assert(sizeof(Exposure) == 93);
static_assert(offsetof(Exposure, t_trigger) == 10);
static_assert(offsetof(Exposure, eyes) == 26);
static_assert(offsetof(Exposure, max_late_write_us) == 90);
static_assert(offsetof(Exposure, clamped) == 92);

// ---- FAULT ------------------------------------------------------------------

enum class FaultKind : uint8_t {
  Underrun = 1,     // queue emptied while moving; value: velocity, d/ms
  LateSplice = 2,   // a replacement reached the reader; value: lead, µs
  Clamp = 3,        // the guard clamped a command; value: largest excess, d
  LateTick = 4,     // value: lateness, µs
  StoreRecord = 6,  // a stored record was skipped; value: manifest index
  TxDropped = 7,    // value: packets dropped since boot, through this burst
  LogDropped = 8,   // LOG lines over the rate limit; value: 0
  FrameTimeout = 9, // a request never completed; value: 0
  UsbCount = 10,    // the USB driver lost count of its bytes; value: its count
};
constexpr uint8_t FAULT_KINDS = 11;

// SYN, rate-limited. `count` coalesces repeats of the same kind and lane since
// the previous push; the other fields describe the first of them, except the
// TxDropped value, which is the latest, and the Clamp value, the largest.
FIXED_SIZE_PACKET(Fault, FAULT) {
  uint8_t kind; // FaultKind
  uint8_t lane; // Lane or NO_LANE
  uint16_t count;
  Timestamp at;
  uint32_t seq;
  int32_t value;
};
END_PACKED
static_assert(sizeof(Fault) == 20);

// ---- STORE ------------------------------------------------------------------

// GET: LIST, READ. SET: WRITE, COMMIT, DELETE, FORMAT, RELOAD.
enum class StoreOp : uint8_t {
  List = 0,
  Read = 1,
  Write = 2,
  Commit = 3,
  Delete = 4,
  Format = 5,
  Reload = 6,
};

enum class RecordStatus : uint8_t {
  Ok = 0,
  BadCrc = 1,
  UnknownSchema = 2,
  BadLength = 3,
};

PACKED(StoreList) {
  uint8_t op;
  uint8_t first;
};
END_PACKED

PACKED(StoreEntry) {
  Calibration::Header header;
  uint8_t status; // RecordStatus
};
END_PACKED
static_assert(sizeof(StoreEntry) == 31);

// `count` StoreEntry follow.
PACKED(StoreListReply) {
  uint8_t op;
  uint32_t revision;
  uint32_t digest;
  uint8_t total;
  uint8_t first;
  uint8_t count;
};
END_PACKED
static_assert(sizeof(StoreListReply) == 12);
static_assert(sizeof(StoreListReply) +
                  Protocol::Limits::STORE_LIST_ENTRIES * sizeof(StoreEntry) <=
              MAX_PAYLOAD);

// Reads record bytes (header then payload) of manifest entry `index`.
PACKED(StoreRead) {
  uint8_t op;
  uint32_t revision;
  uint8_t index;
  uint16_t offset;
};
END_PACKED
static_assert(sizeof(StoreRead) == 8);

// `count` record bytes follow.
PACKED(StoreReadReply) {
  uint8_t op;
  uint32_t revision;
  uint8_t index;
  uint16_t offset;
  uint16_t total;
  uint8_t count;
};
END_PACKED
static_assert(sizeof(StoreReadReply) == 11);
static_assert(sizeof(StoreReadReply) + Protocol::Limits::STORE_CHUNK_BYTES <=
              MAX_PAYLOAD);

// Stages record bytes; `count` bytes follow. ACK echoes this header.
PACKED(StoreWrite) {
  uint8_t op;
  uint16_t offset;
  uint8_t count;
};
END_PACKED
static_assert(sizeof(StoreWrite) == 4);
static_assert(sizeof(StoreWrite) + Protocol::Limits::STORE_CHUNK_BYTES <=
              MAX_PAYLOAD);

// Commits the first `length` staged bytes as one record, replacing the
// record of the same kind and subject.
PACKED(StoreCommit) {
  uint8_t op;
  uint16_t length;
};
END_PACKED
static_assert(sizeof(StoreCommit) == 3);

PACKED(StoreDelete) {
  uint8_t op;
  uint8_t id[Calibration::ID_BYTES];
};
END_PACKED
static_assert(sizeof(StoreDelete) == 17);

PACKED(StoreFormat) {
  uint8_t op;
  uint32_t magic;
};
END_PACKED
static_assert(sizeof(StoreFormat) == 5);
constexpr uint32_t STORE_FORMAT_MAGIC = 0x464D5421; // "!TMF" little-endian

// Clears the watchdog store-ignore and re-reads the store.
PACKED(StoreReload) { uint8_t op; };
END_PACKED

// ACK of COMMIT, DELETE, FORMAT and RELOAD.
PACKED(StoreAck) {
  uint8_t op;
  uint32_t revision;
  uint32_t digest;
};
END_PACKED
static_assert(sizeof(StoreAck) == 9);

// Op-tagged and variable-size: byte 0 is a StoreOp.
class Store : public Protocol::Packet<Protocol::Property::STORE> {
public:
  using Prototype = Store;
  struct View {
    const uint8_t *data;
    size_t size;
    StoreOp op() const { return static_cast<StoreOp>(data[0]); }
    template <typename T> bool as(T &out) const {
      if (size < sizeof(T)) return false;
      std::memcpy(&out, data, sizeof(T));
      return true;
    }
  };
  using Inflated = const View &;

  // Fixed request header size of an op, 0 for an unknown op.
  static constexpr size_t headerSize(uint8_t op) {
    return op == uint8_t(StoreOp::List)     ? sizeof(StoreList)
           : op == uint8_t(StoreOp::Read)   ? sizeof(StoreRead)
           : op == uint8_t(StoreOp::Write)  ? sizeof(StoreWrite)
           : op == uint8_t(StoreOp::Commit) ? sizeof(StoreCommit)
           : op == uint8_t(StoreOp::Delete) ? sizeof(StoreDelete)
           : op == uint8_t(StoreOp::Format) ? sizeof(StoreFormat)
           : op == uint8_t(StoreOp::Reload) ? sizeof(StoreReload)
                                            : 0;
  }
  static bool validate(const Protocol::RawPacket &packet) {
    return packet.dataSize() >= 1;
  }
  static View inflate(const Protocol::RawPacket &packet) {
    return {packet.data(), packet.dataSize()};
  }
  static void GET(const Protocol::Sequence &seq, Inflated payload);
  static void SET(const Protocol::Sequence &seq, Inflated payload);
};

// ---- BIND -------------------------------------------------------------------

// SET. Serials are indexed by Calibration::Subject L, R, C. With `reassign`,
// only while disabled: the binding takes the new serial for `role`.
FIXED_SIZE_PACKET(Bind, BIND) {
  uint32_t serials[Calibration::ROLES];
  uint8_t reassign;
  uint8_t role; // Calibration::Subject
};
END_PACKED
static_assert(sizeof(Bind) == 14);

enum class BindResult : uint8_t { Match = 0, Mismatch = 1, Absent = 2 };

PACKED(BindReply) {
  uint8_t results[Calibration::ROLES]; // BindResult
  uint8_t reassigned;                  // 1 << role
  uint32_t revision;
};
END_PACKED
static_assert(sizeof(BindReply) == 8);

// ---- DIAG -------------------------------------------------------------------

// Rig diagnostics of the reset paths.
enum class DiagAction : uint8_t {
  Hang = 1,  // the loop stops feeding the watchdog
  Crash = 2, // the crash handler runs: safe mode until a reconnect
};
constexpr uint32_t DIAG_MAGIC = 0x47414944; // "DIAG" little-endian

// SET, only with the drivers off, the power sequence settled and no trigger
// in flight. ACK echoes, then the action runs.
FIXED_SIZE_PACKET(Diag, DIAG) {
  uint32_t magic;
  uint8_t action; // DiagAction
  uint8_t check;  // ~action
};
END_PACKED
static_assert(sizeof(Diag) == 6);

// What the boot concluded about the reset that started this run.
enum class ResetCause : uint8_t {
  Power = 0,    // power-on
  Upload = 1,   // the bootloader ran: a handoff, or a record it overwrote
  Restart = 2,  // a restart the firmware asked for
  Crash = 3,    // a crash or CPU fault: safe mode
  Watchdog = 4, // the watchdog fired
};

// How the previous run recorded its end in the retained boot record.
enum class BootExit : uint8_t {
  None = 0, // no valid record
  Running = 1,
  Handoff = 2,
  Restart = 3,
  RestartSafe = 4,
  Fault = 5,
  Watchdog = 6,
};

enum BootCopy : uint8_t {
  FOUND = 2, // a valid record was read at boot
  KEPT = 8,  // the retained block read back this run's latest record
};

// GET reply: the reset status words and the retained record exactly as the
// boot found them, and what it concluded. Read-only; served in safe mode.
PACKED(DiagReport) {
  uint32_t srsr; // SRC_SRSR
  uint32_t gpr5; // SRC_GPR5
  uint16_t wrsr; // WDOG1_WRSR
  uint8_t cause; // ResetCause
  uint8_t exit;  // BootExit
  uint8_t copies; // BootCopy
  uint8_t watchdog_resets;
  uint32_t boot; // boots counted by the retained record
  // What the previous run's fault or watchdog warning interrupted (zero for
  // other ends): stacked PC, LR, xPSR (IPSR 0 = the main loop) and CFSR.
  uint32_t stopped_pc;
  uint32_t stopped_lr;
  uint32_t stopped_psr;
  uint32_t stopped_cfsr;
  uint32_t ram[4]; // the first record words: magic, boot, exit|resets, CRC
  uint32_t alarm_counts_per_us; // trigger timer rate, 0 when it does not run
};
END_PACKED
static_assert(sizeof(DiagReport) == 54);

} // namespace Packet
