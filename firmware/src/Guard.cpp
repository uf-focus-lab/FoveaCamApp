// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "Guard.h"

#include <cmath>

#include "Binding.h"
#include "Global.h"
#include "Irq.h"
#include "Safety.h"
#include "Store.h"

namespace Guard {

namespace {

namespace L = Protocol::Limits;
namespace Mirror = Motion::Mirror;
using Calibration::Subject;
using Packet::Grant;
using Packet::Profile;

constexpr Motion::Limits BASELINE = Motion::baselineLimits();
// Ticks a late tick may hold the previous value over in the models.
constexpr uint32_t MAX_CATCH_UP = 16;
constexpr float TICK_US = float(L::TICK_US);
constexpr double HALF_TURN = 3.14159265358979323846;
constexpr double TURN = 2 * HALF_TURN;

Decision current{Profile::Baseline, Grant::NotRequested};
uint16_t setting = L::BASELINE_FILTER_HZ;
Motion::Limits laneLimits[Packet::LANES] = {BASELINE, BASELINE};
Lifted::Axis axes[Packet::LANES][2];
Dac::Pair admitted{};
bool written = false;
volatile uint16_t peaks[Packet::LANES] = {};

int32_t clamp(int32_t v, int32_t bound) {
  return v > bound ? bound : v < -bound ? -bound : v;
}

uint32_t allowance(uint32_t elapsed_us, uint32_t slew_d_per_ms) {
  const uint64_t slew = uint64_t(slew_d_per_ms) * elapsed_us / 1000 + 1;
  const uint32_t tick = slew_d_per_ms * L::TICK_US / 1000 + 1;
  return slew < tick ? uint32_t(slew) : tick;
}

// The lifted filter setting both mirrors share: each record's own, capped.
bool lifted(const Calibration::Mirror (&m)[Packet::LANES], uint16_t &out) {
  out = L::LIFTED_FILTER_HZ_MAX;
  for (const auto &r : m) {
    const uint16_t hz = r.filter.profile_hz[uint8_t(Profile::Lifted)];
    if (hz < L::BASELINE_FILTER_HZ) return false;
    if (hz < out) out = hz;
  }
  return true;
}

Motion::Limits limitsOf(const Calibration::Mirror &m) {
  Motion::Limits l = BASELINE;
  const float range = m.voltage_limit * L::D_PER_VOLT;
  if (range < l.range_d) l.range_d = int16_t(range);
  const float slew = m.slew_volts_per_ms * L::D_PER_VOLT;
  if (slew < l.slew_d_per_ms) l.slew_d_per_ms = uint32_t(slew);
  l.headroom_d = Calibration::headroomD(m, l.range_d, Global::bias);
  return l;
}

// The driver filter's pulse response for one tick of unit drive, sampled
// finely: tail[j] is the integral of its magnitude from j ticks after the
// pulse began on. Older writes than the span may deliver at most `forgotten`
// of the widest swing (2 range) in all, and that adds at most FORGOTTEN_D.
bool carried(Mirror::Plant p, Lifted::Axis &a, float range) {
  constexpr int SUB = 16, LENGTH = 4 * Lifted::SPAN_MAX;
  constexpr float FORGOTTEN_D = 1;
  p.resonance_hz = 0;
  Mirror::Forward filter;
  if (!filter.configure(p, TICK_US / SUB)) return false;
  float area[LENGTH];
  float before = 0;
  for (int j = 0; j < LENGTH; j++) {
    double sum = 0;
    for (int k = 0; k < SUB; k++) {
      const float after = std::fabs(filter.step(j == 0 ? 1.0f : 0.0f));
      sum += std::fmax(before, after) * (TICK_US / SUB);
      before = after;
    }
    area[j] = float(sum);
  }
  float older[Lifted::SPAN_MAX + 1];
  double tail = 0, sum = 0;
  for (int j = LENGTH - 1; j >= 0; j--) {
    tail += area[j];
    sum += tail;
    if (j < Lifted::SPAN_MAX) a.tail[j] = float(tail);
    if (j <= Lifted::SPAN_MAX) older[j] = float(sum);
  }
  for (a.span = 1; a.span <= Lifted::SPAN_MAX; a.span++) {
    a.forgotten = 2 * range * older[a.span];
    if (a.omega * a.forgotten <= FORGOTTEN_D) return true;
  }
  return false;
}

bool configure(Lifted::Axis &a, const Calibration::Mirror &m,
               const Calibration::MirrorAxis &r, const Motion::Limits &l) {
  Mirror::Plant p = Mirror::plant(m, r, setting);
  p.q = r.q.max;
  p.gain = 1;
  p.delay_us = 0;
  const float gap = (r.resonance_hz.max - r.resonance_hz.min) / (Lifted::MODELS - 1);
  float resonances[Lifted::MODELS];
  for (int k = 0; k < Lifted::MODELS; k++) resonances[k] = r.resonance_hz.min + gap * k;
  if (!a.models.configure(p, resonances, TICK_US)) return false;
  const double detuned = double(r.q.max) * gap / r.resonance_hz.min;
  a.detuning = float(std::sqrt(1 + detuned * detuned));
  a.omega = float(TURN * r.resonance_hz.max * 1e-6);
  a.envelope = std::fmin(l.range_d * (1 + L::LIFTED_OVERSHOOT),
                         r.tilt_limit_rad / r.gain_rad_per_volt.max * L::D_PER_VOLT);
  const double zeta = 0.5 / r.q.value;
  if (zeta < 1) {
    const double damped = std::sqrt(1 - zeta * zeta);
    const double K = std::exp(-zeta * HALF_TURN / damped);
    a.brake = {float(HALF_TURN / (TURN * r.resonance_hz.value * 1e-6 * damped)),
               float(K / (1 + K))};
  } else {
    a.brake = {0, 0};
  }
  a.range = l.range_d;
  return carried(p, a, float(l.peak_d()));
}

// Configures the lifted models; false when a record cannot be modelled.
bool prepare() {
  Calibration::Mirror records[Packet::LANES];
  const Subject subjects[Packet::LANES] = {Subject::L, Subject::R};
  for (uint8_t lane = 0; lane < Packet::LANES; lane++) {
    Calibration::Header header;
    if (!Store::find(subjects[lane], header, records[lane])) return false;
  }
  if (!lifted(records, setting)) return false;
  for (uint8_t lane = 0; lane < Packet::LANES; lane++) {
    const Calibration::Mirror &m = records[lane];
    laneLimits[lane] = limitsOf(m);
    if (!configure(axes[lane][0], m, m.x, laneLimits[lane]) ||
        !configure(axes[lane][1], m, m.y, laneLimits[lane]))
      return false;
  }
  return true;
}

Decision baseline(Grant grant) {
  setting = L::BASELINE_FILTER_HZ;
  laneLimits[0] = laneLimits[1] = BASELINE;
  return {Profile::Baseline, grant};
}

uint16_t permille(float bound, float envelope) {
  const float v = bound / envelope * 1000;
  return v >= 65535 ? 65535 : uint16_t(v);
}

void raise(uint8_t lane, uint16_t value) {
  if (value > peaks[lane]) peaks[lane] = value;
}

void hold(uint32_t ticks) {
  for (uint32_t k = 0; k < ticks; k++) advance();
}

} // namespace

// Rescue holding `r` from the next tick on. The ringing about `r` grows at
// most at omega times the gap between the drive reaching the mirror and `r`,
// and that gap is the writes still in the filter, each off `r` by |w - r|,
// weighted by what of it is yet to arrive.
float Lifted::Axis::bound(float u, float r) const {
  float ring = 0;
  for (int k = 0; k < MODELS; k++) ring = std::fmax(ring, models.energy(k, r));
  float carry = std::fabs(u - r) * tail[0] + forgotten;
  for (int j = 1, i = newest; j < span; j++, i = i + 1 == SPAN_MAX ? 0 : i + 1)
    carry += std::fabs(history[i] - r) * tail[j];
  return std::fabs(r) + detuning * (std::sqrt(ring) + omega * carry);
}

float Lifted::Axis::holdable(float u) const { return std::fmin(std::fmax(u, -range), range); }

int32_t Lifted::Axis::admit(int32_t command, float &used) {
  used = bound(float(command), holdable(float(command)));
  if (used <= envelope) {
    rest = holdable(float(command));
    return command;
  }
  const float back = bound(rest, rest), slope = detuning * omega * tail[0];
  const float reach = std::fmax(0.0f, (envelope - back) / slope);
  const float off = std::fmin(std::fmax(float(command) - rest, -reach), reach);
  const int32_t value = int32_t(rest) + int32_t(off);
  used = back + slope * std::fabs(off);
  const float held = bound(float(value), holdable(float(value)));
  if (held <= envelope) {
    rest = holdable(float(value));
    used = held;
  }
  return value;
}

void Lifted::Axis::advance(float value) {
  models.step(value);
  newest = newest == 0 ? SPAN_MAX - 1 : newest - 1;
  history[newest] = value;
}

void Lifted::Axis::reset() {
  models.reset(0);
  for (float &w : history) w = 0;
  newest = 0;
  rest = 0;
}

const Lifted::Axis &Lifted::axis(uint8_t lane, uint8_t axis) {
  return axes[lane][axis];
}

Decision decide(Profile requested) {
  if (requested != Profile::Lifted) return baseline(Grant::NotRequested);
  const Grant grant = Binding::lifted();
  if (grant != Grant::Granted) return baseline(grant);
  if (!prepare()) return baseline(Grant::MirrorModel);
  return {Profile::Lifted, Grant::Granted};
}

void arm(Decision decision) {
  current = decision;
  admitted = {};
  written = false;
  for (auto &lane : axes)
    for (auto &a : lane)
      a.reset();
  peaks[0] = peaks[1] = 0;
}

Decision active() { return current; }

uint16_t filterHz() { return setting; }

const Motion::Limits &limits(uint8_t lane) { return laneLimits[lane]; }

Brake brake(uint8_t lane, uint8_t axis) { return axes[lane][axis].brake; }

const Dac::Pair &last() { return admitted; }

uint16_t peak(uint8_t lane, bool reset) {
  Irq::Guard masked;
  const uint16_t v = peaks[lane];
  if (reset) peaks[lane] = 0;
  return v;
}

uint8_t admit(Dac::Pair &next, uint32_t elapsed_us,
              const uint32_t (&seq)[Packet::LANES]) {
  const bool guarded = current.profile == Profile::Lifted;
  if (guarded && written && elapsed_us >= 2 * L::TICK_US) {
    const uint32_t missed = elapsed_us / L::TICK_US - 1;
    hold(missed < MAX_CATCH_UP ? missed : MAX_CATCH_UP);
  }
  uint8_t clamped = 0;
  for (uint8_t lane = 0; lane < Packet::LANES; lane++) {
    const Motion::Limits &l = laneLimits[lane];
    const int32_t step = int32_t(allowance(elapsed_us, l.slew_d_per_ms));
    int16_t *values[2] = {&next.lane[lane].x, &next.lane[lane].y};
    const int16_t from[2] = {admitted.lane[lane].x, admitted.lane[lane].y};
    int32_t excess = 0;
    for (int axis = 0; axis < 2; axis++) {
      const int32_t requested = *values[axis];
      int32_t value = clamp(requested, guarded ? l.peak_d() : l.range_d);
      if (guarded) {
        float used;
        value = axes[lane][axis].admit(value, used);
        raise(lane, permille(used, axes[lane][axis].envelope));
      } else {
        value = from[axis] + clamp(value - from[axis], step);
      }
      const int32_t off = requested > value ? requested - value : value - requested;
      if (off > excess) excess = off;
      *values[axis] = int16_t(value);
    }
    if (excess) {
      clamped |= uint8_t(1u << lane);
      Safety::fault(Packet::FaultKind::Clamp, lane, seq[lane], excess);
    }
  }
  const bool changed = !written || !(next.lane[0] == admitted.lane[0]) ||
                       !(next.lane[1] == admitted.lane[1]);
  admitted = next;
  if (changed) {
    Dac::write(next, seq);
    written = true;
  }
  return clamped;
}

void advance() {
  if (current.profile != Profile::Lifted) return;
  for (uint8_t lane = 0; lane < Packet::LANES; lane++) {
    const float values[2] = {float(admitted.lane[lane].x),
                             float(admitted.lane[lane].y)};
    for (int axis = 0; axis < 2; axis++)
      axes[lane][axis].advance(values[axis]);
  }
}

} // namespace Guard
