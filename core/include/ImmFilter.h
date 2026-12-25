// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <array>
#include <cmath>

// The interacting-multiple-model filter of one axis: constant position,
// velocity and acceleration, mixed by how well each explains the
// measurements. Pure arithmetic, reads no clock.
namespace Imm {

using Vec3 = std::array<double, 3>;
using Mat3 = std::array<std::array<double, 3>, 3>;

constexpr double FLOOR = 1e-3; // diagonal floor for collapsed dimensions

struct Tuning {
  double measurementVar = 4;   // R (px²)
  double cvAccelPsd = 400;     // white-noise-acceleration PSD (CV)
  double caJerkPsd = 5000;     // white-noise-jerk PSD (CA)
  double cpPosPsd = 1;         // random-walk position PSD (CP)
  double gate = 30;            // joint innovation gate (χ², 2 dof)
  double maxGapMs = 500;       // a time step beyond ±this ms → reinit at the measurement
};

// Model order: 0 = CP, 1 = CV, 2 = CA (matches FULL_TRANSITION / INITIAL_PROB).
inline void modelF(int k, double dt, Mat3 &F) {
  F = {{{0, 0, 0}, {0, 0, 0}, {0, 0, 0}}};
  switch (k) {
  case 0: // CP — constant position
    F[0][0] = 1;
    break;
  case 1: // CV — constant velocity
    F[0][0] = 1; F[0][1] = dt;
    F[1][1] = 1;
    break;
  default: // CA — constant acceleration
    F[0][0] = 1; F[0][1] = dt; F[0][2] = 0.5 * dt * dt;
    F[1][1] = 1; F[1][2] = dt;
    F[2][2] = 1;
    break;
  }
}

inline void modelQ(int k, double dt, const Tuning &t, Mat3 &Q) {
  Q = {{{0, 0, 0}, {0, 0, 0}, {0, 0, 0}}};
  const double d2 = dt * dt, d3 = d2 * dt, d4 = d3 * dt, d5 = d4 * dt;
  switch (k) {
  case 0: // CP — random-walk position; vel/acc floored
    Q[0][0] = t.cpPosPsd * dt;
    Q[1][1] = FLOOR;
    Q[2][2] = FLOOR;
    break;
  case 1: { // CV — white-noise-acceleration over [p,v]; acc floored
    const double q = t.cvAccelPsd;
    Q[0][0] = (q * d3) / 3; Q[0][1] = (q * d2) / 2;
    Q[1][0] = (q * d2) / 2; Q[1][1] = q * dt;
    Q[2][2] = FLOOR;
    break;
  }
  default: { // CA — white-noise-jerk over [p,v,a]
    const double q = t.caJerkPsd;
    Q[0][0] = (q * d5) / 20; Q[0][1] = (q * d4) / 8;  Q[0][2] = (q * d3) / 6;
    Q[1][0] = (q * d4) / 8;  Q[1][1] = (q * d3) / 3;  Q[1][2] = (q * d2) / 2;
    Q[2][0] = (q * d3) / 6;  Q[2][1] = (q * d2) / 2;  Q[2][2] = q * dt;
    break;
  }
  }
}

inline Vec3 matVec(const Mat3 &A, const Vec3 &x) {
  Vec3 out{0, 0, 0};
  for (int i = 0; i < 3; i++) {
    double s = 0;
    for (int j = 0; j < 3; j++) s += A[i][j] * x[j];
    out[i] = s;
  }
  return out;
}

inline Mat3 matMat(const Mat3 &A, const Mat3 &B) {
  Mat3 out{};
  for (int i = 0; i < 3; i++)
    for (int k = 0; k < 3; k++) {
      const double aik = A[i][k];
      if (aik == 0) continue;
      for (int j = 0; j < 3; j++) out[i][j] += aik * B[k][j];
    }
  return out;
}

inline Mat3 transpose(const Mat3 &A) {
  Mat3 out{};
  for (int i = 0; i < 3; i++)
    for (int j = 0; j < 3; j++) out[i][j] = A[j][i];
  return out;
}

inline void symmetrize(Mat3 &A) {
  for (int i = 0; i < 3; i++)
    for (int j = i + 1; j < 3; j++) {
      const double m = 0.5 * (A[i][j] + A[j][i]);
      A[i][j] = A[j][i] = m;
    }
}

inline bool isFiniteVec(const Vec3 &x) {
  for (double v : x) if (!std::isfinite(v)) return false;
  return true;
}
inline bool isFiniteMat(const Mat3 &A) {
  for (const auto &row : A) if (!isFiniteVec(row)) return false;
  return true;
}

inline Mat3 initCovariance(double measurementVar) {
  return {{{measurementVar, 0, 0}, {0, 1e4, 0}, {0, 0, 1e6}}};
}

// Full 3-model transition (rows i→cols j, self-biased) + initial probabilities
// (already normalized — the brick always runs all three models).
constexpr Mat3 kTransition = {{{0.94, 0.05, 0.01},
                               {0.05, 0.90, 0.05},
                               {0.01, 0.09, 0.90}}};
constexpr Vec3 kInitialProb = {0.2, 0.6, 0.2};

// --- per-axis IMM (3 models) -----------------------------------------------
class AxisImm {
public:
  explicit AxisImm(const Tuning &t) : t_(t), R_(t.measurementVar) {
    reset(0);
  }

