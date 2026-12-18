// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// Scan amplitude against frequency. The commanded amplitude must not
// depend on frequency; the predicted mirror amplitude, through the 120 Hz
// driver filter and the mirror, does.
#include <Motion/Lane.h>
#include <complex>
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

constexpr double PI = 3.14159265358979323846, DEG = PI / 180;
constexpr uint64_t T0 = 11'000'000'000;
constexpr double GAIN_V_PER_RAD = 1100;
// Measured response delay the old planner shifted exposures by.
constexpr double TRIGGER_DELAY_US = 5350;
const double RATES[] = {5, 10, 20, 50, 100, 150, 200};

static double toD(double rad) { return rad * GAIN_V_PER_RAD * D_PER_VOLT; }

static LaneConfig config() {
  LaneConfig c;
  c.model.raw = false;
  c.model.a2v.x[7] = float(GAIN_V_PER_RAD);
  c.model.a2v.y[8] = float(GAIN_V_PER_RAD);
  return c;
}

// The host model of app/modules/multi-fovea/planner/dynamics/solver.ts: a
// fifth-order Bessel with a 72 Hz chip corner at the 120 Hz setting, then
// the mirror pole pair (datasheet 317 Hz, Q 13).
namespace plant {
constexpr double CORNER_HZ = 72, BESSEL_SCALE = 2.42741070215263;
constexpr double RESONANCE_HZ = 317, Q = 13;

std::complex<double> response(double hz) {
  const std::complex<double> s(0, BESSEL_SCALE * hz / CORNER_HZ);
  const std::complex<double> bessel =
      945.0 + s * (945.0 + s * (420.0 + s * (105.0 + s * (15.0 + s))));
  const double r = hz / RESONANCE_HZ;
  return 945.0 / (bessel * std::complex<double>(1 - r * r, r / Q));
}

// One axis in the time domain, 1 µs steps.
struct Axis {
  double z[5] = {}, m = 0, dm = 0;
  static constexpr double w0 = 2 * PI * CORNER_HZ / BESSEL_SCALE * 1e-6;
  static constexpr double wr = 2 * PI * RESONANCE_HZ * 1e-6;

  void rest(double u) {
    for (double &v : z)
      v = 0;
    z[0] = u / 945;
    m = u;
    dm = 0;
  }
  void derivative(const double (&s)[7], double u, double (&d)[7]) const {
    for (int i = 0; i < 4; i++)
      d[i] = w0 * s[i + 1];
    d[4] = w0 * (u - 945 * s[0] - 945 * s[1] - 420 * s[2] - 105 * s[3] - 15 * s[4]);
    d[5] = s[6];
    d[6] = wr * wr * (945 * s[0] - s[5]) - wr / Q * s[6];
  }
  void step(double u0, double u1, double u2) {
    double s[7] = {z[0], z[1], z[2], z[3], z[4], m, dm}, k[4][7], tmp[7];
    const double us[4] = {u0, u1, u1, u2}, w[4] = {0.5, 0.5, 1, 0};
    for (int stage = 0; stage < 4; stage++) {
      for (int i = 0; i < 7; i++)
        tmp[i] = stage ? s[i] + w[stage - 1] * k[stage - 1][i] : s[i];
      derivative(tmp, us[stage], k[stage]);
    }
    for (int i = 0; i < 7; i++)
      s[i] += (k[0][i] + 2 * k[1][i] + 2 * k[2][i] + k[3][i]) / 6;
    for (int i = 0; i < 5; i++)
      z[i] = s[i];
    m = s[5];
    dm = s[6];
  }
};

// Mirror position over [from, until) for a command `u`, sampled every µs.
template <class Command>
std::vector<Vec2> run(const Command &u, double from, double until) {
  Axis x, y;
  const Vec2 start = u(from);
  x.rest(start.x);
  y.rest(start.y);
  std::vector<Vec2> out;
  for (double t = from; t < until; t += 1) {
    out.push_back({x.m, y.m});
    const Vec2 a = u(t), b = u(t + 0.5), c = u(t + 1);
    x.step(a.x, b.x, c.x);
    y.step(a.y, b.y, c.y);
  }
  return out;
}
} // namespace plant

// The emitted segments as a function of time.
struct Command {
  std::vector<uint64_t> starts;
  std::vector<Point16> p0s;
  std::vector<Segment> segments;

