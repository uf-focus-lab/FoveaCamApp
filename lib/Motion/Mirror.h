// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// Dynamics of one mirror axis from the written drive value to the tilt:
// an optional fifth-order Bessel driver filter, the mechanical pole pair
// and a pure delay. The host planner inverts it; the controller guard steps
// it every tick from the value actually written. Header-only, no heap.

#include <Protocol/Calibration.h>
#include <Protocol/Limits.h>
#include <cmath>
#include <cstdint>

namespace Motion::Mirror {

constexpr int MAX_ORDER = 7;
constexpr int MAX_SECTIONS = 4;
constexpr int MAX_DELAY_TICKS = 64;
constexpr double PI = 3.14159265358979323846;
// Chip corner over the filter setting.
constexpr float CORNER_PER_SETTING = 0.6f;
// Roots of the fifth-order Bessel polynomial normalised to unit delay.
constexpr double BESSEL_REAL = 3.646738595329643;
constexpr double BESSEL_PAIRS[2][2] = {{3.351956399153533, 1.742661416183199},
                                       {2.324674303181645, 3.571022920337976}};
// Bessel frequency scale for a -3 dB corner.
constexpr double BESSEL_CORNER = 2.42741070215263;

struct Plant {
  float resonance_hz = 0;      // 0: rigid
  float q = 1;
  float gain = 1;              // tilt per unit drive at rest
  float delay_us = 0;          // pure delay of the tilt
  float filter_corner_hz = 0;  // 0: no driver filter

  bool rigid() const { return !(resonance_hz > 0); }
  bool filtered() const { return filter_corner_hz > 0; }
  bool ideal() const { return rigid() && !filtered() && delay_us == 0; }
};

// One real pole (first) or a pole pair, unit gain at rest. Rates in rad/µs.
struct Section {
  double w0, zeta;
  bool first;
};

inline int sections(const Plant &p, Section (&out)[MAX_SECTIONS]) {
  int n = 0;
  if (p.filtered()) {
    const double wn = 2 * PI * p.filter_corner_hz * 1e-6 / BESSEL_CORNER;
    out[n++] = {BESSEL_REAL * wn, 1, true};
    for (const auto &r : BESSEL_PAIRS) {
      const double m = std::sqrt(r[0] * r[0] + r[1] * r[1]);
      out[n++] = {m * wn, r[0] / m, false};
    }
  }
  if (!p.rigid())
    out[n++] = {2 * PI * p.resonance_hz * 1e-6, 0.5 / p.q, false};
  return n;
}

inline int order(const Plant &p) {
  Section s[MAX_SECTIONS];
  const int n = sections(p, s);
  int k = 0;
  for (int i = 0; i < n; i++)
    k += s[i].first ? 1 : 2;
  return k;
}

// Coefficients of the inverse operator: drive = sum a[k] d^k/dt^k of the
// tilt over gain, time in µs, before the delay. Returns the order.
inline int inverse(const Plant &p, double (&a)[MAX_ORDER + 1]) {
  for (double &v : a)
    v = 0;
  a[0] = 1;
  Section s[MAX_SECTIONS];
  const int n = sections(p, s);
  int k = 0;
  for (int i = 0; i < n; i++) {
    const double b1 = s[i].first ? 1 / s[i].w0 : 2 * s[i].zeta / s[i].w0;
    const double b2 = s[i].first ? 0 : 1 / (s[i].w0 * s[i].w0);
    const int step = s[i].first ? 1 : 2;
    for (int j = k + step; j >= 0; j--) {
      double v = a[j];
      if (j >= 1)
        v += b1 * a[j - 1];
      if (j >= 2)
        v += b2 * a[j - 2];
      a[j] = v;
    }
    k += step;
  }
  return k;
}

// Tilt over drive at `hz`, delay and gain included.
inline void response(const Plant &p, double hz, double &re, double &im) {
  Section s[MAX_SECTIONS];
  const int n = sections(p, s);
  const double w = 2 * PI * hz * 1e-6;
  double pr = 1, pi = 0;
  for (int i = 0; i < n; i++) {
    const double r = w / s[i].w0;
    const double fr = s[i].first ? 1 : 1 - r * r, fi = s[i].first ? r : 2 * s[i].zeta * r;
    const double nr = pr * fr - pi * fi, ni = pr * fi + pi * fr;
    pr = nr;
    pi = ni;
  }
  const double phase = -w * p.delay_us, m = p.gain / (pr * pr + pi * pi);
  const double cr = std::cos(phase), ci = std::sin(phase);
  re = m * (pr * cr + pi * ci);
  im = m * (pr * ci - pi * cr);
}

// Plant of one axis from a stored record, driven through the record's filter
// model at `filter_setting_hz`.
inline Plant plant(const Calibration::Mirror &m, const Calibration::MirrorAxis &axis,
                   float filter_setting_hz) {
  Plant p;
  p.resonance_hz = axis.resonance_hz.value;
  p.q = axis.q.value;
  p.gain = axis.gain_rad_per_volt.value / Protocol::Limits::D_PER_VOLT;
  p.delay_us = axis.delay_us.value;
  if (m.filter.model == uint8_t(Calibration::FilterModel::Bessel5))
    p.filter_corner_hz = filter_setting_hz * m.filter.corner_per_setting;
  return p;
}

// Exact discretisation of a Plant for a drive held over each tick.
class Forward {
public:
  static constexpr int STATES = MAX_ORDER;

