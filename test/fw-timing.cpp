// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Tick period and jitter on the simulated firmware while the host streams
// both lanes at full rate and triggers both eyes at 100 Hz: every tick runs,
// writes land within the tick, the strobe timestamps match the script, and
// nothing faults. Simulated time advances only for serial bytes and bus
// bit-banging, so the numbers bound structure (masking, receive budget), not
// the MCU's instruction cost.
#include <cstdio>

#include "fw-sim/bench.h"
#include "fw-sim/path.h"
#include "fw-sim/sim.h"

using namespace Bench;
using Packet::CAM_L;
using Packet::CAM_R;

namespace {

constexpr uint16_t T = 250;          // 4 kHz segments
constexpr uint64_t AHEAD_US = 20'000; // host lead
constexpr uint64_t STREAM_US = 1'000'000;
constexpr uint64_t FRAME_US = 10'000;

uint32_t trigger = 0;

struct Result {
  Packet::State state;
  uint64_t ticks, expected, packets;
  uint64_t worstWrite;
};

Result stream(uint32_t byteNs) {
  Sim::serialByteNs = byteNs;
  const auto f = Path::swing(2000, 20'000);
  uint32_t next[2] = {state().lanes[0].tail_seq, state().lanes[1].tail_seq};
  const Dac::Point held[2] = {output(0), output(1)};
  const uint64_t start = now() + 2000;
  uint64_t queued = 0; // µs of path queued, same on both lanes
  uint64_t frame = start + 5000;
  const size_t fromWrite = writes.size();
  const uint64_t runs = Sim::timerRuns(), t0 = now();
  uint64_t packets = 0;
  state();
  while (now() < start + STREAM_US) {
    while (start + queued < now() + AHEAD_US) {
      for (uint8_t lane = 0; lane < 2; lane++) {
        auto g = [&](double t, Path::Point &p, Path::Point &v) {
          f(t, p, v);
          p.x += held[lane].x;
          p.y += held[lane].y;
        };
        const auto items = Path::cut(g, double(queued),
                                     L::SEGMENTS_PER_PACKET, T);
        CHECK(status(segments(lane, next[lane], start + queued, items)) ==
              Status::Ok);
        next[lane] += L::SEGMENTS_PER_PACKET;
        packets++;
      }
      queued += uint64_t(L::SEGMENTS_PER_PACKET) * T;
    }
    if (frame < now() + AHEAD_US) {
      CHECK(status(triggers(trigger, {{frame, 1000, uint8_t(CAM_L | CAM_R)}})) ==
            Status::Ok);
      trigger++;
      frame += FRAME_US;
    }
    pass();
  }
  Result r;
  r.state = state();
  r.ticks = Sim::timerRuns() - runs;
  r.expected = (now() - t0) / L::TICK_US;
  r.packets = packets;
  r.worstWrite = 0;
  for (size_t i = fromWrite; i < writes.size(); i++) {
    const uint64_t intoTick = (writes[i].at - 1000) % L::TICK_US;
    if (intoTick > r.worstWrite) r.worstWrite = intoTick;
  }
  // Let the queue run out at rest.
  run(queued + start - now() + AHEAD_US);
  const auto exposures = pushes(Protocol::EXPOSURE);
  CHECK(exposures.size() >= STREAM_US / FRAME_US - 1);
  for (auto &p : exposures) {
    const auto e = as<Packet::Exposure>(p.packet);
    CHECK(e.status == uint8_t(Status::Ok));
    CHECK(e.eyes[0].strobe_rise == e.t_trigger + 100 &&
          e.eyes[0].strobe_fall == e.t_trigger + 1100);
    CHECK(e.eyes[1].strobe_rise == e.t_trigger + 150 &&
          e.eyes[1].strobe_fall == e.t_trigger + 1150);
    CHECK(e.t_trigger >= start && (e.t_trigger - start - 5000) % FRAME_US == 0);
  }
  Sim::serialByteNs = 0;
  return r;
}

void report(const char *label, uint32_t byteNs, const Result &r) {
  std::printf("%s (%u ns/byte): %llu packets, %llu/%llu ticks, jitter %u us, "
              "late write %u us, loop gap %u us, write within %llu us of tick\n",
              label, byteNs, (unsigned long long)r.packets,
              (unsigned long long)r.ticks, (unsigned long long)r.expected,
              r.state.tick_jitter_us, r.state.max_late_write_us,
              r.state.max_loop_gap_us, (unsigned long long)r.worstWrite);
}

} // namespace

int main() {
  boot();
  strobe(1, 100, 1100);
  strobe(2, 150, 1150);
  enable(true);
  for (uint32_t byteNs : {0u, 100u, 400u}) {
    const auto r = stream(byteNs);
    report("full-rate stream", byteNs, r);
    CHECK(r.ticks + 1 >= r.expected && r.ticks <= r.expected + 1);
    CHECK(r.state.tick_jitter_us <= L::TICK_TOLERANCE_US);
    CHECK(r.state.max_late_write_us < L::TICK_US);
    CHECK(r.worstWrite < L::TICK_US);
    CHECK(r.state.enabled);
    CHECK(pushes(Protocol::FAULT).empty());
  }
  std::puts("tick period and jitter under a full-rate stream, strobe "
            "timestamps exact: OK");
}
