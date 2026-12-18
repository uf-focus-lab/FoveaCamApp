// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// Mirror.h against an independent continuous plant: the inverse operator
// is the exact reciprocal of the response, and the tick stepper the guard
// runs matches a fine RK4 integration of the same drive at 20 kHz.
#include <Motion/Mirror.h>
#include <complex>
#include <cstdio>
#include <vector>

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

constexpr double PI = 3.14159265358979323846;
constexpr float TICK_US = float(Protocol::Limits::TICK_US);
// Largest stepper error over the reference, per unit of drive scale.
constexpr double STEP_ERROR = 1e-5;

// Fifth-order Bessel in controllable form, then the mirror pole pair, then
// the gain; written from the transfer functions, not from Mirror.h.
struct Reference {
  double corner_hz, resonance_hz, q, gain;
  double z[5] = {}, m = 0, dm = 0;

  double wn() const { return 2 * PI * corner_hz * 1e-6 / 2.42741070215263; }
  double wr() const { return 2 * PI * resonance_hz * 1e-6; }

  void rest(double u) {
    for (double &v : z)
      v = 0;
    z[0] = u / 945;
    m = u;
    dm = 0;
  }
  void derivative(const double (&s)[7], double u, double (&d)[7]) const {
    double filtered = u;
    if (corner_hz > 0) {
      for (int i = 0; i < 4; i++)
        d[i] = wn() * s[i + 1];
      d[4] = wn() * (u - 945 * s[0] - 945 * s[1] - 420 * s[2] - 105 * s[3] - 15 * s[4]);
      filtered = 945 * s[0];
    } else {
      for (int i = 0; i < 5; i++)
        d[i] = 0;
    }
    if (resonance_hz > 0) {
      d[5] = s[6];
      d[6] = wr() * wr() * (filtered - s[5]) - wr() / q * s[6];
    } else {
      d[5] = d[6] = 0;
    }
  }
  void step(double u, double h) {
    double s[7] = {z[0], z[1], z[2], z[3], z[4], m, dm}, k[4][7], tmp[7];
    const double w[3] = {0.5, 0.5, 1};
    for (int stage = 0; stage < 4; stage++) {
      for (int i = 0; i < 7; i++)
        tmp[i] = stage ? s[i] + w[stage - 1] * h * k[stage - 1][i] : s[i];
      derivative(tmp, u, k[stage]);
    }
    for (int i = 0; i < 7; i++)
      s[i] += h * (k[0][i] + 2 * k[1][i] + 2 * k[2][i] + k[3][i]) / 6;
    for (int i = 0; i < 5; i++)
      z[i] = s[i];
    m = s[5];
    dm = s[6];
  }
  // Without a mirror the output is the filter's.
  double output(double u) const {
    if (resonance_hz > 0)
      return gain * m;
    return gain * (corner_hz > 0 ? 945 * z[0] : u);
  }
};

static Mirror::Plant plantOf(double corner, double resonance, double q, double delay) {
  Mirror::Plant p;
  p.filter_corner_hz = float(corner);
  p.resonance_hz = float(resonance);
  p.q = float(q);
  p.gain = 1.0f;
  p.delay_us = float(delay);
  return p;
}

static void inverseIsReciprocal() {
  const Mirror::Plant plants[] = {plantOf(72, 317, 13, 0), plantOf(3000, 317, 13, 0),
                                  plantOf(0, 317, 13, 0), plantOf(72, 0, 1, 0)};
  for (const Mirror::Plant &p : plants) {
    double a[Mirror::MAX_ORDER + 1];
    const int n = Mirror::inverse(p, a);
    EXPECT(n == Mirror::order(p));
    double worst = 0;
    for (double hz : {1.0, 10.0, 72.0, 150.0, 317.0, 500.0, 2000.0}) {
      const std::complex<double> s(0, 2 * PI * hz * 1e-6);
      std::complex<double> P = 0, power = 1;
      for (int k = 0; k <= n; k++, power *= s)
        P += a[k] * power;
      double re, im;
      Mirror::response(p, hz, re, im);
      worst = std::max(worst, std::abs(P * std::complex<double>(re, im) - 1.0));
    }
    EXPECT(worst < 1e-9);
  }
  // The section roots rebuild the Bessel polynomial.
  const double r = Mirror::BESSEL_REAL;
  double poly[6] = {r, 1};
  for (const auto &pair : Mirror::BESSEL_PAIRS) {
    const double q0 = pair[0] * pair[0] + pair[1] * pair[1], q1 = 2 * pair[0];
    double next[6] = {};
    for (int i = 0; i < 6; i++) {
      next[i] += q0 * poly[i];
      if (i >= 1)
        next[i] += q1 * poly[i - 1];
      if (i >= 2)
        next[i] += poly[i - 2];
    }
    for (int i = 0; i < 6; i++)
      poly[i] = next[i];
  }
  const double bessel[6] = {945, 945, 420, 105, 15, 1};
  for (int i = 0; i < 6; i++)
    EXPECT(std::fabs(poly[i] - bessel[i]) < 1e-6 * bessel[i]);
}

