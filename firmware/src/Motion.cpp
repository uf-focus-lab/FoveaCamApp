// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include <Arduino.h>

#include <Motion/Check.h>

#include "Capture.h"
#include "Guard.h"
#include "Irq.h"
#include "Motion.h"
#include "Safety.h"

namespace Motion {

namespace {

namespace L = Protocol::Limits;
using Protocol::Status;

constexpr uint32_t CAPACITY = L::LANE_SEGMENTS;
constexpr float SLEW_D_PER_US = L::SLEW_D_PER_MS / 1e3f;
constexpr float BRAKE_D_PER_US2 = L::ACCELERATION_D_PER_MS2 / 1e6f;
// Bounds the work of one tick when segments are much shorter than a tick.
constexpr unsigned SEGMENTS_PER_TICK = 64;

struct Slot {
  Packet::Segment segment;
  uint64_t start;
};

DMAMEM Slot rings[Packet::LANES][CAPACITY];

enum class Mode : uint8_t { Rest, Play, Brake };

int16_t quantize(float v) {
  if (v > L::D_MAX) return L::D_MAX;
  if (v < -L::D_MAX) return -L::D_MAX;
  return int16_t(v >= 0 ? v + 0.5f : v - 0.5f);
}

// Constant deceleration of one axis from `v` at `p`, lasting `T` µs and
// coming to rest at `rest`.
struct BrakeAxis {
  float p, v, T;
  int16_t rest;

  static BrakeAxis from(float p, float v) {
    const float T = (v < 0 ? -v : v) / BRAKE_D_PER_US2;
    return {p, v, T, quantize(p + v * T * 0.5f)};
  }

