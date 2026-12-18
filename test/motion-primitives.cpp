// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// Every path primitive through the lane planner, replayed into a simulated
// controller queue that runs the firmware arrival checks.
#include <Motion/Tour.h>
#include <cstdio>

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
constexpr uint64_t T0 = 5'000'000'000;

struct Queue {
  struct Item {
    uint32_t seq;
    uint64_t t;
    Point16 p0;
    Segment s;
  };
  Limits limits;
  std::vector<Item> items;
  Point16 held;

  const char *apply(const Replacement &r) {
    if (r.segments.empty())
      return nullptr;
    size_t keep = items.size();
    for (size_t i = 0; i < items.size(); i++)
      if (items[i].seq >= r.first_seq) {
        keep = i;
        break;
      }
    if (keep < items.size() && items[keep].seq != r.first_seq)
      return "sequence mismatch";
    if (keep == items.size() && !items.empty() && items.back().seq + 1 != r.first_seq)
      return "sequence gap";
    Point16 p0 = held;
    Join join = Join::rest();
    if (keep) {
      const Item &last = items[keep - 1];
      p0 = last.s.p3();
      join = Join::after(last.s);
      const uint64_t end = last.t + last.s.duration_us;
      if (r.t_start_us != end && (join.moving() || r.t_start_us < end))
        return "time gap";
    }
    if (p0.x != r.p0.x || p0.y != r.p0.y)
      return "start point";
    if (checkAll(limits, p0, join, r.segments.data(), unsigned(r.segments.size()),
                 nullptr) != Verdict::Ok)
      return "arrival check";
    items.resize(keep);
    uint64_t t = r.t_start_us;
    uint32_t seq = r.first_seq;
    for (const Segment &s : r.segments) {
      items.push_back({seq++, t, p0, s});
      t += s.duration_us;
      p0 = s.p3();
    }
    return nullptr;
  }

  Sample at(uint64_t t) const {
    for (const Item &i : items)
      if (t >= i.t && t <= i.t + i.s.duration_us)
        return evaluate(i.p0, i.s, float(t - i.t));
    return {};
  }
};

// Worst fitting error in units of the local tolerance over freshly sent segments.
static double fitError(Lane &lane, const Replacement &r) {
  double worst = 0;
  uint64_t t = r.t_start_us;
  Point16 p0 = r.p0;
  for (const Segment &s : r.segments) {
    for (int k = 0; k <= 64; k++) {
      const double dt = s.duration_us * k / 64.0;
      const Sample b = evaluate(p0, s, float(dt));
      const Vec2 truth = lane.at(double(t) + dt);
      const double e = peak(Vec2{b.x, b.y} - truth) / lane.tolerance(double(t) + dt);
      worst = std::max(worst, e);
    }
    t += s.duration_us;
    p0 = s.p3();
  }
  return worst;
}

struct Rig {
  EyeModel model[2];
  Geometry geometry{62, 0.001};

  Rig() {
    for (int e = 0; e < 2; e++) {
      EyeModel &m = model[e];
      m.raw = false;
      const float sign = e ? -1.0f : 1.0f;
      const float ax[10] = {-2500, 900, 0, 300, 40 * sign, -120, 25, 1100, 18 * sign, 0.8f};
      const float ay[10] = {400, 0, -1500, 0, -30, 90, 12, -22 * sign, 1050, -0.5f};
      for (int i = 0; i < 10; i++) {
        m.a2v.x[i] = ax[i];
        m.a2v.y[i] = ay[i];
      }
      m.v2a.x[7] = 1 / 1100.0f;
      m.v2a.y[8] = 1 / 1050.0f;
      m.drift = {0.0015 * sign, -0.0007};
    }
  }

  LaneConfig config(Eye eye) const {
    LaneConfig c;
    c.eye = eye;
    c.model = model[int(eye)];
    c.geometry = geometry;
    c.ramp_us = 4000;
    return c;
  }
};

