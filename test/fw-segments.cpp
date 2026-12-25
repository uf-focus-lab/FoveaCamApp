// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// SEGMENTS on the simulated firmware: arrival checks, playback against an
// independent evaluator, replacement at every queue position, underrun while
// moving and at rest, HALT, and the reported tail pose after every brake.
#include <cstdio>

#include <Arduino.h>

#include <cstdlib>
#include <map>
#include <string>

#include "fw-sim/bench.h"
#include "fw-sim/path.h"
#include "fw-sim/sim.h"

using namespace Bench;
using Packet::Segment;

namespace {

constexpr uint64_t TICK0 = 1000 + L::TICK_US; // first tick after boot

uint64_t tickOf(uint64_t writeAt) {
  return TICK0 + (writeAt - TICK0) / L::TICK_US * L::TICK_US;
}

Status append(uint8_t lane, uint32_t first, uint64_t start,
              const Segments &items) {
  return status(segments(lane, first, start, items));
}

Packet::LaneStatus lane(uint8_t index) { return state().lanes[index]; }

Dac::Point pose(const Packet::LaneStatus &s) { return {s.x, s.y}; }

// `f` moved to start from where `lane` holds now.
Path::Function fromHeld(Path::Function f, uint8_t index) {
  const auto held = output(index);
  return [=](double t, Path::Point &p, Path::Point &v) {
    f(t, p, v);
    p.x += held.x;
    p.y += held.y;
  };
}

// Every DAC write of `lane` since `from` matches the queue at its tick.
void matches(const Path::Queue &q, uint8_t index, size_t from, double tol) {
  size_t checked = 0;
  for (size_t i = from; i < writes.size(); i++) {
    if (writes[i].lane != index) continue;
    const auto expect = q.at(tickOf(writes[i].at));
    const double ex = std::fabs(writes[i].d.x - expect.x);
    const double ey = std::fabs(writes[i].d.y - expect.y);
    if (ex > tol || ey > tol) {
      std::fprintf(stderr, "write at %llu: (%d,%d) expected (%.1f,%.1f)\n",
                   (unsigned long long)writes[i].at, writes[i].d.x,
                   writes[i].d.y, expect.x, expect.y);
      CHECK(false);
    }
    checked++;
  }
  CHECK(checked > 0);
}

// No step between two consecutive writes of a lane exceeds the guard limit.
void bounded(size_t from) {
  Dac::Point last[2] = {output(0), output(1)};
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

// The settled lane holds `expect` on the DAC and reports it as its tail pose;
// a path appended from exactly there is accepted and plays without a step.
void resumesFrom(uint8_t index, Dac::Point expect) {
  const auto s = lane(index);
  CHECK(s.flags == 0 && s.playing_seq == s.tail_seq);
  CHECK(pose(s) == expect);
  CHECK(output(index) == expect);
  constexpr uint16_t T = 2000;
  const size_t from = writes.size();
  Path::Queue q;
  q.p0 = {double(expect.x), double(expect.y)};
  q.start = now() + 1000;
  q.segments = Path::cut(fromHeld(Path::swing(1000, 4 * T), index), 0, 4, T);
  const auto reply = segments(index, s.tail_seq, q.start, q.segments);
  CHECK(status(reply) == Status::Ok);
  const auto ack = as<Packet::SegmentsAck>(reply);
  CHECK(ack.x == q.segments.back().p3x && ack.y == q.segments.back().p3y);
  run(q.end() - now() + 300);
  matches(q, index, from, 1.0);
  bounded(from);
  CHECK(output(index) == expect);
}

void arrival() {
  CHECK(status(segments(0, 0, now() + 1000, {hold({0, 0}, 100)})) ==
        Status::Disabled);
  enable(true);
  const auto s = lane(0);
  CHECK(s.playing_seq == 0 && s.tail_seq == 0 && s.free == L::LANE_SEGMENTS);
  CHECK(pose(s) == (Dac::Point{0, 0}));

  const uint64_t t = now() + 5000;
  CHECK(append(2, 0, t, {hold({0, 0}, 100)}) == Status::Malformed);
  CHECK(append(0, 1, t, {hold({0, 0}, 100)}) == Status::Gap);
  CHECK(append(0, 0, now() + 100, {hold({0, 0}, 100)}) == Status::Late);
  CHECK(append(0, 0, t, {hold({0, 0}, 0)}) == Status::Malformed);
  CHECK(append(0, 0, t, {hold({0, L::D_MAX + 1}, 100)}) == Status::Range);
  CHECK(append(0, 0, t, {hold({-L::D_MAX - 1, 0}, 100)}) == Status::Range);
  CHECK(append(0, 0, t, {{2000, 1000, 0, 1000, 0, 1000, 0}}) == Status::Slew);
  CHECK(append(0, 0, t, {{300, 0, 0, 100, 0, 100, 0}}) ==
        Status::Acceleration);
  CHECK(append(0, 0, t, {{300, 0, 10, 0, 20, 0, 30}}) == Status::Join);
  // A later segment of a packet joins its predecessor.
  CHECK(append(0, 0, t,
               {{3000, 0, 0, 1000, 0, 1000, 0}, {300, 1010, 0, 1020, 0, 1030, 0}}) ==
        Status::Join);
  // Wrong sizes and counts never reach the lane.
  Packet::SegmentsHeader head{0, 0, 0, t};
  CHECK(status(await(send(Protocol::SET, Protocol::SEGMENTS, &head,
                          sizeof head))) == Status::Malformed);
  std::vector<uint8_t> bytes(sizeof head + sizeof(Segment) + 1);
  head.count = 1;
  std::memcpy(bytes.data(), &head, sizeof head);
  CHECK(status(await(send(Protocol::SET, Protocol::SEGMENTS, bytes.data(),
                          bytes.size()))) == Status::Malformed);
  const auto after = lane(0);
  CHECK(after.playing_seq == 0 && after.tail_seq == 0);
  CHECK(pushes(Protocol::FAULT).empty());
  std::puts("arrival checks: OK");
}

void playback() {
  const size_t from = writes.size();
  Path::Queue q;
  q.start = now() + 2000;
  q.segments = {{3000, 0, 0, 1000, -500, 1000, -500},
                hold({1000, -500}, 1000),
                {3000, 1000, -500, 0, 0, 0, 0}};
  const auto ack = as<Packet::SegmentsAck>(segments(0, 0, q.start, q.segments));
  CHECK(ack.lane == 0 && ack.playing_seq == 0 && ack.tail_seq == 3 &&
        ack.free == L::LANE_SEGMENTS - 3);
  CHECK(ack.x == 0 && ack.y == 0);
  const auto queued = lane(0);
  CHECK(queued.x == 0 && queued.y == 0);
  run(q.end() - now() + 500);
  matches(q, 0, from, 1.0);
  bounded(from);
  CHECK(output(0) == (Dac::Point{0, 0}));
  CHECK(output(1) == (Dac::Point{0, 0}));
  // Both mirrors are written in every paired update.
  for (size_t i = from; i + 1 < writes.size(); i += 2)
    CHECK(writes[i].lane == 0 && writes[i + 1].lane == 1 &&
          writes[i].at == writes[i + 1].at);
  const auto s = lane(0);
  CHECK(s.playing_seq == 3 && s.tail_seq == 3 && s.flags == 0);
  CHECK(pushes(Protocol::FAULT).empty());
  std::puts("playback matches the queued cubics, paired writes: OK");
}

void gaps() {
  // Idle lane: first_seq below tail is history.
  CHECK(append(0, 2, now() + 1000, {hold({0, 0}, 100)}) == Status::Late);
  const uint64_t t = now() + 2000;
  CHECK(append(0, 3, t, {hold({0, 0}, 5000)}) == Status::Ok);
  CHECK(append(0, 4, t + 4999, {hold({0, 0}, 100)}) == Status::Gap);
  CHECK(append(0, 4, t + 5001, {hold({0, 0}, 100)}) == Status::Gap);
  CHECK(append(0, 5, t + 5000, {hold({0, 0}, 100)}) == Status::Gap);
  CHECK(append(0, 4, t + 5000, {hold({0, 0}, 100)}) == Status::Ok);
  run(t + 5200 - now());
  std::puts("sequence and time gaps: OK");
}

void full() {
  auto s = lane(1);
  uint32_t seq = s.tail_seq;
  uint64_t t = now() + 10'000;
  Segments packet(L::SEGMENTS_PER_PACKET, hold({0, 0}, 50'000));
  for (unsigned i = 0; i < L::LANE_SEGMENTS / L::SEGMENTS_PER_PACKET; i++) {
    CHECK(append(1, seq, t, packet) == Status::Ok);
    seq += L::SEGMENTS_PER_PACKET;
    t += uint64_t(L::SEGMENTS_PER_PACKET) * 50'000;
  }
  CHECK(lane(1).free == 0);
  CHECK(append(1, seq, t, {hold({0, 0}, 100)}) == Status::Full);
  CHECK(status(halt()) == Status::Ok);
  s = lane(1);
  CHECK(s.playing_seq == s.tail_seq && s.free == L::LANE_SEGMENTS);
  std::puts("full ring and HALT of a waiting lane: OK");
}

// A queue of the swing path, then a replacement spliced at `position`
// segments after the one playing (0 = the next one).
void replaceAt(unsigned position) {
  constexpr uint16_t T = 2000;
  constexpr unsigned N = 10;
  const auto held = output(0);
  const auto f = fromHeld(Path::swing(2000, N * T), 0);
  const uint32_t first = lane(0).tail_seq;
  Path::Queue q;
  q.p0 = {double(held.x), double(held.y)};
  q.start = now() + 1000;
  q.segments = Path::cut(f, 0, N, T);
  CHECK(append(0, first, q.start, q.segments) == Status::Ok);
  // Into segment 3; replace from 4 + position.
  run(q.start + 3 * T + T / 2 - now());
  CHECK(lane(0).playing_seq == first + 3);
  const unsigned keep = 4 + position;
  const double ts = keep * double(T);
  auto g = [&](double t, Path::Point &p, Path::Point &v) {
    f(t, p, v);
    const double w = 2 * M_PI / 4000, B = 300, u = t - ts;
    p.y += B * (1 - std::cos(w * u));
    v.y += B * w * std::sin(w * u);
  };
  const auto more = Path::cut(g, ts, N - keep, T);
  const size_t from = writes.size();
  CHECK(append(0, first + keep, q.start + uint64_t(ts), more) == Status::Ok);
  q.replace(keep, more);
  run(q.end() - now() + 300);
  matches(q, 0, from, 1.0);
  bounded(from);
  const auto s = lane(0);
  CHECK(s.playing_seq == first + N && s.tail_seq == first + N);
}

void replacement() {
  for (unsigned position = 0; position < 6; position++) replaceAt(position);
  // Appending at the tail is the same operation.
  constexpr uint16_t T = 2000;
  const auto f = fromHeld(Path::swing(1500, 6 * T), 0);
  const uint32_t first = lane(0).tail_seq;
  const uint64_t start = now() + 1000;
  const auto all = Path::cut(f, 0, 6, T);
  CHECK(append(0, first, start, Segments(all.begin(), all.begin() + 3)) ==
        Status::Ok);
  run(start + T - now());
  CHECK(append(0, first + 3, start + 3 * T,
               Segments(all.begin() + 3, all.end())) == Status::Ok);
  // The playing segment, and a splice inside the lead, are refused.
  CHECK(append(0, first + 1, start + T, Segments(all.begin() + 1, all.end())) ==
        Status::Late);
  run(start + 2 * T - 150 - now());
  CHECK(lane(0).playing_seq == first + 1);
  CHECK(append(0, first + 2, start + 2 * T,
               Segments(all.begin() + 2, all.end())) == Status::Late);
  run(start + 6 * T - now() + 300);
  CHECK(lane(0).playing_seq == first + 6);
  CHECK(pushes(Protocol::FAULT).empty());
  std::puts("replacement at every queue position, refused inside the lead: OK");
}

void underrun() {
  constexpr uint16_t T = 2000;
  // Half a swing period: ends at the far end at rest. Silent.
  const auto held0 = output(0);
  auto f = fromHeld(Path::swing(2000, 8 * T), 0);
  uint32_t first = lane(0).tail_seq;
  uint64_t start = now() + 1000;
  CHECK(append(0, first, start, Path::cut(f, 0, 4, T)) == Status::Ok);
  run(start + 4 * T - now() + 2000);
  CHECK(pushes(Protocol::FAULT).empty());
  CHECK(output(0) == (Dac::Point{int16_t(held0.x + 4000),
                                 int16_t(held0.y - 2000)}));
  // A quarter period further ends moving at full speed.
  first = lane(0).tail_seq;
  start = now() + 1000;
  const auto quarter = Path::cut(f, 4 * T, 2, T);
  const auto ack = as<Packet::SegmentsAck>(segments(0, first, start, quarter));
  CHECK(ack.x == quarter.back().p3x && ack.y == quarter.back().p3y);
  const size_t from = writes.size();
  run(start + 2 * T - now() + 100);
  auto s = lane(0);
  CHECK(s.flags & Packet::LANE_BRAKING);
  const Dac::Point rest = pose(s);
  CHECK(rest.x < quarter.back().p3x);
  CHECK(append(0, s.tail_seq, now() + 1000, {hold({0, 0}, 100)}) ==
        Status::Busy);
  run(5000);
  s = lane(0);
  CHECK(s.flags == 0 && s.playing_seq == s.tail_seq &&
        s.tail_seq == first + 2);
  bounded(from);
  // The brake stays within the acceleration cap: the per-tick velocity
  // change is at most the cap over one tick, plus rounding.
  std::vector<double> xs;
  for (size_t i = from; i < writes.size(); i++)
    if (writes[i].lane == 0 && writes[i].at > start + 2 * T) xs.push_back(writes[i].d.x);
  CHECK(xs.size() > 10);
  const double cap = L::ACCELERATION_D_PER_MS2 / 1e6 * L::TICK_US * L::TICK_US;
  for (size_t i = 2; i < xs.size(); i++)
    CHECK(std::fabs(xs[i] - 2 * xs[i - 1] + xs[i - 2]) <= cap + 2);
  const auto faults = pushes(Protocol::FAULT);
  CHECK(faults.size() == 1);
  const auto fault = as<Packet::Fault>(faults[0].packet);
  CHECK(fault.kind == uint8_t(Packet::FaultKind::Underrun) && fault.lane == 0 &&
        fault.count == 1 && fault.seq == first + 1 && fault.at == start + 2 * T);
  CHECK(fault.value < -700 && fault.value > -850); // d/ms, moving back
  resumesFrom(0, rest);
  std::puts("underrun at rest silent, moving brakes with one fault: OK");
}

void halting() {
  constexpr uint16_t T = 2000;
  const auto g = fromHeld(Path::swing(2000, 10 * T), 0);
  const uint32_t first = lane(0).tail_seq;
  const uint64_t start = now() + 1000;
  CHECK(append(0, first, start, Path::cut(g, 0, 10, T)) == Status::Ok);
  run(start + 2 * T + 700 - now());
  const size_t from = writes.size();
  const auto moving = output(0);
  const auto idle = output(1);
  const auto ack = as<Packet::HaltAck>(halt());
  CHECK(ack.tail_seq[0] == first + 2);
  const Dac::Point rest{ack.x[0], ack.y[0]};
  CHECK(!(rest == moving));
  CHECK(ack.x[1] == idle.x && ack.y[1] == idle.y);
  auto s = lane(0);
  CHECK(s.playing_seq == first + 2 && s.tail_seq == first + 2);
  CHECK(s.flags & Packet::LANE_BRAKING);
  CHECK(pose(s) == rest);
  run(5000);
  bounded(from);
  s = lane(0);
  CHECK(s.flags == 0 && s.free == L::LANE_SEGMENTS);
  CHECK(pushes(Protocol::FAULT).empty());
  resumesFrom(0, rest);
  std::puts("HALT brakes to the reported pose and drops the queue: OK");
}

Protocol::RawPacket repeat(uint8_t lane, uint32_t first, uint64_t start, uint16_t back, uint16_t count) {
  return await(set(Protocol::REPEAT, Packet::Repeat{{}, lane, first, start, back, count}));
}

// A lap of 10 segments of 500 µs on `lane`, drawn once, then only repeated.
struct Laps {
  static constexpr uint16_t T = 500, N = 10;
  static constexpr uint32_t PERIOD = uint32_t(T) * N;
  uint8_t index;
  uint32_t first, tail;
  uint64_t start, end;

  explicit Laps(uint8_t index, double amplitude = 300) : index(index) {
    first = lane(index).tail_seq;
    // On a tick, so every lap is sampled alike.
    start = tickOf(now() + 2000);
    CHECK(append(index, first, start, Path::cut(fromHeld(Path::swing(amplitude, PERIOD), index), 0, N, T)) ==
          Status::Ok);
    tail = first + N;
    end = start + PERIOD;
  }
  Protocol::RawPacket grant(uint16_t segments) {
    const auto reply = repeat(index, tail, end, N, segments);
    if (status(reply) == Status::Ok) {
      tail += segments;
      end += uint64_t(segments) * T;
    }
    return reply;
  }
};

void repeating() {
  // More laps than the ring holds, granted a few at a time: each is written
  // as the first was, to the bit, and its segments are numbered on.
  const char *asked = std::getenv("LAPS");
  const unsigned LAPS = asked ? unsigned(std::atoi(asked)) : 1000;
  Laps l(0);
  CHECK(l.tail < L::LANE_SEGMENTS);
  const uint32_t before = lane(0).tail_seq - Laps::N;
  // A tick that changes nothing may go unwritten: what the lane holds counts.
  std::map<size_t, Dac::Point> lap;
  size_t from = writes.size();
  unsigned done = 0, compared = 0;
  while (done < LAPS) {
    while (l.end < now() + 100'000 && l.tail < l.first + LAPS * Laps::N) {
      const auto reply = l.grant(uint16_t(std::min<uint32_t>(170, l.first + LAPS * Laps::N - l.tail)));
      CHECK(status(reply) == Status::Ok);
      const auto ack = as<Packet::SegmentsAck>(reply);
      CHECK(ack.tail_seq == l.tail && ack.tail_seq - ack.playing_seq + ack.free == L::LANE_SEGMENTS);
    }
    run(50'000);
    for (; from < writes.size() && writes[from].at < l.start + uint64_t(LAPS) * Laps::PERIOD; from++) {
      const auto &w = writes[from];
      if (w.lane != 0 || tickOf(w.at) < l.start)
        continue;
      const uint64_t into = tickOf(w.at) - l.start;
      done = unsigned(into / Laps::PERIOD) + 1;
      const size_t k = size_t(into % Laps::PERIOD / L::TICK_US);
      if (into < 2 * Laps::PERIOD) {
        lap.emplace(k, w.d);
      } else {
        CHECK(lap.count(k) && lap[k] == w.d);
        compared++;
      }
    }
  }
  run(5000);
  CHECK(compared > 0 && compared >= (LAPS - 2) * (lap.size() - 1));
  CHECK(lane(0).tail_seq == before + LAPS * Laps::N && lane(0).flags == 0);
  CHECK(pushes(Protocol::FAULT).empty());
  std::printf("%u laps repeated to the bit, %u writes compared: OK\n", LAPS, compared);
}

void repeatRefusals() {
  Laps l(0);
  CHECK(status(repeat(0, l.tail, l.end, 0, 1)) == Status::Malformed);
  CHECK(status(repeat(0, l.tail, l.end, 1, 0)) == Status::Malformed);
  CHECK(status(repeat(0, l.tail, l.end, 1, L::REPEATS_PER_PACKET + 1)) == Status::Malformed);
  CHECK(status(repeat(2, l.tail, l.end, 1, 1)) == Status::Malformed);
  // Behind a packet that never came, and off by a microsecond.
  CHECK(status(repeat(0, l.tail + 1, l.end + Laps::T, Laps::N, 1)) == Status::Gap);
  CHECK(status(repeat(0, l.tail, l.end + 1, Laps::N, 1)) == Status::Gap);
  // From the middle of a swing onto its end: checked as a segment sent there.
  CHECK(status(repeat(0, l.tail, l.end, Laps::N - 2, 1)) == Status::Slew);
  CHECK(lane(0).tail_seq == l.tail);
  // Longer than the period it repeats, it repeats itself.
  CHECK(status(l.grant(3 * Laps::N)) == Status::Ok);
  // A replacement cuts the laps anywhere, as it cuts any queue.
  run(l.start + Laps::PERIOD * 3 / 2 - now());
  const uint32_t cut = l.first + 2 * Laps::N;
  const Dac::Point rest = pose(lane(0));
  CHECK(append(0, cut, l.start + 2 * Laps::PERIOD, {hold(rest, 1000)}) == Status::Ok);
  // What it cut is gone, what it kept can be repeated.
  CHECK(status(repeat(0, cut + 1, l.start + 2 * Laps::PERIOD + 1000, 1 + Laps::N, Laps::N)) == Status::Ok);
  run(3 * Laps::PERIOD + 3000);
  auto s = lane(0);
  CHECK(s.playing_seq == s.tail_seq && s.tail_seq == cut + 1 + Laps::N && s.flags == 0);
  CHECK(output(0) == rest);
  CHECK(pushes(Protocol::FAULT).empty());
  // Nothing from before the drivers were last enabled, nor from further back
  // than the ring.
  enable(false);
  enable(true);
  CHECK(status(repeat(0, s.tail_seq, now() + 1000, 1, 1)) == Status::Gap);
  std::puts("repeats refused by name, cut and continued like any segments: OK");
}

// A host that stops granting leaves the lane its brake: it runs to the end of
// the laps granted, not on.
void repeatRunsOut() {
  Laps l(0);
  CHECK(status(l.grant(2 * Laps::N + 3)) == Status::Ok);
  run(l.end - now() - 100);
  CHECK(pushes(Protocol::FAULT).empty());
  run(200);
  CHECK(lane(0).flags & Packet::LANE_BRAKING);
  const Dac::Point rest = pose(lane(0));
  run(5000);
  const auto faults = pushes(Protocol::FAULT);
  CHECK(faults.size() == 1);
  const auto fault = as<Packet::Fault>(faults[0].packet);
  CHECK(fault.kind == uint8_t(Packet::FaultKind::Underrun) && fault.at == l.end && fault.seq == l.tail - 1);
  resumesFrom(0, rest);
  std::puts("the last lap granted ends in the underrun brake: OK");
}

// Laps repeated on one lane are written, tick for tick, as the same laps sent
// segment by segment on the other: `n` segments of `T` µs a lap. Both start at
// one pose, for the evaluation rounds in single precision.
void repeatsAsStreamed(unsigned n, uint16_t T, double amplitude, unsigned laps) {
  enable(false);
  enable(true);
  const uint64_t period = uint64_t(n) * T;
  const uint32_t first[2] = {lane(0).tail_seq, lane(1).tail_seq};
  const Dac::Point held = output(0);
  CHECK(output(1) == held);
  const uint64_t start = now() + 20'000;
  const Segments lap[2] = {Path::cut(fromHeld(Path::swing(amplitude, double(period)), 0), 0, n, T),
                           Path::cut(fromHeld(Path::swing(amplitude, double(period)), 1), 0, n, T)};
  const size_t total = size_t(n) * laps;
  size_t sent[2] = {0, 0}, from = writes.size(), compared = 0, moved = 0;
  uint32_t packets[2] = {0, 0};
  while (now() < start + total * T + 1000) {
    for (uint8_t e = 0; e < 2; e++)
      while (sent[e] < total && start + sent[e] * T < now() + 150'000) {
        const uint64_t at = start + sent[e] * T;
        if (e == 0 && sent[e] >= n) {
          const auto count = uint16_t(std::min<size_t>(L::REPEATS_PER_PACKET, total - sent[e]));
          CHECK(status(repeat(e, first[e] + uint32_t(sent[e]), at, uint16_t(n), count)) == Status::Ok);
          sent[e] += count;
        } else {
          const size_t k = sent[e] % n, count = std::min<size_t>(L::SEGMENTS_PER_PACKET, n - k);
          CHECK(append(e, first[e] + uint32_t(sent[e]), at,
                       Segments(lap[e].begin() + long(k), lap[e].begin() + long(k + count))) == Status::Ok);
          sent[e] += count;
        }
        packets[e]++;
      }
    run(20'000);
    Dac::Point left{};
    for (; from < writes.size(); from++) {
      const auto &w = writes[from];
      if (w.lane == 0) {
        left = w.d;
        continue;
      }
      CHECK(w.d == left);
      compared++;
      moved += w.d.x != held.x;
    }
  }
  CHECK(compared > total * T / L::TICK_US / 2 && moved > compared / 2);
  CHECK(output(0) == held && output(1) == held);
  CHECK(pushes(Protocol::FAULT).empty());
  std::printf("%u laps of %u segments of %u us repeated (%u packets) as streamed (%u), %zu ticks compared: OK\n",
              laps, n, unsigned(T), packets[0], packets[1], compared);
}

// Whatever a host asks to have repeated, behind brakes, halts and
// replacements, is refused by name or moves without a step.
void repeatsNeverStep() {
  constexpr uint16_t T = 500;
  uint32_t random = 7;
  const auto below = [&](uint32_t n) {
    random = random * 1664525u + 1013904223u;
    return (random >> 8) % n;
  };
  enable(false);
  enable(true);
  std::map<uint32_t, uint64_t> startOf;
  uint64_t end = 0;
  std::map<Status, unsigned> answers;
  const size_t from = writes.size();
  size_t seen = from;
  Dac::Point last = output(0);
  for (unsigned k = 0; k < 20'000; k++) {
    const auto s = lane(0);
    const bool rests = s.playing_seq == s.tail_seq;
    switch (const unsigned op = below(16); op) {
    case 0:
    case 1:
      if (rests && !s.flags) {
        end = now() + 600 + below(1000);
        const unsigned n = 6 + below(10);
        const auto cut = Path::cut(fromHeld(Path::swing(100 + below(200), 5000), 0), 0, n, T);
        if (append(0, s.tail_seq, end, cut) == Status::Ok)
          for (unsigned i = 0; i < n; i++, end += T) startOf[s.tail_seq + i] = end;
      }
      break;
    case 2:
      if (!below(4)) halt();
      break;
    case 3:
      run(below(8000));
      break;
    default: {
      // Half of them as a host means them, the rest off in any field.
      const bool sane = below(2);
      const uint32_t first = sane || below(2) ? s.tail_seq : s.playing_seq + below(60) - 4;
      const auto known = startOf.find(first);
      const uint64_t at = rests ? now() + 600 : first == s.tail_seq || known == startOf.end() ? end : known->second;
      const uint32_t back = sane ? 10 : below(8) ? 1 + below(40) : below(65536);
      const uint32_t count = sane || below(8) ? 1 + below(40) : below(65536);
      const auto reply = status(repeat(uint8_t(sane || below(8) ? 0 : 2), first,
                                       sane || below(4) ? at : at + below(2000) - 1000, uint16_t(back), uint16_t(count)));
      answers[reply]++;
      if (reply == Status::Ok) {
        end = at;
        for (uint32_t i = 0; i < count; i++, end += T) startOf[first + i] = end;
      }
      run(below(600));
      break;
    }
    }
    for (; seen < writes.size(); seen++)
      if (const auto &w = writes[seen]; w.lane == 0) {
        CHECK(std::abs(w.d.x - last.x) <= int(L::STEP_PER_TICK_D) && std::abs(w.d.y - last.y) <= int(L::STEP_PER_TICK_D));
        last = w.d;
      }
  }
  halt();
  run(10'000);
  pushes(Protocol::FAULT);
  enable(false);
  enable(true);
  std::string told;
  for (const auto &[answer, n] : answers) told += " " + std::to_string(int(answer)) + ":" + std::to_string(n);
  std::printf("20000 repeats and halts at random, none steps (answers%s): OK\n", told.c_str());
  CHECK(answers[Status::Ok] > 500 && answers[Status::Gap] > 100 && answers[Status::Malformed] > 100);
}

// Segments on both sides of a brake do not join: the one behind it was
// admitted from the pose the brake came to rest at.
void repeatAcrossBrake() {
  for (const bool halted : {true, false}) {
    Laps l(0);
    run(l.start + (halted ? 5 * Laps::T : Laps::PERIOD) + 100 - now());
    if (halted)
      CHECK(status(halt()) == Status::Ok);
    run(5000);
    auto s = lane(0);
    CHECK(s.playing_seq == s.tail_seq);
    const uint32_t first = s.tail_seq;
    const uint64_t start = now() + 1000;
    const auto again = Path::cut(fromHeld(Path::swing(300, Laps::PERIOD), 0), 0, Laps::N, Laps::T);
    CHECK(append(0, first, start, again) == Status::Ok);
    const uint64_t end = start + Laps::PERIOD;
    CHECK(status(repeat(0, first + Laps::N, end, Laps::N + 1, 1)) == Status::Gap);
    CHECK(status(repeat(0, first + Laps::N, end, 2 * Laps::N, 2 * Laps::N)) == Status::Gap);
    CHECK(status(repeat(0, first + Laps::N, end, Laps::N, Laps::N)) == Status::Ok);
    run(end + Laps::PERIOD + 1000 - now());
    CHECK(lane(0).flags == 0 && pushes(Protocol::FAULT).empty());
  }
  // Nor do the last segment before a brake and the first one repeated, though
  // the lane came to rest where that one starts.
  const uint32_t first = lane(0).tail_seq;
  const uint64_t start = now() + 1000;
  auto most = Path::cut(fromHeld(Path::swing(300, Laps::PERIOD), 0), 0, Laps::N, Laps::T);
  most.pop_back();
  CHECK(append(0, first, start, most) == Status::Ok);
  run(start + Laps::PERIOD + 5000 - now());
  CHECK(pushes(Protocol::FAULT).size() == 1);
  const auto s = lane(0);
  CHECK(s.playing_seq == s.tail_seq && s.tail_seq == first + most.size());
  CHECK(status(repeat(0, s.tail_seq, now() + 1000, uint16_t(most.size()), uint16_t(2 * most.size()))) == Status::Gap);
  std::puts("nothing is repeated from before the lane last started from rest: OK");
}

void lateTick() {
  constexpr uint16_t T = 2000;
  const auto g = fromHeld(Path::swing(2000, 10 * T), 0);
  const uint32_t first = lane(0).tail_seq;
  const uint64_t start = now() + 1000;
  CHECK(append(0, first, start, Path::cut(g, 0, 10, T)) == Status::Ok);
  run(start + 2 * T + 700 - now());
  const auto moving = output(0);
  noInterrupts();
  Sim::advanceNs(300'000);
  interrupts();
  auto s = lane(0);
  CHECK(s.flags & Packet::LANE_BRAKING);
  const Dac::Point rest = pose(s);
  CHECK(!(rest == moving));
  run(5000);
  bool late = false;
  for (auto &p : pushes(Protocol::FAULT))
    late |= as<Packet::Fault>(p.packet).kind ==
            uint8_t(Packet::FaultKind::LateTick);
  CHECK(late);
  s = lane(0);
  CHECK(s.playing_seq == s.tail_seq && s.free == L::LANE_SEGMENTS);
  resumesFrom(0, rest);
  std::puts("LateTick brakes to the reported pose: OK");
}

void reenable() {
  constexpr uint16_t T = 2000;
  const uint32_t first = lane(0).tail_seq;
  const uint64_t start = now() + 1000;
  const auto out = Path::cut(fromHeld(Path::swing(1500, 4 * T), 0), 0, 2, T);
  CHECK(append(0, first, start, out) == Status::Ok);
  run(start + 2 * T - now() + 300);
  CHECK(!(output(0) == (Dac::Point{0, 0})));
  enable(false);
  enable(true);
  resumesFrom(0, {0, 0});
  resumesFrom(1, {0, 0});
  std::puts("disable and enable rest on d = 0: OK");
}

} // namespace

int main() {
  boot();
  const auto version = as<Packet::Version>(await(get(Protocol::VERSION)));
  CHECK(version.major == 4 && version.minor == 5 && version.patch == 0);
  arrival();
  playback();
  gaps();
  full();
  replacement();
  underrun();
  halting();
  repeating();
  repeatRefusals();
  repeatRunsOut();
  repeatAcrossBrake();
  repeatsAsStreamed(10, 500, 300, std::getenv("LAPS") ? 10'000 : 500);
  repeatsAsStreamed(10, 507, 300, std::getenv("LAPS") ? 10'000 : 500);
  repeatsAsStreamed(1283, 397, 2000, std::getenv("LAPS") ? 100 : 4);
  repeatsNeverStep();
  lateTick();
  reenable();
}
