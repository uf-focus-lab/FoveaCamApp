// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Whatever a host asks to have repeated, in either profile, is refused by name
// or plays without a step. A model keeps every segment the controller took and
// judges each against the one it follows, by the caps of the profile; the guard
// clamps nothing. In the baseline profile the guard hides a step from the DAC,
// in the lifted one it lets a slow enough one through: the model tells both.
// ROUNDS=<n> (default 10000) and SEED=<n> choose.
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <map>
#include <string>

#include <Arduino.h>

#include <Motion/Check.h>

#include "../firmware/include/Guard.h"
#include "../firmware/include/Store.h"
#include "fw-sim/bench.h"
#include "fw-sim/path.h"
#include "fw-sim/records.h"
#include "fw-sim/sim.h"

using namespace Bench;
using Calibration::Subject;
using Packet::FaultKind;
using Packet::Profile;

namespace {

unsigned asked(const char *variable, unsigned otherwise) {
  const char *value = std::getenv(variable);
  return value ? unsigned(std::atoi(value)) : otherwise;
}

Motion::Segment shared(const Packet::Segment &s) {
  return {s.duration_us, s.p1x, s.p1y, s.p2x, s.p2y, s.p3x, s.p3y};
}

// The left lane's queue as its replies tell it.
struct Model {
  struct Item {
    Packet::Segment segment;
    uint64_t start;
  };
  std::map<uint32_t, Item> taken;
  uint32_t written = 0;

  uint64_t endOf(uint32_t seq) const {
    const Item &i = taken.at(seq);
    return i.start + i.segment.duration_us;
  }
  // The controller took `items` from `first` on; `rests`: from the pose held.
  void take(uint32_t first, uint64_t start, const Segments &items, bool rests, Dac::Point held) {
    Motion::Point16 p0{held.x, held.y};
    Motion::Join join;
    if (!rests) {
      const Packet::Segment &before = taken.at(first - 1).segment;
      p0 = {before.p3x, before.p3y};
      join = Motion::Join::after(shared(before));
      CHECK(start == endOf(first - 1));
    }
    std::vector<Motion::Segment> checked;
    for (const auto &s : items) checked.push_back(shared(s));
    CHECK(Motion::checkAll(Guard::limits(0), p0, join, checked.data(), unsigned(checked.size()), nullptr) ==
          Motion::Verdict::Ok);
    taken.erase(taken.lower_bound(first), taken.end());
    for (uint32_t i = 0; i < items.size(); start += items[i].duration_us, i++) taken[first + i] = {items[i], start};
    written = std::max(written, first + uint32_t(items.size()));
  }
};

class Adversary {
public:
  Adversary(Profile profile, uint32_t seed) : profile_(profile), random_(seed) { restart(); }

  void round() {
    const auto s = state().lanes[0];
    const bool rests = s.playing_seq == s.tail_seq;
    switch (below(40)) {
    case 0: case 1: case 2: case 3:
      if (rests && !s.flags) start();
      break;
    case 4:
      if (!below(3)) halt();
      break;
    case 5: case 6: case 7:
      run(below(8000));
      break;
    // SEGMENTS behind and between repeats, and in place of some.
    case 8: case 9: case 10: case 11:
      append(s, choose(s));
      break;
    // Both requests for the same segments, in either order.
    case 12: case 13: {
      const uint32_t first = choose(s);
      if (below(2)) append(s, first);
      repeat(0, first, startOf(first), lap_, 1 + below(40));
      append(s, first);
      break;
    }
    case 14:
      if (!below(60)) leaseEnds();
      break;
    case 15:
      if (!below(40)) retention();
      break;
    case 16:
      if (rests && !s.flags) braked();
      break;
    default: wild(s, rests); break;
    }
    run(below(600));
    judge();
  }

