// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// Steering calibration, stereo geometry and the volt to d scaling.
#include <Motion/Calibration.h>
#include <Motion/Limits.h>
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

static bool near(double a, double b, double eps) { return std::fabs(a - b) <= eps; }

int main() {
  const double x = 0.3, y = -0.7;
  const double terms[10] = {x * x * x, x * x * y, x * y * y, y * y * y, x * x,
                            x * y,     y * y,     x,         y,         1};
  for (int i = 0; i < 10; i++) {
    Cubic2 c;
    c.x[i] = 1;
    c.y[i] = 2;
    const Vec2 v = c({x, y});
    EXPECT(near(v.x, terms[i], 1e-12) && near(v.y, 2 * terms[i], 1e-12));
  }

  EyeModel model;
  model.raw = false;
  const float ax[10] = {-900, 400, 0, 120, 30, -80, 15, 2800, 40, 1.5f};
  const float ay[10] = {200, 0, -650, 0, -20, 60, 10, -35, 2650, -0.8f};
  for (int i = 0; i < 10; i++) {
    model.a2v.x[i] = ax[i];
    model.a2v.y[i] = ay[i];
  }
  model.v2a.x[7] = 1 / 2800.0f;
  model.v2a.y[8] = 1 / 2650.0f;
  model.drift = {0.002, -0.001};

  const Vec2 a{0.031, -0.024};
  const Vec2 v = model.volts(a);
  const Vec2 undrifted = model.a2v(a - model.drift);
  EXPECT(v.x == undrifted.x && v.y == undrifted.y);
  const Vec2 back = model.angle(v);
  EXPECT(near(back.x, a.x, 1e-9) && near(back.y, a.y, 1e-9));

  const EyeModel raw;
  EXPECT(raw.volts({12, -3}).x == 12 && raw.angle({12, -3}).y == -3);

  const Geometry g{60, 0.002};
  const double toe = std::atan(30.0 / 500);
  const Vec2 l = g.eye({0, 0.01}, 500, Eye::L), r = g.eye({0, 0.01}, 500, Eye::R);
  EXPECT(near(l.x, toe, 1e-12) && near(r.x, -toe, 1e-12));
  EXPECT(near(l.y, 0.012, 1e-12) && near(r.y, 0.008, 1e-12));
  const Vec2 parallel = g.eye({0.1, 0}, PARALLEL, Eye::R);
  EXPECT(parallel.x == 0.1 && near(parallel.y, -0.002, 1e-15));
  const double z = 400, gaze = 0.15, side = z * std::tan(gaze);
  EXPECT(near(g.eye({gaze, 0}, z, Eye::L).x, std::atan2(side + 30, z), 1e-12));

  EXPECT(near(D_PER_VOLT, double(Protocol::Limits::D_PER_VOLT), 1e-4));
  EXPECT(near(voltsToD(170), Protocol::Limits::D_MAX, 1));
  EXPECT(near(dToVolts(voltsToD(-42.5)), -42.5, 1e-12));
  EXPECT(rangeD(90, 170) == Protocol::Limits::D_MAX);
  EXPECT(rangeD(30, 170) == int16_t(std::floor(30 * 65535.0 / 200)));
  EXPECT(rangeD(190, 170) == int16_t(std::floor(10 * 65535.0 / 200)));
  EXPECT(rangeD(90, 0) == 0);

  printf("motion-calibration: %d checks, %d failures\n", checks, failures);
  return failures ? 1 : 0;
}
