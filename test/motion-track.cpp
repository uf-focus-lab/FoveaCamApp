// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// Track model and the exposure rule: during an exposure a measurement changes
// only the velocity; its position applies when the exposure closes.
#include <Motion/Lane.h>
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

constexpr uint64_t T0 = 7'000'000'000;

static Track track(Vec2 at, Vec2 velocity, uint64_t t_ref) {
  Track t;
  t.id = 4;
  t.direction = at;
  t.velocity = velocity;
  t.distance_mm = 700;
  t.t_ref_us = t_ref;
  t.max_age_us = 400'000;
  return t;
}

static void model() {
  const Track a = track({0.01, -0.02}, {0.2, 0.1}, T0);
  EXPECT(peak(a.at(double(T0 + 100'000)) - Vec2{0.03, -0.01}) < 1e-12);
  EXPECT(!a.stale(double(T0 + 400'000)) && a.stale(double(T0 + 400'001)));
  const double edge = double(T0 + 400'000);
  const Vec2 before = a.at(edge - 1), after = a.at(edge + 1);
  EXPECT(peak((after - before) / 2.0 - a.velocity / 1e6) < 1e-11);
  const Vec2 rest = a.at(edge + a.brake_us);
  EXPECT(peak(a.at(edge + a.brake_us + 50'000) - rest) < 1e-15);
  EXPECT(peak(rest - (a.direction + a.velocity * ((400'000 + a.brake_us / 2.0) / 1e6))) < 1e-12);
  // The brake leaves and lands with no step in acceleration.
  const auto accel = [&](double t) { return (a.at(t + 100) - a.at(t) * 2.0 + a.at(t - 100)) / 1e4; };
  const double brakeAccel = peak(a.velocity / 1e6) * 1.5 / a.brake_us;
  for (const double t : {edge, edge + a.brake_us})
    EXPECT(peak(accel(t)) < brakeAccel * 0.02);
  EXPECT(peak(accel(edge + a.brake_us / 2.0)) > brakeAccel * 0.9);

  const Track b = track({0.012, -0.018}, {-0.1, 0.05}, T0 + 30'000);
  const Window w{T0 + 20'000, T0 + 40'000};
  const TrackUpdate free = update(a, b, T0 + 45'000, &w);
  EXPECT(!free.deferred && free.now.direction.x == b.direction.x && free.now.t_ref_us == b.t_ref_us);
  EXPECT(!update(a, b, T0 + 35'000, nullptr).deferred);
  EXPECT(!update(a, b, w.close_us, &w).deferred);

  const uint64_t splice = T0 + 35'000;
  const TrackUpdate held = update(a, b, splice, &w);
  EXPECT(held.deferred && held.later_us == w.close_us);
  EXPECT(peak(held.now.direction - a.at(double(splice))) < 1e-15);
  EXPECT(held.now.velocity.x == b.velocity.x && held.now.velocity.y == b.velocity.y);
  EXPECT(held.now.t_ref_us == splice && held.now.distance_mm == a.distance_mm);
  EXPECT(held.now.t_ref_us + held.now.max_age_us == b.t_ref_us + b.max_age_us);
  EXPECT(held.later.direction.x == b.direction.x && held.later.t_ref_us == b.t_ref_us);
}

static LaneConfig config() {
  LaneConfig c;
  c.model.raw = false;
  c.model.a2v.x[7] = 1100;
  c.model.a2v.y[8] = 1050;
  c.model.a2v.x[5] = 200;
  c.geometry = {62, 0};
  c.ramp_us = 4000;
  return c;
}

struct Outcome {
  double fromContinuation = 0, fromMeasured = 1e300, settledError = 0, rateError = 0;
  uint64_t splice = 0, landing = 0;
};

// Follow `a`; at `now` a measurement `b` arrives with an exposure open over
// `window`. Deviations are taken until `until`.
static Outcome measure(const Track &a, const Track &b, Window window, uint64_t now,
                       uint64_t until) {
  Lane lane(config());
  const Reference start{Target::tracked(a)};
  const Vec2 d = lane.reference(start, double(T0));
  lane.reset({int16_t(std::lround(d.x)), int16_t(std::lround(d.y))}, T0, 1);
  lane.follow(start, T0);
  lane.expose(window);
  EXPECT(lane.extend(now + 60'000) == Fault::None);
  lane.take();
  Outcome o;
  EXPECT(lane.splice(now, 3000, o.splice) == Fault::None);
  lane.retrack(b, o.splice);
  EXPECT(lane.extend(now + 300'000) == Fault::None);
  const Replacement r = lane.take();
  const Emitted &kept = *std::find_if(lane.history().begin(), lane.history().end(),
                                      [&](const Emitted &e) { return e.seq + 1 == r.first_seq; });
  EXPECT(r.t_start_us == kept.t_us + kept.segment.duration_us);
  EXPECT(checkAll(lane.config().limits, kept.segment.p3(), Join::after(kept.segment),
                  r.segments.data(), unsigned(r.segments.size()), nullptr) == Verdict::Ok);

  Track continuation = a;
  continuation.direction = a.at(double(o.splice));
  continuation.velocity = b.velocity;
  continuation.t_ref_us = o.splice;
  const Reference along{Target::tracked(continuation)}, onto{Target::tracked(b)};
  for (uint64_t t = o.splice; t < until; t += 100) {
    const Vec2 x = lane.at(double(t));
    o.fromContinuation = std::max(o.fromContinuation, peak(x - lane.reference(along, double(t))));
    o.fromMeasured = std::min(o.fromMeasured, peak(x - lane.reference(onto, double(t))));
  }
  o.landing = lane.landing(double(now + 250'000));
  for (uint64_t t = o.landing; t < now + 250'000; t += 100) {
    o.settledError = std::max(o.settledError, peak(lane.at(double(t)) - lane.reference(onto, double(t))));
    const Vec2 v = lane.rate(double(t)), w = (lane.reference(onto, t + 1.0) - lane.reference(onto, t - 1.0)) / 2.0;
    o.rateError = std::max(o.rateError, peak(v - w));
  }
  return o;
}

int main() {
  model();
  const Track a = track({0.004, -0.003}, {0.02, -0.01}, T0);
  // The measurement is 0.003 rad off in position and has a new velocity.
  const Track b = track({0.007, -0.001}, {-0.03, 0.015}, T0 + 40'000);
  const double offset = 0.003 * 1100 * D_PER_VOLT;

  const Window open{T0 + 30'000, T0 + 70'000};
  const Outcome during = measure(a, b, open, T0 + 40'000, open.close_us);
  EXPECT(open.contains(during.splice));
  EXPECT(during.fromContinuation < 0.05 * offset);
  EXPECT(during.fromMeasured > 0.5 * offset);
  EXPECT(during.landing > open.close_us);
  EXPECT(during.settledError < 1e-6 && during.rateError < 1e-3);

  const Window past{T0 + 10'000, T0 + 20'000};
  const Outcome after = measure(a, b, past, T0 + 40'000, open.close_us);
  EXPECT(!past.contains(after.splice));
  EXPECT(after.landing < open.close_us);
  EXPECT(after.fromContinuation > 0.5 * offset);
  EXPECT(after.settledError < 1e-6 && after.rateError < 1e-3);

  printf("  during exposure: %.2f d from the velocity-only path, %.0f d from the measured, lands %.1f ms after the window\n",
         during.fromContinuation, during.fromMeasured, (during.landing - open.close_us) / 1e3);
  printf("  outside exposure: lands %.1f ms after the splice\n", (after.landing - after.splice) / 1e3);
  printf("motion-track: %d checks, %d failures\n", checks, failures);
  return failures ? 1 : 0;
}