  void finish() {
    halt();
    run(10'000);
    judge();
    enable(false);
    std::string told;
    for (const auto &[answer, n] : answers_) told += " " + std::to_string(int(answer)) + ":" + std::to_string(n);
    std::printf("%s: repeats by answer%s; %u SEGMENTS among them, %u leases ended, %u at the ring's end, %u behind a brake: OK\n",
                profile_ == Profile::Lifted ? "lifted" : "baseline", told.c_str(), appended_, leases_, retained_, brakes_);
    CHECK(answers_[Status::Ok] > 300 && answers_[Status::Gap] > 100 && answers_[Status::Malformed] > 100);
    CHECK(appended_ > 100 && leases_ > 0 && retained_ > 0 && brakes_ > 0);
  }

private:
  uint32_t below(uint32_t n) {
    random_ = random_ * 1664525u + 1013904223u;
    return (random_ >> 8) % n;
  }

  void restart() {
    enable(false);
    CHECK(enable(true, profile_).profile == uint8_t(profile_));
    model_ = {};
    model_.written = state().lanes[0].tail_seq;
    seen_ = writes.size();
    last_ = output(0);
  }

  // A swing from rest, whole or cut off while it moves. It begins in the
  // middle: near the range's edge the lifted guard clamps some motion the
  // arrival check takes, however it was sent.
  void start() {
    if (const auto at = output(0); std::max(std::abs(at.x), std::abs(at.y)) > 4000) {
      const uint16_t back = 30'000;
      if (send(state().lanes[0].tail_seq, now() + 1000, {cubic(at, {0, 0}, back)}) == Status::Ok) run(back + 2000);
      return;
    }
    T_ = below(3) ? 500 : 2000;
    lap_ = 10;
    const auto held = output(0);
    const auto swing = Path::swing(100 + below(1000), 10.0 * T_);
    const auto moved = [=](double t, Path::Point &p, Path::Point &v) {
      swing(t, p, v);
      p.x += held.x, p.y += held.y;
    };
    send(state().lanes[0].tail_seq, now() + 600 + below(1000), Path::cut(moved, 0, below(2) ? 10 : 1 + below(15), T_));
  }

  // A lap that breaks off on its way back and brakes to rest where it began:
  // it follows from there, and its first segment does not join its last, with
  // or without a rest sent between them. The first time tells how far the brake goes.
  void braked() {
    const int16_t out = int16_t(output(0).x > 0 ? -1000 : 1000), home = int16_t(-out / 2);
    const float v = (0.05f + 0.05f * below(6)) * (out > 0 ? -1 : 1);
    int brake = 0;
    for (unsigned k = 0; k < 2; k++) {
      const auto s = state().lanes[0];
      const Dac::Point from = output(0);
      const Dac::Point last{int16_t(from.x - brake), from.y};
      const Dac::Point far{int16_t(k ? last.x - home : from.x + out), from.y};
      const Dac::Point end{int16_t(far.x + home), from.y};
      if (send(s.tail_seq, now() + 1000, {cubic(from, far, 3000), cubic(far, end, 3000, 0, 0, v)}) != Status::Ok) return;
      run(20'000);
      brake = output(0).x - end.x;
    }
    brakes_++;
    const uint32_t first = state().lanes[0].tail_seq;
    const uint64_t at = now() + 1000;
    if (below(2)) {
      repeat(0, first, at, 2, 4);
    } else if (send(first, at, {hold(output(0), 3000)}) == Status::Ok) {
      repeat(0, first + 1, at + 3000, 3, 3);
    }
  }

  // Where a request may begin: the end of the queue or inside it.
  uint32_t choose(const Packet::LaneStatus &s) {
    return below(2) || s.playing_seq == s.tail_seq ? s.tail_seq : s.playing_seq + 1 + below(s.tail_seq - s.playing_seq);
  }
  uint64_t startOf(uint32_t first) {
    const auto it = model_.taken.find(first - 1);
    return first && it != model_.taken.end() && state().lanes[0].playing_seq < first ? model_.endOf(first - 1) : now() + 600;
  }

  // What the queue would play before `first`, brought to rest and, by half,
  // moved on towards the middle.
  void append(const Packet::LaneStatus &, uint32_t first) {
    const auto it = model_.taken.find(first - 1);
    if (!first || it == model_.taken.end() || state().lanes[0].playing_seq >= first) return;
    const Packet::Segment &b = it->second.segment;
    const float vx = 3.0f * float(b.p3x - b.p2x) / b.duration_us, vy = 3.0f * float(b.p3y - b.p2y) / b.duration_us;
    const Dac::Point from{b.p3x, b.p3y};
    const Dac::Point to{int16_t(std::lround(from.x + vx * 1000)), int16_t(std::lround(from.y + vy * 1000))};
    Segments items{cubic(from, to, 3000, vx, vy)};
    const auto home = [](int16_t v) { return int16_t(v - std::min(200, std::max(-200, int(v)))); };
    if (below(2)) items.push_back(cubic(to, {home(to.x), home(to.y)}, 3000));
    appended_ += send(first, model_.endOf(first - 1), items) == Status::Ok;
  }

  Status send(uint32_t first, uint64_t at, const Segments &items) {
    const Dac::Point held = output(0);
    const bool rests = state().lanes[0].playing_seq == first;
    const Status reply = status(segments(0, first, at, items));
    if (reply == Status::Ok) model_.take(first, at, items, rests, held);
    return reply;
  }

  Status repeat(uint8_t lane, uint32_t first, uint64_t at, uint32_t back, uint32_t count) {
    const Dac::Point held = output(0);
    const bool rests = state().lanes[0].playing_seq == first;
    const Status reply =
        status(await(set(Protocol::REPEAT, Packet::Repeat{{}, lane, first, at, uint16_t(back), uint16_t(count)})));
    answers_[reply]++;
    if (reply != Status::Ok) return reply;
    CHECK(lane == 0 && back >= 1 && count >= 1 && count <= L::REPEATS_PER_PACKET);
    // Its segments are still in the ring.
    CHECK(first >= back && first - back + L::LANE_SEGMENTS >= model_.written);
    Segments items;
    for (uint32_t i = 0; i < count; i++)
      items.push_back(i < back ? model_.taken.at(first + i - back).segment : items[i - back]);
    model_.take(first, at, items, rests, held);
    return reply;
  }

  // Half of them as a host means them, the rest off in any field.
  void wild(const Packet::LaneStatus &s, bool rests) {
    const bool sane = below(2);
    const uint32_t first = sane || below(2) ? s.tail_seq : s.playing_seq + below(60) - 4;
    uint64_t at = rests ? now() + 600 : startOf(first);
    uint32_t back = lap_, count = 1 + below(40);
    if (!sane) {
      const uint64_t starts[] = {at, at + below(2000) - 1000, 0, now() - below(1'000'000), now() + 1'000'000'000'000, UINT64_MAX};
      at = starts[below(6)];
      const uint32_t backs[] = {1 + below(40), 1, 0, L::LANE_SEGMENTS, L::LANE_SEGMENTS + 1u, below(65536), s.tail_seq - s.playing_seq};
      back = backs[below(7)];
      const uint32_t counts[] = {count, count, back + 1 + below(20), 0, L::REPEATS_PER_PACKET, L::REPEATS_PER_PACKET + 1u, 65535};
      count = counts[below(7)];
    }
    repeat(uint8_t(sane || below(8) ? 0 : 2), first, at, back, count);
  }

  // A loop granted for longer than the lease, by a host that says no more.
  void leaseEnds() {
    if (!laps(3'600'000, 2000)) return;
    run(L::LEASE_US + 200'000);
    judge();
    CHECK(!state().enabled && output(0).x == output(1).x);
    leases_++;
    restart();
  }

  // Around the oldest segment the ring still holds, some of it dropped from
  // the queue again.
  void retention() {
    if (!laps(2'100'000, 500)) return;
    for (unsigned k = 0; k < 12; k++) {
      const auto s = state().lanes[0];
      const uint32_t first = choose(s), oldest = model_.written - L::LANE_SEGMENTS;
      const Status reply = repeat(0, first, startOf(first), first - oldest + below(3) - 1, 1 + below(3));
      retained_ += reply == Status::Ok || reply == Status::Gap;
      run(2000);
    }
  }

  // Laps of 10 segments of `T` µs from rest, granted for `us` and past the
  // ring's end.
  bool laps(uint64_t us, uint16_t T) {
    halt();
    run(20'000);
    judge();
    const auto swing = Path::swing(200, 10.0 * T);
    const auto held = output(0);
    const auto moved = [=](double t, Path::Point &p, Path::Point &v) {
      swing(t, p, v);
      p.x += held.x, p.y += held.y;
    };
    T_ = T, lap_ = 10;
    const uint32_t first = state().lanes[0].tail_seq;
    const uint64_t begin = now() + 1000;
    if (send(first, begin, Path::cut(moved, 0, 10, T)) != Status::Ok) return false;
    const uint32_t total = T == 500 ? 4400 : uint32_t(us / T);
    for (uint32_t sent = 10; sent < total;) {
      const Status reply = repeat(0, first + sent, begin + uint64_t(sent) * T, 10, 250);
      if (reply == Status::Full) {
        run(20'000);
        continue;
      }
      CHECK(reply == Status::Ok);
      sent += 250;
    }
    return true;
  }

  // Nothing clamped, late or stepped since.
  void judge() {
    for (const auto &r : pushes(Protocol::FAULT)) {
      const auto f = as<Packet::Fault>(r.packet);
      if (FaultKind(f.kind) != FaultKind::Underrun)
        std::fprintf(stderr, "fault %u of lane %u, value %d, at (%d, %d)\n", f.kind, f.lane, int(f.value), output(0).x, output(0).y);
      CHECK(FaultKind(f.kind) == FaultKind::Underrun);
    }
    const int most = int(std::ceil(double(Guard::limits(0).slew_d_per_ms) * L::TICK_US / 1000)) + 1;
    for (; seen_ < writes.size(); seen_++)
      if (const auto &w = writes[seen_]; w.lane == 0) {
        CHECK(std::abs(w.d.x - last_.x) <= most && std::abs(w.d.y - last_.y) <= most);
        last_ = w.d;
      }
  }

  const Profile profile_;
  uint32_t random_;
  uint16_t T_ = 500;
  uint32_t lap_ = 10;
  Model model_;
  size_t seen_ = 0;
  Dac::Point last_{};
  std::map<Status, unsigned> answers_;
  unsigned appended_ = 0, leases_ = 0, retained_ = 0, brakes_ = 0;
};

} // namespace

int main() {
  boot();
  run(1000);
  const auto commit = [](const Records::Bytes &r) { CHECK(!Store::commit(r.data(), uint16_t(r.size()))); };
  commit(Records::record(Subject::L, 0x11, Records::mirror(317)));
  commit(Records::record(Subject::R, 0x12, Records::mirror(317)));
  commit(Records::record(Subject::Rig, 0x15, Records::binding(0x11, 0x12)));
  run(L::BIND_INTERVAL_US);
  CHECK(status(await(set(Protocol::BIND, Packet::Bind{{}, {101, 102, 103}, 0, 0}))) == Status::Ok);
  for (const Profile profile : {Profile::Baseline, Profile::Lifted}) {
    Adversary adversary(profile, asked("SEED", 7));
    for (unsigned k = 0, n = asked("ROUNDS", 10'000); k < n; k++) adversary.round();
    adversary.finish();
  }
  std::puts("fw-repeats: OK");
}