  // False when the delay exceeds MAX_DELAY_TICKS.
  bool configure(const Plant &p, float tick_us) {
    Section s[MAX_SECTIONS];
    const int count = sections(p, s);
    n_ = 0;
    sections_ = count;
    mirror_ = -1;
    gain_ = p.gain;
    w_ = p.rigid() ? 0 : float(2 * PI * p.resonance_hz * 1e-6);
    const double delay = p.delay_us > 0 ? p.delay_us : 0;
    whole_ = int(std::floor(delay / tick_us));
    if (whole_ > MAX_DELAY_TICKS)
      return false;
    const double fraction = delay - whole_ * double(tick_us);
    double A[STATES + 1][STATES + 1] = {};
    int input = -1;
    for (int i = 0; i < count; i++) {
      const double w = s[i].w0;
      const int x = n_;
      position_[i] = x;
      if (s[i].first) {
        A[x][x] = -w;
        if (input >= 0)
          A[x][input] = w;
        else
          A[x][STATES] = w;
        n_ += 1;
      } else {
        A[x][x + 1] = w;
        A[x + 1][x] = -w;
        A[x + 1][x + 1] = -2 * s[i].zeta * w;
        if (input >= 0)
          A[x + 1][input] = w;
        else
          A[x + 1][STATES] = w;
        n_ += 2;
      }
      input = x;
    }
    if (!p.rigid())
      mirror_ = n_ - 2;
    double late[STATES + 1][STATES + 1], early[STATES + 1][STATES + 1];
    exponential(A, tick_us - fraction, late);
    exponential(A, fraction, early);
    for (int i = 0; i < STATES; i++) {
      for (int j = 0; j < STATES; j++) {
        double v = 0;
        for (int k = 0; k < STATES; k++)
          v += late[i][k] * early[k][j];
        phi_[i][j] = float(v);
      }
      double v = 0;
      for (int k = 0; k < STATES; k++)
        v += late[i][k] * early[k][STATES];
      old_[i] = float(v);
      new_[i] = float(late[i][STATES]);
    }
    reset(0);
    return true;
  }

  // At rest on `held`, with the delay line full of it.
  void reset(float held) {
    for (float &v : x_)
      v = 0;
    for (int i = 0; i < sections_; i++)
      x_[position_[i]] = held;
    for (float &h : history_)
      h = held;
    held_ = held;
  }

