#include "../firmware/include/Board.h"
#include "../firmware/include/Capture.h"
#include "../firmware/include/Dac.h"
#include "../firmware/include/Trajectory.h"
#include "fw-sim/sim.h"
#include <array>
#include <cassert>
#include <cmath>
#include <cstring>
#include <iostream>

namespace {
namespace Cmd = Packet::Command;
namespace T = Trajectory;
using Cmd::MirrorPosition;
using Cmd::TrajectorySample;
using Flag = Cmd::Trajectory::Flag;

constexpr uint16_t BIAS = 32768;
constexpr uint64_t EPOCH = (1ULL << 32) - 20;
constexpr uint8_t LEFT = Flag::CUBIC | Flag::LEFT_ONLY;
constexpr uint8_t RIGHT = Flag::CUBIC | Flag::RIGHT_ONLY;
constexpr uint32_t PERIOD = 80;
constexpr uint32_t SEGMENT_US = 13;
constexpr uint16_t RIGHT_COUNT = Protocol::Limits::CUBIC_SAMPLES;
constexpr uint32_t RIGHT_PERIOD = RIGHT_COUNT / 2 * SEGMENT_US;

MirrorPosition triggerLeft, triggerRight;
unsigned triggers = 0;

MirrorPosition pose(uint16_t x, uint16_t y, unsigned commonMode = 0) {
  return {{x, uint16_t(2 * BIAS + commonMode - x), y, uint16_t(2 * BIAS - y)}};
}

bool same(const MirrorPosition &a, const MirrorPosition &b) {
  return std::memcmp(&a, &b, sizeof(a)) == 0;
}

void step(uint64_t time) {
  Sim::setManualClock(time);
  Global::time.update();
  T::tick();
  Capture::tick();
}

Outcome upload(uint8_t id, const TrajectorySample *samples, uint16_t count,
               uint32_t period, uint8_t flags) {
  assert(!T::begin(id, count, period, flags));
  // Send separate chunks, including chunks that divide a pair of controls.
  for (uint16_t i = 0; i < count; ++i)
    assert(!T::data(id, i, 1, reinterpret_cast<const uint8_t *>(&samples[i])));
  return T::commit(id);
}

void checkPosition(const MirrorPosition &target, const TrajectorySample &a,
                   const TrajectorySample &b, uint32_t phase) {
  assert(Dac::inEnvelope(target));
  const double u = double(phase - a.t_offset) / (b.t_offset - a.t_offset);
  const auto lerp = [u](double x, double y) { return x + u * (y - x); };
  for (unsigned c = 0; c < 4; ++c) {
    const double ab = lerp(a.left.ch[c], a.right.ch[c]);
    const double bc = lerp(a.right.ch[c], b.left.ch[c]);
    const double cd = lerp(b.left.ch[c], b.right.ch[c]);
    const double expected = lerp(lerp(ab, bc), lerp(bc, cd));
    assert(std::abs(target.ch[c] - expected) <= 0.500001);
  }
}

void validate(const std::array<TrajectorySample, 4> &valid) {
  assert(T::begin(0, 2, PERIOD, LEFT | Flag::STEP));
  assert(T::begin(0, 2, PERIOD, LEFT, true));
  assert(T::begin(0, 2, PERIOD, LEFT | Flag::RIGHT_ONLY));
  assert(T::begin(0, 3, PERIOD, LEFT));
  assert(T::begin(0, RIGHT_COUNT + 2, PERIOD, LEFT));
  assert(!T::begin(0, 4, PERIOD, LEFT));
  const auto *bytes = reinterpret_cast<const uint8_t *>(valid.data());
  assert(T::data(0, 0, 1, bytes, true));
  assert(!T::data(0, 0, 3, bytes));
  assert(T::commit(0));

  const auto rejects = [](const auto &bad) {
    assert(upload(0, bad.data(), bad.size(), PERIOD, LEFT));
  };
  auto bad = valid;
  bad[0].t_offset = 1;
  rejects(bad);
  bad = valid;
  bad[1].t_offset = 0;
  rejects(bad);
  bad = valid;
  ++bad[2].t_offset;
  rejects(bad);
  bad = valid;
  --bad[2].t_offset;
  rejects(bad);
  bad = valid;
  --bad[3].t_offset;
  rejects(bad);
  bad = valid;
  ++bad[3].t_offset;
  rejects(bad);
  bad = valid;
  bad[2].left = bad[0].left;
  rejects(bad);
  bad = valid;
  bad[3].right = bad[1].right;
  rejects(bad);
  for (unsigned i : {0u, 1u}) {
    bad = valid;
    bad[i].right = {};            // P1 for the first record, P3 for the second
    if (i == 1) bad[2].left = {}; // preserve continuity
    rejects(bad);
    bad = valid;
    bad[i].left = {};
    if (i == 0) bad[3].right = {}; // preserve wrap continuity
    rejects(bad);
  }
}
} // namespace

namespace Sim {
void onDacWord(uint8_t, const uint8_t *, size_t) {}
void onPinWrite(unsigned pin, uint8_t value) {
  if (pin == Board::camera[1].trigger.number && value == HIGH) {
    Dac::committed(triggerLeft, triggerRight);
    ++triggers;
  }
}
} // namespace Sim

