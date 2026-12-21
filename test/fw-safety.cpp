// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Power, lease and guard on the simulated firmware, booted 1.5 s before the
// 32-bit micros() wrap: handshake and refusals, BIAS range, ENABLE grants,
// playback across the wrap, the lease, every disarm cause with its brake,
// a stalled tick, ENABLE that changes nothing, no store write outside the
// idle state, and the tick busy times.
#include <cstdio>

#include "../firmware/include/Board.h"
#include "../firmware/include/Capture.h"
#include "../firmware/include/Safety.h"
#include "../firmware/include/Store.h"
#include "fw-sim/bench.h"
#include "fw-sim/path.h"
#include "fw-sim/sim.h"

using namespace Bench;

namespace {

constexpr uint64_t WRAP = uint64_t(1) << 32;

Packet::LaneStatus lane(uint8_t index) { return state().lanes[index]; }

Path::Function fromHeld(Path::Function f, uint8_t index) {
  const auto held = output(index);
  return [=](double t, Path::Point &p, Path::Point &v) {
    f(t, p, v);
    p.x += held.x;
    p.y += held.y;
  };
}

// Queues `n` segments of duration T of `f` on lane L, starting once all
// packets have arrived.
uint64_t play(const Path::Function &f, unsigned n, uint16_t T) {
  const auto all = Path::cut(f, 0, n, T);
  const uint32_t first = lane(0).tail_seq;
  const uint64_t start = now() + 2000 + n * 100;
  for (size_t i = 0; i < all.size(); i += L::SEGMENTS_PER_PACKET) {
    const size_t end = std::min(all.size(), i + L::SEGMENTS_PER_PACKET);
    CHECK(status(segments(0, uint32_t(first + i), start + i * T,
                          Segments(all.begin() + i, all.begin() + end))) ==
          Status::Ok);
  }
  return start;
}

void bounded(size_t from) {
  Dac::Point last[2] = {};
  bool seen[2] = {false, false};
  for (size_t i = from; i < writes.size(); i++) {
    auto &w = writes[i];
    if (seen[w.lane]) {
      CHECK(std::abs(w.d.x - last[w.lane].x) <= int(L::STEP_PER_TICK_D));
      CHECK(std::abs(w.d.y - last[w.lane].y) <= int(L::STEP_PER_TICK_D));
    }
    seen[w.lane] = true;
    last[w.lane] = w.d;
  }
}

uint64_t railDrop(size_t from) {
  for (size_t i = from; i < pins.size(); i++)
    if (pins[i].pin == Board::enable.number && pins[i].level == Board::DISABLE)
      return pins[i].at;
  return 0;
}

// The brake ended before the rail dropped: the last writes before it hold.
void brakedBeforeDrop(size_t fromWrite, uint64_t drop) {
  CHECK(drop > 0);
  bounded(fromWrite);
  uint64_t lastMove = 0;
  for (size_t i = fromWrite + 2; i < writes.size(); i++)
    if (writes[i].at < drop && !(writes[i].d == writes[i - 2].d))
      lastMove = writes[i].at;
  for (size_t i = fromWrite; i < writes.size(); i++) CHECK(writes[i].at <= drop);
  CHECK(lastMove > 0 && lastMove < drop);
}

void handshake() {
  const auto version = as<Packet::Version>(await(get(Protocol::VERSION)));
  CHECK(version.major == 4 && version.minor == 4 && version.patch == 0);
  const auto s = state();
  CHECK(!s.enabled && s.bias == L::NEUTRAL_BIAS &&
        s.profile == uint8_t(Packet::Profile::Baseline) &&
        s.store_revision == 0 && s.manifest_digest == 0);
  for (auto p : {Protocol::BIND, Protocol::Property(0x0E)})
    CHECK(status(await(get(p))) == Status::Unknown);
  CHECK(status(await(get(Protocol::STORE))) == Status::Malformed);
  CHECK(status(await(send(Protocol::SET, Protocol::BIND, "x", 1))) ==
        Status::Malformed);
  CHECK(status(await(send(Protocol::GET, Protocol::STATE, "x", 1))) ==
        Status::Malformed);
  // A request failing its CRC answers Malformed and changes nothing.
  const auto corrupted = [](RawPacket packet, size_t bit) {
    packet.finalize();
    packet.bytes()[bit / 8] ^= uint8_t(1u << (bit % 8));
    COBS::TX tx;
    CHECK(tx.encode(packet.bytes(), packet.size()));
    sendBytes(std::vector<uint8_t>(tx.data(), tx.data() + tx.size()));
  };
  RawPacket getVersion(Protocol::GET, Protocol::VERSION, 77);
  corrupted(getVersion, 3);
  CHECK(status(await(77)) == Status::Malformed);
  RawPacket setBias(Protocol::SET, Protocol::BIAS, 78);
  setBias.setPayload(Packet::Bias{{}, 32000});
  corrupted(setBias, (sizeof(Protocol::Header) + 1) * 8 + 2);
  CHECK(status(await(78)) == Status::Malformed);
  RawPacket setEnable(Protocol::SET, Protocol::ENABLE, 79);
  setEnable.setPayload(Packet::Enable{{}, 1, 0});
  corrupted(setEnable, 0);
  CHECK(status(await(79)) == Status::Malformed);
  const auto unchanged = state();
  CHECK(!unchanged.enabled && unchanged.bias == L::NEUTRAL_BIAS);
  CHECK(status(await(set(Protocol::LOG_LEVEL, Packet::LogLevel{{}, Packet::LogLevel::Level(5)}))) ==
        Status::Range);
  CHECK(status(await(set(Protocol::LOG_LEVEL, Packet::LogLevel{{}, Packet::LogLevel::WARN}))) ==
        Status::Ok);
  CHECK(status(halt()) == Status::Ok);
  std::puts("handshake, unknown and malformed packets: OK");
}

void bias() {
  CHECK(status(await(set(Protocol::BIAS, Packet::Bias{{}, uint16_t(L::BIAS_MIN - 1)}))) ==
        Status::Range);
  CHECK(status(await(set(Protocol::BIAS, Packet::Bias{{}, uint16_t(L::BIAS_MAX + 1)}))) ==
        Status::Range);
  CHECK(status(await(set(Protocol::BIAS, Packet::Bias{{}, 65535}))) ==
        Status::Range);
  const auto echo = await(set(Protocol::BIAS, Packet::Bias{{}, 32000}));
  CHECK(status(echo) == Status::Ok && as<Packet::Bias>(echo).bias == 32000);
  CHECK(state().bias == 32000);
  std::puts("BIAS range and echo: OK");
}

void enabling() {
  CHECK(status(await(set(Protocol::ENABLE, Packet::Enable{{}, 2, 0}))) ==
        Status::Malformed);
  CHECK(status(await(set(Protocol::ENABLE, Packet::Enable{{}, 1, 2}))) ==
        Status::Malformed);
  const size_t from = pins.size();
  const uint64_t asked = now();
  const auto reply = enable(true, Packet::Profile::Lifted);
  CHECK(reply.enabled == 1 && reply.profile == uint8_t(Packet::Profile::Baseline) &&
        reply.grant == uint8_t(Packet::Grant::NoBind));
  CHECK(pins.size() > from && pins[from].pin == Board::enable.number &&
        pins[from].at >= asked + Safety::POWER_SETTLE_US);
  const auto s = state();
  CHECK(s.enabled && s.grant == uint8_t(Packet::Grant::NoBind));
  CHECK(status(await(set(Protocol::BIAS, Packet::Bias{{}, 31000}))) ==
        Status::Busy);
  CHECK(enable(true).enabled == 1);
  std::puts("ENABLE grants baseline without a BIND; BIAS busy: OK");
}

void wrap() {
  CHECK(now() < WRAP);
  const auto f = fromHeld(Path::swing(3000, 200'000), 0);
  const uint64_t start = play(f, 100, 20'000);
  Path::Queue q;
  q.start = start;
  q.p0 = {double(output(0).x), double(output(0).y)};
  q.segments = Path::cut(f, 0, 100, 20'000);
  CHECK(q.end() > WRAP + 100'000);
  const size_t from = writes.size();
  while (now() < q.end() + 1000) {
    run(500'000);
    state();
  }
  for (size_t i = from; i < writes.size(); i++) {
    if (writes[i].lane != 0) continue;
    const uint64_t tick = writes[i].at / L::TICK_US * L::TICK_US;
    const auto e = q.at(tick);
    CHECK(std::fabs(writes[i].d.x - e.x) <= 1 && std::fabs(writes[i].d.y - e.y) <= 1);
  }
  bounded(from);
  const auto s = state();
  CHECK(s.now > WRAP && s.enabled && s.tick_jitter_us == 0);
  CHECK(pushes(Protocol::FAULT).empty());
  std::puts("playback across the 32-bit micros() wrap: OK");
}

void lease() {
  for (int i = 0; i < 5; i++) {
    run(1'000'000);
    CHECK(state().enabled);
  }
  // Moving when the host goes silent: brake, then the rail.
  const auto f = fromHeld(Path::swing(2000, 20'000), 0);
  play(f, 1400, 2500);
  const size_t fromWrite = writes.size(), fromPin = pins.size();
  const uint64_t silent = now();
  run(L::LEASE_US + 50'000);
  const auto drop = railDrop(fromPin);
  CHECK(drop >= silent + L::LEASE_US && drop < silent + L::LEASE_US + 20'000);
  brakedBeforeDrop(fromWrite, drop);
  const auto states = pushes(Protocol::STATE);
  CHECK(states.size() == 1);
  const auto pushed = as<Packet::State>(states[0].packet);
  CHECK(!pushed.enabled && pushed.disarm == uint8_t(Packet::Disarm::Lease));
  CHECK(output(0) == (Dac::Point{0, 0}));
  std::puts("lease renewed by reads, expiry brakes then disarms: OK");
}

void hostDisarm() {
  enable(true);
  const auto f = fromHeld(Path::swing(2000, 20'000), 0);
  const uint64_t start = play(f, 40, 2500);
  run(start + 3000 - now());
  const size_t fromWrite = writes.size(), fromPin = pins.size();
  const uint16_t seq =
      set(Protocol::ENABLE, Packet::Enable{{}, 0, 0});
  const auto reply = await(seq);
  const uint64_t replied = now();
  CHECK(as<Packet::EnableReply>(reply).enabled == 0);
  const auto drop = railDrop(fromPin);
  brakedBeforeDrop(fromWrite, drop);
  CHECK(replied >= drop + Safety::POWER_SETTLE_US);
  const auto s = state();
  CHECK(!s.enabled && s.disarm == uint8_t(Packet::Disarm::Host));
  CHECK(pushes(Protocol::STATE).empty());
  std::puts("ENABLE off brakes, drops the rail, parks, then replies: OK");
}

void faultDisarm() {
  enable(true);
  Safety::request(Packet::Disarm::Fault);
  run(5000);
  const auto states = pushes(Protocol::STATE);
  CHECK(states.size() == 1 &&
        as<Packet::State>(states[0].packet).disarm == uint8_t(Packet::Disarm::Fault));
  CHECK(!state().enabled);
  std::puts("fault disarm pushes STATE: OK");
}

void stalledTick() {
  enable(true);
  // Near the slew cap: 1 d/µs peak.
  const auto f = fromHeld(Path::swing(2000, 12'500), 0);
  const uint64_t start = play(f, 25, 2500);
  run(start + 3100 - now());
  const size_t from = writes.size();
  const uint64_t runs = Sim::timerRuns();
  noInterrupts();
  Sim::advanceNs(300'000);
  interrupts();
  CHECK(Sim::timerRuns() == runs + 1);
  run(5000);
  bounded(from > 0 ? from - 2 : 0);
  auto faults = pushes(Protocol::FAULT);
  bool lateTick = false;
  for (auto &p : faults) {
    const auto fault = as<Packet::Fault>(p.packet);
    if (fault.kind == uint8_t(Packet::FaultKind::LateTick)) {
      lateTick = true;
      CHECK(fault.value >= 250 && fault.value < 350);
    }
  }
  CHECK(lateTick);
  const auto s = state();
  CHECK(s.enabled && s.lanes[0].flags == 0 &&
        s.lanes[0].playing_seq == s.lanes[0].tail_seq);
  CHECK(s.tick_jitter_us >= 250);
  CHECK(state().tick_jitter_us == 0);
  std::puts("stalled tick: fault, brake, no step above the limit: OK");
  enable(false);
}

uint32_t lateTicks() {
  uint32_t count = 0;
  for (auto &p : pushes(Protocol::FAULT)) {
    const auto fault = as<Packet::Fault>(p.packet);
    if (fault.kind == uint8_t(Packet::FaultKind::LateTick)) count += fault.count;
  }
  return count;
}

// Every tick interrupt arriving a steady 30 us after its timer expiry, as on
// the rig behind a fixed-length higher-priority interrupt: the phase locks to
// it, playback runs, and only the one tick where the delay starts is late.
void steadyDelay() {
  constexpr uint64_t DELAY_NS = 30'000;
  static_assert(DELAY_NS / 1000 > L::TICK_TOLERANCE_US &&
                DELAY_NS / 1000 < L::TICK_US);
  Sim::tickLatencyNs = DELAY_NS;
  run(5000);
  enable(true);
  discard();
  const auto f = fromHeld(Path::swing(2000, 20'000), 0);
  const uint64_t start = play(f, 40, 2500);
  run(start + 120'000 - now());
  CHECK(lateTicks() == 0);
  auto s = state();
  CHECK(s.enabled && s.lanes[0].flags == 0 &&
        s.lanes[0].playing_seq == s.lanes[0].tail_seq &&
        s.tick_jitter_us < L::TICK_TOLERANCE_US);
  Sim::tickLatencyNs = 0;
  run(5000);
  CHECK(lateTicks() == 0);
  Sim::tickLatencyNs = DELAY_NS;
  run(5000);
  run(Safety::FAULT_PUSH_INTERVAL_US);
  CHECK(lateTicks() == 1 && state().enabled);
  Sim::tickLatencyNs = 0;
  enable(false);
  std::puts("steady 30 us tick delay: phase locks, playback runs, one late "
            "tick where it starts: OK");
}

void crash() {
  enable(true);
  const auto f = fromHeld(Path::swing(2000, 20'000), 0);
  const uint64_t start = play(f, 40, 2500);
  run(start + 3000 - now());
  const size_t fromPin = pins.size(), fromWrite = writes.size();
  const uint64_t at = now();
  Safety::crash();
  const auto drop = railDrop(fromPin);
  CHECK(drop == at);
  for (size_t i = fromWrite; i < writes.size(); i++) CHECK(writes[i].at <= at);
  run(2000);
  CHECK(writes.size() == fromWrite);
  const auto s = state();
  CHECK(!s.enabled && s.disarm == uint8_t(Packet::Disarm::Crash));
  std::puts("crash drops the rail at once, no further writes: OK");
}

// An ENABLE that changes nothing answers at once with the active profile and
// grant, whatever profile it asks for, and is never throttled; only a
// power-up is.
void unchangedEnable() {
  run(L::ENABLE_INTERVAL_US);
  CHECK(enable(true).enabled == 1);
  const size_t fromPin = pins.size(), fromClock = clocks.size();
  for (uint8_t profile : {0, 1, 0}) {
    run(100'000);
    const uint64_t asked = now();
    const auto reply =
        await(set(Protocol::ENABLE, Packet::Enable{{}, 1, profile}));
    CHECK(status(reply) == Status::Ok);
    const auto r = as<Packet::EnableReply>(reply);
    CHECK(r.enabled == 1 && r.profile == uint8_t(Packet::Profile::Baseline) &&
          r.grant == uint8_t(Packet::Grant::NotRequested));
    CHECK(now() - asked < Safety::POWER_SETTLE_US);
  }
  CHECK(pins.size() == fromPin && clocks.size() == fromClock);
  enable(false);
  const Packet::Enable off{{}, 0, 0}, on{{}, 1, 0};
  CHECK(status(await(set(Protocol::ENABLE, off))) == Status::Ok);
  CHECK(status(await(set(Protocol::ENABLE, on))) == Status::Throttled);
  run(L::ENABLE_INTERVAL_US);
  CHECK(status(await(set(Protocol::ENABLE, on))) == Status::Ok);
  enable(false);
  std::puts("ENABLE that changes nothing: Ok at once, no throttle, no power "
            "sequence: OK");
}

Status format() {
  const Packet::StoreFormat request{uint8_t(Packet::StoreOp::Format),
                                    Packet::STORE_FORMAT_MAGIC};
  return status(
      await(send(Protocol::SET, Protocol::STORE, &request, sizeof request)));
}

bool busy(Outcome outcome) {
  return outcome && outcome->code == Status::Busy;
}

// Store writes only while idle: drivers off, no power sequence, no trigger in
// flight. Every medium write in every test checks Safety::idle() (bench.cpp).
void storeQuiet() {
  run(L::ENABLE_INTERVAL_US);
  const uint64_t before = mediumWrites;
  const uint8_t id[Calibration::ID_BYTES] = {};

  const uint16_t powering = set(Protocol::ENABLE, Packet::Enable{{}, 1, 0});
  CHECK(format() == Status::Busy);
  CHECK(status(await(powering)) == Status::Ok);

  CHECK(format() == Status::Busy);
  CHECK(busy(Store::format()) && busy(Store::remove(id)));
  CHECK(status(await(set(Protocol::BIND, Packet::Bind{{}, {1, 2, 3}, 1, 0}))) ==
        Status::Busy);

  const auto f = fromHeld(Path::swing(2000, 20'000), 0);
  const uint64_t start = play(f, 40, 2500);
  run(start + 3000 - now());
  CHECK(lane(0).flags & Packet::LANE_MOVING);
  const uint16_t disarming = set(Protocol::ENABLE, Packet::Enable{{}, 0, 0});
  CHECK(format() == Status::Busy);
  unsigned probes = 0;
  while (!Safety::idle()) {
    CHECK(busy(Store::format()));
    ++probes;
    run(50);
  }
  CHECK(status(await(disarming)) == Status::Ok);

  const Packet::Trigger later{now() + 200'000, 1000, Packet::CAM_L};
  CHECK(status(triggers(0, {later})) == Status::Ok);
  CHECK(format() == Status::Busy && busy(Store::format()));
  CHECK(status(halt()) == Status::Ok);

  CHECK(mediumWrites == before);
  run(L::STORE_COMMIT_INTERVAL_US);
  CHECK(format() == Status::Ok && mediumWrites > before);
  std::printf("store writes refused while powering up, enabled, braking or "
              "parking (%u probes) and with a trigger in flight: OK\n",
              probes);
}

void tickTimes() {
  state();
  run(10'000);
  const auto idle = state();
  CHECK(idle.max_tick_busy_us < L::TICK_US && idle.max_trigger_busy_us == 0);
  enable(true);
  const auto f = fromHeld(Path::swing(2000, 20'000), 0);
  const uint64_t start = play(f, 40, 2500);
  const Packet::Trigger stereo{start + 10'000, 1000, Packet::CAM_L | Packet::CAM_R};
  CHECK(status(triggers(Capture::tail(), {stereo})) == Status::Ok);
  state();
  run(start + 50'000 - now());
  const auto playing = state();
  CHECK(playing.max_tick_playback_us >= playing.max_late_write_us &&
        playing.max_tick_playback_us > idle.max_tick_playback_us &&
        playing.max_tick_busy_us >= playing.max_tick_playback_us &&
        playing.max_tick_busy_us < L::TICK_US);
  CHECK(playing.max_trigger_busy_us > 0 && playing.max_trigger_busy_us <= 3);
  const auto again = state();
  CHECK(again.max_tick_playback_us <= playing.max_tick_playback_us &&
        again.max_trigger_busy_us == 0);
  enable(false);
  std::printf("tick busy %u us, playback %u us (idle %u/%u), trigger alarm %u "
              "us, reset on read: OK\n",
              playing.max_tick_busy_us, playing.max_tick_playback_us,
              idle.max_tick_busy_us, idle.max_tick_playback_us,
              playing.max_trigger_busy_us);
}

} // namespace

int main() {
  boot(WRAP - 1'500'000);
  handshake();
  bias();
  enabling();
  wrap();
  lease();
  hostDisarm();
  faultDisarm();
  stalledTick();
  steadyDelay();
  crash();
  unchangedEnable();
  storeQuiet();
  tickTimes();
}
