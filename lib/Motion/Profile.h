// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// Normalised transfer shapes on u in [0, 1].

#include "Series.h"

namespace Motion {

inline double clamp01(double u) { return u < 0 ? 0 : u > 1 ? 1 : u; }

// Quintic with zero velocity and acceleration at both ends.
inline double smoothStep(double u) {
  return u * u * u * (10 - 15 * u + 6 * u * u);
}

// Step from 0 to 1 whose derivatives of order 1..order vanish at both ends:
// u^(order+1) * sum_j C(order+j, j) (1-u)^j. Order 2 is smoothStep.
template <class V> V blendStep(int order, const V &u) {
  V w = u * -1.0 + 1.0, sum = u * 0.0 + 1.0, power = sum;
  double binomial = 1;
  for (int j = 1; j <= order; j++) {
    binomial = binomial * (order + j) / j;
    power = power * w;
    sum = sum + power * binomial;
  }
  V lead = u;
  for (int k = 0; k < order; k++)
    lead = lead * u;
  return lead * sum;
}

namespace detail {
constexpr int BLEND_TERMS = 24, BLEND_ORDERS = (BLEND_TERMS - 2) / 2;
inline void blendIntegralTerms(int order, double (&c)[BLEND_TERMS]) {
  double binomial = 1;
  for (int j = 0; j <= order; j++) {
    if (j)
      binomial = binomial * (order + j) / j;
    double inner = 1;
    for (int i = 0; i <= j; i++) {
      c[order + 2 + i] += binomial * inner / (order + 2 + i);
      inner = -inner * (j - i) / (i + 1);
    }
  }
}
// blendIntegral's polynomial coefficients for `order`.
inline const double *blendIntegralCoefficients(int order) {
  struct Table {
    double c[BLEND_ORDERS][BLEND_TERMS] = {};
    Table() {
      for (int k = 0; k < BLEND_ORDERS; k++)
        blendIntegralTerms(k, c[k]);
    }
  };
  static const Table table;
  return table.c[order];
}
} // namespace detail

// Integral of blendStep from 0 to u; reaches 1/2 at u = 1.
template <class V> V blendIntegral(int order, const V &u) {
  double own[detail::BLEND_TERMS] = {};
  const bool tabled = order >= 0 && order < detail::BLEND_ORDERS;
  if (!tabled)
    detail::blendIntegralTerms(order, own);
  const double *c = tabled ? detail::blendIntegralCoefficients(order) : own;
  V sum = u * 0.0;
  for (int k = 2 * order + 2; k >= 1; k--)
    sum = (sum + c[k]) * u;
  return sum;
}

// The series of blendStep and blendIntegral at a time where `u` moves at a
// constant rate, as the generic ones compute it, multiplying only the two
// terms a line carries.
namespace detail {
inline bool isLine(const Series &u) {
  for (int k = 2; k < Series::N; k++)
    if (u.c[k] != 0)
      return false;
  return true;
}
inline Series timesLine(const Series &a, const Series &line) {
  Series r;
  r.c[0] = a.c[0] * line.c[0];
  for (int k = 1; k < Series::N; k++) {
    r.c[k] = a.c[k - 1] * line.c[1];
    r.c[k] += a.c[k] * line.c[0];
  }
  return r;
}
} // namespace detail

inline Series blendStep(int order, const Series &u) {
  if (!detail::isLine(u))
    return blendStep<Series>(order, u);
  const Series w = u * -1.0 + 1.0;
  Series sum = u * 0.0 + 1.0, power = sum;
  double binomial = 1;
  for (int j = 1; j <= order; j++) {
    binomial = binomial * (order + j) / j;
    power = detail::timesLine(power, w);
    sum = sum + power * binomial;
  }
  Series lead = u;
  for (int k = 0; k < order; k++)
    lead = detail::timesLine(lead, u);
  return lead * sum;
}

inline Series blendIntegral(int order, const Series &u) {
  if (!detail::isLine(u) || order < 0 || order >= detail::BLEND_ORDERS)
    return blendIntegral<Series>(order, u);
  const double *c = detail::blendIntegralCoefficients(order);
  Series sum = u * 0.0;
  for (int k = 2 * order + 2; k >= 1; k--)
    sum = detail::timesLine(sum + c[k], u);
  return sum;
}

// Integral of smoothStep; contributes half the span at u = 1.
inline double integratedStep(double u) {
  return u * u * u * u * (2.5 - 3 * u + u * u);
}

// Unit initial slope; zero position, velocity and acceleration at u = 1 and
// zero acceleration at u = 0.
inline double launchBasis(double u) {
  const double u3 = u * u * u;
  return u - 6 * u3 + 8 * u3 * u - 3 * u3 * u * u;
}

// Progress from 0 to 1. A calibrated ramp accelerates into a cruise at
// constant velocity; without one, short moves keep the plain smoothStep.
struct Transfer {
  double cruise = 0, ramp = 0;

  static Transfer of(double duration_us, double ramp_us) {
    if (ramp_us > 0)
      return {1, ramp_us / duration_us < 0.4 ? ramp_us / duration_us : 0.4};
    const double ramp = 12000 / duration_us < 0.3 ? 12000 / duration_us : 0.3;
    return {smoothStep(clamp01((duration_us - 30000) / 30000)), ramp};
  }

  double operator()(double u) const {
    const double smooth = smoothStep(u);
    if (cruise == 0)
      return smooth;
    auto distance = [&](double v) {
      return (v < ramp ? ramp * integratedStep(v / ramp) : v - ramp / 2) /
             (1 - ramp);
    };
    const double traveling = u <= 0.5 ? distance(u) : 1 - distance(1 - u);
    return smooth + cruise * (traveling - smooth);
  }
};

} // namespace Motion