  void reset(double p) {
    for (int j = 0; j < 3; j++) {
      xs_[j] = {p, 0, 0};
      Ps_[j] = initCovariance(R_);
    }
    mu_ = kInitialProb;
    cbar_ = kInitialProb;
  }

  Vec3 combinedState() const {
    Vec3 x{0, 0, 0};
    for (int j = 0; j < 3; j++)
      for (int k = 0; k < 3; k++) x[k] += mu_[j] * xs_[j][k];
    return x;
  }

  double combinedPosVar() const {
    const double p = combinedState()[0];
    double v = 0;
    for (int j = 0; j < 3; j++) {
      const double d = xs_[j][0] - p;
      v += mu_[j] * (Ps_[j][0][0] + d * d);
    }
    return v;
  }

  // Advance by dt seconds; z = the measured position, or NaN for a miss
  // (predict-only). Returns the pre-update combined measurement + its variance
  // for the caller's JOINT gate.
  void step(double dt, double z, double &predZ, double &predS) {
    predict(dt);
    predictedMeasurement(predZ, predS);
    if (std::isnan(z)) noUpdate();
    else update(z);
  }

  bool degenerate() const {
    for (int j = 0; j < 3; j++)
      if (!isFiniteVec(xs_[j]) || !isFiniteMat(Ps_[j])) return true;
    return false;
  }

private:
  void predict(double dt) {
    // interaction / mixing
    Vec3 cbar{0, 0, 0};
    for (int j = 0; j < 3; j++)
      for (int i = 0; i < 3; i++) cbar[j] += kTransition[i][j] * mu_[i];
    cbar_ = cbar;

    std::array<Vec3, 3> mixedX{};
    std::array<Mat3, 3> mixedP{};
    for (int j = 0; j < 3; j++) {
      Vec3 x0{0, 0, 0};
      for (int i = 0; i < 3; i++) {
        const double w = cbar[j] > 0 ? (kTransition[i][j] * mu_[i]) / cbar[j] : 0;
        for (int k = 0; k < 3; k++) x0[k] += w * xs_[i][k];
      }
      Mat3 P0{};
      for (int i = 0; i < 3; i++) {
        const double w = cbar[j] > 0 ? (kTransition[i][j] * mu_[i]) / cbar[j] : 0;
        const Vec3 d = {xs_[i][0] - x0[0], xs_[i][1] - x0[1], xs_[i][2] - x0[2]};
        for (int a = 0; a < 3; a++)
          for (int b = 0; b < 3; b++)
            P0[a][b] += w * (Ps_[i][a][b] + d[a] * d[b]);
      }
      mixedX[j] = x0;
      mixedP[j] = P0;
    }

    // per-model predict
    for (int j = 0; j < 3; j++) {
      Mat3 F, Q;
      modelF(j, dt, F);
      modelQ(j, dt, t_, Q);
      const Vec3 x = matVec(F, mixedX[j]);
      const Mat3 FP = matMat(F, mixedP[j]);
      Mat3 P = matMat(FP, transpose(F));
      for (int a = 0; a < 3; a++)
        for (int b = 0; b < 3; b++) P[a][b] += Q[a][b];
      symmetrize(P);
      xs_[j] = x;
      Ps_[j] = P;
    }
  }

  void predictedMeasurement(double &z, double &S) const {
    z = 0;
    for (int j = 0; j < 3; j++) z += cbar_[j] * xs_[j][0];
    double s = 0;
    for (int j = 0; j < 3; j++) {
      const double d = xs_[j][0] - z;
      s += cbar_[j] * (Ps_[j][0][0] + d * d);
    }
    S = s + R_;
  }

  void update(double z) {
    Vec3 like{0, 0, 0};
    for (int j = 0; j < 3; j++) {
      Vec3 &x = xs_[j];
      Mat3 &P = Ps_[j];
      const double y = z - x[0];
      const double S = P[0][0] + R_;
      const Vec3 K = {P[0][0] / S, P[1][0] / S, P[2][0] / S};
      x[0] += K[0] * y;
      x[1] += K[1] * y;
      x[2] += K[2] * y;
      Mat3 newP{};
      for (int a = 0; a < 3; a++)
        for (int b = 0; b < 3; b++) newP[a][b] = P[a][b] - K[a] * P[0][b];
      symmetrize(newP);
      Ps_[j] = newP;
      like[j] =
          std::exp(-0.5 * (y * y) / S) / std::sqrt(2 * std::acos(-1.0) * S);
    }
    double sum = 0;
    Vec3 mu{0, 0, 0};
    for (int j = 0; j < 3; j++) {
      mu[j] = cbar_[j] * like[j];
      sum += mu[j];
    }
    if (sum > 0)
      for (int j = 0; j < 3; j++) mu[j] /= sum;
    else
      mu = cbar_;
    mu_ = mu;
  }

  void noUpdate() {
    double sum = 0;
    for (double c : cbar_) sum += c;
    if (sum > 0)
      for (int j = 0; j < 3; j++) mu_[j] = cbar_[j] / sum;
  }

  Tuning t_;
  double R_;
  std::array<Vec3, 3> xs_{};
  std::array<Mat3, 3> Ps_{};
  Vec3 mu_ = kInitialProb;
  Vec3 cbar_ = kInitialProb;
};

} // namespace Imm
