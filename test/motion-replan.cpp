// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// Replacement splices: sequence numbers, start times and join continuity as
// the controller checks them.
#include <Motion/Tour.h>
#include <cstdio>
#include <cstring>

using namespace Motion;

static int failures = 0, checks = 0;
#define EXPECT(cond)                                                           \
  do {                                                                         \
    checks++;                                                                  \
    if (!(cond)) {                                                             \
      failures++;                                                              \
      printf("FAIL %s:%d %s\n", __FILE__, __LINE__, #cond);                    \
    }                                                                          \
  } while (0)

constexpr double DEG = 3.14159265358979323846 / 180;
constexpr uint64_t T0 = 9'000'000'000;

// The controller's lane queue.
struct Queue {
  struct Item {
    uint32_t seq;
    uint64_t t;
    Segment s;
  };
  Limits limits;
  Point16 held;
  std::vector<Item> items;

  bool apply(const Replacement &r) {
    if (r.segments.empty())
      return true;
    size_t keep = 0;
    while (keep < items.size() && items[keep].seq < r.first_seq)
      keep++;
    if (keep < items.size() ? items[keep].seq != r.first_seq
                            : !items.empty() && items.back().seq + 1 != r.first_seq)
      return false;
    Point16 p0 = held;
    Join join = Join::rest();
    if (keep) {
      const Item &last = items[keep - 1];
      p0 = last.s.p3();
      join = Join::after(last.s);
      const uint64_t end = last.t + last.s.duration_us;
      if (r.t_start_us != end && (join.moving() || r.t_start_us < end))
        return false;
    }
    if (p0.x != r.p0.x || p0.y != r.p0.y)
      return false;
    if (checkAll(limits, p0, join, r.segments.data(), unsigned(r.segments.size()),
                 nullptr) != Verdict::Ok)
      return false;
    items.resize(keep);
    uint64_t t = r.t_start_us;
    uint32_t seq = r.first_seq;
    for (const Segment &s : r.segments) {
      items.push_back({seq++, t, s});
      t += s.duration_us;
    }
    return true;
  }
};

static LaneConfig config() {
  LaneConfig c;
  c.model.raw = false;
  c.model.a2v.x[7] = 1100;
  c.model.a2v.y[8] = 1050;
  c.model.a2v.y[0] = -900;
  c.geometry = {62, 0.001};
  return c;
}

static Reference ring(Vec2 center) {
  return {Target::direction(center, 600), Shape::ellipse({16'000, 0.4 * DEG, 0.8, 0.2, false}), T0};
}

static void everyPosition() {
  Lane lane(config());
  lane.reset({0, 0}, T0, 100);
  Queue queue{lane.config().limits, {0, 0}, {}};
  lane.follow(ring({0, 0}), T0);
  EXPECT(lane.extend(T0 + 60'000) == Fault::None);
  EXPECT(queue.apply(lane.take()));
  const std::vector<Queue::Item> before = queue.items;
  int spliced = 0;
  for (size_t k = 1; k < before.size(); k++) {
    Lane trial = lane;
    Queue copy = queue;
    const uint32_t lead = 200 + uint32_t(k % 3) * 1000;
    const uint64_t now = before[k].t - lead;
    uint64_t at = 0;
    EXPECT(trial.splice(now, lead, at) == Fault::None);
    EXPECT(at == before[k].t);
    trial.follow(ring({0.002 * (k % 5), -0.001 * (k % 3)}), at);
    EXPECT(trial.extend(T0 + 80'000) == Fault::None);
    const Replacement r = trial.take();
    EXPECT(r.first_seq == before[k].seq && r.t_start_us == before[k].t);
    EXPECT(r.p0.x == before[k - 1].s.p3x && r.p0.y == before[k - 1].s.p3y);
    EXPECT(copy.apply(r));
    spliced++;
  }
  Lane late = lane;
  uint64_t at = 0;
  EXPECT(late.splice(late.tail().t_us, 300, at) == Fault::Late);
  printf("  replaced at each of %d queued boundaries\n", spliced);
}

static void idle() {
  Lane lane(config());
  lane.reset({120, -40}, T0, 7);
  Queue queue{lane.config().limits, {120, -40}, {}};
  uint64_t at = 0;
  EXPECT(lane.splice(T0 + 1'000'000, 3000, at) == Fault::None);
  EXPECT(at == T0 + 1'003'000);
  lane.follow({Target::angle({0.01, 0.004})}, at);
  EXPECT(lane.extend(at + 80'000) == Fault::None);
  const Replacement r = lane.take();
  EXPECT(r.first_seq == 7 && r.t_start_us == at && r.p0.x == 120 && r.p0.y == -40);
  EXPECT(queue.apply(r));

  const uint64_t started = at;
  for (uint64_t now = started + 200'000; now < started + 260'000; now += 20'000) {
    EXPECT(lane.splice(now, 3000, at) == Fault::None);
    EXPECT(at == now + 3000);
    const Replacement rest = lane.take();
    EXPECT(rest.segments.empty() && rest.first_seq == lane.tail().next_seq);
  }
  lane.follow({Target::angle({-0.005, 0.0})}, at);
  EXPECT(lane.extend(at + 80'000) == Fault::None);
  const Replacement again = lane.take();
  EXPECT(again.t_start_us == at && queue.apply(again));
}

static void deterministic() {
  const auto run = [] {
    Lane lane(config());
    lane.reset({0, 0}, T0, 1);
    std::vector<Segment> all;
    for (int i = 0; i < 12; i++) {
      const uint64_t now = T0 + i * 7000;
      uint64_t at = 0;
      lane.splice(now, 3000, at);
      lane.follow(i % 2 ? ring({0.001 * i, 0}) : Reference{Target::angle({0.002 * i, -0.001 * i})}, at);
      lane.extend(now + 50'000);
      const Replacement r = lane.take();
      all.insert(all.end(), r.segments.begin(), r.segments.end());
      lane.retire(now);
    }
    return all;
  };
  const std::vector<Segment> a = run(), b = run();
  bool same = a.size() == b.size() && !a.empty();
  for (size_t i = 0; same && i < a.size(); i++)
    same = std::memcmp(&a[i], &b[i], sizeof(Segment)) == 0;
  EXPECT(same);
}

static void tourReplacement() {
  Lane left(config());
  LaneConfig rc = config();
  rc.eye = Eye::R;
  Lane right(rc);
  left.reset({0, 0}, T0, 1);
  right.reset({0, 0}, T0, 1);
  Queue ql{left.config().limits, {0, 0}, {}}, qr{right.config().limits, {0, 0}, {}};
  Tour tour(left, right);
  const auto visit = [](uint32_t id, Vec2 at, uint8_t eyes) {
    return Visit{id, {Target::direction(at, 800)}, eyes, 1000, 3000};
  };
  tour.start({visit(1, {0.004, 0}, LEFT | RIGHT), visit(2, {-0.004, 0.002}, LEFT)}, true, T0);
  bool accepted = true;
  for (uint64_t t = T0; t < T0 + 100'000; t += 10'000) {
    EXPECT(tour.extend(t + 60'000) == Fault::None);
    accepted &= ql.apply(left.take()) && qr.apply(right.take());
  }
  const std::vector<Exposure> first = tour.take();
  const uint64_t now = T0 + 100'000;
  uint64_t sl = 0, sr = 0;
  EXPECT(left.splice(now, 3000, sl) == Fault::None);
  EXPECT(right.splice(now, 3000, sr) == Fault::None);
  tour.start({visit(3, {0.0, -0.003}, RIGHT), visit(4, {0.003, 0.003}, LEFT | RIGHT)}, true,
             std::max(sl, sr));
  const uint32_t dropped = tour.firstDropped();
  for (uint64_t t = now; t < now + 100'000; t += 10'000) {
    EXPECT(tour.extend(t + 60'000) == Fault::None);
    accepted &= ql.apply(left.take()) && qr.apply(right.take());
  }
  const std::vector<Exposure> second = tour.take();
  EXPECT(accepted);
  EXPECT(!second.empty() && second.front().id >= dropped);
  bool kept = true;
  for (const Exposure &e : first)
    if (e.id < dropped)
      kept &= e.window.open_us < std::max(sl, sr);
  EXPECT(kept);
  bool newOnly = true;
  for (const Exposure &e : second)
    newOnly &= e.visit_id >= 3;
  EXPECT(newOnly);
  printf("  tour replaced at %.1f ms, first dropped exposure %u\n", (std::max(sl, sr) - T0) / 1e3,
         dropped);
}

static void refusals() {
  Lane lane(config());
  lane.reset({0, 0}, T0, 1);
  const Shape broken = Shape::snake(2, 8000, 0, 0, 0.2 * DEG, 0.1 * DEG);
  EXPECT(broken.invalid() != nullptr);
  EXPECT(lane.follow({Target::angle({0, 0}), broken, T0}, T0) == Fault::Shape);
  EXPECT(lane.follow({Target::angle({0, 0}), Shape::snake(2, 8000, 0, 0, 0.2 * DEG, 0), T0}, T0) ==
         Fault::None);
  Lane right(config());
  Tour tour(lane, right);
  EXPECT(tour.start({Visit{1, {Target::angle({0, 0}), broken, T0}}}, true, T0) == Fault::Shape);
}

int main() {
  refusals();
  everyPosition();
  idle();
  deterministic();
  tourReplacement();
  printf("motion-replan: %d checks, %d failures\n", checks, failures);
  return failures ? 1 : 0;
}