  explicit Command(const Replacement &r) : segments(r.segments) {
    uint64_t t = r.t_start_us;
    Point16 p = r.p0;
    for (const Segment &s : r.segments) {
      starts.push_back(t);
      p0s.push_back(p);
      t += s.duration_us;
      p = s.p3();
    }
  }
  Vec2 operator()(double t) const {
    if (t <= double(starts.front()))
      return {double(p0s.front().x), double(p0s.front().y)};
    size_t i = std::upper_bound(starts.begin(), starts.end(), uint64_t(t)) - starts.begin() - 1;
    if (i >= segments.size())
      i = segments.size() - 1;
    const Sample s = evaluate(p0s[i], segments[i], float(t - double(starts[i])));
    return {s.x, s.y};
  }
};

struct Scan {
  Command command;
  Window exposure;
  Vec2 center;
  double amp_d;
  Fault fault;
};

// Rest a little ahead of where `ref` passes at `t`, so the launch never has
// to catch up with the scan.
static Point16 ahead(const Lane &lane, const Reference &ref, double t) {
  const Vec2 p = lane.reference(ref, t);
  const Vec2 q = p + (lane.reference(ref, t + 1) - p) * 1500.0;
  return {int16_t(std::lround(q.x)), int16_t(std::lround(q.y))};
}