// Drive written at each tick: steps, a 200 Hz sine and a ramp.
static double drive(int k) {
  const double t = k * double(TICK_US);
  double u = 600 * std::sin(2 * PI * 200 * t * 1e-6) + 0.02 * t;
  if (k > 400)
    u += 900;
  if (k > 1200)
    u -= 1500;
  return u;
}

// Worst |stepper - reference| over 2000 ticks, relative to the drive scale.
static double stepperError(const Mirror::Plant &p, double &energyError) {
  Mirror::Forward f;
  if (!f.configure(p, TICK_US))
    return 1e300;
  f.reset(float(drive(0)));
  Reference ref{p.filter_corner_hz, p.resonance_hz, p.q, p.gain};
  ref.rest(drive(0));
  const int whole = int(std::floor(p.delay_us / TICK_US));
  const double fraction = p.delay_us - whole * double(TICK_US);
  const auto written = [&](int k) { return drive(k < 0 ? 0 : k); };
  double worst = 0;
  energyError = 0;
  constexpr int SUB = 100;
  for (int k = 0; k < 2000; k++) {
    const float out = f.step(float(drive(k)));
    const double before = written(k - whole - 1), after = written(k - whole);
    const double h1 = fraction / SUB, h2 = (TICK_US - fraction) / SUB;
    for (int i = 0; i < SUB; i++)
      if (h1 > 0)
        ref.step(before, h1);
    for (int i = 0; i < SUB; i++)
      ref.step(after, h2);
    worst = std::max(worst, std::fabs(out - ref.output(after)));
    if (p.resonance_hz > 0) {
      const double w = 2 * PI * p.resonance_hz * 1e-6;
      const double e = p.gain * p.gain * (ref.m * ref.m + ref.dm * ref.dm / (w * w));
      energyError = std::max(energyError, std::fabs(std::sqrt(f.energy()) - std::sqrt(e)));
    }
  }
  return worst / 1500;
}

int main() {
  inverseIsReciprocal();
  printf("  stepper against RK4 at the %g us tick (error per unit drive):\n", double(TICK_US));
  const struct {
    const char *name;
    Mirror::Plant plant;
  } cases[] = {
      {"baseline 72 Hz corner", plantOf(72, 317, 13, 0)},
      {"baseline, 137 us delay", plantOf(72, 317, 13, 137)},
      {"lifted 3 kHz corner", plantOf(3000, 317, 13, 0)},
      {"filter-free", plantOf(0, 317, 13, 0)},
      {"filter-free, Q 30, 18 us", plantOf(0, 290, 30, 18)},
      {"filter only", plantOf(72, 0, 1, 40)},
  };
  for (const auto &c : cases) {
    double energy = 0;
    const double e = stepperError(c.plant, energy);
    printf("    %-26s  tilt %.2e  amplitude %.2e d\n", c.name, e, energy);
    EXPECT(e < STEP_ERROR);
    EXPECT(energy < STEP_ERROR * 1500);
  }
  Mirror::Forward f;
  EXPECT(!f.configure(plantOf(72, 317, 13, (Mirror::MAX_DELAY_TICKS + 1) * TICK_US), TICK_US));
  EXPECT(f.configure(plantOf(72, 317, 13, 0), TICK_US));
  f.reset(100);
  for (int k = 0; k < 100; k++)
    f.step(100);
  EXPECT(std::fabs(f.output() - 100) < 1e-3);
  EXPECT(std::fabs(f.energy() - 100 * 100) < 1);
  printf("motion-mirror: %d checks, %d failures\n", checks, failures);
  return failures ? 1 : 0;
}
