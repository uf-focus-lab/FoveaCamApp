// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// TRIGGERS and EXPOSURE on the simulated firmware: reports against scripted
// strobes, replacement by first_id, late, overlapping and malformed
// triggers, timeouts, and cancellation by HALT, an underrun and a disarm.
#include <cstdio>
#include <map>

#include "../firmware/include/Board.h"
#include "fw-sim/bench.h"
#include "fw-sim/path.h"

using namespace Bench;
using Packet::CAM_C;
using Packet::CAM_L;
using Packet::CAM_R;
using Packet::Trigger;

namespace {

constexpr unsigned C = 0, LEFT = 1, RIGHT = 2;

uint32_t nextId = 0;

Status queue(uint32_t first, const std::vector<Trigger> &items) {
  const auto reply = triggers(first, items);
  const auto result = status(reply);
  if (result == Status::Ok) nextId = as<Packet::TriggersAck>(reply).tail_id;
  return result;
}

std::map<uint32_t, Packet::Exposure> exposures;

void collect() {
  for (auto &p : pushes(Protocol::EXPOSURE)) {
    const auto e = as<Packet::Exposure>(p.packet);
    CHECK(!exposures.count(e.id));
    exposures[e.id] = e;
  }
}

const Packet::Exposure &exposure(uint32_t id) {
  collect();
  CHECK(exposures.count(id));
  return exposures[id];
}

uint32_t tailId() { return nextId; }

size_t risesOf(unsigned camera, size_t from) {
  size_t n = 0;
  for (size_t i = from; i < pins.size(); i++)
    if (pins[i].pin == Board::camera[camera].trigger.number &&
        pins[i].level == HIGH)
      n++;
  return n;
}

void basic() {
  const uint64_t t = now() + 5000;
  const auto ack = as<Packet::TriggersAck>(
      triggers(0, {{t, 1000, uint8_t(CAM_L | CAM_R)}}));
  CHECK(ack.tail_id == 1 && ack.free == L::TRIGGER_QUEUE - 1);
  nextId = ack.tail_id;
  const size_t from = pins.size();
  run(10'000);
  const auto &e = exposure(0);
  CHECK(e.status == uint8_t(Status::Ok) && e.frame_id == 1 &&
        e.cameras == (CAM_L | CAM_R));
  CHECK(e.t_trigger == t && e.t_release == t + 1000);
  CHECK(e.eyes[0].strobe_rise == t + 100 && e.eyes[0].strobe_fall == t + 2100);
  CHECK(e.eyes[1].strobe_rise == t + 150 && e.eyes[1].strobe_fall == t + 2150);
  CHECK(e.eyes[0].x_rise == 0 && e.eyes[0].y_fall == 0);
  CHECK(e.max_late_write_us == 0);
  CHECK(pins[from].at == t && pins[from].level == HIGH);
  CHECK(risesOf(LEFT, from) == 1 && risesOf(RIGHT, from) == 1 &&
        risesOf(C, from) == 0);
  std::puts("exposure report against scripted strobes: OK");
}

void moving() {
  constexpr uint16_t T = 2000;
  const auto f = Path::swing(2000, 10 * T);
  const uint32_t first = state().lanes[0].tail_seq;
  Path::Queue q;
  q.start = now() + 1000;
  q.segments = Path::cut(f, 0, 10, T);
  CHECK(status(segments(0, first, q.start, q.segments)) == Status::Ok);
  const uint32_t id = tailId();
  const uint64_t t = q.start + 4 * T + 300;
  CHECK(queue(id, {{t, 500, uint8_t(CAM_L)}}) == Status::Ok);
  run(q.end() - now() + 3000);
  const auto &e = exposure(id);
  CHECK(e.status == uint8_t(Status::Ok));
  const uint64_t rise = e.eyes[0].strobe_rise, fall = e.eyes[0].strobe_fall;
  CHECK(rise == t + 100 && fall == t + 2100);
  // The latched pose is the one on the DAC at the edge, and its segment.
  auto onDac = [&](uint64_t at) {
    Dac::Point d{};
    for (const auto &w : writes)
      if (w.lane == 0 && w.at <= at) d = w.d;
    return d;
  };
  CHECK(onDac(rise) == (Dac::Point{e.eyes[0].x_rise, e.eyes[0].y_rise}));
  CHECK(onDac(fall) == (Dac::Point{e.eyes[0].x_fall, e.eyes[0].y_fall}));
  CHECK(e.eyes[0].seq_at_rise == first + 4);
  CHECK(e.eyes[0].seq_at_fall == first + 5);
  CHECK(e.eyes[1].strobe_rise == 0);
  CHECK(e.max_late_write_us > 0 && e.max_late_write_us < L::TICK_US);
  std::puts("exposure latches the written pose and segment: OK");
}

void replacement() {
  const uint32_t id = tailId();
  const uint64_t t = now() + 5000;
  std::vector<Trigger> four;
  for (unsigned i = 0; i < 4; i++)
    four.push_back({t + i * 5000, 400, uint8_t(CAM_L)});
  CHECK(queue(id, four) == Status::Ok);
  CHECK(queue(id + 5, {{t + 30'000, 400, uint8_t(CAM_L)}}) == Status::Gap);
  CHECK(queue(id + 2, {{t + 11'000, 400, uint8_t(CAM_R)},
                       {t + 16'000, 400, uint8_t(CAM_R)}}) == Status::Ok);
  run(8000);
  CHECK(queue(id, {{t + 30'000, 400, uint8_t(CAM_L)}}) == Status::Late);
  run(20'000);
  CHECK(exposure(id).t_trigger == t && exposure(id).cameras == CAM_L);
  CHECK(exposure(id + 1).t_trigger == t + 5000);
  CHECK(exposure(id + 2).t_trigger == t + 11'000 &&
        exposure(id + 2).cameras == CAM_R &&
        exposure(id + 2).eyes[1].strobe_rise == t + 11'150);
  CHECK(exposure(id + 3).t_trigger == t + 16'000);
  CHECK(exposure(id + 3).frame_id == exposure(id).frame_id + 3);
  std::puts("trigger replacement by first_id: OK");
}

void late() {
  const uint32_t id = tailId();
  const size_t from = pins.size();
  CHECK(queue(id, {{now() - 500, 400, uint8_t(CAM_L)}}) == Status::Ok);
  run(3000);
  CHECK(exposure(id).status == uint8_t(Status::Late) &&
        exposure(id).frame_id == 0 && exposure(id).t_trigger == 0);
  CHECK(risesOf(LEFT, from) == 0);
  const uint64_t slightly = now() - 20;
  CHECK(queue(id + 1, {{slightly, 400, uint8_t(CAM_L)}}) == Status::Ok);
  run(3000);
  CHECK(exposure(id + 1).status == uint8_t(Status::Ok));
  CHECK(exposure(id + 1).t_trigger <= slightly + L::TRIGGER_TOLERANCE_US);
  std::puts("late trigger reported, never fired: OK");
}

void refusals() {
  const uint32_t id = tailId();
  const uint64_t t = now() + 5000;
  CHECK(queue(id, {{t, 1000, uint8_t(CAM_L)}, {t + 500, 100, uint8_t(CAM_L)}}) ==
        Status::Overlap);
  CHECK(queue(id, {{t, 1000, uint8_t(CAM_L)}}) == Status::Ok);
  CHECK(queue(id + 1, {{t + 999, 100, uint8_t(CAM_L | CAM_C)}}) ==
        Status::Overlap);
  CHECK(queue(id + 1, {{t + 500, 100, uint8_t(CAM_R | CAM_C)},
                       {t + 1000, 100, uint8_t(CAM_L)}}) == Status::Ok);
  CHECK(queue(id + 3, {{t + 2000, 100, 0}}) == Status::Malformed);
  CHECK(queue(id + 3, {{t + 2000, 100, 8}}) == Status::Malformed);
  CHECK(queue(id + 3, {{t + 2000, 0, uint8_t(CAM_L)}}) == Status::Malformed);
  CHECK(queue(id + 3, {{t + 900, 50, uint8_t(CAM_R)}}) == Status::Malformed);
  // Open times strictly increase, after the kept queue and within a packet.
  CHECK(queue(id + 3, {{t + 1000, 50, uint8_t(CAM_R)}}) == Status::Malformed);
  CHECK(queue(id + 3, {{t + 3000, 50, uint8_t(CAM_R)},
                       {t + 3000, 50, uint8_t(CAM_C)}}) == Status::Malformed);
  Packet::TriggersHeader head{1, id + 3};
  CHECK(status(await(send(Protocol::SET, Protocol::TRIGGERS, &head,
                          sizeof head))) == Status::Malformed);
  head.count = Packet::Triggers::MAX_ITEMS + 1;
  CHECK(status(await(send(Protocol::SET, Protocol::TRIGGERS, &head,
                          sizeof head))) == Status::Malformed);
  CHECK(tailId() == id + 3);
  run(10'000);
  collect();
  CHECK(exposure(id + 2).status == uint8_t(Status::Ok));
  std::puts("overlap and malformed triggers refused: OK");
}

Status truncate(uint32_t first) {
  const Packet::TriggersHeader head{0, first};
  const auto reply =
      await(send(Protocol::SET, Protocol::TRIGGERS, &head, sizeof head));
  if (status(reply) == Status::Ok)
    nextId = as<Packet::TriggersAck>(reply).tail_id;
  return status(reply);
}

void truncation() {
  const uint32_t id = tailId();
  const uint64_t t = now() + 3000;
  CHECK(queue(id, {{t, 300, uint8_t(CAM_L)},
                   {t + 10'000, 300, uint8_t(CAM_L)},
                   {t + 20'000, 300, uint8_t(CAM_L)}}) == Status::Ok);
  CHECK(truncate(id + 4) == Status::Gap);
  CHECK(truncate(id + 3) == Status::Ok && tailId() == id + 3);
  CHECK(truncate(id + 2) == Status::Ok && tailId() == id + 2);
  CHECK(state().triggers_free == L::TRIGGER_QUEUE - 2);
  run(5000);
  // id fired; truncating below it keeps it and drops what is still queued.
  CHECK(truncate(id) == Status::Ok && tailId() == id + 1);
  CHECK(state().triggers_free == L::TRIGGER_QUEUE);
  run(30'000);
  collect();
  CHECK(exposure(id).status == uint8_t(Status::Ok));
  CHECK(!exposures.count(id + 1) && !exposures.count(id + 2));
  CHECK(queue(id + 1, {{now() + 2000, 300, uint8_t(CAM_L)}}) == Status::Ok);
  run(5000);
  CHECK(exposure(id + 1).status == uint8_t(Status::Ok));
  std::puts("TRIGGERS with count 0 truncates the queue: OK");
}

void timeout() {
  strobeOff(C);
  const uint32_t id = tailId();
  const uint64_t t = now() + 1000;
  CHECK(queue(id, {{t, 300, uint8_t(CAM_C)}}) == Status::Ok);
  run(1000 + 300 + L::STROBE_MARGIN_US - 200);
  collect();
  CHECK(!exposures.count(id));
  run(1000);
  CHECK(exposure(id).status == uint8_t(Status::Timeout) &&
        exposure(id).frame_id > 0 && exposure(id).eyes[0].strobe_rise == 0);
  strobe(C, 50, 1050);
  CHECK(queue(id + 1, {{now() + 1000, 300, uint8_t(CAM_C)}}) == Status::Ok);
  run(3000);
  const auto &e = exposure(id + 1);
  CHECK(e.status == uint8_t(Status::Ok) && e.eyes[0].strobe_rise == 0 &&
        e.eyes[1].strobe_rise == 0);
  std::puts("strobe timeout and centre-only exposure: OK");
}

void cancellation() {
  uint32_t id = tailId();
  uint64_t t = now() + 5000;
  CHECK(queue(id, {{t, 100, uint8_t(CAM_L)},
                   {t + 1000, 100, uint8_t(CAM_R)},
                   {t + 2000, 100, uint8_t(CAM_C)}}) == Status::Ok);
  const auto ack = as<Packet::HaltAck>(halt());
  CHECK(ack.tail_id == id);
  nextId = id;
  run(1000);
  for (uint32_t i = id; i < id + 3; i++) {
    CHECK(exposure(i).status == uint8_t(Status::Cancelled));
    exposures.erase(i); // HALT returned the ids for reuse
  }

  // An underrun on L cancels L triggers until L gets segments again.
  constexpr uint16_t T = 2000;
  const auto f = Path::swing(2000, 8 * T);
  const auto held = state().lanes[0];
  uint32_t first = held.tail_seq;
  const auto start = now() + 1000;
  const auto out = output(0);
  auto g = [&](double tt, Path::Point &p, Path::Point &v) {
    f(tt, p, v);
    p.x += out.x;
    p.y += out.y;
  };
  CHECK(status(segments(0, first, start, Path::cut(g, 0, 2, T))) ==
        Status::Ok);
  t = start + 2 * T + 1000;
  CHECK(queue(id, {{t, 100, uint8_t(CAM_L)}, {t + 500, 100, uint8_t(CAM_R)}}) ==
        Status::Ok);
  run(t + 3000 - now());
  CHECK(exposure(id).status == uint8_t(Status::Cancelled));
  CHECK(exposure(id + 1).status == uint8_t(Status::Ok));
  pushes(Protocol::FAULT);
  first = state().lanes[0].tail_seq;
  CHECK(status(segments(0, first, now() + 1000, {hold(output(0), 1000)})) ==
        Status::Ok);
  CHECK(queue(id + 2, {{now() + 3000, 100, uint8_t(CAM_L)}}) == Status::Ok);
  run(6000);
  CHECK(exposure(id + 2).status == uint8_t(Status::Ok));

  // A disarm ends queued triggers as Disabled.
  CHECK(queue(id + 3, {{now() + 50'000, 100, uint8_t(CAM_L)}}) == Status::Ok);
  enable(false);
  run(1000);
  CHECK(exposure(id + 3).status == uint8_t(Status::Disabled));
  std::puts("HALT, underrun and disarm cancel triggers: OK");
}

} // namespace

int main() {
  boot();
  strobe(C, 50, 1050);
  strobe(LEFT, 100, 2100);
  strobe(RIGHT, 150, 2150);
  enable(true);
  basic();
  moving();
  replacement();
  late();
  refusals();
  truncation();
  timeout();
  cancellation();
}
