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

// The datasheet mirror behind the controller's driver filter at
// `filter_setting_hz`, for a mirror without a record. Its delay is the half
// tick the drive is held over.
constexpr float NOMINAL_RESONANCE_HZ = 317;
constexpr float NOMINAL_Q = 13;
inline Plant nominal(float filter_setting_hz) {
  Plant p;
  p.resonance_hz = NOMINAL_RESONANCE_HZ;
  p.q = NOMINAL_Q;
  p.filter_corner_hz = filter_setting_hz * CORNER_PER_SETTING;
  p.delay_us = Protocol::Limits::TICK_US / 2.0f;
  return p;
}

// A plant's delay counts the half tick a drive written every tick is held
// over on average. Stepped from tick-start samples, the hold supplies that
// half tick itself.
// The plant's tilt in drive units (d): unit gain at rest.
inline Plant inDrive(Plant p) {
  p.gain = 1;
  return p;
}

// Time for the plant's ringing to fall below a thousandth, µs.
inline double settleUs(const Plant &p) {
  return p.rigid() ? 0 : 7 * 2.0 * p.q / (2 * PI * p.resonance_hz * 1e-6);
}

// The controller's shaped brake of an underdamped mode: a step after half
// a damped period cancels the ringing a step at once leaves, the drive
// running on for `run_us` of it first. Zero for a mode that does not ring.
struct ShapedBrake {
  double half_us = 0, run_us = 0;
};
inline ShapedBrake shapedBrake(double resonance_hz, double q) {
  const double zeta = 0.5 / q;
  if (!(resonance_hz > 0) || !(zeta < 1))
    return {};
  const double damped = std::sqrt(1 - zeta * zeta);
  const double K = std::exp(-zeta * PI / damped);
  return {0.5 / (resonance_hz * 1e-6 * damped), K / (1 + K) * 0.5 / (resonance_hz * 1e-6 * damped)};
}

inline Plant stepped(Plant p, float tick_us) {
  p.delay_us = p.delay_us > tick_us / 2 ? p.delay_us - tick_us / 2 : 0;
  return p;
}

// The range a record gives a plant's resonance and Q; zero where it gives
// none.
struct Spread {
  float resonance_lo = 0, resonance_hi = 0, q_lo = 0, q_hi = 0;
  bool any() const { return resonance_lo > 0 || q_lo > 0; }
};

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

inline Spread spread(const Calibration::MirrorAxis &axis) {
  return {axis.resonance_hz.min, axis.resonance_hz.max, axis.q.min, axis.q.max};
}

class Bank;

// Exact discretisation of a Plant for a drive held over each tick.
class Forward {
  friend class Bank;

public:
  static constexpr int STATES = MAX_ORDER;
  static constexpr int HISTORY = MAX_DELAY_TICKS + 2;
  // What step() changes: restoring it rewinds the model.
  struct State {
    float x[STATES];
    float history[HISTORY];
    int newest;
    float held;
  };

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
    // The cascade makes phi lower block triangular: each row stops at the
    // end of its section.
    for (int i = 0; i < STATES; i++) {
      span_[i] = 0;
      for (int j = 0; j < STATES; j++)
        if (phi_[i][j] != 0)
          span_[i] = j + 1;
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
    newest_ = 0;
    held_ = held;
  }

  // Advance one tick with `written` held over it; returns the tilt.
  float step(float written) {
    newest_ = newest_ == 0 ? HISTORY - 1 : newest_ - 1;
    history_[newest_] = written;
    int at = newest_ + whole_;
    if (at >= HISTORY)
      at -= HISTORY;
    const float after = history_[at];
    const float before = history_[at + 1 == HISTORY ? 0 : at + 1];
    if (n_ == 0) {
      held_ = after;
      return output();
    }
    float next[STATES];
    for (int i = 0; i < n_; i++) {
      float v = old_[i] * before + new_[i] * after;
      for (int j = 0; j < span_[i]; j++)
        v += phi_[i][j] * x_[j];
      next[i] = v;
    }
    for (int i = 0; i < n_; i++)
      x_[i] = next[i];
    return output();
  }

  float output() const { return gain_ * (n_ ? x_[position_[sections_ - 1]] : held_); }
  State state() const {
    State s;
    for (int i = 0; i < STATES; i++)
      s.x[i] = x_[i];
    for (int i = 0; i < HISTORY; i++)
      s.history[i] = history_[i];
    s.newest = newest_;
    s.held = held_;
    return s;
  }
  void restore(const State &s) {
    for (int i = 0; i < STATES; i++)
      x_[i] = s.x[i];
    for (int i = 0; i < HISTORY; i++)
      history_[i] = s.history[i];
    newest_ = s.newest;
    held_ = s.held;
  }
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
  // Multiply-adds per step().
  int multiplyAdds() const {
    int k = 0;
    for (int i = 0; i < n_; i++)
      k += span_[i] + 2;
    return k;
  }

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
  // Written values, newest at newest_, older at increasing indices.
  float history_[HISTORY] = {};
  int newest_ = 0;
  int span_[STATES] = {};
};

