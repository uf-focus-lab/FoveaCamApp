// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "Guard.h"

#include <cmath>

#include "Binding.h"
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
  return l;
}

// Frozen after a write, the deviation of the mirror input from the held
// value is at most the slew times its age, for as long as the delay, the
// filter and one tick of hold take to pass it. Its integral bounds the
// ringing it adds: d|amplitude|/dt <= omega * gain * |deviation|.
float pipeline(const Mirror::Plant &p, double delay_us, double omega,
               double slew_d_per_us) {
  const double filter =
      p.filtered() ? Mirror::BESSEL_CORNER / (TURN * p.filter_corner_hz * 1e-6)
                   : 0;
  const double span = delay_us + TICK_US + 1.25 * filter;
  return float(omega * p.gain * slew_d_per_us * span * span / 2);
}

bool configure(Lifted::Axis &a, const Calibration::Mirror &m,
               const Calibration::MirrorAxis &r, const Motion::Limits &l) {
  Mirror::Plant p = Mirror::plant(m, r, setting);
  p.q = r.q.max;
  p.gain = r.gain_rad_per_volt.max / L::D_PER_VOLT;
  const float resonances[Lifted::MODELS] = {r.resonance_hz.min,
                                            r.resonance_hz.value,
                                            r.resonance_hz.max};
  for (int i = 0; i < Lifted::MODELS; i++) {
    p.resonance_hz = resonances[i];
    if (!a.models[i].configure(p, TICK_US)) return false;
  }
  const double spread = std::fmax(r.resonance_hz.value - r.resonance_hz.min,
                                  r.resonance_hz.max - r.resonance_hz.value);
  const double detuned = double(r.q.max) * spread / r.resonance_hz.min;
  a.gain = p.gain;
  a.envelope = L::LIFTED_TILT_DERATING * r.tilt_limit_rad;
  a.detuning = float(std::sqrt(1 + detuned * detuned));
  a.pipeline = pipeline(p, r.delay_us.max, TURN * r.resonance_hz.max * 1e-6,
                        l.slew());
  const double zeta = 0.5 / r.q.value;
  if (zeta < 1) {
    const double damped = std::sqrt(1 - zeta * zeta);
    const double K = std::exp(-zeta * HALF_TURN / damped);
    a.brake = {float(HALF_TURN / (TURN * r.resonance_hz.value * 1e-6 * damped)),
               float(K / (1 + K))};
  } else {
    a.brake = {0, 0};
  }
  return a.pipeline < a.envelope;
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

float Lifted::Axis::bound(float u) const {
  float worst = 0;
  for (const auto &model : models) {
    const float e = model.energy(u);
    if (e > worst) worst = e;
  }
  return gain * std::fabs(u) + detuning * std::sqrt(worst) + pipeline;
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
      for (auto &model : a.models) model.reset(0);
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

Result admit(Dac::Pair &next, uint32_t elapsed_us,
             const uint32_t (&seq)[Packet::LANES]) {
  const bool guarded = current.profile == Profile::Lifted;
  if (guarded && written && elapsed_us >= 2 * L::TICK_US) {
    const uint32_t missed = elapsed_us / L::TICK_US - 1;
    hold(missed < MAX_CATCH_UP ? missed : MAX_CATCH_UP);
  }
  Result result{Verdict::Admitted, 0};
  for (uint8_t lane = 0; lane < Packet::LANES; lane++) {
    const Motion::Limits &l = laneLimits[lane];
    const int32_t step = int32_t(allowance(elapsed_us, l.slew_d_per_ms));
    int16_t *values[2] = {&next.lane[lane].x, &next.lane[lane].y};
    const int16_t from[2] = {admitted.lane[lane].x, admitted.lane[lane].y};
    for (int axis = 0; axis < 2; axis++) {
      const int32_t requested = *values[axis];
      int32_t value = clamp(requested, l.range_d);
      if (value != requested) {
        result.verdict = Verdict::Range;
        Safety::fault(Packet::FaultKind::RefusedWrite, lane, seq[lane],
                      requested);
      }
      const int32_t delta = value - from[axis];
      if (delta > step || delta < -step) {
        if (result.verdict == Verdict::Admitted) result.verdict = Verdict::Step;
        Safety::fault(Packet::FaultKind::RefusedWrite, lane, seq[lane], delta);
        value = from[axis] + clamp(delta, step);
      }
      *values[axis] = int16_t(value);
    }
    if (!guarded) continue;
    float bounds[2];
    for (int axis = 0; axis < 2; axis++) {
      const Lifted::Axis &a = axes[lane][axis];
      bounds[axis] = a.bound(*values[axis]);
      if (*values[axis] == from[axis] || bounds[axis] <= a.envelope) continue;
      if (!(result.held & (1u << lane)))
        Safety::fault(Packet::FaultKind::Guard, lane, seq[lane], axis);
      result.held |= uint8_t(1u << lane);
    }
    if (result.held & (1u << lane)) {
      next.lane[lane] = admitted.lane[lane];
      if (result.verdict != Verdict::Range) result.verdict = Verdict::Envelope;
      for (int axis = 0; axis < 2; axis++)
        bounds[axis] = axes[lane][axis].bound(from[axis]);
    }
    for (int axis = 0; axis < 2; axis++)
      raise(lane, permille(bounds[axis], axes[lane][axis].envelope));
  }
  const bool changed = !written || !(next.lane[0] == admitted.lane[0]) ||
                       !(next.lane[1] == admitted.lane[1]);
  admitted = next;
  if (changed) {
    Dac::write(next, seq);
    written = true;
  }
  return result;
}

void advance() {
  if (current.profile != Profile::Lifted) return;
  for (uint8_t lane = 0; lane < Packet::LANES; lane++) {
    const float values[2] = {float(admitted.lane[lane].x),
                             float(admitted.lane[lane].y)};
    for (int axis = 0; axis < 2; axis++)
      for (auto &model : axes[lane][axis].models) model.step(values[axis]);
  }
}

} // namespace Guard
