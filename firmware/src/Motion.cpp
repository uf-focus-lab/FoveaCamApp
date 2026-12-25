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
constexpr float BRAKE_D_PER_US2 = L::ACCELERATION_D_PER_MS2 / 1e6f;
// Slower than half a DAC step per millisecond holds the pose.
constexpr float STILL_D_PER_US = 0.5f / 1e3f;
// Bounds the work of one tick when segments are much shorter than a tick.
constexpr unsigned SEGMENTS_PER_TICK = 64;

struct Slot {
  Packet::Segment segment;
  uint64_t start;
};

DMAMEM Slot rings[Packet::LANES][CAPACITY];

enum class Mode : uint8_t { Rest, Play, Brake };

int16_t quantize(float v, int16_t range = L::D_MAX) {
  if (v > range) return range;
  if (v < -range) return int16_t(-range);
  return int16_t(v >= 0 ? v + 0.5f : v - 0.5f);
}

// One axis coming to rest at `rest` after `T` µs from `v` at `p`: at constant
// deceleration `a`, or, with `a` 0, at constant velocity `v` (the shaped
// lifted brake).
struct BrakeAxis {
  float p, v, T, a;
  int16_t rest;

  static BrakeAxis capped(float p, float v, int16_t range) {
    const float T = (v < 0 ? -v : v) / BRAKE_D_PER_US2;
    return {p, v, T, BRAKE_D_PER_US2, quantize(p + v * T * 0.5f, range)};
  }

  static BrakeAxis shaped(float p, float v, Guard::Brake b, int16_t range) {
    const float kept = v * b.keep;
    return {p, kept, b.half_us, 0, quantize(p + kept * b.half_us, range)};
  }

  float at(float dt, float &velocity) const {
    if (dt >= T) {
      velocity = 0;
      return rest;
    }
    const float s = v < 0 ? -a : a;
    velocity = v - s * dt;
    return p + v * dt - s * dt * dt * 0.5f;
  }
};

