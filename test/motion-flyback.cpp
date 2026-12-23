// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// Valid scan window per period with minimum-time turns, against the
// time-optimal return under the same caps and the TypeScript Mirror Link
// timing, for Mirror Link's amplitude and frequency ranges.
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

constexpr double DEG = 3.14159265358979323846 / 180;
constexpr uint64_t T0 = 7'000'000'000;
constexpr double GAIN_V_PER_RAD = 1100;
// Kernel blank time over the time-optimal blank. A gap shorter than the
// shortest segment the fitter emits is lengthened to it.
constexpr double BLANK_FACTOR = 1.05;

static const Limits CAPS = baselineLimits();

static EyeModel linearModel() {
  EyeModel m;
  m.raw = false;
  m.a2v.x[7] = float(GAIN_V_PER_RAD);
  m.a2v.y[8] = float(GAIN_V_PER_RAD);
  return m;
}

static EyeModel rigModel() {
  EyeModel m;
  m.raw = false;
  const float ax[10] = {-2500, 900, 0, 300, 40, -120, 25, 1100, 18, 0.8f};
  const float ay[10] = {400, 0, -1500, 0, -30, 90, 12, -22, 1050, -0.5f};
  for (int i = 0; i < 10; i++) {
    m.a2v.x[i] = ax[i];
    m.a2v.y[i] = ay[i];
  }
  m.drift = {0.0015, -0.0007};
  return m;
}

static double toD(double rad) { return rad * GAIN_V_PER_RAD * D_PER_VOLT; }

// Time-optimal one-axis motions under the caps, in d and microseconds.
namespace optimal {
const double S = CAPS.slew(), A = CAPS.accel();

double restToRest(double D) {
  return D <= S * S / A ? 2 * std::sqrt(D / A) : D / S + S / A;
}
// From +v back across D to +v.
double flyback(double v, double D) {
  const double w = std::min(S, std::sqrt(A * D + v * v));
  return 2 * (v + w) / A + (D - (w * w - v * v) / A) / w;
}
double turn(double v) { return 2 * v / A; }

template <class Blank> double longestRow(double period, int rows, Blank blank) {
  double lo = 0, hi = period / rows;
  for (int i = 0; i < 100; i++) {
    const double mid = (lo + hi) / 2;
    (rows * mid + blank(mid) <= period ? lo : hi) = mid;
  }
  return lo;
}
} // namespace optimal

struct Result {
  double valid, blank_us;
  size_t segments;
  double fit;
  bool clean;
};

static double fitError(Lane &lane, const Replacement &r, uint64_t from) {
  double worst = 0;
  uint64_t t = r.t_start_us;
  Point16 p0 = r.p0;
  for (const Segment &s : r.segments) {
    for (int k = 0; k <= 32 && t >= from; k++) {
      const double dt = s.duration_us * k / 32.0;
      const Sample b = evaluate(p0, s, float(dt));
      worst = std::max(worst, peak(Vec2{b.x, b.y} - lane.at(double(t) + dt)) /
                                  lane.tolerance(double(t) + dt));
    }
    t += s.duration_us;
    p0 = s.p3();
  }
  return worst;
}