  float at(float dt, float &velocity) const {
    const float s = v < 0 ? -1.0f : 1.0f;
    if (dt >= T) {
      velocity = 0;
      return rest;
    }
    velocity = v - s * BRAKE_D_PER_US2 * dt;
    return p + v * dt - s * BRAKE_D_PER_US2 * dt * dt * 0.5f;
  }
};

struct Lane {
  volatile uint32_t tail = 0;
  volatile uint32_t playing = 0;
  volatile Mode mode = Mode::Rest;
  volatile bool dropPending = false;
  // P0 of the playing segment; the held pose at rest.
  volatile int16_t holdX = 0, holdY = 0;
  // Tick-private: the last sample and the active brake.
  float vx = 0, vy = 0;
  uint64_t brakeStart = 0;
  BrakeAxis bx{}, by{};
};

Lane lanes[Packet::LANES];
uint64_t lastTick = 0;

constexpr uint8_t laneCameras(uint8_t lane) {
  return lane == Packet::LANE_L ? Packet::CAM_L : Packet::CAM_R;
}

float limit(float v) {
  return v > SLEW_D_PER_US    ? SLEW_D_PER_US
         : v < -SLEW_D_PER_US ? -SLEW_D_PER_US
                              : v;
}

void startBrake(Lane &l, uint64_t t0, float x, float y, float vx, float vy) {
  vx = limit(vx);
  vy = limit(vy);
  l.bx = BrakeAxis::from(x, vx);
  l.by = BrakeAxis::from(y, vy);
  l.brakeStart = t0;
  l.mode = Mode::Brake;
}

void evaluateBrake(Lane &l, uint64_t t, float &x, float &y) {
  const float dt = float(t - l.brakeStart);
  x = l.bx.at(dt, l.vx);
  y = l.by.at(dt, l.vy);
  const float D = L::D_MAX;
  x = x > D ? D : x < -D ? -D : x;
  y = y > D ? D : y < -D ? -D : y;
  if (dt >= l.bx.T && dt >= l.by.T) {
    l.holdX = l.bx.rest;
    l.holdY = l.by.rest;
    l.vx = l.vy = 0;
    l.mode = Mode::Rest;
  }
}

static_assert(sizeof(Motion::Segment) == sizeof(Packet::Segment));
Motion::Segment shared(const Packet::Segment &s) {
  Motion::Segment out;
  std::memcpy(&out, &s, sizeof out);
  return out;
}

void hold(Lane &l, float &x, float &y) {
  x = l.holdX;
  y = l.holdY;
  l.vx = l.vy = 0;
}

void sampleLane(uint8_t index, uint64_t t, float &x, float &y) {
  Lane &l = lanes[index];
  if (l.mode == Mode::Brake) return evaluateBrake(l, t, x, y);
  if (l.dropPending) return hold(l, x, y);
  const Slot *ring = rings[index];
  for (unsigned k = 0; k < SEGMENTS_PER_TICK && l.playing != l.tail; k++) {
    const uint32_t seq = l.playing;
    const Slot &slot = ring[seq % CAPACITY];
    const Packet::Segment s = slot.segment;
    if (t < slot.start) {
      l.mode = Mode::Rest;
      return hold(l, x, y);
    }
    const float T = s.duration_us;
    const uint64_t end = slot.start + s.duration_us;
    if (t < end) {
      const Sample p = evaluate({l.holdX, l.holdY}, shared(s),
                                float(t - slot.start));
      l.mode = Mode::Play;
      x = p.x;
      y = p.y;
      l.vx = p.vx;
      l.vy = p.vy;
      return;
    }
    const float vx = 3.0f * float(s.p3x - s.p2x) / T;
    const float vy = 3.0f * float(s.p3y - s.p2y) / T;
    l.holdX = s.p3x;
    l.holdY = s.p3y;
    if (seq + 1 == l.tail && (vx != 0 || vy != 0)) {
      startBrake(l, end, s.p3x, s.p3y, vx, vy);
      const float v = (vx < 0 ? -vx : vx) > (vy < 0 ? -vy : vy) ? vx : vy;
      Safety::fault(Packet::FaultKind::Underrun, index, seq,
                    int32_t(v * 1000.0f), end);
      Capture::suspend(laneCameras(index));
      l.playing = seq + 1;
      return evaluateBrake(l, t, x, y);
    }
    l.playing = seq + 1;
  }
  if (l.playing == l.tail) l.mode = Mode::Rest;
  hold(l, x, y);
}

// The lane's state as the loop sees it between two ticks.
struct Snapshot {
  uint32_t playing, tail;
  Mode mode;
  bool dropPending;
  int16_t holdX, holdY;
};

Snapshot snapshot(const Lane &l) {
  Irq::Guard masked;
  return {l.playing, l.tail, l.mode, l.dropPending, l.holdX, l.holdY};
}

} // namespace

FLASHMEM Outcome append(const Packet::SegmentsHeader &header,
                        const uint8_t *items, uint64_t now) {
  if (header.lane >= Packet::LANES) return REFUSE(Malformed, "Unknown lane");
  Lane &l = lanes[header.lane];
  Slot *ring = rings[header.lane];
  const Snapshot s = snapshot(l);
  if (s.mode == Mode::Brake || s.dropPending)
    return REFUSE(Busy, "Lane is braking");
  const uint32_t first = header.first_seq;
  if (first > s.tail) return REFUSE(Gap, "first_seq is beyond tail_seq");
  if (first < s.playing) return REFUSE(Late, "Segment already played");

  Motion::Point16 p0;
  Motion::Join join;
  if (first > s.playing) {
    const Slot &previous = ring[(first - 1) % CAPACITY];
    const Packet::Segment &segment = previous.segment;
    if (header.t_start != previous.start + segment.duration_us)
      return REFUSE(Gap, "t_start does not continue the queue");
    p0 = {segment.p3x, segment.p3y};
    join = Motion::Join::after(shared(segment));
  } else {
    if (s.mode == Mode::Play) return REFUSE(Late, "Segment already playing");
    if (s.playing != s.tail &&
        ring[s.playing % CAPACITY].start < now + L::SPLICE_LEAD_US)
      return REFUSE(Late, "Replaced segment starts too soon");
    p0 = {s.holdX, s.holdY};
  }
  if (header.t_start < now + L::SPLICE_LEAD_US)
    return REFUSE(Late, "Splice starts too soon");
  if (first + header.count - s.playing > CAPACITY)
    return REFUSE(Full, "Lane queue is full");

  Packet::Segment segments[Packet::Segments::MAX_ITEMS];
  Motion::Segment checked[Packet::Segments::MAX_ITEMS];
  for (uint8_t i = 0; i < header.count; i++) {
    std::memcpy(&segments[i], items + i * sizeof(Packet::Segment),
                sizeof(Packet::Segment));
    checked[i] = shared(segments[i]);
  }
  static constexpr Motion::Limits baseline = Motion::baselineLimits();
  switch (Motion::checkAll(baseline, p0, join, checked, header.count, nullptr)) {
  case Motion::Verdict::Ok: break;
  case Motion::Verdict::Duration:
    return REFUSE(Malformed, "Zero segment duration");
  case Motion::Verdict::Range: return REFUSE(Range, "Control point out of range");
  case Motion::Verdict::Slew: return REFUSE(Slew, "Segment exceeds the slew cap");
  case Motion::Verdict::Accel:
    return REFUSE(Acceleration, "Segment exceeds the acceleration cap");
  case Motion::Verdict::Join: return REFUSE(Join, "Velocity step at the join");
  }

  {
    Irq::Guard masked;
    if (l.mode == Mode::Brake || l.dropPending || l.playing > first ||
        (l.playing == first && l.mode == Mode::Play))
      return REFUSE(Late, "Splice reached by playback");
    l.tail = first;
  }
  uint64_t start = header.t_start;
  for (uint8_t i = 0; i < header.count; i++) {
    Slot &slot = ring[(first + i) % CAPACITY];
    slot.segment = segments[i];
    slot.start = start;
    start += segments[i].duration_us;
  }
  {
    Irq::Guard masked;
    if (l.mode == Mode::Brake || l.dropPending) {
      Safety::fault(Packet::FaultKind::LateSplice, header.lane, first,
                    int32_t(header.t_start - now));
      return REFUSE(Late, "Splice reached by playback");
    }
    l.tail = first + header.count;
  }
  Capture::resume(laneCameras(header.lane));
  return nullptr;
}

Packet::LaneStatus status(uint8_t lane) {
  const Lane &l = lanes[lane];
  Irq::Guard masked;
  uint8_t flags = 0;
  int16_t x = l.holdX, y = l.holdY;
  if (l.mode == Mode::Brake) {
    flags |= Packet::LANE_BRAKING | Packet::LANE_MOVING;
    x = l.bx.rest;
    y = l.by.rest;
  } else if (l.playing != l.tail) {
    const Packet::Segment &last = rings[lane][(l.tail - 1) % CAPACITY].segment;
    x = last.p3x;
    y = last.p3y;
  }
  if (l.mode == Mode::Play && (l.vx != 0 || l.vy != 0))
    flags |= Packet::LANE_MOVING;
  return {l.playing, l.tail, uint16_t(CAPACITY - (l.tail - l.playing)), flags,
          x, y};
}

void halt() {
  Irq::Guard masked;
  const Dac::Pair &written = Guard::last();
  for (uint8_t i = 0; i < Packet::LANES; i++) {
    Lane &l = lanes[i];
    if (l.mode == Mode::Play)
      startBrake(l, lastTick, written.lane[i].x, written.lane[i].y, l.vx,
                 l.vy);
    l.tail = l.playing;
    l.dropPending = false;
  }
}

bool atRest() {
  Irq::Guard masked;
  for (const Lane &l : lanes)
    if (l.mode != Mode::Rest || l.dropPending || l.playing != l.tail)
      return false;
  return true;
}

void reset() {
  Irq::Guard masked;
  for (Lane &l : lanes) {
    l.tail = l.playing;
    l.mode = Mode::Rest;
    l.dropPending = false;
    l.holdX = l.holdY = 0;
    l.vx = l.vy = 0;
  }
}

void service() {
  Irq::Guard masked;
  for (Lane &l : lanes)
    if (l.dropPending) {
      l.tail = l.playing;
      l.dropPending = false;
    }
}

void sample(uint64_t t, Dac::Pair &out, uint32_t (&seq)[Packet::LANES]) {
  lastTick = t;
  for (uint8_t i = 0; i < Packet::LANES; i++) {
    float x, y;
    sampleLane(i, t, x, y);
    out.lane[i] = {quantize(x), quantize(y)};
    seq[i] = lanes[i].playing;
  }
}

void brake(uint64_t t) {
  const Dac::Pair &written = Guard::last();
  for (uint8_t i = 0; i < Packet::LANES; i++) {
    Lane &l = lanes[i];
    if (l.mode != Mode::Play) continue;
    startBrake(l, t, written.lane[i].x, written.lane[i].y, l.vx, l.vy);
    l.dropPending = true;
  }
}

} // namespace Motion