  // Advance one tick with `written` held over it; returns the tilt.
  float step(float written) {
    for (int i = MAX_DELAY_TICKS + 1; i > 0; i--)
      history_[i] = history_[i - 1];
    history_[0] = written;
    const float before = history_[whole_ + 1], after = history_[whole_];
    if (n_ == 0) {
      held_ = after;
      return output();
    }
    float next[STATES];
    for (int i = 0; i < n_; i++) {
      float v = old_[i] * before + new_[i] * after;
      for (int j = 0; j < n_; j++)
        v += phi_[i][j] * x_[j];
      next[i] = v;
    }
    for (int i = 0; i < n_; i++)
      x_[i] = next[i];
    return output();
  }

  float output() const { return gain_ * (n_ ? x_[position_[sections_ - 1]] : held_); }
  // Tilt rate per µs; 0 for a rigid unfiltered mirror.
  float rate() const {
    if (mirror_ >= 0)
      return gain_ * w_ * x_[mirror_ + 1];
    return 0;
  }
  // theta^2 + (theta'/omega)^2 of the mirror pole pair: the square of the
  // amplitude it would ring at if the drive were released.
  float energy() const {
    if (mirror_ < 0) {
      const float t = output();
      return t * t;
    }
    const float t = gain_ * x_[mirror_], r = gain_ * x_[mirror_ + 1];
    return t * t + r * r;
  }
  // The same about the tilt the mirror settles at with `held` written.
  float energy(float held) const {
    if (mirror_ < 0) {
      const float t = output() - gain_ * held;
      return t * t;
    }
    const float t = gain_ * (x_[mirror_] - held), r = gain_ * x_[mirror_ + 1];
    return t * t + r * r;
  }
  int order() const { return n_; }

private:
  // exp(M t) for the augmented matrix M = [A b; 0 0] by scaling and
  // squaring of a Taylor series.
  static void exponential(const double (&A)[STATES + 1][STATES + 1], double t,
                          double (&out)[STATES + 1][STATES + 1]) {
    constexpr int M = STATES + 1;
    double norm = 0;
    for (int i = 0; i < M; i++) {
      double row = 0;
      for (int j = 0; j < M; j++)
        row += std::fabs(A[i][j] * t);
      norm = row > norm ? row : norm;
    }
    int squarings = 0;
    while (norm > 0.25 && squarings < 40) {
      norm /= 2;
      squarings++;
    }
    const double scale = t / double(1ull << squarings);
    double term[M][M], sum[M][M], next[M][M];
    for (int i = 0; i < M; i++)
      for (int j = 0; j < M; j++)
        term[i][j] = sum[i][j] = i == j ? 1 : 0;
    for (int k = 1; k <= 16; k++) {
      for (int i = 0; i < M; i++)
        for (int j = 0; j < M; j++) {
          double v = 0;
          for (int l = 0; l < M; l++)
            v += term[i][l] * A[l][j];
          next[i][j] = v * scale / k;
        }
      for (int i = 0; i < M; i++)
        for (int j = 0; j < M; j++) {
          term[i][j] = next[i][j];
          sum[i][j] += next[i][j];
        }
    }
    for (int s = 0; s < squarings; s++) {
      for (int i = 0; i < M; i++)
        for (int j = 0; j < M; j++) {
          double v = 0;
          for (int l = 0; l < M; l++)
            v += sum[i][l] * sum[l][j];
          next[i][j] = v;
        }
      for (int i = 0; i < M; i++)
        for (int j = 0; j < M; j++)
          sum[i][j] = next[i][j];
    }
    for (int i = 0; i < M; i++)
      for (int j = 0; j < M; j++)
        out[i][j] = sum[i][j];
  }

  int n_ = 0, sections_ = 0, mirror_ = -1, whole_ = 0;
  int position_[MAX_SECTIONS] = {};
  float gain_ = 1, w_ = 0, held_ = 0;
  float phi_[STATES][STATES] = {}, old_[STATES] = {}, new_[STATES] = {};
  float x_[STATES] = {};
  float history_[MAX_DELAY_TICKS + 2] = {};
};

} // namespace Motion::Mirror
