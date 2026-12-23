// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// The fastest one-row line on an angle target through the rig's cubic eye
// models and lifted records, along x and along y: accepted from rest, flown
// without a fault, the modelled mirror within the sweep tolerance on its row
// and the command within the range.
#include <Motion/Check.h>
#include <Motion/Lane.h>
#include <Motion/Response.h>
#include <Protocol/Limits.h>
#include <algorithm>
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

static std::vector<Shape::Sweep> sweepsOf(const Lane &lane, const Reference &ref, uint32_t lead_us = 0,
                                          double tolerance_d = 0) {
  std::vector<Shape::Sweep> out;
  EXPECT(lane.sweeps(ref, out, lead_us, tolerance_d) == Fault::None);
  return out;
}

constexpr double PI = 3.14159265358979323846;
constexpr uint64_t T0 = 7'000'000'000;
constexpr double TICK_US = Protocol::Limits::TICK_US;
constexpr double SWEEP_D = 8;
// Stream::check: from rest, through the landing and this much of the scan.
constexpr uint64_t CHECK_SPAN_US = 200'000, HEAD_HORIZON_US = 8000;

// The rig's angle-to-volts cubics (s23 calibration), rad to V.
static EyeModel rigModel(int eye) {
  const double ax[2][10] = {{205.648, 0, 0, 0, 45.912, 0, 0, 589.268, 0, 14.259},
                            {203.677, 0, 0, 0, 23.900, 0, 0, 598.978, 0, -17.192}};
  const double ay[2][10] = {{-2.833, 0, 0, 225.726, -0.632, 0, 0, -8.117, 670.091, -1.691},
                            {0.801, 0, 0, 226.004, 0.094, 0, 0, 2.357, 670.916, -1.967}};
  EyeModel m;
  m.raw = false;
  for (int i = 0; i < 10; i++) {
    m.a2v.x[i] = float(ax[eye][i]);
    m.a2v.y[i] = float(ay[eye][i]);
  }
  return m;
}

// The rig's lifted records per eye, ±2 % resonance, ±25 % Q.
static LaneConfig rigConfig(int eye) {
  const double fs[2][2] = {{319.64, 317.71}, {328.67, 327.34}}, qs[2][2] = {{29.65, 27.85}, {28.69, 27.79}};
  LaneConfig c;
  c.eye = eye ? Eye::R : Eye::L;
  c.model = rigModel(eye);
  for (int a = 0; a < 2; a++) {
    Mirror::Plant m;
    m.filter_corner_hz = 600;
    m.resonance_hz = float(fs[eye][a]);
    m.q = float(qs[eye][a]);
    m.delay_us = 25;
    m.gain = float(1.0 / 1100 / D_PER_VOLT);
    c.plant[a] = m;
    c.spread[a] = {float(fs[eye][a] * 0.98), float(fs[eye][a] * 1.02), float(qs[eye][a] * 0.75),
                   float(qs[eye][a] * 1.25)};
  }
  c.limits.range_d = int16_t(120 * D_PER_VOLT);
  return c;
}

// The emitted segments as the controller plays them, evaluated every tick.
struct Command {
  std::vector<uint64_t> starts;
  std::vector<Point16> p0s;
  std::vector<Segment> segments;
  Point16 rest;

  Command(const std::deque<Emitted> &h, Point16 held) : rest(held) {
    for (const Emitted &e : h) {
      starts.push_back(e.t_us);
      p0s.push_back(e.p0);
      segments.push_back(e.segment);
    }
  }
  Vec2 operator()(double t) const {
    const double tick = std::floor(t / TICK_US) * TICK_US;
    if (starts.empty() || tick < double(starts.front()))
      return {double(rest.x), double(rest.y)};
    size_t i = size_t(std::upper_bound(starts.begin(), starts.end(), uint64_t(tick)) - starts.begin()) - 1;
    i = std::min(i, segments.size() - 1);
    const Sample s = evaluate(p0s[i], segments[i], float(tick - double(starts[i])));
    return {s.x, s.y};
  }
};

struct Flown {
  Fault fault = Fault::None;
  uint32_t period_us = 0;
  double worst_d = 0, peak_d = 0;
  unsigned windows = 0;
};