struct Stream {
  Lane &lane;
  Queue queue;
  double worst = 0;
  bool ok = true;

  explicit Stream(Lane &l) : lane(l), queue{l.config().limits, {}, l.tail().p} {}

  void send() {
    const Replacement r = lane.take();
    const char *why = queue.apply(r);
    if (why) {
      printf("  refused: %s (first_seq %u)\n", why, r.first_seq);
      ok = false;
    }
    worst = std::max(worst, fitError(lane, r));
  }

  void run(uint64_t until) {
    const Fault f = lane.extend(until);
    if (f != Fault::None)
      printf("  fault %d at %.3f ms\n", int(f), (lane.tail().t_us - T0) / 1e3);
    EXPECT(f == Fault::None);
    send();
  }
};

static Point16 codeOf(Lane &lane, const Reference &ref, double t) {
  const Vec2 d = lane.reference(ref, t);
  return {int16_t(std::lround(d.x)), int16_t(std::lround(d.y))};
}

static void shape(const char *name, const Rig &rig, const Reference &ref,
                  uint64_t duration) {
  Lane lane(rig.config(Eye::L));
  lane.reset(codeOf(lane, ref, double(T0)), T0, 1);
  Stream stream(lane);
  lane.follow(ref, T0);
  for (uint64_t t = T0; t < T0 + duration; t += 20'000)
    stream.run(t + 60'000);
  EXPECT(stream.ok);
  EXPECT(stream.worst <= 1.0);
  EXPECT(stream.queue.items.size() > 10);
  printf("  %-8s %zu segments, worst error %.2f of tolerance\n", name,
         stream.queue.items.size(), stream.worst);
}

static void hold(const Rig &rig) {
  Lane lane(rig.config(Eye::R));
  lane.reset({1200, -800}, T0, 10);
  Stream stream(lane);
  stream.run(T0 + 50'000);
  for (const Queue::Item &i : stream.queue.items)
    EXPECT(i.s.p1x == 1200 && i.s.p3x == 1200 && i.s.p2y == -800);
  EXPECT(stream.queue.items.front().seq == 10);

  lane.follow({Target::direction({0.02, -0.01}, 700)}, T0 + 50'000);
  stream.run(T0 + 90'000);
  const uint64_t land = lane.landing(double(T0 + 50'001));
  const uint64_t now = (T0 + 50'000 + land) / 2 - 3000;
  uint64_t at = 0;
  EXPECT(land > T0 + 52'000);
  EXPECT(lane.splice(now, 3000, at) == Fault::None);
  EXPECT(at >= now + 3000 && at < land);
  EXPECT(lane.tail().join.moving());
  lane.hold(at);
  for (uint64_t t = T0 + 90'000; t < T0 + 700'000; t += 20'000)
    stream.run(t + 60'000);
  const Segment &last = stream.queue.items.back().s;
  EXPECT(stream.ok && stream.worst <= 1.0);
  EXPECT(!Join::after(last).moving());
  EXPECT(last.p1x == last.p3x && last.p1y == last.p3y);
  printf("  hold     at rest on (%d, %d) after %zu segments\n", last.p3x, last.p3y,
         stream.queue.items.size());
}

static void jump(const Rig &rig) {
  Lane lane(rig.config(Eye::L));
  const Reference start{Target::direction({0.03, -0.02}, 800)};
  lane.reset(codeOf(lane, start, double(T0)), T0, 1);
  Stream stream(lane);
  Track track;
  track.id = 7;
  track.direction = {-0.02, 0.01};
  track.velocity = {0.05, -0.03};
  track.distance_mm = 800;
  track.t_ref_us = T0;
  track.max_age_us = 2'000'000;
  const Reference onto{Target::tracked(track)};
  lane.follow(onto, T0);
  for (uint64_t t = T0; t < T0 + 600'000; t += 20'000)
    stream.run(t + 60'000);
  const uint64_t land = lane.landing(double(T0 + 1));
  EXPECT(land > T0 + 1000 && land < T0 + 500'000);
  const Vec2 x = lane.reference(onto, double(land));
  const Vec2 v = (lane.reference(onto, double(land) + 50) -
                  lane.reference(onto, double(land) - 50)) / 100.0;
  const Sample s = stream.queue.at(land);
  EXPECT(peak(Vec2{s.x, s.y} - x) <= lane.config().tolerance.exposed_d);
  EXPECT(peak(Vec2{s.vx, s.vy} - v) <= 0.01);
  EXPECT(peak(v) > 1e-3);
  bool following = true;
  for (uint64_t t = land; t < T0 + 600'000; t += 1000) {
    const Sample q = stream.queue.at(t);
    following &= peak(Vec2{q.x, q.y} - lane.reference(onto, double(t))) <= 1.0;
  }
  EXPECT(following);
  EXPECT(stream.ok && stream.worst <= 1.0);
  printf("  jump     lands after %.1f ms, velocity error %.4f d/us\n",
         (land - T0) / 1e3, peak(Vec2{s.vx, s.vy} - v));
}

static void dwell(const Rig &rig) {
  Lane left(rig.config(Eye::L)), right(rig.config(Eye::R));
  const Reference from{Target::direction({-0.01, 0.005}, 600)};
  left.reset(codeOf(left, from, double(T0)), T0, 1);
  right.reset(codeOf(right, from, double(T0)), T0, 1);
  Stream sl(left), sr(right);
  Tour tour(left, right, 0);
  Visit object;
  object.id = 3;
  object.ref = {Target::direction({0.012, -0.004}, 450)};
  object.settle_us = 2000;
  object.dwell_us = 8000;
  tour.start({object}, false, T0);
  for (uint64_t t = T0; t < T0 + 300'000; t += 20'000) {
    EXPECT(tour.extend(t + 60'000) == Fault::None);
    sl.send();
    sr.send();
  }
  const std::vector<Exposure> x = tour.take();
  EXPECT(x.size() == 1 && x[0].visit_id == 3 && x[0].eyes == (LEFT | RIGHT));
  const Window w = x[0].window;
  EXPECT(left.landing(double(w.open_us)) + 2000 == w.open_us);
  EXPECT(right.landing(double(w.open_us)) + 2000 == w.open_us);
  bool still = true;
  for (uint64_t t = w.open_us; t < w.close_us; t += 250) {
    for (Stream *s : {&sl, &sr}) {
      const Sample q = s->queue.at(t);
      still &= peak(Vec2{q.x, q.y} - s->lane.reference(object.ref, double(t))) <=
               s->lane.config().tolerance.exposed_d;
      still &= peak(Vec2{q.vx, q.vy}) < 0.01;
    }
  }
  EXPECT(still);
  EXPECT(sl.ok && sr.ok && sl.worst <= 1.0 && sr.worst <= 1.0);
  printf("  object   window %.1f..%.1f ms\n", (w.open_us - T0) / 1e3,
         (w.close_us - T0) / 1e3);
}

static void follower(const Rig &rig) {
  Lane lane(rig.config(Eye::R));
  lane.reset({0, 0}, T0, 1);
  Stream stream(lane);
  uint32_t seed = 12345;
  const auto noise = [&] {
    seed = seed * 1664525u + 1013904223u;
    return (double(seed >> 8) / double(1u << 24) - 0.5);
  };
  Vec2 aim{0, 0};
  for (uint64_t now = T0; now < T0 + 400'000; now += 5000) {
    aim = aim + Vec2{noise(), noise()} * 0.002;
    uint64_t at = 0;
    EXPECT(lane.splice(now, 3000, at) == Fault::None);
    lane.follow({Target::angle(aim)}, at);
    stream.run(now + 60'000);
  }
  EXPECT(stream.ok && stream.worst <= 1.0);
  printf("  follower %zu segments over 80 setpoints\n", stream.queue.items.size());
}

static void tour(const Rig &rig) {
  Lane left(rig.config(Eye::L)), right(rig.config(Eye::R));
  left.reset({0, 0}, T0, 1);
  right.reset({0, 0}, T0, 1);
  Stream sl(left), sr(right);
  Tour tour(left, right, 1500);
  Track mover;
  mover.id = 2;
  mover.direction = {0.004, 0.002};
  mover.velocity = {0.01, 0.004};
  mover.t_ref_us = T0;
  mover.distance_mm = 900;
  mover.max_age_us = 10'000'000;
  std::vector<Visit> visits(3);
  visits[0] = {1, {Target::direction({-0.004, 0}, 900)}, LEFT | RIGHT, 1000, 4000};
  visits[1] = {2, {Target::tracked(mover), Shape::ellipse({10'000, 0.15 * DEG, 1, 0, false}), T0},
               LEFT, 1000, 10'000};
  visits[2] = {3, {Target::direction({0.0, 0.004}, 900), Shape::line(0.1 * DEG, 6000, 2000, 0.3), T0},
               RIGHT, 1000, 6000};
  tour.start(visits, true, T0);
  for (uint64_t t = T0; t < T0 + 1'000'000; t += 10'000) {
    const Fault f = tour.extend(t + 60'000);
    if (f != Fault::None)
      printf("  tour fault %d\n", int(f));
    EXPECT(f == Fault::None);
    sl.send();
    sr.send();
  }
  const std::vector<Exposure> x = tour.take();
  EXPECT(x.size() > 9);
  uint64_t last[2] = {0, 0};
  bool ordered = true, landed = true;
  for (const Exposure &e : x) {
    for (int eye = 0; eye < 2; eye++) {
      if (!(e.eyes & (1 << eye)))
        continue;
      ordered &= e.window.open_us >= last[eye];
      last[eye] = e.window.close_us;
      Lane &l = eye ? right : left;
      const Visit &v = visits[e.visit_id - 1];
      if (e.window.close_us < T0 + 900'000)
        landed &= peak(l.at(double(e.window.open_us)) -
                       l.reference(v.ref, double(e.window.open_us))) < 1e-6;
    }
  }
  EXPECT(ordered && landed);
  EXPECT(sl.ok && sr.ok && sl.worst <= 1.0 && sr.worst <= 1.0);
  printf("  tour     %zu exposures in 1 s, %zu + %zu segments\n", x.size(),
         sl.queue.items.size(), sr.queue.items.size());
}

// Ring visits on a code clock: windows open on its boundaries, a visit
// whose boundary is past its deadline is skipped, and a round of skips
// does not stall the tour.
static void codeClock(const Rig &rig) {
  Lane left(rig.config(Eye::L)), right(rig.config(Eye::R));
  left.reset({0, 0}, T0, 1);
  right.reset({0, 0}, T0, 1);
  Stream sl(left), sr(right);
  Tour tour(left, right, 1000);
  constexpr uint32_t PERIOD = 9000;
  constexpr uint64_t ANCHOR = T0 + 1234;
  std::vector<Visit> visits(3);
  visits[0] = {0, {Target::direction({-0.004, 0}, 900), Shape::ellipse({PERIOD, 0.1 * DEG, 1, 0, false}), T0},
               LEFT | RIGHT, 500, 3000};
  visits[1] = {1, {Target::direction({0.004, 0.002}, 900)}, LEFT | RIGHT, 500, 2000};
  visits[2] = {2, {Target::direction({0.0, -0.004}, 900), Shape::line(0.1 * DEG, 6000, 2000, 0.3), T0},
               LEFT | RIGHT, 500, 3000};
  for (int i : {0, 2}) {
    visits[i].code_period_us = PERIOD;
    visits[i].code_anchor_us = ANCHOR;
  }
  // A clock of its own drifts against the rest of the round.
  visits[2].code_period_us = 7000;
  visits[2].deadline_us = 1500;
  tour.start(visits, true, T0);
  for (uint64_t t = T0; t < T0 + 600'000; t += 10'000) {
    EXPECT(tour.extend(t + 60'000) == Fault::None);
    sl.send();
    sr.send();
  }
  size_t aligned = 0, skipped = 0, kept = 0;
  bool onBoundary = true, waited = true, withinDeadline = true;
  for (const Exposure &x : tour.take()) {
    const Visit &v = visits[x.visit_id];
    if (!v.code_period_us)
      continue;
    onBoundary &= (x.window.open_us - ANCHOR) % v.code_period_us == 0;
    if (x.skipped) {
      skipped++;
      continue;
    }
    const uint64_t ready = left.landing(double(x.window.open_us - 1000)) + v.settle_us + 1000;
    waited &= x.window.open_us >= ready && x.window.open_us - ready < v.code_period_us;
    if (x.visit_id == 2) {
      kept++;
      withinDeadline &= x.window.open_us - ready <= v.deadline_us;
    }
    aligned++;
  }
  EXPECT(onBoundary && waited && withinDeadline);
  EXPECT(aligned > 20 && skipped > 0 && kept > 0);
  EXPECT(sl.ok && sr.ok);
  printf("  code     %zu aligned windows, line kept %zu, skipped %zu\n", aligned, kept, skipped);

  // A deadline no round can meet from where it is: every visit is a skip
  // until the tour waits for the first one.
  Lane l2(rig.config(Eye::L)), r2(rig.config(Eye::R));
  l2.reset({0, 0}, T0, 1);
  r2.reset({0, 0}, T0, 1);
  Tour strict(l2, r2, 0);
  Visit ring = visits[0];
  ring.deadline_us = 0;
  ring.code_anchor_us = T0 + 777;
  strict.start({ring}, true, T0);
  EXPECT(strict.extend(T0 + 200'000) == Fault::None);
  size_t open = 0, skips = 0;
  for (const Exposure &x : strict.take())
    (x.skipped ? skips : open)++;
  EXPECT(open > 5);
  printf("  deadline %zu windows, %zu skips with no slack\n", open, skips);
}

// Per-camera pulses and readout: alternating mono visits overlap one
// camera's readout with the other eye's visit, and no camera opens inside
// its own readout.
static void cameras(const Rig &rig) {
  Lane left(rig.config(Eye::L)), right(rig.config(Eye::R));
  left.reset({0, 0}, T0, 1);
  right.reset({0, 0}, T0, 1);
  Tour tour(left, right, 1000);
  constexpr uint64_t READOUT = 12'000;
  tour.setReadout({0, READOUT, READOUT});
  std::vector<Visit> visits(3);
  visits[0] = {0, {Target::direction({-0.003, 0.001}, 900)}, LEFT, 300, 2000};
  visits[1] = {1, {Target::direction({0.003, -0.001}, 900)}, RIGHT, 300, 2000};
  visits[2] = {2, {Target::direction({0.0, 0.002}, 900)}, LEFT | RIGHT, 300, 0};
  visits[2].pulse_us[1] = 1500;
  visits[2].pulse_us[2] = 4000;
  tour.start(visits, true, T0);
  for (uint64_t t = T0; t < T0 + 500'000; t += 10'000)
    EXPECT(tour.extend(t + 60'000) == Fault::None);
  uint64_t free[3] = {0, 0, 0}, lastOpen[3] = {0, 0, 0};
  bool spaced = true, pulses = true, overlapped = false;
  for (const Exposure &x : tour.take()) {
    for (unsigned c = 1; c < CAMERAS; c++) {
      if (!x.pulse_us[c])
        continue;
      spaced &= x.window.open_us >= free[c];
      lastOpen[c] = x.window.open_us;
      free[c] = x.window.open_us + x.pulse_us[c] + READOUT;
    }
    if (x.visit_id == 2)
      pulses &= x.pulse_us[1] == 1500 && x.pulse_us[2] == 4000 &&
                x.window.close_us - x.window.open_us == 4000;
    const unsigned other = x.eyes == LEFT ? 2 : 1;
    if (x.eyes != (LEFT | RIGHT) && lastOpen[other] && x.window.open_us < free[other])
      overlapped = true;
  }
  EXPECT(spaced && pulses && overlapped);
  printf("  cameras  readout %llu us spaced per camera, overlapped across eyes\n",
         (unsigned long long)READOUT);
}

// Targets outside the range are refused before any segment; a track
// coasting past it brakes inside it.
static void range(const Rig &rig) {
  LaneConfig c = rig.config(Eye::L);
  c.limits.range_d = int16_t(5 * Protocol::Limits::D_PER_VOLT);
  Lane lane(c);
  lane.reset({}, T0, 0);
  EXPECT(lane.drawable({Target::volts({6, 0})}) == Fault::Range);
  EXPECT(lane.drawable({Target::volts({0, -5.2})}) == Fault::Range);
  EXPECT(lane.drawable({Target::code({0, 900})}) == Fault::Range);
  EXPECT(lane.follow({Target::volts({6, 0})}, T0) == Fault::Range);
  EXPECT(lane.drawable({Target::volts({4.9, -4.9})}) == Fault::None);
  EXPECT(lane.drawable({Target::angle({0.01, 0})}) == Fault::Range);
  Track far;
  far.id = 1;
  far.direction = {0.01, 0};
  far.t_ref_us = T0;
  EXPECT(lane.drawable({Target::tracked(far)}) == Fault::Range);
  EXPECT(lane.coast(far) == Fault::Range);

  Track coasting;
  coasting.id = 2;
  coasting.velocity = {0.004, 0};
  coasting.t_ref_us = T0;
  coasting.max_age_us = 10'000'000;
  EXPECT(lane.coast(coasting) == Fault::None);
  EXPECT(coasting.max_age_us < 10'000'000);
  Stream stream(lane);
  EXPECT(lane.follow({Target::tracked(coasting)}, T0) == Fault::None);
  for (uint64_t t = T0 + 20'000; t < T0 + 2'500'000; t += 20'000)
    stream.run(t);
  int peak = 0;
  for (const Queue::Item &i : stream.queue.items)
    for (const int16_t v : {i.s.p1x, i.s.p2x, i.s.p3x, i.s.p1y, i.s.p2y, i.s.p3y})
      peak = std::max(peak, std::abs(int(v)));
  EXPECT(stream.ok && peak <= c.limits.range_d);
  EXPECT(peak > c.limits.range_d * 9 / 10);
  printf("  range    coast cut to %.2f s, braked at %d of %d d\n", coasting.max_age_us / 1e6, peak,
         c.limits.range_d);
}

int main() {
  const Rig rig;
  range(rig);
  hold(rig);
  jump(rig);
  dwell(rig);
  shape("ring", rig,
        {Target::direction({0.005, -0.003}, 600),
         Shape::ellipse({20'000, 0.5 * DEG, 0.6, 0.3, false}), T0},
        200'000);
  shape("line", rig,
        {Target::direction({-0.004, 0.002}, 600), Shape::line(0.4 * DEG, 8000, 3000, 0.5), T0},
        200'000);
  shape("raster", rig,
        {Target::direction({0, 0}, PARALLEL),
         Shape::rasterScan(4, 6000, 7000, 5000, 0.3 * DEG, 0.2 * DEG), T0},
        200'000);
  Track drift;
  drift.direction = {0.002, -0.001};
  drift.velocity = {0.004, 0.002};
  drift.t_ref_us = T0;
  drift.max_age_us = 10'000'000;
  shape("snake", rig,
        {Target::tracked(drift), Shape::snake(5, 5000, 2500, 4000, 0.4 * DEG, 0.3 * DEG), T0},
        200'000);
  follower(rig);
  tour(rig);
  codeClock(rig);
  cameras(rig);
  printf("motion-primitives: %d checks, %d failures\n", checks, failures);
  return failures ? 1 : 0;
}