// Plan `shape` around the origin, then fly it for four periods from rest.
static Result run(const EyeModel &model, Shape shape, uint32_t period_us) {
  LaneConfig c;
  c.model = model;
  Lane lane(c);
  Reference ref{Target::angle({0, 0}), shape, T0};
  Result out{};
  if (lane.closest(ref, period_us) != Fault::None)
    return out;
  const Raster &r = ref.shape.raster;
  const uint32_t P = ref.shape.period();
  EXPECT(ref.shape.invalid() == nullptr);
  EXPECT(period_us == 0 || P == period_us);
  out.valid = double(r.rows) * r.row_us / P;
  out.blank_us = P - double(r.rows) * r.row_us;
  bool blanks = true;
  const uint32_t stride = r.row_us + r.blank_us;
  for (uint32_t t = 0; t < P; t += 7)
    blanks &= ref.shape.blank(t) == (t - std::min<uint32_t>(r.rows - 1u, t / stride) * stride >= r.row_us);
  EXPECT(blanks);
  const auto sweeps = ref.shape.sweeps();
  bool windows = sweeps.size() == r.rows;
  for (unsigned i = 0; windows && i < r.rows; i++)
    windows = sweeps[i].start_us == i * stride && sweeps[i].length_us == r.row_us;
  EXPECT(windows);

  // Wait ahead of the first row so the launch never has to catch up.
  const Vec2 row = lane.reference(ref, double(T0));
  const Vec2 start = row + (lane.reference(ref, T0 + 1.0) - row) * 1500.0;
  lane.reset({int16_t(std::lround(start.x)), int16_t(std::lround(start.y))}, T0, 1);
  lane.follow(ref, T0);
  // Extend in small steps, as the stream thread does.
  const uint64_t until = T0 + 4 * uint64_t(P) + 200'000;
  Fault f = Fault::None;
  for (uint64_t t = T0 + 977; t < until && f == Fault::None; t += 977)
    f = lane.extend(t);
  const Replacement rep = lane.take();
  const Verdict v = checkAll(CAPS, rep.p0, Join::rest(), rep.segments.data(),
                             unsigned(rep.segments.size()), nullptr);
  out.segments = rep.segments.size();
  out.fit = fitError(lane, rep, T0 + 200'000);
  out.clean = f == Fault::None && v == Verdict::Ok && out.fit <= 1;
  if (!out.clean)
    printf("    fault %d verdict %d after %zu segments\n", int(f), int(v), rep.segments.size());
  return out;
}

// Rows' fraction of the mirror's period with the kinematics stage for a
// filter corner (0 none, < 0 the ideal lane), flown for two periods; 0 at a
// fault. `clean`: at its size and within 3 d.
static double modelled(Shape shape, uint32_t period_us, double corner_hz, Fault &fault, bool &clean) {
  LaneConfig c;
  c.model = linearModel();
  if (corner_hz >= 0)
    for (Mirror::Plant &m : c.plant) {
      m.resonance_hz = 317;
      m.q = 13;
      m.delay_us = 25;
      m.filter_corner_hz = float(corner_hz);
    }
  Lane lane(c);
  Reference ref{Target::angle({0, 0}), shape, T0 + 100'000};
  fault = lane.closest(ref, period_us);
  if (fault != Fault::None)
    return 0;
  const uint32_t P = ref.shape.period();
  EXPECT(P == period_us);
  std::vector<Shape::Sweep> sweeps;
  Lane::Residual residual;
  fault = lane.sweeps(ref, sweeps, 0, 0, 0, &residual);
  clean = ref.shape.size() == shape.size() && residual.error_d < 3;
  lane.reset({0, 0}, T0, 1);
  fault = lane.visit(ref, T0, ref.phase_anchor_us);
  for (uint64_t t = T0 + 977; t < ref.phase_anchor_us + 2 * P && fault == Fault::None; t += 977)
    fault = lane.extend(t);
  const Replacement rep = lane.take();
  if (fault == Fault::None &&
      checkAll(CAPS, rep.p0, Join::rest(), rep.segments.data(), unsigned(rep.segments.size()),
               nullptr) != Verdict::Ok)
    fault = Fault::Accel;
  const Raster &r = ref.shape.raster;
  return fault == Fault::None ? double(r.rows) * r.row_us / P : 0;
}

static void profiles() {
  printf("  valid window by filter profile (model; mirror on path in the window):\n");
  printf("  kind      amp°     Hz |   ideal  baseline    lifted  filter-free\n");
  struct Case {
    const char *kind;
    double amp, hz;
  };
  const Case cases[] = {{"sawtooth", 0.1, 20}, {"sawtooth", 0.1, 50},  {"sawtooth", 0.1, 100},
                        {"sawtooth", 0.5, 20}, {"sawtooth", 0.5, 50},  {"sawtooth", 0.5, 100},
                        {"line", 0.5, 20},     {"line", 0.5, 50}};
  const double corners[] = {-1, 72, 3000, 0};
  for (const Case &k : cases) {
    const uint32_t P = uint32_t(std::lround(1e6 / k.hz));
    const bool saw = k.kind[0] == 's';
    printf("  %-8s %5.2f %6.1f |", k.kind, k.amp, k.hz);
    double valid[4];
    bool clean[4];
    for (int i = 0; i < 4; i++) {
      Fault f;
      const Shape shape = saw ? Shape::rasterScan(1, P / 2, 0, 1, k.amp * DEG, 0)
                              : Shape::line(k.amp * DEG, P / 4, 1, 0);
      valid[i] = modelled(shape, P, corners[i], f, clean[i]);
      printf("  %6.2f%%%c", 100 * valid[i], clean[i] ? ' ' : '*');
      EXPECT(f == Fault::None);
    }
    printf("\n");
    // Filter-free is never worse than lifted, lifted never worse than baseline,
    // but for the steps the turns are searched in, where none is loosened (*).
    EXPECT(valid[0] > 0);
    EXPECT(!clean[2] || (clean[3] && valid[3] >= 0.93 * valid[2]));
    EXPECT(!clean[1] || (clean[2] && valid[2] >= 0.97 * valid[1]));
  }
}

static void row(const char *kind, double amp, double hz, const Result &k, double theoryValid,
                double theoryBlank, double ts, int gaps) {
  printf("  %-8s %5.2f %6.1f | %6.2f%% %6.2f%% %6.2f%% | %7.0f %7.0f %5.2f | %5zu %4.2f\n", kind,
         amp, hz, 100 * k.valid, 100 * theoryValid, 100 * ts, k.blank_us, theoryBlank,
         k.blank_us / theoryBlank, k.segments, k.fit);
  EXPECT(k.clean);
  EXPECT(k.blank_us <= BLANK_FACTOR * theoryBlank + gaps * double(FitOptions{}.min_us));
}

// Rows joined without a blank turn through velocity ramps inside the row;
// only the constant-speed part is a sweep.
static void sweepWindows() {
  const Shape line = Shape::line(1.0 * DEG, 8000, 0, 0.4);
  const auto s = line.sweeps();
  EXPECT(s.size() == 2);
  EXPECT(s[0].start_us == 1000 && s[0].length_us == 6000);
  EXPECT(s[1].start_us == 9000 && s[1].length_us == 6000);
  EXPECT(Shape::ellipse({20000, 0.01, 1, 0, false}).sweeps().empty());
  const Shape saw = Shape::rasterScan(1, 9000, 400, 600, 0.01, 0);
  const auto w = saw.sweeps();
  EXPECT(w.size() == 1 && w[0].start_us == 0 && w[0].length_us == 9000 && saw.period() == 10000);
}

int main() {
  printf("  kind      amp°     Hz |  valid  optimal     TS | blank µs optimal ratio |  segs  fit\n");
  const double amps[] = {0.1, 0.5, 1.0, 2.0};
  const double rates[] = {5, 20, 50, 100, 200};
  for (double amp : amps)
    for (double hz : rates) {
      const uint32_t P = uint32_t(std::lround(1e6 / hz));
      const double D = 2 * toD(amp * DEG);
      const double Tf = optimal::longestRow(P, 1, [&](double t) { return optimal::flyback(D / t, D); });
      const Result k = run(linearModel(), Shape::rasterScan(1, P / 2, 0, 1, amp * DEG, 0), P);
      if (k.valid == 0) {
        printf("  sawtooth %5.2f %6.1f | rows exceed the slew cap\n", amp, hz);
        EXPECT(D / Tf > 0.95 * optimal::S);
        continue;
      }
      row("sawtooth", amp, hz, k, Tf / P, P - Tf, 0.9 * (P - 1.0) / P, 1);
    }
  for (double amp : amps)
    for (double hz : rates) {
      const uint32_t P = uint32_t(std::lround(1e6 / hz));
      const double D = 2 * toD(amp * DEG);
      const double Tf = optimal::longestRow(P, 2, [&](double t) { return 2 * optimal::turn(D / t); });
      const Result k = run(linearModel(), Shape::line(amp * DEG, P / 4, 1, 0), P);
      if (k.valid == 0) {
        printf("  line     %5.2f %6.1f | rows exceed the slew cap\n", amp, hz);
        EXPECT(D / Tf > 0.95 * optimal::S);
        continue;
      }
      row("line", amp, hz, k, 2 * Tf / P, P - 2 * Tf, 0.9, 2);
    }
  const uint32_t rowTimes[] = {2000, 5000, 14000};
  for (double amp : {0.5, 1.0})
    for (uint32_t row_us : rowTimes) {
      const int n = 8;
      const double Dx = 2 * toD(amp * DEG), Dy = 2 * toD(amp * DEG);
      const double v = Dx / row_us;
      const double inner = std::max(optimal::turn(v), optimal::restToRest(Dy / (n - 1)));
      const double back = std::max(optimal::turn(v), optimal::restToRest(Dy));
      const double theoryBlank = (n - 1) * inner + back;
      const Result k = run(linearModel(), Shape::snake(n, row_us, 1, 1, amp * DEG, amp * DEG), 0);
      if (k.valid == 0) {
        printf("  snake    %5.2f %6.0fµs rows exceed the slew cap\n", amp, double(row_us));
        EXPECT(v > 0.95 * optimal::S);
        continue;
      }
      const double ts = n * double(row_us) / (n * (row_us + 2000.0) + 32000);
      row("snake", amp, 1e6 / (n * row_us + k.blank_us), k, n * row_us / (n * row_us + theoryBlank),
          theoryBlank, ts, n);
    }

  // The calibrated steering map bends the turns; the caps still hold.
  const Result saw = run(rigModel(), Shape::rasterScan(1, 1, 0, 1, 0.5 * DEG, 0), 20'000);
  const Result snake = run(rigModel(), Shape::snake(8, 5000, 1, 1, 0.5 * DEG, 0.5 * DEG), 0);
  const Result line = run(rigModel(), Shape::line(1.0 * DEG, 1, 1, 0.3), 20'000);
  printf("  calibrated map: sawtooth %.2f%%, snake %.2f%%, rotated line %.2f%% valid\n",
         100 * saw.valid, 100 * snake.valid, 100 * line.valid);
  EXPECT(saw.clean && snake.clean && line.clean);
  Shape tilted = Shape::snake(8, 5000, 1, 1, 0.5 * DEG, 0.5 * DEG);
  tilted.raster.axis_rad = 0.6;
  const Result rotated = run(rigModel(), tilted, 0);
  printf("  rotated snake %.2f%% valid\n", 100 * rotated.valid);
  EXPECT(rotated.clean && rotated.valid > 0.5);
  profiles();
  sweepWindows();
  printf("motion-flyback: %d checks, %d failures\n", checks, failures);
  return failures ? 1 : 0;
}
