// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The lifted profile on the simulated firmware, against an RK4 plant fed
// from the simulated DACs: the grant rule and each refusal, the filter clock
// in the enable sequence and on every disarm, the guard's models against the
// kernel's Forward and the plant, a stream the host planner would send,
// adversarial arrival-legal drives that pump the resonance across the
// record's bounds, the shaped brake, the drive frozen or released at any
// tick, and the guard's cost per tick.
#include <chrono>
#include <cmath>
#include <cstdio>
#include <functional>
#include <string>
#include <sys/wait.h>
#include <unistd.h>

#include <Motion/Lane.h>
#include <Motion/Mirror.h>

#include "../firmware/include/Board.h"
#include "../firmware/include/Boot.h"
#include "../firmware/include/Global.h"
#include "../firmware/include/Guard.h"
#include "../firmware/include/Irq.h"
#include "../firmware/include/Safety.h"
#include "../firmware/include/Store.h"
#include "fw-sim/bench.h"
#include "fw-sim/plant.h"
#include "fw-sim/records.h"
#include "fw-sim/sim.h"

using namespace Bench;
using Calibration::Subject;
using Packet::Disarm;
using Packet::Grant;
using Packet::Profile;
using Records::Bytes;
namespace Mirror = Motion::Mirror;

namespace {

constexpr double PI = Plant::PI, DEG = PI / 180;
constexpr double V_PER_RAD = 1100;
constexpr uint16_t SETTING = 5000;
constexpr float FCLK = float(SETTING) * L::FCLK_PER_FILTER_HZ;
constexpr float BASELINE_FCLK = float(L::BASELINE_FILTER_HZ) * L::FCLK_PER_FILTER_HZ;
constexpr uint32_t SERIALS[3] = {101, 102, 103};

// A datasheet-like mirror: 317 Hz, Q 13, 1100 V/rad, 50 mrad tilt limit.
Calibration::Mirror rig() {
  Calibration::Mirror m{};
  for (Calibration::MirrorAxis *a : {&m.x, &m.y}) {
    a->resonance_hz = {317, 317 * 0.95f, 317 * 1.05f};
    a->q = {13, 10, 16};
    const float g = float(1 / V_PER_RAD);
    a->gain_rad_per_volt = {g, 0.95f * g, 1.05f * g};
    a->delay_us = {40, 30, 60};
    a->tilt_limit_rad = 0.05f;
  }
  m.filter = {uint8_t(Calibration::FilterModel::Bessel5), 0, 120, {120, SETTING}, 0.6f};
  m.voltage_limit = 170;
  m.slew_volts_per_ms = 8;
  return m;
}

void commit(const Bytes &r) { CHECK(!Store::commit(r.data(), uint16_t(r.size()))); }

void seed(const Calibration::Mirror &l, const Calibration::Mirror &r,
          uint32_t revision = 1) {
  commit(Records::record(Subject::L, 0x11, l));
  commit(Records::record(Subject::R, 0x12, r));
  auto b = Records::binding(0x11, 0x12);
  b.revision = revision;
  commit(Records::record(Subject::Rig, 0x15, b));
}

Packet::BindReply bind(uint32_t l, uint32_t r, uint32_t c) {
  run(L::BIND_INTERVAL_US);
  const auto reply = await(set(Protocol::BIND, Packet::Bind{{}, {l, r, c}, 0, 0}));
  CHECK(status(reply) == Status::Ok);
  return as<Packet::BindReply>(reply);
}

void bindAll() {
  const auto b = bind(SERIALS[0], SERIALS[1], SERIALS[2]);
  CHECK(b.results[0] == 0 && b.results[1] == 0 && b.results[2] == 0);
}

void reconnect() {
  Sim::serialDtr = false;
  run(1000);
  Sim::serialDtr = true;
  run(1000);
}

// The FCLK frequency set at or after `from`, 0 when none.
float clockSet(uint64_t from) {
  float hz = 0;
  for (const Clock &c : clocks)
    if (c.at >= from && c.frequency) hz = c.value;
  return hz;
}

struct Granted {
  Packet::EnableReply reply;
  Packet::State state;
  float fclk;
};

// ENABLE with the lifted profile requested, then off.
Granted lifted() {
  const uint64_t from = now();
  Granted g{};
  g.reply = enable(true, Profile::Lifted);
  g.state = state();
  g.fclk = clockSet(from);
  enable(false);
  CHECK(g.reply.enabled == 1 && g.state.enabled);
  CHECK(g.state.profile == g.reply.profile && g.state.grant == g.reply.grant);
  const bool yes = g.reply.grant == uint8_t(Grant::Granted);
  CHECK(g.reply.profile == uint8_t(yes ? Profile::Lifted : Profile::Baseline));
  return g;
}

Grant refused() {
  const Granted g = lifted();
  CHECK(g.reply.profile == uint8_t(Profile::Baseline) && g.fclk == BASELINE_FCLK);
  return Grant(g.reply.grant);
}

// ---- the grant rule ---------------------------------------------------------

void grants() {
  const auto m = rig();
  CHECK(refused() == Grant::NoBind);
  CHECK(as<Packet::BindReply>(await(set(Protocol::BIND,
                                        Packet::Bind{{}, {101, 102, 103}, 0, 0})))
            .results[0] == uint8_t(Packet::BindResult::Absent));
  CHECK(refused() == Grant::BindMismatch);
  seed(m, m);
  CHECK(refused() == Grant::NoBind);
  const auto c = bind(SERIALS[0], SERIALS[1], 999);
  CHECK(c.results[0] == 0 && c.results[1] == 0 && c.results[2] == 1);
  CHECK(refused() == Grant::BindMismatch);
  bind(SERIALS[0], 999, SERIALS[2]);
  CHECK(refused() == Grant::BindMismatch);

  bindAll();
  Granted g = lifted();
  CHECK(g.reply.grant == uint8_t(Grant::Granted) && g.fclk == FCLK &&
        g.state.filter_hz == SETTING);
  // Off, the clock and the report are back at the baseline.
  auto off = state();
  CHECK(off.profile == uint8_t(Profile::Baseline) &&
        off.grant == uint8_t(Grant::NotRequested) &&
        off.filter_hz == L::BASELINE_FILTER_HZ);

  // A BIND mismatch while lifted is active changes the next enable only.
  CHECK(enable(true, Profile::Lifted).profile == uint8_t(Profile::Lifted));
  bind(SERIALS[0], SERIALS[1], 999);
  auto s = state();
  CHECK(s.enabled && s.profile == uint8_t(Profile::Lifted) &&
        s.grant == uint8_t(Grant::Granted));
  enable(false);
  CHECK(refused() == Grant::BindMismatch);

  // No BIND in a new connection.
  bindAll();
  CHECK(lifted().reply.grant == uint8_t(Grant::Granted));
  reconnect();
  CHECK(refused() == Grant::NoBind);

  // The Binding record changed after the BIND.
  bindAll();
  seed(m, m, 2);
  CHECK(refused() == Grant::NoBind);
  bindAll();

  // Reassignment: the reassigning BIND matches the new serial; the old
  // serial then mismatches.
  run(L::BIND_INTERVAL_US);
  auto reply = await(set(Protocol::BIND, Packet::Bind{{}, {101, 202, 103}, 1, 1}));
  CHECK(status(reply) == Status::Ok && as<Packet::BindReply>(reply).results[1] == 0);
  CHECK(lifted().reply.grant == uint8_t(Grant::Granted));
  bind(SERIALS[0], SERIALS[1], SERIALS[2]);
  CHECK(refused() == Grant::BindMismatch);
  seed(m, m, 3);
  bindAll();
  CHECK(lifted().reply.grant == uint8_t(Grant::Granted));

  // Mirror records: missing, implausible, unmodellable.
  const auto expect = [&](const Calibration::Mirror &r, Grant grant) {
    commit(Records::record(Subject::R, 0x12, r));
    CHECK(refused() == grant);
    commit(Records::record(Subject::R, 0x12, m));
    CHECK(lifted().reply.grant == uint8_t(Grant::Granted));
  };
  uint8_t id[Calibration::ID_BYTES];
  std::memset(id, 0x12, sizeof id);
  CHECK(!Store::remove(id));
  CHECK(refused() == Grant::NoMirrorRecord);
  commit(Records::record(Subject::R, 0x12, m));
  commit(Records::record(Subject::R, 0x13, m));
  CHECK(refused() == Grant::NoMirrorRecord);
  commit(Records::record(Subject::R, 0x12, m));
  auto bad = m;
  bad.y.q.min = -1;
  expect(bad, Grant::NoMirrorRecord);
  bad = m;
  bad.filter.profile_hz[1] = 0;
  expect(bad, Grant::MirrorModel);
  bad.filter.profile_hz[1] = L::BASELINE_FILTER_HZ - 1;
  expect(bad, Grant::MirrorModel);
  // A driver filter too slow to forget a write within the bound's span.
  bad = m;
  bad.filter.profile_hz[1] = L::BASELINE_FILTER_HZ;
  expect(bad, Grant::MirrorModel);
  // The delay only shifts the swing in time: any delay is modelled.
  bad = m;
  bad.x.delay_us = {4000, 4000, 4000};
  commit(Records::record(Subject::R, 0x12, bad));
  CHECK(lifted().reply.grant == uint8_t(Grant::Granted));
  commit(Records::record(Subject::R, 0x12, m));

  // An overdamped axis has nothing to cancel: its brake stops at once.
  bad = m;
  bad.x.q = {0.4f, 0.3f, 0.45f};
  commit(Records::record(Subject::R, 0x12, bad));
  CHECK(lifted().reply.grant == uint8_t(Grant::Granted));
  CHECK(Guard::brake(1, 0).half_us == 0 && Guard::brake(1, 1).half_us > 1000);
  commit(Records::record(Subject::R, 0x12, m));

  // One clock for both mirrors: the lower lifted setting, capped.
  auto wide = m;
  wide.filter.profile_hz[1] = 20000;
  commit(Records::record(Subject::L, 0x11, wide));
  commit(Records::record(Subject::R, 0x12, wide));
  g = lifted();
  CHECK(g.reply.grant == uint8_t(Grant::Granted) &&
        g.fclk == float(L::LIFTED_FILTER_HZ_MAX) * L::FCLK_PER_FILTER_HZ);
  wide.filter.profile_hz[1] = 2000;
  commit(Records::record(Subject::R, 0x12, wide));
  g = lifted();
  CHECK(g.reply.grant == uint8_t(Grant::Granted) && g.fclk == 2000.0f * 60);
  seed(m, m, 4);
  bindAll();
  CHECK(lifted().fclk == FCLK);
  std::puts("grant: every refusal falls back to baseline on both mirrors at 120 Hz;"
            " full grant lifted at the shared capped setting: OK");
}

uint64_t enableLifted();

// Lifted arrival checks use each record's voltage limit and the lifted slew
// cap, whatever slew the record names.
void arrival() {
  auto narrow = rig();
  narrow.voltage_limit = 100;
  narrow.slew_volts_per_ms = 4;
  commit(Records::record(Subject::R, 0x12, narrow));
  run(L::ENABLE_INTERVAL_US);
  enableLifted();
  CHECK(Guard::limits(0).range_d == L::D_MAX && Guard::limits(1).range_d == 16383 &&
        Guard::limits(1).slew_d_per_ms == L::LIFTED_SLEW_D_PER_MS);
  const uint64_t t = now() + 1000;
  const auto far = cubic({0, 0}, {20000, 0}, 60000);
  const auto fast = cubic({0, 0}, {12000, 0}, 50);
  CHECK(status(segments(1, state().lanes[1].tail_seq, t, {far})) == Status::Range);
  CHECK(status(segments(1, state().lanes[1].tail_seq, t, {fast})) == Status::Slew);
  CHECK(status(segments(0, state().lanes[0].tail_seq, t, {far})) == Status::Ok);
  enable(false);
  run(L::ENABLE_INTERVAL_US);
  CHECK(enable(true).enabled == 1);
  CHECK(status(segments(1, state().lanes[1].tail_seq, now() + 1000, {far})) == Status::Ok);
  enable(false);
  commit(Records::record(Subject::R, 0x12, rig()));
  std::puts("arrival: lifted lanes take the record's voltage limit and the lifted slew cap: OK");
}

// ---- the filter clock in the power sequences --------------------------------

uint64_t railEdge(uint64_t from, uint8_t level) {
  for (const PinEdge &p : pins)
    if (p.at >= from && p.pin == Board::enable.number && p.level == level)
      return p.at;
  return 0;
}

// The clock changed only with the rail down and both DACs at the bias; the
// rail rose at least POWER_SETTLE_US after the clock settled at `hz`.
void checkEnable(uint64_t from, float hz) {
  const uint64_t rise = railEdge(from, HIGH);
  CHECK(rise);
  float set = 0;
  uint64_t started = 0;
  for (const Clock &c : clocks) {
    if (c.at < from) continue;
    CHECK(c.at <= rise && c.rail == LOW);
    CHECK(c.d[0] == Dac::Point{} && c.d[1] == Dac::Point{});
    if (c.frequency) set = c.value;
    else if (c.value > 0) {
      CHECK(set == hz);
      started = c.at;
    }
  }
  CHECK(started && rise >= started + Safety::POWER_SETTLE_US);
}

// After a disarm from `from`: the rail fell before the clock stopped, the
// DACs were parked at the bias when it did, and the clock was set back to
// the baseline setting last.
void checkDisarm(uint64_t from) {
  const uint64_t fall = railEdge(from, LOW);
  CHECK(fall);
  bool stopped = false;
  float last = 0;
  for (const Clock &c : clocks) {
    if (c.at < from) continue;
    CHECK(c.at >= fall && c.rail == LOW);
    if (c.frequency) {
      CHECK(stopped);
      last = c.value;
    } else {
      CHECK(c.value == 0 && c.d[0] == Dac::Point{} && c.d[1] == Dac::Point{});
      stopped = true;
    }
  }
  CHECK(stopped && last == BASELINE_FCLK);
  const auto s = state();
  CHECK(!s.enabled && s.profile == uint8_t(Profile::Baseline) &&
        s.grant == uint8_t(Grant::NotRequested) &&
        s.filter_hz == L::BASELINE_FILTER_HZ);
}

uint64_t enableLifted() {
  const uint64_t from = now();
  CHECK(enable(true, Profile::Lifted).profile == uint8_t(Profile::Lifted));
  checkEnable(from, FCLK);
  return from;
}

void moving(uint8_t lane) {
  const uint64_t t = now() + 1000;
  CHECK(status(segments(lane, state().lanes[lane].tail_seq, t,
                        {cubic({0, 0}, {3000, 0}, 4000, 0, 0, 1, 0),
                         cubic({3000, 0}, {9000, 0}, 6000, 1, 0, 1, 0)})) ==
        Status::Ok);
  run(6000);
}

void clockSequences() {
  bindAll();
  // Host, with a lane braking from motion first.
  enableLifted();
  moving(0);
  uint64_t from = now();
  enable(false);
  checkDisarm(from);
  const uint64_t fall = railEdge(from, LOW);
  uint64_t lastWrite = 0;
  for (const Write &w : writes)
    if (w.at >= from && w.at < fall) lastWrite = w.at;
  CHECK(lastWrite && lastWrite < fall);
  CHECK(state().disarm == uint8_t(Disarm::Host));

  // Lease.
  run(L::ENABLE_INTERVAL_US);
  enableLifted();
  from = now();
  run(L::LEASE_US + 100'000);
  checkDisarm(from);
  CHECK(state().disarm == uint8_t(Disarm::Lease));

  // Fault.
  bindAll();
  run(L::ENABLE_INTERVAL_US);
  enableLifted();
  from = now();
  Safety::request(Disarm::Fault);
  run(20'000);
  checkDisarm(from);
  CHECK(state().disarm == uint8_t(Disarm::Fault));

  // Crash: rail first, then the parked DACs and the clock at baseline.
  run(L::ENABLE_INTERVAL_US);
  enableLifted();
  from = now();
  Safety::crash();
  checkDisarm(from);
  CHECK(state().disarm == uint8_t(Disarm::Crash));

  // A baseline enable after a lifted session runs at 120 Hz.
  run(L::ENABLE_INTERVAL_US);
  from = now();
  CHECK(enable(true).profile == uint8_t(Profile::Baseline));
  checkEnable(from, BASELINE_FCLK);
  enable(false);
  std::puts("clock: set only with the rail down and DACs parked, settled before "
            "the rail; back at 120 Hz after host, lease, fault and crash: OK");
}

// ---- across a watchdog reset --------------------------------------------------

int reboot(const std::string &file, const std::function<void()> &body) {
  std::fflush(stdout);
  std::fflush(stderr);
  const pid_t pid = ::fork();
  CHECK(pid >= 0);
  if (pid == 0) {
    Sim::persist(file.c_str());
    Bench::boot();
    run(1000);
    body();
    std::fflush(stdout);
    ::_exit(0);
  }
  int status = 0;
  CHECK(::waitpid(pid, &status, 0) == pid && WIFEXITED(status));
  return WEXITSTATUS(status);
}

void watchdog() {
  const std::string file = "/tmp/fovea-fw-lifted-" + std::to_string(::getpid());
  ::unlink(file.c_str());
  CHECK(reboot(file, [] {
          seed(rig(), rig());
          bindAll();
          enableLifted();
          Sim::watchdogEnforced = true;
          Sim::advanceNs(uint64_t(Boot::WATCHDOG_TIMEOUT_MS + 1000) * 1'000'000);
          std::exit(1);
        }) == Sim::RESET_EXIT);
  CHECK(reboot(file, [] {
          CHECK(!clocks.empty() && clocks.front().frequency &&
                clocks.front().value == BASELINE_FCLK);
          const auto s = state();
          CHECK(!s.enabled && s.disarm == uint8_t(Disarm::Watchdog));
          CHECK(refused() == Grant::NoBind);
          bindAll();
          enableLifted();
          enable(false);
        }) == 0);
  ::unlink(file.c_str());
  std::puts("clock: a watchdog boot starts at 120 Hz; lifted needs a new BIND: OK");
}

// ---- streams and plants -------------------------------------------------------

// Constant-acceleration cubics on one axis of one lane.
struct Path {
  Dac::Point at{};
  double v = 0; // d/µs
  int axis = 0;
  Segments items;

  static int16_t r(double v) { return int16_t(std::lround(v)); }

  void accelerate(double a, uint32_t D) {
    while (D) {
      const uint16_t d = uint16_t(D > 60'000 ? 60'000 : D);
      D -= d;
      const double p0 = axis ? at.y : at.x, v1 = v + a * d;
      const double p3 = p0 + v * d + a * double(d) * d / 2;
      Packet::Segment s{d, at.x, at.y, at.x, at.y, at.x, at.y};
      (axis ? s.p1y : s.p1x) = r(p0 + v * d / 3);
      (axis ? s.p2y : s.p2x) = r(p3 - v1 * d / 3);
      (axis ? s.p3y : s.p3x) = r(p3);
      items.push_back(s);
      (axis ? at.y : at.x) = axis ? s.p3y : s.p3x;
      v = v1;
    }
  }
  // At rest to rest within the caps.
  void move(double to) {
    const double a = 0.95 * L::LIFTED_ACCELERATION_D_PER_MS2 / 1e6;
    const double vmax = 0.9 * L::SLEW_D_PER_MS / 1e3;
    const double dist = to - (axis ? at.y : at.x), s = dist < 0 ? -1 : 1;
    double ramp = vmax / a, coast = 0;
    if (a * ramp * ramp > std::fabs(dist)) ramp = std::sqrt(std::fabs(dist) / a);
    else coast = (std::fabs(dist) - a * ramp * ramp) / vmax;
    accelerate(s * a, uint32_t(std::lround(ramp)));
    accelerate(0, uint32_t(std::lround(coast)));
    accelerate(-s * a, uint32_t(std::lround(ramp)));
    v = 0;
  }
  // Bang-bang acceleration at `fraction` of the cap, period `hz`: the
  // square-ish drive that pumps a resonance at `hz` hardest.
  void pump(double hz, double fraction, double until_us) {
    const double a = fraction * L::LIFTED_ACCELERATION_D_PER_MS2 / 1e6;
    const uint32_t quarter = uint32_t(std::lround(1e6 / hz / 4));
    for (double t = 0; t < until_us; t += 4.0 * quarter) {
      accelerate(a, quarter);
      accelerate(-a, 2 * quarter);
      accelerate(a, quarter);
    }
  }
  uint64_t duration() const {
    uint64_t d = 0;
    for (const auto &s : items) d += s.duration_us;
    return d;
  }
};

// Queues `items` on `lane` from its tail at `t0`; the end time.
uint64_t queue(uint8_t lane, uint64_t t0, const Segments &items) {
  uint32_t seq = state().lanes[lane].tail_seq;
  uint64_t t = t0;
  for (size_t i = 0; i < items.size(); i += 16) {
    const Segments chunk(items.begin() + long(i),
                         items.begin() + long(std::min(items.size(), i + 16)));
    const auto reply = segments(lane, seq, t, chunk);
    if (status(reply) != Status::Ok)
      std::fprintf(stderr, "segments refused: %u at %zu\n", unsigned(status(reply)), i);
    CHECK(status(reply) == Status::Ok);
    seq += uint32_t(chunk.size());
    for (const auto &s : chunk) t += s.duration_us;
  }
  return t;
}

// The drive the segments would have written, one value per tick from `t0`.
Plant::Drive intended(Dac::Point p0, const Segments &items, uint64_t t0, int axis) {
  Plant::Drive out;
  uint64_t start = t0;
  for (const auto &s : items) {
    Motion::Segment m;
    std::memcpy(&m, &s, sizeof m);
    for (uint64_t t = start; t < start + s.duration_us; t += L::TICK_US) {
      const Motion::Sample v = Motion::evaluate({p0.x, p0.y}, m, float(t - start));
      out.set(double(t), std::lround(axis ? v.y : v.x));
    }
    start += s.duration_us;
    p0 = {s.p3x, s.p3y};
  }
  return out;
}

Plant::Params plantOf(const Calibration::MirrorAxis &a, double f, double q,
                      double gain_rad_per_v, double delay) {
  Plant::Params p;
  p.corner_hz = SETTING * 0.6;
  p.resonance_hz = f;
  p.q = q;
  p.gain = gain_rad_per_v / L::D_PER_VOLT;
  p.delay_us = delay;
  (void)a;
  return p;
}

struct Corner {
  const char *name;
  double f, q, gain, delay; // relative to the record's value; delay in µs
  bool inside;
};

const Corner CORNERS[] = {
    {"nominal", 1, 13, 1, 40, true},
    {"f max Q max g max d min", 1.05, 16, 1.05, 30, true},
    {"f min Q max g max d max", 0.95, 16, 1.05, 60, true},
    {"f between low, Q max g max", 0.975, 16, 1.05, 40, true},
    {"f between high, Q max g max", 1.025, 16, 1.05, 40, true},
    {"f nominal Q min g min", 1, 10, 0.95, 40, true},
    {"outside: f -10% Q 20 g +10%", 0.90, 20, 1.10, 40, false},
    {"outside: f +10% Q 20 g +10%", 1.10, 20, 1.10, 40, false},
    {"outside: Q 26", 1, 26, 1.05, 40, false},
};

Plant::Params plantOf(const Corner &c) {
  const auto m = rig();
  return plantOf(m.x, 317 * c.f, c.q, c.gain / V_PER_RAD, c.delay);
}

std::vector<Packet::Fault> faults(Packet::FaultKind kind) {
  std::vector<Packet::Fault> out;
  for (const auto &p : pushes(Protocol::FAULT)) {
    const auto f = as<Packet::Fault>(p.packet);
    if (f.kind == uint8_t(kind)) out.push_back(f);
  }
  return out;
}

uint32_t count(const std::vector<Packet::Fault> &f) {
  uint32_t n = 0;
  for (const auto &x : f) n += x.count;
  return n;
}

// ---- clamps --------------------------------------------------------------------

// One tick straight through the guard, as the tick interrupt runs it; true
// when lane L was clamped.
bool tick(Dac::Pair &next) {
  Irq::Guard masked;
  const uint32_t seq[Packet::LANES] = {};
  const bool clamped = Guard::admit(next, L::TICK_US, seq) & 1;
  Guard::advance();
  return clamped;
}

// Drives `lane` x toward `command` for `ticks` ticks straight through the guard;
// every output lies inside the range and, baseline, the step allowance, or,
// lifted, the envelope.
int16_t follow(uint8_t lane, int16_t command, int ticks) {
  const Motion::Limits &l = Guard::limits(lane);
  const bool stepped = Guard::active().profile == Profile::Baseline;
  const int32_t allowance = int32_t(l.slew_d_per_ms * L::TICK_US / 1000 + 1);
  for (int k = 0; k < ticks; k++) {
    const int16_t from = Guard::last().lane[lane].x;
    Dac::Pair next = Guard::last();
    next.lane[lane].x = command;
    tick(next);
    const int16_t out = next.lane[lane].x;
    CHECK(!stepped || std::abs(out - from) <= allowance);
    CHECK(std::abs(out) <= l.range_d);
    CHECK(Guard::peak(lane, true) <= 1000);
  }
  return Guard::last().lane[lane].x;
}

// Commands past the range, the step allowance and the lifted envelope are
// followed clamped, playback goes on and the clamps are reported.
void clamps() {
  run(L::ENABLE_INTERVAL_US);
  CHECK(enable(true).enabled == 1);
  discard();
  CHECK(follow(0, 32000, 2000) == Guard::limits(0).range_d);
  CHECK(follow(0, 1000, 2000) == 1000);
  CHECK(follow(0, 0, 2000) == 0);
  run(20'000);
  auto clamp = faults(Packet::FaultKind::Clamp);
  CHECK(!clamp.empty() && clamp[0].lane == 0 && clamp[0].value >= 32000 - L::D_MAX);
  CHECK(state().enabled == 1);
  enable(false);

  auto narrow = rig();
  narrow.voltage_limit = 100;
  commit(Records::record(Subject::R, 0x12, narrow));
  run(L::ENABLE_INTERVAL_US);
  enableLifted();
  discard();
  const int16_t held = follow(1, 20000, 4000);
  CHECK(held > 0 && held < Guard::limits(1).range_d);
  CHECK(follow(1, 1000, 4000) == 1000);
  CHECK(follow(1, 0, 4000) == 0);
  run(20'000);
  clamp = faults(Packet::FaultKind::Clamp);
  CHECK(count(clamp) > 0 && clamp[0].lane == 1);
  CHECK(state().enabled == 1);
  std::printf("clamps: baseline range %d d, lifted envelope holds %d d of 20000; "
              "both converge back, no disarm: OK\n",
              Guard::limits(0).range_d, held);
  enable(false);
  commit(Records::record(Subject::R, 0x12, rig()));
}

// ---- the rescue rule on the rig's mirror --------------------------------------

// The rig's left mirror: 1000 Hz lifted setting, 1100 V/rad within 10 %,
// delay 0-200 µs, tilt limit 0.2 rad (past its travel at 170 V).
Calibration::Mirror bench() {
  Calibration::Mirror m{};
  const float g = float(1 / V_PER_RAD);
  m.x = {{319.64f, 313.25f, 326.03f}, {29.65f, 22.24f, 37.06f}, {g, 0.9f * g, 1.1f * g},
         {25, 0, 200}, 0.2f};
  m.y = {{317.71f, 311.36f, 324.06f}, {27.85f, 20.89f, 34.81f}, {g, 0.9f * g, 1.1f * g},
         {25, 0, 200}, 0.2f};
  m.filter = {uint8_t(Calibration::FilterModel::Bessel5), 0, 120, {120, 1000}, 0.6f};
  m.voltage_limit = 170;
  m.slew_volts_per_ms = 8;
  return m;
}

constexpr double VOLT = L::D_PER_VOLT;

void enableBench(const Calibration::Mirror &m = bench()) {
  seed(m, m, 7);
  bindAll();
  run(L::ENABLE_INTERVAL_US);
  CHECK(enable(true, Profile::Lifted).profile == uint8_t(Profile::Lifted));
  CHECK(state().filter_hz == 1000);
  discard();
}

void disableBench() {
  enable(false);
  seed(rig(), rig(), 8);
  bindAll();
  run(L::ENABLE_INTERVAL_US);
}

using Commands = std::vector<double>;

struct Driven {
  std::vector<int16_t> written;
  uint32_t clamped = 0;
};

// Commands lane L x, one value per tick from rest, straight through the guard,
// the tick interrupt held off.
Driven drive(const Commands &volts) {
  Irq::Guard masked;
  Driven out;
  for (const double v : volts) {
    Dac::Pair next = Guard::last();
    next.lane[0].x = int16_t(std::lround(std::fmax(-32767, std::fmin(32767, v * VOLT))));
    if (tick(next)) out.clamped++;
    out.written.push_back(next.lane[0].x);
    CHECK(Guard::peak(0, true) <= 1000);
    CHECK(std::fabs(Guard::Lifted::axis(0, 0).rest) <= Guard::limits(0).range_d);
  }
  return out;
}

// Largest |tilt| in d of static travel of an RK4 plant with the bench
// record's filter, resonance `f`, `q` and `delay`, fed the written values.
double swing(const std::vector<int16_t> &written, double f, double q, double delay) {
  Plant::Params p;
  p.corner_hz = 1000 * 0.6;
  p.resonance_hz = f;
  p.q = q;
  p.delay_us = delay;
  Plant::Drive u;
  for (size_t i = 0; i < written.size(); i++) u.set(double((i + 1) * L::TICK_US), written[i]);
  return Plant::play(Plant::Axis{p}, u, 0, double((written.size() + 1) * L::TICK_US) + delay, 0)
      .peak;
}

// Worst swing over plants with the resonance across the record's bounds at
// its highest Q, and at the recorded resonance with its lowest Q, over the
// guard's envelope.
double worst(const std::vector<int16_t> &written) {
  const auto r = bench().x;
  double peak = 0;
  for (int k = 0; k <= 8; k++) {
    const double f = r.resonance_hz.min + (r.resonance_hz.max - r.resonance_hz.min) * k / 8;
    peak = std::max(peak, swing(written, f, r.q.max, k == 4 ? r.delay_us.max : 0));
  }
  peak = std::max(peak, swing(written, r.resonance_hz.value, r.q.min, 0));
  return peak / Guard::Lifted::axis(0, 0).envelope;
}

Commands ramp(Commands c, double to, double us) {
  const double from = c.empty() ? 0 : c.back();
  const int n = int(us / L::TICK_US);
  for (int i = 1; i <= n; i++) c.push_back(from + (to - from) * i / n);
  return c;
}

Commands hold(Commands c, double us) {
  const double at = c.empty() ? 0 : c.back();
  for (int i = 0; i < int(us / L::TICK_US); i++) c.push_back(at);
  return c;
}

// `ticks` ticks of `volts`, then back to the level before and held 20 ms.
Commands outlier(Commands c, double volts, int ticks) {
  const double at = c.empty() ? 0 : c.back();
  for (int i = 0; i < ticks; i++) c.push_back(volts);
  c.push_back(at);
  return hold(c, 20'000);
}

// Arms the guard afresh, drives `volts` and reports.
Driven attempt(const char *name, const Commands &volts, double &peak) {
  Guard::arm(Guard::active());
  const Driven d = drive(volts);
  peak = worst(d.written);
  std::printf("  %-44s %6u clamped ticks of %5zu, plant peak %.3f of the envelope\n", name,
              d.clamped, volts.size(), peak);
  CHECK(peak < 1);
  return d;
}

// Randomised drives up to `volts` on the enabled bench, each checked on the
// reference plants.
void search(double volts) {
  // Randomised drives: holds, steps, square waves and impulse trains near the
  // resonance, and a pump that drives the full range in phase with the
  // nominal mirror's velocity; each followed by a long hold of its last
  // command.
  const int seeds = std::getenv("FW_LIFTED_SEEDS") ? std::atoi(std::getenv("FW_LIFTED_SEEDS")) : 60;
  const double f = bench().x.resonance_hz.value;
  uint64_t state = 0x9E3779B97F4A7C15ull;
  const auto next = [&state] {
    state ^= state << 13;
    state ^= state >> 7;
    state ^= state << 17;
    return double(state >> 11) / double(1ull << 53);
  };
  double search = 0;
  uint64_t clamped = 0, ticks = 0;
  Mirror::Plant nominal = Mirror::plant(bench(), bench().x, 1000);
  nominal.gain = 1;
  for (int seed = 0; seed < seeds; seed++) {
    Irq::Guard masked;
    Guard::arm(Guard::active());
    Mirror::Forward model;
    CHECK(model.configure(nominal, float(L::TICK_US)));
    Driven d;
    double command = 0;
    for (int chunk = 0; chunk < 12; chunk++) {
      const int kind = int(next() * 5);
      const int n = 40 + int(next() * 400);
      const double level = (2 * next() - 1) * volts, amp = next() * volts;
      const double hz = f * (0.8 + 0.4 * next()), lag = next();
      for (int i = 0; i < n; i++) {
        const double t = i * double(L::TICK_US);
        switch (kind) {
        case 0: command = level; break;
        case 1: command = std::fmod(t * hz * 1e-6, 1) < 0.5 ? level : -level; break;
        case 2: command = level + (std::fmod(t * hz * 1e-6, 1) < 0.5 ? amp : -amp); break;
        case 3: command = std::fmod(t * hz * 1e-6 + lag, 1) < 0.1 ? amp : level * 0.1; break;
        default: command = (model.rate() >= 0) == (lag < 0.5) ? volts : -volts; break;
        }
        Dac::Pair p = Guard::last();
        p.lane[0].x = int16_t(std::lround(std::fmax(-200, std::fmin(200, command)) * VOLT));
        if (tick(p)) d.clamped++;
        model.step(p.lane[0].x);
        d.written.push_back(p.lane[0].x);
        CHECK(Guard::peak(0, true) <= 1000);
        CHECK(std::fabs(Guard::Lifted::axis(0, 0).rest) <= Guard::limits(0).range_d);
      }
    }
    for (int i = 0; i < 2000; i++) {
      Dac::Pair p = Guard::last();
      p.lane[0].x = int16_t(std::lround(command * VOLT));
      if (tick(p)) d.clamped++;
      d.written.push_back(p.lane[0].x);
    }
    const double w = worst(d.written);
    if (w >= 1) std::printf("  seed %d: plant peak %.4f of the envelope\n", seed, w);
    search = std::max(search, w);
    clamped += d.clamped;
    ticks += d.written.size();
    CHECK(w < 1);
  }
  std::printf("rescue: %d randomised drives to %.0f V, %llu of %llu ticks clamped, worst plant "
              "peak %.3f of the envelope: OK\n", seeds, volts, (unsigned long long)clamped,
              (unsigned long long)ticks, search);
}

void forgiving() {
  enableBench();
  const auto &a = Guard::Lifted::axis(0, 0);
  std::printf("rescue: bench mirror, envelope %.1f V of static travel, span %d ticks, "
              "detuning %.3f:\n", a.envelope / VOLT, a.span, a.detuning);
  CHECK(a.envelope >= L::D_MAX);
  double peak;

  Commands c = outlier(outlier(hold({}, 1000), 170, 1), -170, 1);
  CHECK(attempt("one tick of +170 V, then of -170 V, at rest", c, peak).clamped == 0);
  c = outlier(outlier(hold({}, 1000), 170, 3), -170, 3);
  CHECK(attempt("three ticks of +170 V, then of -170 V, at rest", c, peak).clamped == 0);
  c = hold(ramp(hold({}, 1000), 120, 400'000), 20'000);
  c = outlier(outlier(c, 170, 1), -120, 1);
  CHECK(attempt("one tick of +170 V, then of -120 V, at 120 V", c, peak).clamped == 0);
  c = hold(ramp(hold({}, 1000), 150, 400'000), 20'000);
  CHECK(attempt("one tick of -170 V at 150 V", outlier(c, -170, 1), peak).clamped > 0);

  c = hold(ramp(hold({}, 1000), 170, 1'000'000), 200'000);
  c = hold(ramp(c, -170, 2'000'000), 200'000);
  c = hold(ramp(c, 0, 1'000'000), 50'000);
  CHECK(attempt("ramp 0, +170, -170, 0 V at 0.17 V/ms", c, peak).clamped == 0);

  c = hold(ramp(hold({}, 1000), 170, 170 / 8.0 * 1000), 100'000);
  c = hold(ramp(c, -170, 340 / 8.0 * 1000), 100'000);
  const Driven slew = attempt("ramp 0, +170, -170 V at the 8 V/ms slew", c, peak);

  const double f = bench().x.resonance_hz.value, half = 1e6 / f / 2;
  c = hold({}, 1000);
  for (double t = 0; t < 100'000; t += L::TICK_US)
    c.push_back(std::fmod(t, 2 * half) < half ? 30 : -30);
  c = hold(c, 100'000);
  CHECK(attempt("+-30 V square wave at the resonance", c, peak).clamped > 0);

  c = hold({}, 1000);
  for (double t = 0; t < 100'000; t += L::TICK_US)
    c.push_back(std::fmod(t, 2 * half) < half ? 170 : -170);
  c = hold(c, 100'000);
  CHECK(attempt("+-170 V reversals every half period", c, peak).clamped > 0);
  std::printf("rescue: outliers and slow ramps pass; a ramp at the slew clamps %u ticks; "
              "resonant drives clamped inside the envelope: OK\n", slew.clamped);

  search(170);
  disableBench();
}

// A record with 25 V of headroom on a 100 V bias (rails at 200 V): writes up
// to 195 V pass when a rescue to a value within 170 V keeps the mirror
// inside; the guard's own rest never leaves 170 V.
void transient() {
  const uint16_t bias = Global::bias;
  Global::bias = L::DAC_MAX / 2;
  Calibration::Mirror m = bench();
  m.filter.headroom_volts = 25;
  enableBench(m);
  const Motion::Limits &l = Guard::limits(0);
  std::printf("transient: range %.2f V, ceiling %.2f V\n", l.range_d / VOLT, l.peak_d() / VOLT);
  CHECK(l.range_d == int16_t(170 * VOLT));
  CHECK(l.peak_d() == l.range_d + int16_t(25 * VOLT));
  double peak;
  Commands c = outlier(outlier(hold({}, 1000), 194, 1), -194, 1);
  CHECK(attempt("one tick of +194 V, then of -194 V, at rest", c, peak).clamped == 0);
  c = hold(ramp(hold({}, 1000), 120, 400'000), 20'000);
  CHECK(attempt("one tick of +194 V at 120 V", outlier(c, 194, 1), peak).clamped == 0);
  c = hold(ramp(hold({}, 1000), 165, 400'000), 20'000);
  const Driven held = attempt("195 V held after a slow ramp to 165 V", hold(ramp(c, 195, 50), 200'000), peak);
  double settled = 0;
  for (size_t i = held.written.size() - 1000; i < held.written.size(); i++)
    settled = std::max(settled, std::fabs(held.written[i] / VOLT));
  std::printf("  195 V held: the guard settles at %.2f V\n", settled);
  CHECK(held.clamped > 0);
  search(195);
  disableBench();
  Global::bias = bias;
  enableBench(m);
  std::printf("transient: at the 90 V bias the ceiling is %.2f V (the rails)\n",
              Guard::limits(0).peak_d() / VOLT);
  CHECK(Guard::limits(0).peak_d() == L::railD(bias));
  disableBench();
}

// ---- models against the kernel and the plant ----------------------------------

// Runs `us` of passes, recording the value the guard admitted at every tick.
std::vector<Dac::Pair> record(uint64_t us) {
  std::vector<Dac::Pair> ticks;
  uint64_t seen = Sim::timerRuns();
  const uint64_t end = now() + us;
  while (now() < end) {
    pass();
    const uint64_t runs = Sim::timerRuns();
    CHECK(runs - seen <= 1);
    if (runs != seen) ticks.push_back(Guard::last());
    seen = runs;
  }
  return ticks;
}

void models() {
  bindAll();
  run(L::ENABLE_INTERVAL_US);
  enableLifted();
  discard();
  std::vector<Dac::Pair> ticks = record(2000);
  Path path;
  path.move(2000);
  path.pump(317, 0.3, 30'000);
  path.move(-2000);
  path.axis = 1;
  path.move(-3000);
  path.pump(290, 0.3, 20'000);
  path.move(1000);
  const uint64_t t0 = now() + 20'000;
  const uint64_t end = queue(0, t0, path.items);
  CHECK(Guard::last().lane[0] == Dac::Point{});
  for (const auto &t : record(end + 30'000 - now())) ticks.push_back(t);
  CHECK(faults(Packet::FaultKind::Clamp).empty());

  const auto m = rig();
  double worstKernel = 0, worstTilt = 0, worstAmp = 0, scale = 0;
  for (int axis = 0; axis < 2; axis++) {
    const Calibration::MirrorAxis &r = axis ? m.y : m.x;
    const Guard::Lifted::Axis &fw = Guard::Lifted::axis(0, uint8_t(axis));
    float resonances[Guard::Lifted::MODELS];
    for (int k = 0; k < Guard::Lifted::MODELS; k++)
      resonances[k] = r.resonance_hz.min +
                      (r.resonance_hz.max - r.resonance_hz.min) * k / (Guard::Lifted::MODELS - 1);
    for (int k = 0; k < Guard::Lifted::MODELS; k++) {
      Mirror::Plant p = Mirror::plant(m, r, SETTING);
      p.q = r.q.max;
      p.gain = 1;
      p.delay_us = 0;
      p.resonance_hz = resonances[k];
      Mirror::Forward kernel;
      CHECK(kernel.configure(p, float(L::TICK_US)));
      Plant::Axis ref{{p.filter_corner_hz, p.resonance_hz, p.q, p.gain, p.delay_us}};
      ref.rest(0);
      double before = 0;
      for (const Dac::Pair &t : ticks) {
        const double u = axis ? t.lane[0].y : t.lane[0].x;
        kernel.step(float(u));
        for (int i = 0; i < int(L::TICK_US); i++) {
          const bool delayed = i < p.delay_us;
          ref.step(delayed ? before : u, 1);
        }
        before = u;
        scale = std::max(scale, p.gain * std::fabs(u));
        worstTilt = std::max(worstTilt, std::fabs(kernel.output() - ref.tilt()));
        const double amp = std::hypot(ref.tilt(), ref.p.gain * ref.s[6] / ref.wr());
        worstAmp = std::max(worstAmp, std::fabs(std::sqrt(kernel.energy()) - amp));
      }
      worstKernel = std::max({worstKernel, double(std::fabs(fw.models.output(k) - kernel.output())),
                              double(std::fabs(fw.models.energy(k, 0) - kernel.energy()))});
    }
  }
  std::printf("models: %zu ticks; firmware vs kernel Forward %.1e; kernel vs RK4 "
              "tilt %.2e, amplitude %.2e (scale %.2e rad)\n",
              ticks.size(), worstKernel, worstTilt, worstAmp, scale);
  CHECK(worstKernel == 0);
  CHECK(worstTilt < 1e-4 * scale && worstAmp < 1e-4 * scale);
  enable(false);
}

// ---- a stream the host planner sends -------------------------------------------

Motion::LaneConfig laneConfig(const Calibration::Mirror &m) {
  Motion::LaneConfig c;
  c.limits = Motion::liftedLimits();
  c.model.raw = false;
  c.model.a2v.x[7] = float(V_PER_RAD);
  c.model.a2v.y[8] = float(V_PER_RAD);
  c.plant[0] = Mirror::plant(m, m.x, SETTING);
  c.plant[1] = Mirror::plant(m, m.y, SETTING);
  return c;
}

struct Checked {
  double peak = 0, frozen = 0, released = 0;
};

Checked checkPlants(uint64_t from, uint64_t until, const Plant::Params &p,
                    uint8_t lanes, double check_us) {
  Checked out;
  for (uint8_t lane = 0; lane < Packet::LANES; lane++) {
    if (!(lanes & (1u << lane))) continue;
    for (int axis = 0; axis < 2; axis++) {
      const Plant::Drive u = Plant::drive(writes, from, lane, axis);
      const Plant::Trace t = Plant::play(Plant::Axis{p}, u, double(from),
                                         double(until), check_us);
      out.peak = std::max(out.peak, t.peak);
      out.frozen = std::max(out.frozen, t.frozen);
      out.released = std::max(out.released, t.released);
    }
  }
  return out;
}

void planned() {
  const auto m = rig();
  bindAll();
  run(L::ENABLE_INTERVAL_US);
  const uint64_t from = enableLifted();
  discard();
  state();
  const uint64_t T0 = now() + 30'000;
  uint64_t until = 0;
  for (uint8_t lane = 0; lane < Packet::LANES; lane++) {
    Motion::Lane plan(laneConfig(m));
    plan.reset({0, 0}, T0, state().lanes[lane].tail_seq);
    const double s = lane ? -1 : 1;
    const Motion::Reference ring{Motion::Target::angle({0, 0}),
                                 Motion::Shape::ellipse({10'000, 0.5 * DEG, 1, 0, false}), T0};
    CHECK(plan.follow(ring, T0) == Motion::Fault::None);
    const Motion::Reference fast{Motion::Target::angle({s * 1 * DEG, -0.7 * DEG}),
                                 Motion::Shape::ellipse({6'000, 0.3 * DEG, 1, 0, false}),
                                 T0};
    const uint64_t leave = T0 + 60'000;
    const uint32_t transfer = plan.transferTo(fast, leave);
    CHECK(plan.visit(fast, leave, leave + transfer) == Motion::Fault::None);
    const Motion::Reference far{Motion::Target::angle({-s * 1.5 * DEG, 1.2 * DEG})};
    const uint64_t back = leave + transfer + 40'000;
    CHECK(plan.visit(far, back, back + plan.transferTo(far, back)) ==
          Motion::Fault::None);
    CHECK(plan.extend(back + 60'000) == Motion::Fault::None);
    plan.hold(back + 60'000);
    CHECK(plan.extend(back + 90'000) == Motion::Fault::None);
    const Motion::Replacement r = plan.take();
    CHECK(r.t_start_us == T0 && r.first_seq == state().lanes[lane].tail_seq);
    Segments items;
    for (const auto &seg : r.segments) {
      Packet::Segment p;
      std::memcpy(&p, &seg, sizeof p);
      items.push_back(p);
    }
    until = std::max(until, queue(lane, T0, items));
  }
  run(until + 20'000 - now());
  const auto guard = faults(Packet::FaultKind::Clamp);
  const auto s = state();
  std::printf("planned stream: ring 0.5 deg 100 Hz, jump onto a 0.3 deg 167 Hz ring, "
              "jump to rest; guard peak L %.3f R %.3f of the envelope\n",
              s.envelope_peak[0] / 1000.0, s.envelope_peak[1] / 1000.0);
  CHECK(guard.empty());
  CHECK(faults(Packet::FaultKind::Clamp).empty());
  CHECK(s.envelope_peak[0] > 0 && s.envelope_peak[0] < 1000 && s.envelope_peak[1] < 1000);
  const double envelope = m.x.tilt_limit_rad;
  for (const Corner &c : CORNERS) {
    if (!c.inside) continue;
    const Checked k = checkPlants(from, until + 20'000, plantOf(c), 3, 200);
    std::printf("  plant %-28s peak %.4f  frozen %.4f  released %.4f rad (envelope %.3f)\n",
                c.name, k.peak, k.frozen, k.released, envelope);
    CHECK(k.peak < envelope && k.released < envelope);
  }
  enable(false);
}

// ---- adversarial drives -------------------------------------------------------

struct Attack {
  double offset_d;
  double fraction;
};

void adversarial() {
  const auto m = rig();
  const double limit = m.x.tilt_limit_rad;
  std::puts("adversarial: bang-bang drive at the plant resonance within the caps, "
            "lane L x (tilt as a fraction of the 50 mrad limit):");
  std::puts("  plant                         offset |  unguarded  guard faults  "
            "plant peak  frozen  released  guard peak");
  const Attack attacks[] = {{4096, 0.95}, {0, 0.95}};
  for (const Corner &c : CORNERS)
    for (const Attack &a : attacks) {
      if (a.offset_d == 0 && std::string(c.name) != "nominal" &&
          std::string(c.name).rfind("f max", 0) != 0)
        continue;
      bindAll();
      run(L::ENABLE_INTERVAL_US);
      const uint64_t from = enableLifted();
      discard();
      state();
      Path x;
      x.move(a.offset_d);
      x.accelerate(0, 20'000);
      x.pump(317 * c.f, a.fraction, 150'000);
      const uint64_t t0 = now() + 1000;
      const uint64_t end = queue(0, t0, x.items);
      run(end + 60'000 - now());
      const uint32_t n = count(faults(Packet::FaultKind::Clamp));
      const auto s = state();
      const Plant::Params p = plantOf(c);
      const Plant::Trace open = Plant::play(Plant::Axis{p}, intended({0, 0}, x.items, t0, 0),
                                            double(t0), double(end), 0);
      const Checked k = checkPlants(from, end + 60'000, p, 1, 100);
      std::printf("  %-28s %6.0f |  %9.3f  %12u  %10.3f  %6.3f  %8.3f  %10.3f\n", c.name,
                  a.offset_d, open.peak / limit, n, k.peak / limit, k.frozen / limit,
                  k.released / limit, s.envelope_peak[0] / 1000.0);
      if (c.inside && open.peak > limit) CHECK(n > 0);
      if (c.inside) {
        CHECK(k.peak < limit && k.released < limit);
        CHECK(s.envelope_peak[0] <= 1000);
      }
      enable(false);
    }
}

// ---- the shaped brake ---------------------------------------------------------

// Ringing left about the rest pose `after_us` after the drive came to rest.
double residual(const Plant::Params &p, const Plant::Drive &u, double from, double rest_at,
                double after_us) {
  const Plant::Trace t = Plant::play(Plant::Axis{p}, u, from, rest_at + after_us, 0);
  return t.end.amplitude(u.value(rest_at + after_us));
}

void brakes() {
  const auto m = rig();
  const double limit = m.x.tilt_limit_rad;
  std::puts("brake: a 0.2 d/us ramp halted; ringing left about the rest pose (mrad):");
  std::puts("  plant                          shaped (lifted)  capped (baseline brake)");
  for (const Corner &c : CORNERS) {
    if (!c.inside) continue;
    bindAll();
    run(L::ENABLE_INTERVAL_US);
    const uint64_t from = enableLifted();
    discard();
    Path x;
    x.move(-3000);
    x.accelerate(0, 20'000);
    const double a = 0.9 * L::LIFTED_ACCELERATION_D_PER_MS2 / 1e6;
    x.accelerate(a, uint32_t(0.2 / a));
    x.accelerate(0, 40'000);
    const uint64_t t0 = now() + 1000;
    queue(0, t0, x.items);
    const uint64_t at = t0 + x.duration() - 15'000;
    run(at - now());
    CHECK(status(halt()) == Status::Ok);
    run(30'000);
    const Plant::Params p = plantOf(c);
    const Plant::Drive shaped = Plant::drive(writes, from, 0, 0);
    // The same ramp under the baseline brake: constant deceleration at the
    // cap from the halt on.
    Plant::Drive capped;
    double stopped = 0;
    for (const Write &w : writes)
      if (w.at >= from && w.lane == 0 && w.at <= at) capped.set(double(w.at), w.d.x);
    {
      const double brake = L::ACCELERATION_D_PER_MS2 / 1e6;
      const double p0 = capped.value(double(at)), v = 0.2;
      const double T = v / brake;
      for (double t = 0; t <= T + L::TICK_US; t += L::TICK_US) {
        const double s = std::min(t, T);
        capped.set(double(at) + t + 10, std::lround(p0 + v * s - brake * s * s / 2));
      }
      stopped = double(at) + T + 10;
    }
    double lastChange = 0;
    for (size_t i = 0; i < shaped.at.size(); i++) lastChange = shaped.at[i];
    const double r1 = residual(p, shaped, double(from), lastChange, 5000);
    const double r0 = residual(p, capped, double(from), stopped, 5000);
    std::printf("  %-30s %14.3f  %14.3f\n", c.name, r1 * 1e3, r0 * 1e3);
    CHECK(r1 < r0);
    CHECK(faults(Packet::FaultKind::Clamp).empty());
    enable(false);
  }

  std::puts("brake: HALT at 8 phases of a pumped resonance near the envelope "
            "(worst plant |tilt| / limit, guard peak):");
  for (const Corner &c : CORNERS) {
    if (!c.inside) continue;
    double worst = 0, frozen = 0, released = 0;
    uint16_t peak = 0;
    uint32_t held = 0;
    for (int phase = 0; phase < 8; phase++) {
      bindAll();
      run(L::ENABLE_INTERVAL_US);
      const uint64_t from = enableLifted();
      discard();
      state();
      Path x;
      x.move(2048);
      x.accelerate(0, 20'000);
      x.pump(317 * c.f, 0.45, 120'000);
      const uint64_t t0 = now() + 1000;
      queue(0, t0, x.items);
      const uint64_t quarter = uint64_t(std::lround(1e6 / (317 * c.f) / 4));
      run(t0 + 20'000 + 60'000 + phase * quarter / 2 - now());
      halt();
      run(40'000);
      held += count(faults(Packet::FaultKind::Clamp));
      peak = std::max(peak, state().envelope_peak[0]);
      const Checked k = checkPlants(from, now(), plantOf(c), 1, 100);
      worst = std::max(worst, k.peak);
      frozen = std::max(frozen, k.frozen);
      released = std::max(released, k.released);
      enable(false);
    }
    std::printf("  %-30s peak %.3f  frozen %.3f  released %.3f  guard %.3f  holds %u\n",
                c.name, worst / limit, frozen / limit, released / limit, peak / 1000.0, held);
    CHECK(worst < limit && released < limit && peak <= 1000);
  }
}

// ---- cost per tick --------------------------------------------------------------

void cost() {
  bindAll();
  run(L::ENABLE_INTERVAL_US);
  enableLifted();
  constexpr int N = 200'000;
  float sink = 0;
  const auto t0 = std::chrono::steady_clock::now();
  for (int i = 0; i < N; i++) {
    for (uint8_t lane = 0; lane < 2; lane++)
      for (uint8_t axis = 0; axis < 2; axis++)
        sink += Guard::Lifted::axis(lane, axis).bound(float(i & 1023), 0);
    Guard::advance();
  }
  const double ns =
      std::chrono::duration<double, std::nano>(std::chrono::steady_clock::now() - t0).count() / N;
  const int n = Guard::Lifted::axis(0, 0).models.order();
  const int steps = 4 * Guard::Lifted::MODELS;
  int macs = 0;
  for (uint8_t lane = 0; lane < 2; lane++)
    for (uint8_t axis = 0; axis < 2; axis++)
      macs += Guard::Lifted::axis(lane, axis).models.multiplyAdds();
  const int dense = steps * (n * n + 2 * n);
  std::printf("cost: host %.0f ns per tick (4 bounds + %d model steps, order %d; sink %g); "
              "per tick %d multiply-adds (dense %d), 4 square roots\n",
              ns, steps, n, double(sink > 0), macs, dense);
  CHECK(macs * 2 < dense);
  enable(false);

  // The simulator charges no time for arithmetic: tick jitter and late write
  // under a stream are the same in both profiles.
  Packet::State st[2];
  for (int lifted = 0; lifted < 2; lifted++) {
    run(L::ENABLE_INTERVAL_US);
    if (lifted) {
      bindAll();
      enableLifted();
    } else
      enable(true);
    state();
    Path x;
    x.move(3000);
    x.move(-3000);
    const uint64_t end = queue(0, now() + 1000, x.items);
    run(end + 1000 - now());
    st[lifted] = state();
    enable(false);
  }
  std::printf("cost: sim tick jitter %u/%u us, late write %u/%u us (baseline/lifted)\n",
              st[0].tick_jitter_us, st[1].tick_jitter_us, st[0].max_late_write_us,
              st[1].max_late_write_us);
  CHECK(st[1].tick_jitter_us <= st[0].tick_jitter_us + 1);
}

} // namespace

int main() {
  watchdog();
  Bench::boot();
  run(1000);
  grants();
  arrival();
  clamps();
  clockSequences();
  models();
  planned();
  adversarial();
  forgiving();
  transient();
  brakes();
  cost();
  CHECK(Sim::firmwareAllocations() == 0);
  std::puts("fw-lifted: OK");
}