struct Lane {
  volatile uint32_t tail = 0;
  volatile uint32_t playing = 0;
  volatile Mode mode = Mode::Rest;
  volatile bool dropPending = false;
  // P0 of the playing segment; the held pose at rest.
  volatile int16_t holdX = 0, holdY = 0;
  // Loop-private: one past the last segment ever written, and the first
  // written since the lane last started from a held pose: those after it were
  // each admitted behind the one before them.
  uint32_t written = 0, since = 0;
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

float limit(float v, float slew) {
  return v > slew ? slew : v < -slew ? -slew : v;
}

bool shapedBrakes() {
  return Guard::active().profile == Packet::Profile::Lifted;
}

void startBrake(Lane &l, uint8_t lane, uint64_t t0, float x, float y,
                float vx, float vy) {
  const float slew = float(Guard::limits(lane).slew());
  vx = limit(vx, slew);
  vy = limit(vy, slew);
  const int16_t range = Guard::limits(lane).range_d;
  if (shapedBrakes() && (vx != 0 || vy != 0)) {
    l.bx = BrakeAxis::shaped(x, vx, Guard::brake(lane, 0), range);
    l.by = BrakeAxis::shaped(y, vy, Guard::brake(lane, 1), range);
  } else {
    l.bx = BrakeAxis::capped(x, vx, range);
    l.by = BrakeAxis::capped(y, vy, range);
  }
  l.brakeStart = t0;
  l.mode = Mode::Brake;
}

void evaluateBrake(Lane &l, uint8_t lane, uint64_t t, float &x, float &y) {
  const float dt = float(t - l.brakeStart);
  x = l.bx.at(dt, l.vx);
  y = l.by.at(dt, l.vy);
  const float D = Guard::limits(lane).range_d;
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
  if (l.mode == Mode::Brake) return evaluateBrake(l, index, t, x, y);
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
      startBrake(l, index, end, s.p3x, s.p3y, vx, vy);
      const float v = (vx < 0 ? -vx : vx) > (vy < 0 ? -vy : vy) ? vx : vy;
      Safety::fault(Packet::FaultKind::Underrun, index, seq,
                    int32_t(v * 1000.0f), end);
      Capture::suspend(laneCameras(index));
      l.playing = seq + 1;
      return evaluateBrake(l, index, t, x, y);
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

namespace {

// Segments to be queued from `first` on, `start` their first one's start.
struct Addition {
  uint8_t lane;
  uint32_t first;
  uint16_t count;
  uint64_t start;
};

// Whether the lane takes `a` at all; with the pose and join it continues.
Outcome place(const Addition &a, uint64_t now, Motion::Point16 &p0,
              Motion::Join &join) {
  const Lane &l = lanes[a.lane];
  const Slot *ring = rings[a.lane];
  const Snapshot s = snapshot(l);
  if (s.mode == Mode::Brake || s.dropPending)
    return REFUSE(Busy, "Lane is braking");
  if (a.first > s.tail) return REFUSE(Gap, "first_seq is beyond tail_seq");
  if (a.first < s.playing) return REFUSE(Late, "Segment already played");
  if (a.first > s.playing) {
    const Slot &previous = ring[(a.first - 1) % CAPACITY];
    const Packet::Segment &segment = previous.segment;
    if (a.start != previous.start + segment.duration_us)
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
  if (a.start < now + L::SPLICE_LEAD_US)
    return REFUSE(Late, "Splice starts too soon");
  if (a.first + a.count - s.playing > CAPACITY)
    return REFUSE(Full, "Lane queue is full");
  return nullptr;
}

Outcome refusal(Motion::Verdict v) {
  switch (v) {
  case Motion::Verdict::Ok: break;
  case Motion::Verdict::Duration:
    return REFUSE(Malformed, "Zero segment duration");
  case Motion::Verdict::Range: return REFUSE(Range, "Control point out of range");
  case Motion::Verdict::Slew: return REFUSE(Slew, "Segment exceeds the slew cap");
  case Motion::Verdict::Accel:
    return REFUSE(Acceleration, "Segment exceeds the acceleration cap");
  case Motion::Verdict::Join: return REFUSE(Join, "Velocity step at the join");
  }
  return nullptr;
}

// Replaces the queue from `a.first` on by `segment(i)` for each i in order.
template <class Segments>
Outcome write(const Addition &a, uint64_t now, const Segments &segment) {
  Lane &l = lanes[a.lane];
  Slot *ring = rings[a.lane];
  {
    Irq::Guard masked;
    if (l.mode == Mode::Brake || l.dropPending || l.playing > a.first ||
        (l.playing == a.first && l.mode == Mode::Play))
      return REFUSE(Late, "Splice reached by playback");
    l.tail = a.first;
    if (l.playing == a.first) l.since = a.first;
  }
  uint64_t start = a.start;
  for (uint16_t i = 0; i < a.count; i++) {
    Slot &slot = ring[(a.first + i) % CAPACITY];
    slot.segment = segment(i);
    slot.start = start;
    start += slot.segment.duration_us;
  }
  if (a.first + a.count > l.written) l.written = a.first + a.count;
  {
    Irq::Guard masked;
    if (l.mode == Mode::Brake || l.dropPending) {
      Safety::fault(Packet::FaultKind::LateSplice, a.lane, a.first,
                    int32_t(a.start - now));
      return REFUSE(Late, "Splice reached by playback");
    }
    l.tail = a.first + a.count;
  }
  Capture::resume(laneCameras(a.lane));
  return nullptr;
}

} // namespace

FLASHMEM Outcome append(const Packet::SegmentsHeader &header,
                        const uint8_t *items, uint64_t now) {
  if (header.lane >= Packet::LANES) return REFUSE(Malformed, "Unknown lane");
  const Addition a{header.lane, header.first_seq, header.count, header.t_start};
  Motion::Point16 p0;
  Motion::Join join;
  if (Outcome refused = place(a, now, p0, join)) return refused;
  Packet::Segment segments[Packet::Segments::MAX_ITEMS];
  Motion::Segment checked[Packet::Segments::MAX_ITEMS];
  for (uint8_t i = 0; i < header.count; i++) {
    std::memcpy(&segments[i], items + i * sizeof(Packet::Segment),
                sizeof(Packet::Segment));
    checked[i] = shared(segments[i]);
  }
  if (Outcome refused = refusal(Motion::checkAll(
          Guard::limits(header.lane), p0, join, checked, header.count, nullptr)))
    return refused;
  return write(a, now, [&](uint16_t i) { return segments[i]; });
}

FLASHMEM Outcome repeat(const Packet::Repeat &r, uint64_t now) {
  if (r.lane >= Packet::LANES) return REFUSE(Malformed, "Unknown lane");
  if (!r.count || r.count > L::REPEATS_PER_PACKET || !r.back || r.back > CAPACITY)
    return REFUSE(Malformed, "Repeat out of bounds");
  const Lane &l = lanes[r.lane];
  const Slot *ring = rings[r.lane];
  const Addition a{r.lane, r.first_seq, r.count, r.t_start};
  Motion::Point16 p0;
  Motion::Join join;
  if (Outcome refused = place(a, now, p0, join)) return refused;
  // A lane that starts from its held pose starts by SEGMENTS. The slots hold
  // the last CAPACITY segments written.
  if (a.first == l.playing || r.back > a.first - l.since || a.first - r.back + CAPACITY < l.written)
    return REFUSE(Gap, "The repeated segments are gone");
  // Each was admitted behind the one it follows here (Lane::since), but for
  // the first.
  const Packet::Segment first = ring[(a.first - r.back) % CAPACITY].segment;
  if (Outcome refused = refusal(
          Motion::check(Guard::limits(r.lane), p0, join, shared(first))))
    return refused;
  return write(a, now, [&](uint16_t i) {
    return ring[(a.first + i - r.back) % CAPACITY].segment;
  });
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
  const float speed = (l.vx < 0 ? -l.vx : l.vx) > (l.vy < 0 ? -l.vy : l.vy)
                          ? (l.vx < 0 ? -l.vx : l.vx)
                          : (l.vy < 0 ? -l.vy : l.vy);
  if (l.mode == Mode::Play && speed >= STILL_D_PER_US)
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
      startBrake(l, i, lastTick, written.lane[i].x, written.lane[i].y, l.vx,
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
    l.since = l.written = l.tail;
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
    startBrake(l, i, t, written.lane[i].x, written.lane[i].y, l.vx, l.vy);
    l.dropPending = true;
  }
}

} // namespace Motion
