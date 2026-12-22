// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "Swing.h"
#include <algorithm>

namespace Motion {

namespace {

constexpr double PI = Mirror::PI;
// Longest step of the stored response; the series about a step stays exact
// to rounding for the stiffest plant.
constexpr double STEP_US = 50;

std::complex<double> pole(double hz, double q) {
  const double w = 2 * PI * hz * 1e-6, zeta = 0.5 / q;
  return {-zeta * w, w * std::sqrt(std::max(0.0, 1 - zeta * zeta))};
}

} // namespace

Shaper Shaper::of(int order, double hz, double q, double insensitivity) {
  Shaper s;
  if (order <= 0 || !(hz > 0))
    return s;
  order = std::min(order, MOST - 1);
  const double zeta = 0.5 / q, root = std::sqrt(1 - zeta * zeta);
  const double K = std::exp(-zeta * PI / root), half = 1e6 / (2 * hz * root);
  // Binomial expansion of (1 + K z)^order.
  double w[MOST] = {1};
  for (int n = 1; n <= order; n++)
    for (int i = n; i >= 0; i--)
      w[i] = (i < n ? w[i] : 0) + (i ? K * w[i - 1] : 0);
  if (order == 2) {
    w[0] *= 1 + insensitivity;
    w[1] *= 1 - insensitivity;
    w[2] *= 1 + insensitivity;
  }
  double norm = 0;
  for (int i = 0; i <= order; i++)
    norm += w[i];
  s.taps = uint8_t(order + 1);
  for (int i = 0; i <= order; i++) {
    s.at_us[i] = i * half;
    s.weight[i] = w[i] / norm;
  }
  return s;
}

double Shaper::centroid() const {
  double c = 0;
  for (int i = 0; i < taps; i++)
    c += weight[i] * at_us[i];
  return c;
}

double Shaper::residual(double hz, double q) const {
  const std::complex<double> p = pole(hz, q);
  std::complex<double> sum = 0;
  for (int i = 0; i < taps; i++)
    sum += weight[i] * std::exp(-p * double(at_us[i]));
  return std::abs(sum);
}

void Swing::Arc::at(double u, double (&out)[3]) const {
  if (u < 0) {
    out[0] = x0 + v0 * u, out[1] = v0, out[2] = 0;
    return;
  }
  if (u >= length) {
    out[0] = x1 + v1 * (u - length), out[1] = v1, out[2] = 0;
    return;
  }
  const double coastFrom = ramp, coastTo = length - ramp;
  if (u < coastFrom) {
    const double a = (coast - v0) / ramp;
    out[0] = x0 + v0 * u + a * u * u / 2, out[1] = v0 + a * u, out[2] = a;
    return;
  }
  const double reached = x0 + (v0 + coast) / 2 * ramp;
  if (u < coastTo) {
    out[0] = reached + coast * (u - coastFrom), out[1] = coast, out[2] = 0;
    return;
  }
  const double left = length - u, a = (v1 - coast) / ramp;
  out[0] = x1 - v1 * left + a * left * left / 2, out[1] = v1 - a * left, out[2] = a;
}

Swing::Arc Swing::arc(const Line &from, const Line &to, uint32_t ramp_us, uint32_t coast_us,
                      const Shaper &shaper) {
  const double c = shaper.centroid();
  Arc a;
  a.ramp = ramp_us;
  a.length = 2.0 * ramp_us + coast_us;
  a.x0 = from(c), a.v0 = from.rate;
  a.x1 = to(a.length + c), a.v1 = to.rate;
  a.coast = (a.x1 - a.x0 - (a.v0 + a.v1) * a.ramp / 2) / (a.ramp + coast_us);
  return a;
}

bool Swing::fits(const std::vector<Ends> &ends, const Shaper &shaper, const Limits &l,
                 uint32_t length, uint32_t ramp, double after) {
  if (2 * ramp > length || ramp < 1)
    return false;
  const uint32_t coast = length - 2 * ramp;
  // The shaped acceleration is constant between the taps' knots.
  double knots[4 * Shaper::MOST];
  int n = 0;
  for (int i = 0; i < shaper.taps; i++)
    for (double k : {0.0, double(ramp), double(length - ramp), double(length)})
      knots[n++] = shaper.at_us[i] + k;
  std::sort(knots, knots + n);
  if (l.min_phase_us > 0)
    for (int i = 1; i < n; i++)
      if (knots[i] - knots[i - 1] > 0.5 && knots[i] - knots[i - 1] < l.min_phase_us)
        return false;
  const double gap = length + shaper.length() + after;
  for (const Ends &e : ends) {
    Line to = e.to;
    to.at_s += gap;
    const Arc a = arc(e.from, to, ramp, coast, shaper);
    const double first = (a.coast - a.v0) / a.ramp, second = (a.v1 - a.coast) / a.ramp;
    if (std::max({std::fabs(a.v0), std::fabs(a.v1), std::fabs(a.coast)}) > l.slew_d_per_us)
      return false;
    if (!l.shaped_accel && std::max(std::fabs(first), std::fabs(second)) > l.accel_d_per_us2)
      return false;
    const auto base = [&](double u) {
      return u < 0 || u >= a.length ? 0 : u < a.ramp ? first : u < a.length - a.ramp ? 0 : second;
    };
    for (int k = 1; k < n && l.shaped_accel; k++) {
      const double mid = (knots[k - 1] + knots[k]) / 2;
      double shaped = 0;
      for (int i = 0; i < shaper.taps; i++)
        shaped += shaper.weight[i] * base(mid - shaper.at_us[i]);
      if (std::fabs(shaped) > l.accel_d_per_us2)
        return false;
    }
    double reach = 0;
    const auto turning = [&](double v, double acc, double x) {
      if (acc != 0 && v * (v + acc * a.ramp) < 0)
        reach = std::max(reach, std::fabs(x - v * v / (2 * acc)));
    };
    turning(a.v0, first, a.x0);
    double end[3];
    a.at(a.length - a.ramp, end);
    turning(end[1], second, end[0]);
    if (std::max(std::fabs(a.x0), std::fabs(a.x1)) > l.range_d || reach > l.range_d + l.headroom_d)
      return false;
  }
  return true;
}

namespace {
// The shortest arc length whose ramp fits, with `after(T)` past it.
template <class After>
bool shortest(const std::vector<Swing::Ends> &ends, const Shaper &shaper,
              const Swing::Limits &l, After after, uint32_t least, uint32_t longest,
              uint32_t &length, uint32_t &ramp, const Swing::Ringing &ringing);
} // namespace

bool Swing::fastest(const std::vector<Ends> &ends, const Shaper &shaper, const Limits &l,
                    double after, uint32_t &length, uint32_t &ramp, uint32_t least_us,
                    const Ringing &ringing) {
  return shortest(
      ends, shaper, l, [after](uint32_t) { return after; }, least_us, 1u << 21, length, ramp,
      ringing);
}

bool Swing::within(const std::vector<Ends> &ends, const Shaper &shaper, const Limits &l,
                   double gap, uint32_t least, uint32_t &length, uint32_t &ramp,
                   const Ringing &ringing) {
  const double room = gap - shaper.length();
  if (room < 2)
    return false;
  return shortest(
      ends, shaper, l, [room](uint32_t T) { return room - T; }, least, uint32_t(room), length,
      ramp, ringing);
}

namespace {
template <class After>
bool shortest(const std::vector<Swing::Ends> &ends, const Shaper &shaper,
              const Swing::Limits &l, After after, uint32_t least, uint32_t longest,
              uint32_t &length, uint32_t &ramp, const Swing::Ringing &ringing) {
  using Limits = Swing::Limits;
  const auto fits = [&](const Limits &lim, uint32_t T, uint32_t r) {
    return Swing::fits(ends, shaper, lim, T, r, after(T));
  };
  // Coarse ramps, and those that put knots of different taps together or
  // just far enough apart.
  const double H = shaper.taps > 1 ? shaper.at_us[1] : 0, gap = l.min_phase_us + 1;
  const auto ramped = [&](uint32_t T, uint32_t &best) {
    std::vector<double> tries;
    const uint32_t step = T / (ringing ? 64 : 128) + 1;
    for (uint32_t t = T / 2; t >= 1; t = t > step ? t - step : 0)
      tries.push_back(t);
    for (int m = 1; m < shaper.taps; m++)
      for (double edge : {-gap, 0.0, gap}) {
        const double d = m * H + edge;
        tries.insert(tries.end(), {d, T - d, (T - d) / 2});
      }
    std::sort(tries.begin(), tries.end(), std::greater<>());
    double quietest = -1;
    for (double t : tries) {
      const long r = std::lround(t);
      if (r < 1 || 2 * r > long(T) || !fits(l, T, uint32_t(r)))
        continue;
      const double left = ringing ? ringing(T, uint32_t(r)) : 0;
      if (quietest < 0 || left < quietest) {
        quietest = left;
        best = uint32_t(r);
      }
      if (!ringing)
        break;
    }
    return quietest >= 0;
  };
  // The caps alone grow monotonically easier with the length; the knots'
  // spacing does not, so it is searched upward from there.
  Limits loose = l;
  loose.min_phase_us = 0;
  const auto loosely = [&](uint32_t T) {
    for (uint32_t t = T / 2; t >= 1; t = t > T / 128 + 1 ? t - (T / 128 + 1) : 0)
      if (fits(loose, T, t))
        return true;
    return false;
  };
  uint32_t hi = std::min<uint32_t>(64, longest);
  while (!loosely(hi)) {
    if (hi >= longest)
      return false;
    hi = std::min(2 * hi, longest);
  }
  uint32_t lo = hi / 2;
  while (hi - lo > 1) {
    const uint32_t mid = lo + (hi - lo) / 2;
    (loosely(mid) ? hi : lo) = mid;
  }
  hi = std::max(hi, least);
  for (uint32_t T = hi; T < 2 * hi + 4096 && T <= longest; T++) {
    uint32_t r;
    if (ramped(T, r)) {
      length = T;
      ramp = r;
      return true;
    }
  }
  return false;
}
} // namespace

double Swing::ringing(const Arc &a, const Mirror::Plant &plant) {
  if (plant.rigid())
    return 0;
  const std::complex<double> p = pole(plant.resonance_hz, plant.q);
  const auto piece = [&](double acc, double from, double to) {
    return acc * (std::exp(-p * from) - std::exp(-p * to)) / p;
  };
  const std::complex<double> b = piece((a.coast - a.v0) / a.ramp, 0, a.ramp) +
                                 piece((a.v1 - a.coast) / a.ramp, a.length - a.ramp, a.length);
  Mirror::Plant filter = plant;
  filter.resonance_hz = 0;
  filter.delay_us = 0;
  double re, im;
  Mirror::response(filter, plant.resonance_hz, re, im);
  return std::hypot(re, im) * std::abs(b) / p.imag();
}

std::complex<double> Swing::decay(const Mirror::Plant &plant, double t_us) {
  return std::exp(pole(plant.resonance_hz, plant.q) * t_us);
}

void Swing::input(const Axis &a, double s, double (&e)[3]) const {
  const double c = shaper_.centroid();
  e[0] = -(a.arc.x0 + a.arc.v0 * (s - c));
  e[1] = -a.arc.v0;
  e[2] = 0;
  for (int i = 0; i < shaper_.taps; i++) {
    double b[3];
    a.arc.at(s - shaper_.at_us[i], b);
    for (int k = 0; k < 3; k++)
      e[k] += shaper_.weight[i] * b[k];
  }
}

void Swing::build(const Arc (&axes)[2], const Shaper &shaper, const Mirror::Plant (&plant)[2],
                  double until) {
  shaper_ = shaper;
  knots_.clear();
  for (int i = 0; i < shaper.taps; i++) {
    const Arc &a = axes[0];
    for (double k : {0.0, a.ramp, a.length - a.ramp, a.length})
      knots_.push_back(shaper.at_us[i] + k);
  }
  std::sort(knots_.begin(), knots_.end());
  knots_.erase(std::unique(knots_.begin(), knots_.end()), knots_.end());
  end_ = axes[0].length + shaper.length();
  for (int k = 0; k < 2; k++) {
    Axis &a = axis_[k];
    a = Axis{};
    a.arc = axes[k];
    Mirror::Section sec[Mirror::MAX_SECTIONS];
    const int count = Mirror::sections(plant[k], sec);
    double inv[Mirror::MAX_ORDER + 1];
    Mirror::inverse(plant[k], inv);
    a.lag = inv[1];
    const int e = Mirror::order(plant[k]);
    int feed = e;
    for (int i = 0; i < count; i++) {
      const double w = sec[i].w0;
      a.slowest = i ? std::min(a.slowest, w) : w;
      const int x = a.n;
      if (sec[i].first) {
        a.M[x][x] = -w;
        a.M[x][feed] += w;
        a.n += 1;
      } else {
        a.M[x][x + 1] = w;
        a.M[x + 1][x] = -w;
        a.M[x + 1][x + 1] = -2 * sec[i].zeta * w;
        a.M[x + 1][feed] += w;
        a.n += 2;
      }
      feed = x;
    }
    a.out = feed;
    // The departure, its rate and its acceleration.
    a.M[e][e + 1] = 1;
    a.M[e + 1][e + 2] = 1;
    // Column by column: the state each unit state reaches in a step.
    const int dim = a.n + 3;
    for (int c = 0; c < dim; c++) {
      double z[MOST] = {}, term[MOST] = {}, next[MOST];
      z[c] = term[c] = 1;
      for (int j = 1; j <= 60; j++) {
        double largest = 0;
        for (int i = 0; i < dim; i++) {
          double v = 0;
          for (int l = 0; l < dim; l++)
            v += a.M[i][l] * term[l];
          next[i] = v * STEP_US / j;
        }
        for (int i = 0; i < dim; i++) {
          term[i] = next[i];
          z[i] += term[i];
          largest = std::max(largest, std::fabs(term[i]));
        }
        if (largest <= 1e-17)
          break;
      }
      for (int i = 0; i < dim; i++)
        a.step[i][c] = z[i];
    }
    std::array<double, MOST> z{};
    double in[3];
    input(a, 0, in);
    for (int j = 0; j < 3; j++)
      z[size_t(e + j)] = in[j];
    a.s.assign(1, 0.0);
    a.z.assign(1, z);
    grow(a, until);
  }
}

void Swing::grow(Axis &a, double until) {
  while (a.s.back() < until) {
    const double s0 = a.s.back();
    double s1 = s0 + STEP_US;
    const auto k = std::upper_bound(knots_.begin(), knots_.end(), s0);
    if (k != knots_.end() && *k < s1)
      s1 = *k;
    double z[MOST];
    if (s1 - s0 == STEP_US) {
      const int dim = a.n + 3;
      const auto &from = a.z.back();
      for (int i = 0; i < dim; i++) {
        double v = 0;
        for (int l = 0; l < dim; l++)
          v += a.step[i][l] * from[size_t(l)];
        z[i] = v;
      }
    } else {
      state(a, s1, z);
    }
    double in[3];
    input(a, s1, in);
    std::array<double, MOST> next{};
    for (int i = 0; i < a.n; i++)
      next[size_t(i)] = z[i];
    for (int j = 0; j < 3; j++)
      next[size_t(a.n + j)] = in[j];
    a.s.push_back(s1);
    a.z.push_back(next);
  }
}

void Swing::state(const Axis &a, double s, double (&z)[MOST]) const {
  const int dim = a.n + 3;
  size_t k = size_t(std::upper_bound(a.s.begin(), a.s.end(), s) - a.s.begin());
  k = k ? k - 1 : 0;
  double dt = s - a.s[k];
  double term[MOST], next[MOST];
  for (int i = 0; i < dim; i++)
    z[i] = a.z[k][size_t(i)];
  // Past the response built, the command is a line: whole steps carry the
  // state exactly, their powers squared from one step's.
  if (const auto whole = uint64_t(dt / STEP_US); whole > 1) {
    double power[MOST][MOST], product[MOST][MOST];
    for (int i = 0; i < dim; i++)
      for (int l = 0; l < dim; l++)
        power[i][l] = a.step[i][l];
    for (uint64_t n = whole;; n >>= 1) {
      if (n & 1) {
        for (int i = 0; i < dim; i++) {
          double v = 0;
          for (int l = 0; l < dim; l++)
            v += power[i][l] * z[l];
          next[i] = v;
        }
        for (int i = 0; i < dim; i++)
          z[i] = next[i];
      }
      if (n == 1)
        break;
      for (int i = 0; i < dim; i++)
        for (int l = 0; l < dim; l++) {
          double v = 0;
          for (int m = 0; m < dim; m++)
            v += power[i][m] * power[m][l];
          product[i][l] = v;
        }
      for (int i = 0; i < dim; i++)
        for (int l = 0; l < dim; l++)
          power[i][l] = product[i][l];
    }
    dt -= double(whole) * STEP_US;
  }
  for (int i = 0; i < dim; i++)
    term[i] = z[i];
  for (int j = 1; j <= 60; j++) {
    double largest = 0, size = 0;
    for (int i = 0; i < dim; i++) {
      double v = 0;
      for (int l = 0; l < dim; l++)
        v += a.M[i][l] * term[l];
      next[i] = v * dt / j;
    }
    for (int i = 0; i < dim; i++) {
      term[i] = next[i];
      z[i] += term[i];
      largest = std::max(largest, std::fabs(term[i]));
      size = std::max(size, std::fabs(z[i]));
    }
    if (largest <= 1e-17 * (1 + size))
      break;
  }
}

Series Swing::command(int axis, double s) const {
  if (s < 0)
    return {};
  double e[3];
  input(axis_[axis], s, e);
  Series out;
  out.c[0] = e[0], out.c[1] = e[1], out.c[2] = e[2] / 2;
  return out;
}

Series Swing::mirror(int axis, double s) const {
  const Axis &a = axis_[axis];
  if (s < 0)
    return {};
  if (a.n == 0)
    return command(axis, s);
  const int dim = a.n + 3;
  double w[MOST], next[MOST];
  state(a, s, w);
  Series out;
  double factorial = 1;
  for (int j = 0; j < Series::N; j++) {
    if (j)
      factorial *= j;
    out.c[j] = w[a.out] / factorial;
    for (int i = 0; i < dim; i++) {
      double v = 0;
      for (int l = 0; l < dim; l++)
        v += a.M[i][l] * w[l];
      next[i] = v;
    }
    for (int i = 0; i < dim; i++)
      w[i] = next[i];
  }
  return out;
}

void Swing::reach(double until) {
  for (Axis &a : axis_)
    if (a.n && !a.s.empty())
      grow(a, until);
}

double Swing::settled(double eps) {
  double last = end_;
  for (Axis &a : axis_) {
    if (a.n == 0)
      continue;
    // Past the command's end the departure is a line; its response trails
    // it by the plant's lag. Scanned coarsely, then finely before the
    // last coarse step outside `eps`.
    constexpr double COARSE_US = 40, FINE_US = 10, QUIET_US = 2000, LONGEST_US = 200'000;
    const int k = int(&a - axis_);
    const auto outside = [&](double s) {
      if (s > a.s.back())
        grow(a, s + 20 * STEP_US);
      const Series g = mirror(k, s), e = command(k, s);
      const double err = g.c[0] - (e.c[0] - a.lag * e.c[1]);
      const double rate = g.c[1] - e.c[1];
      return std::hypot(err, rate / a.slowest) > eps;
    };
    double quiet = 0, bad = -1;
    for (double s = end_; s < end_ + LONGEST_US && quiet < QUIET_US; s += COARSE_US) {
      if (outside(s)) {
        bad = s;
        quiet = 0;
      } else
        quiet += COARSE_US;
    }
    if (bad < 0)
      continue;
    double fine = bad + FINE_US;
    for (double s = bad + FINE_US; s < bad + COARSE_US; s += FINE_US)
      if (outside(s))
        fine = s + FINE_US;
    last = std::max(last, fine);
  }
  return last;
}

} // namespace Motion