// Forward models of one axis that differ only in the resonance, stepped
// together: one delay line and one driver filter, each model's pole pair
// driven by the shared filter. Each model is the Forward of its plant.
class Bank {
public:
  static constexpr int MODELS = 9;
  static constexpr int FILTER = Forward::STATES - 2;

  // False when a resonance is not positive or the delay exceeds
  // MAX_DELAY_TICKS.
  bool configure(Plant p, const float (&resonances)[MODELS], float tick_us) {
    for (int k = 0; k < MODELS; k++) {
      if (!(resonances[k] > 0))
        return false;
      p.resonance_hz = resonances[k];
      Forward f;
      if (!f.configure(p, tick_us))
        return false;
      const int nf = f.n_ - 2;
      if (k == 0) {
        nf_ = nf;
        whole_ = f.whole_;
        gain_ = f.gain_;
        f.reset(1);
        for (int i = 0; i < nf; i++) {
          rest_[i] = f.x_[i];
          span_[i] = f.span_[i];
          old_[i] = f.old_[i];
          new_[i] = f.new_[i];
          for (int j = 0; j < nf; j++)
            phi_[i][j] = f.phi_[i][j];
        }
      }
      Model &m = models_[k];
      m.w = f.w_;
      for (int r = 0; r < 2; r++) {
        m.old_[r] = f.old_[nf + r];
        m.new_[r] = f.new_[nf + r];
        for (int j = 0; j < nf; j++)
          m.coupling[r][j] = f.phi_[nf + r][j];
        for (int j = 0; j < 2; j++)
          m.phi[r][j] = f.phi_[nf + r][nf + j];
      }
    }
    reset(0);
    return true;
  }

  // At rest on `held`, with the delay line full of it.
  void reset(float held) {
    for (int i = 0; i < nf_; i++)
      x_[i] = rest_[i] * held;
    for (Model &m : models_) {
      m.x[0] = held;
      m.x[1] = 0;
    }
    for (float &h : history_)
      h = held;
    newest_ = 0;
  }

  // Advance one tick with `written` held over it.
  void step(float written) {
    newest_ = newest_ == 0 ? HISTORY - 1 : newest_ - 1;
    history_[newest_] = written;
    int at = newest_ + whole_;
    if (at >= HISTORY)
      at -= HISTORY;
    const float after = history_[at];
    const float before = history_[at + 1 == HISTORY ? 0 : at + 1];
    float next[MODELS][2];
    for (int k = 0; k < MODELS; k++) {
      const Model &m = models_[k];
      for (int r = 0; r < 2; r++) {
        float v = m.old_[r] * before + m.new_[r] * after;
        for (int j = 0; j < nf_; j++)
          v += m.coupling[r][j] * x_[j];
        v += m.phi[r][0] * m.x[0];
        v += m.phi[r][1] * m.x[1];
        next[k][r] = v;
      }
    }
    float filtered[FILTER];
    for (int i = 0; i < nf_; i++) {
      float v = old_[i] * before + new_[i] * after;
      for (int j = 0; j < span_[i]; j++)
        v += phi_[i][j] * x_[j];
      filtered[i] = v;
    }
    for (int i = 0; i < nf_; i++)
      x_[i] = filtered[i];
    for (int k = 0; k < MODELS; k++) {
      models_[k].x[0] = next[k][0];
      models_[k].x[1] = next[k][1];
    }
  }

  float output(int k) const { return gain_ * models_[k].x[0]; }
  // Tilt rate per µs.
  float rate(int k) const { return gain_ * models_[k].w * models_[k].x[1]; }
  // Forward::energy(held) of model `k`.
  float energy(int k, float held) const {
    const float t = gain_ * (models_[k].x[0] - held), r = gain_ * models_[k].x[1];
    return t * t + r * r;
  }
  int order() const { return nf_ + 2; }
  // Multiply-adds per step().
  int multiplyAdds() const {
    int k = MODELS * 2 * (nf_ + 4);
    for (int i = 0; i < nf_; i++)
      k += span_[i] + 2;
    return k;
  }

private:
  struct Model {
    float w = 0;
    float coupling[2][FILTER] = {};
    float phi[2][2] = {};
    float old_[2] = {}, new_[2] = {};
    float x[2] = {};
  };
  static constexpr int HISTORY = MAX_DELAY_TICKS + 2;

  int nf_ = 0, whole_ = 0, newest_ = 0;
  float gain_ = 1;
  int span_[FILTER] = {};
  float phi_[FILTER][FILTER] = {}, old_[FILTER] = {}, new_[FILTER] = {};
  float rest_[FILTER] = {}, x_[FILTER] = {};
  Model models_[MODELS];
  float history_[HISTORY] = {};
};

} // namespace Motion::Mirror
