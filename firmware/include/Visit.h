// Copyright (c) 2026 Yuxuan Zhang. MIT license.
#pragma once

#include <Protocol/Packet.h>

namespace Visit {
using namespace Packet::Command;
constexpr uint8_t ORIGIN = 0xff;
constexpr uint16_t MAX_SAMPLES = 2048;
constexpr Microseconds MAX_DURATION = 10'000'000;

enum Op : uint8_t { STATUS = 9, BEGIN, DATA, MARK, SEAL, QUEUE_NEXT, STOP, DISCARD, REUSE };
enum StatusFlag : uint8_t { CLOSED = 1, STOPPING = 2, SPLICE = 4, MIRROR_LEAD = 8, SAMPLE_CACHE = 16 };
enum EventKind : uint8_t { STARTED, FINISHED, CANCELLED, FAULT, MARKER };
enum Error : uint8_t { OK, LATE, STROBE, BUSY, PULSE, INCOMPLETE, DISABLED, STOPPED };

PACKED(Key) { uint8_t op; uint32_t run, visit; }; END_PACKED
PACKED(Begin) {
  Key key;
  uint32_t predecessor;
  Timestamp start;
  Microseconds duration;
  uint16_t tolerance, count;
  uint8_t markers;
}; END_PACKED
PACKED(Data) { Key key; uint16_t first; uint8_t count; }; END_PACKED
PACKED(Reuse) { Key key; uint32_t source, digest; }; END_PACKED
PACKED(Mark) {
  Key key;
  uint8_t marker, cameras;
  Microseconds offset, pulse;
}; END_PACKED
PACKED(Seal) { Key key; uint32_t digest; }; END_PACKED
PACKED(Status) {
  uint8_t op, version, flags, fault;
  uint32_t run, active, queued, staged, finished, accepted, events;
  Timestamp now;
  uint16_t maxSamples;
  uint8_t maxMarkers, reserved;
  Microseconds maxDuration;
  MirrorPosition left, right;
}; END_PACKED
PACKED(Edges) { Timestamp rise, fall; }; END_PACKED
PACKED(Event) {
  uint8_t tag, kind, status, marker;
  uint32_t run, visit, frameId;
  Timestamp at, trigger, release;
  Edges eyes[2];
  MirrorPosition left, right;
}; END_PACKED
static_assert(sizeof(Begin) == 30 && sizeof(Data) == 12 && sizeof(Reuse) == 17 && sizeof(Mark) == 19 && sizeof(Seal) == 13);
static_assert(sizeof(Status) == 64 && sizeof(Event) == 88);

bool reserved();
const char *handle(Packet::Command::Trajectory::Inflated packet, Status &out);
void tick();
void reset();
void completed(uint32_t visit, uint8_t marker, uint8_t status, const FrameResult &result,
               Timestamp release, const Edges (&eyes)[2]);
} // namespace Visit