int main() {
  Global::log_level = Packet::Config::Log::OFF;
  Global::system_enabled = true;
  Global::bias_voltage = BIAS;
  Sim::setManualClock(EPOCH - 10);
  Global::time.reset(EPOCH - 10);
  Board::init();
  Capture::init();

  // At phase 10 the first pair's ideal codes are 10001.5 and 55536.5.
  // Rounding both up would exceed the common-mode limit by one code.
  const auto lo = pose(10001, 20000, 2), hi = pose(10002, 22000, 2);
  const std::array<TrajectorySample, 4> left = {
      {{0, lo, lo},
       {20, hi, hi},
       {20, hi, pose(50000, 15000)},
       {PERIOD, pose(30000, 19000), lo}}};
  validate(left);
  assert(!upload(0, left.data(), left.size(), PERIOD, LEFT));
  assert(!T::mark(0, 0, 10, Cmd::CAM_L, 3));

  std::array<TrajectorySample, RIGHT_COUNT> right;
  for (uint16_t i = 0; i < RIGHT_COUNT / 2; ++i) {
    const auto here = pose(15000 + i * 23, 50000 - i * 17);
    const auto nextIndex = (i + 1) % (RIGHT_COUNT / 2);
    const auto next = pose(15000 + nextIndex * 23, 50000 - nextIndex * 17);
    right[2 * i] = {i * SEGMENT_US, here, pose(42000, 7000)};
    right[2 * i + 1] = {(i + 1) * SEGMENT_US, pose(21000, 12000), next};
  }
  assert(!upload(1, right.data(), right.size(), RIGHT_PERIOD, RIGHT));
  assert(!T::start(0, EPOCH, 100001));
  assert(!T::start(1, EPOCH, 0));
  MirrorPosition l, r;
  step(EPOCH - 1);
  Dac::committed(l, r);
  assert(same(l, lo) && same(r, right[0].left));

  // Jump directly across the clock wrap and 100000 left cycles. Only the
  // latest marker fires, after both eyes have reached their current phase.
  constexpr uint32_t LATE = 100000 * PERIOD + 10;
  step(EPOCH + LATE);
  Dac::committed(l, r);
  assert(triggers == 1 && same(l, triggerLeft) && same(r, triggerRight));
  assert(l.ch[0] == 10002 && l.ch[1] == 55536 && !Dac::refusedWrite());
  checkPosition(l, left[0], left[1], 10);
  const uint32_t rightPhase = LATE % RIGHT_PERIOD;
  const uint16_t rightIndex = 2 * (rightPhase / SEGMENT_US);
  checkPosition(r, right[rightIndex], right[rightIndex + 1], rightPhase);

  step(EPOCH + LATE + 10);
  Dac::committed(l, r);
  assert(same(l, hi));
  step(EPOCH + LATE + 27);
  Dac::committed(l, r);
  checkPosition(l, left[2], left[3], 37);
  constexpr uint64_t LEFT_END = uint64_t(100001) * PERIOD;
  step(EPOCH + LEFT_END);
  Dac::committed(l, r);
  assert(same(l, lo));
  assert(T::running() && !Dac::refusedWrite());

  constexpr uint64_t RIGHT_WRAP = (LEFT_END / RIGHT_PERIOD + 1) * RIGHT_PERIOD;
  step(EPOCH + RIGHT_WRAP - 1);
  Dac::committed(l, r);
  checkPosition(r, right[RIGHT_COUNT - 2], right[RIGHT_COUNT - 1],
                RIGHT_PERIOD - 1);
  step(EPOCH + RIGHT_WRAP);
  Dac::committed(l, r);
  assert(same(l, lo) && same(r, right[0].left));
  assert(!T::stop(1) && !T::running());
  // Trim only the clear trailing interval. One-shot delays accumulate
  // fractionally and neither duplicate a marker nor reset cycle numbers.
  Capture::cancelAll(REFUSE(Stale, "Clear previous simulated strobe"));
  auto slow = left;
  slow[3].t_offset = 50000;
  assert(!upload(0, slow.data(), slow.size(), 50000, LEFT));
  assert(!T::mark(0, 0, 10, Cmd::CAM_L, 3));
  auto base = EPOCH + RIGHT_WRAP + 1000;
  assert(!T::start(0, base, 0));
  step(base);
  assert(T::trim(0, 1, 100));
  assert(T::trim(0, 0, -300001));
  int accumulated = 0;
  for (unsigned i = 0; i < 12; i++) {
    step(base + 10);
    assert(triggers == i + 2);
    Capture::cancelAll(REFUSE(Stale, "End simulated capture"));
    step(base + 3000);
    const int delay = i == 0 ? 250000 : i == 1 ? -250000 : 400;
    assert(!T::trim(0, i, delay));
    assert(T::trim(0, i, delay));
    step(base + 41000);
    Dac::committed(l,r);
    const auto applied = (accumulated + delay + 500) / 1000 - (accumulated + 500) / 1000;
    checkPosition(l, slow[2], slow[3], 41000 - std::lround(applied * 0.5));
    accumulated += delay;
    base = EPOCH + RIGHT_WRAP + 1000 + 50000 * (i + 1) + (accumulated + 500) / 1000;
    step(base - 1);
    assert(T::trim(0, i, delay));
    step(base + 9);
    assert(triggers == i + 2);
  }
  assert(!T::stop(0));
  assert(T::trim(0, 12, 10));
  // All 256 slots, including index 255, can trigger. Reversing the slot
  // order exercises the startup sort and the first crossing after wrap.
  for (unsigned i = 0; i < 256; ++i)
    assert(!T::mark(0, 255 - i, 100 * i, Cmd::CAM_L, 3));
  base += 1000;
  assert(!T::start(0, base, 0));
  const auto before = triggers;
  for (unsigned i = 0; i <= 256; ++i) {
    const auto when = base + (i == 256 ? 50000 : 100 * i);
    step(when);
    assert(triggers == before + i + 1);
    Capture::cancelAll(REFUSE(Stale, "End simulated row"));
    step(when + 1);
    assert(triggers == before + i + 1);
  }
  assert(!T::stop(0));
  std::cout
      << "cubic validation, phase lookup, simultaneous eyes and marker: OK\n";
}