// Stream::check, then four periods flown: the worst distance of the
// modelled mirror from the row inside each declared sweep.
static Flown fly(int eye, Vec2 aim, double axis) {
  const LaneConfig c = rigConfig(eye);
  Lane lane(c);
  Reference ref{Target::angle(aim), Shape::rasterScan(1, 13776, 0, 8000, 0.03, 0), T0 + 1000};
  ref.shape.raster.axis_rad = axis;
  Flown out;
  const Point16 from{int16_t(std::lround(lane.reference(ref, double(T0)).x)),
                     int16_t(std::lround(lane.reference(ref, double(T0)).y))};
  lane.reset(from, T0, 1);
  if ((out.fault = lane.closest(ref, 0)) != Fault::None)
    return out;
  const uint32_t P = out.period_us = ref.shape.period();
  if ((out.fault = lane.follow(ref, T0)) != Fault::None)
    return out;
  const uint64_t landed = std::max<uint64_t>(lane.landing(double(T0) + 1), T0);
  const uint64_t until = landed + std::max<uint64_t>(std::min<uint64_t>(P, CHECK_SPAN_US) + HEAD_HORIZON_US, 5 * P);
  for (uint64_t t = T0 + 977; t < until && out.fault == Fault::None; t += 977)
    out.fault = lane.extend(t);
  if (out.fault != Fault::None)
    return out;
  const Replacement rep = lane.take();
  EXPECT(checkAll(c.limits, rep.p0, Join::rest(), rep.segments.data(), unsigned(rep.segments.size()),
                  nullptr) == Verdict::Ok);
  const Command u(lane.history(), from);
  for (uint64_t t = T0; t < until; t += 20)
    out.peak_d = std::max(out.peak_d, peak(u(double(t))));
  Response response;
  const Mirror::Plant plants[2] = {c.plant[0], c.plant[1]};
  EXPECT(response.configure(plants, uint32_t(TICK_US), uint32_t(TICK_US)));
  std::vector<Response::Sample> mirror =
      response.sample(T0, until, 0, [&](double t) { return u(t); });
  const std::vector<Shape::Sweep> sweeps = sweepsOf(lane, ref, 0, SWEEP_D);
  EXPECT(sweeps.size() == 1 && sweeps[0].length_us >= ref.shape.raster.row_us / 2);
  // The row's line, extended past its ends.
  const double middle = ref.shape.raster.row_us / 2.0;
  const Series2 row = ref.shape.series(middle);
  const auto line = [&](double phase) {
    const Vec2 offset = row.value() + row.derivative(1) * (phase - middle);
    return lane.reference({Target::angle(aim + offset)}, 0);
  };
  for (const Shape::Sweep &s : sweeps)
    for (uint64_t k = ref.phase_anchor_us; k + P < until; k += P) {
      const double open = double(k) + s.start_us, close = open + s.length_us;
      // The run-up onto the first row may last into its period.
      if (open < double(landed + P))
        continue;
      out.windows++;
      for (const auto &[t, y] : mirror)
        if (double(t) >= open && double(t) < close)
          out.worst_d = std::max(out.worst_d, peak(y - line(double(t) - double(k))));
    }
  return out;
}

int main() {
  // Rows through the rig's emitters, about each eye's middle and outermost.
  const Vec2 aims[2][3] = {{{-0.045, 0.022}, {0.047, 0.022}, {0.13, 0.022}},
                           {{-0.098, 0.022}, {-0.006, 0.022}, {0.085, 0.022}}};
  for (int eye = 0; eye < 2; eye++)
    for (const Vec2 &aim : aims[eye])
      for (const double axis : {0.0, PI / 2}) {
        const Flown f = fly(eye, aim, axis);
        printf("  %c along %c at (%+.3f, %+.3f) rad: fault %d, period %u µs, %u windows, worst %.2f d, peak %.0f d\n",
               eye ? 'R' : 'L', axis ? 'y' : 'x', aim.x, aim.y, int(f.fault), f.period_us, f.windows,
               f.worst_d, f.peak_d);
        EXPECT(f.fault == Fault::None);
        EXPECT(f.windows >= 3);
        EXPECT(f.worst_d <= SWEEP_D);
        EXPECT(f.peak_d <= rigConfig(eye).limits.range_d);
      }
  printf("motion-curved-line: %d checks, %d failures\n", checks, failures);
  return failures ? 1 : 0;
}