// A visit from rest onto a ring of `amp` at `hz`: the exposure opens `lead`
// after landing and lasts one period.
static Scan ring(double amp, double hz, uint32_t lead) {
  Lane lane(config());
  const uint32_t P = uint32_t(std::lround(1e6 / hz));
  const Reference ref{Target::angle({0, 0}), Shape::ellipse({P, amp * DEG, 1, 0, false}), T0};
  const Vec2 center = lane.reference({Target::angle({0, 0})}, double(T0));
  lane.reset(ahead(lane, ref, double(T0)), T0, 1);
  Fault f = lane.follow(ref, T0);
  const uint64_t open = lane.landing(T0 + 1) + lead;
  const Window w{open, open + P};
  lane.expose(w);
  if (f == Fault::None)
    f = lane.extend(w.close_us + 20'000);
  return {Command(lane.take()), w, center, toD(amp * DEG), f};
}

// A visit from rest onto a sweep of ±amp lasting a period, the exposure. The
// sweep lands moving `lead` before the exposure opens.
static Scan line(double amp, double hz, uint32_t lead) {
  Lane lane(config());
  const uint32_t P = uint32_t(std::lround(1e6 / hz));
  const double reach = amp * DEG * (P + lead) / P;
  const uint64_t land = T0 + 15'000;
  Reference ref{Target::angle({amp * DEG * lead / P, 0}),
                Shape::rasterScan(1, P + lead, 0, 1, reach, 0), land};
  const Vec2 center = lane.reference({Target::angle({0, 0})}, double(T0));
  if (lane.fastest(ref) != Fault::None)
    return {Command(Replacement{0, T0, {}, {Segment{1000}}}), {}, center, 0, Fault::Slew};
  lane.reset(ahead(lane, ref, double(land)), T0, 1);
  lane.visit(ref, T0, land);
  const uint64_t open = land + lead;
  const Window w{open, open + P};
  lane.expose(w);
  const Fault f = lane.extend(w.close_us + 20'000);
  return {Command(lane.take()), w, center, toD(amp * DEG), f};
}

// Radius statistics of a path about the scan center, over the exposure.
struct Radius {
  double mean = 0, low = 1e300, high = 0;
};

template <class Path> static Radius radius(const Path &at, const Scan &s, double shift) {
  Radius r;
  int n = 0;
  for (uint64_t t = s.exposure.open_us; t < s.exposure.close_us; t++, n++) {
    const Vec2 d = at(double(t) + shift) - s.center;
    const double v = std::sqrt(d.x * d.x + d.y * d.y) / s.amp_d;
    r.mean += v;
    r.low = std::min(r.low, v);
    r.high = std::max(r.high, v);
  }
  r.mean /= n;
  return r;
}

// Swept extent along x over the exposure, over the commanded ±amp.
template <class Path> static double span(const Path &at, const Scan &s, double shift) {
  double lo = 1e300, hi = -1e300;
  for (uint64_t t = s.exposure.open_us; t < s.exposure.close_us; t++) {
    const double x = at(double(t) + shift).x - s.center.x;
    lo = std::min(lo, x);
    hi = std::max(hi, x);
  }
  return (hi - lo) / (2 * s.amp_d);
}

static void commanded() {
  printf("  commanded amplitude, worst deviation over the exposure (d):\n");
  for (double amp : {0.1, 0.5}) {
    const double A = toD(amp * DEG), S = baselineLimits().slew(), Acc = baselineLimits().accel();
    const double ringLimit = std::min(S / (2 * PI * A), std::sqrt(Acc / A) / (2 * PI)) * 1e6;
    const double lineLimit = S / (2 * A) * 1e6 * 0.99;
    printf("    %.1f° (%.0f d): ring caps bind above %.0f Hz, a sweep above %.0f Hz\n", amp, A,
           ringLimit, lineLimit);
    for (double hz : RATES)
      for (uint32_t lead : {0u, 3000u}) {
        const Scan r = ring(amp, hz, lead);
        const Scan l = line(amp, hz, lead);
        const bool ringFits = hz < 0.97 * ringLimit, lineFits = hz < 0.97 * lineLimit;
        double ringError = 0, lineError = 0;
        if (r.fault == Fault::None) {
          for (uint64_t t = r.exposure.open_us; t < r.exposure.close_us; t++) {
            const Vec2 d = r.command(double(t)) - r.center;
            ringError = std::max(ringError, std::fabs(std::sqrt(d.x * d.x + d.y * d.y) - A));
          }
        }
        if (l.fault == Fault::None)
          lineError = std::fabs(span(l.command, l, 0) - 1) * 2 * A;
        if (lead == 0)
          printf("      %5.0f Hz  ring %s  sweep %s\n", hz,
                 r.fault == Fault::None ? (std::to_string(ringError).substr(0, 5) + " d").c_str() : "refused ",
                 l.fault == Fault::None ? (std::to_string(lineError).substr(0, 5) + " d").c_str() : "refused");
        EXPECT(ringFits == (r.fault == Fault::None));
        EXPECT(!ringFits || ringError <= 1.5);
        EXPECT(lineFits == (l.fault == Fault::None));
        EXPECT(!lineFits || lineError <= 3.0);
      }
  }
}

static void predicted() {
  printf("  predicted mirror amplitude (filter + mirror), exposure shifted %.0f µs:\n",
         TRIGGER_DELAY_US);
  printf("      Hz |  gain   lag µs | ring steady  lead 3 ms  lead 0 | sweep lead 3 ms  lead 0\n");
  for (double hz : RATES) {
    const std::complex<double> h = plant::response(hz);
    double turned = 0;
    for (double f = 0.5; f <= hz; f += 0.5)
      turned += std::arg(plant::response(f) / plant::response(f - 0.5));
    const double lag = -turned / (2 * PI * hz) * 1e6;
    const Scan r3 = ring(0.1, hz, 3000), r0 = ring(0.1, hz, 0);
    const Scan l3 = line(0.1, hz, 3000), l0 = line(0.1, hz, 0);
    const auto observed = [](const Scan &s, bool round) {
      const double from = double(s.command.starts.front()) - 50'000;
      const std::vector<Vec2> y = plant::run(s.command, from, double(s.exposure.close_us) + 2 * TRIGGER_DELAY_US);
      const auto at = [&](double t) { return y[size_t(t - from)]; };
      return round ? radius(at, s, TRIGGER_DELAY_US).mean : span(at, s, TRIGGER_DELAY_US);
    };
    // A ring that has run for 40 periods.
    Lane lane(config());
    const uint32_t P = uint32_t(std::lround(1e6 / hz));
    const Reference steady{Target::angle({0, 0}), Shape::ellipse({P, 0.1 * DEG, 1, 0, false}), T0};
    const auto ideal = [&](double t) { return lane.reference(steady, t); };
    const double from = double(T0) - 40.0 * P - 200'000;
    const std::vector<Vec2> y = plant::run(ideal, from, double(T0 + P) + TRIGGER_DELAY_US + 10);
    const Scan s{Command(Replacement{0, T0, {}, {Segment{1}}}), {T0, T0 + P},
                 lane.reference({Target::angle({0, 0})}, double(T0)), toD(0.1 * DEG), Fault::None};
    const Radius ss = radius([&](double t) { return y[size_t(t - from)]; }, s, TRIGGER_DELAY_US);
    printf("    %5.0f | %5.3f %8.0f | %8.3f %9.3f %7.3f | %12.3f %7.3f\n", hz, std::abs(h), lag,
           ss.mean, observed(r3, true), observed(r0, true), observed(l3, false), observed(l0, false));
    EXPECT(std::fabs(ss.mean - std::abs(h)) < 2e-3);
  }
}

int main() {
  commanded();
  predicted();
  printf("motion-amplitude: %d checks, %d failures\n", checks, failures);
  return failures ? 1 : 0;
}
