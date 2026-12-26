// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "MotionClock.h"

#include <algorithm>
#include <cmath>
#include <limits>
#include <vector>

namespace Motion {

void ClockModel::add(int64_t sendNs, int64_t recvNs, uint64_t controllerUs) {
  if (recvNs < sendNs || controllerUs == 0)
    return;
  std::scoped_lock lk(mtx_);
  samples_++;
  const Sample s{sendNs + (recvNs - sendNs) / 2, double(controllerUs),
                 recvNs - sendNs};
  if (!bins_.empty() && bins_.back().midNs / BIN_NS == s.midNs / BIN_NS) {
    if (s.rttNs < bins_.back().rttNs)
      bins_.back() = s;
  } else {
    bins_.push_back(s);
    while (bins_.size() > BINS)
      bins_.pop_front();
  }
  fit();
}

void ClockModel::fit() {
  valid_ = true;
  const Sample last = bins_.back();
  if (bins_.size() < 3 || last.midNs - bins_.front().midNs < MIN_SPAN_NS) {
    const Sample best = *std::min_element(
        bins_.begin(), bins_.end(),
        [](const Sample &a, const Sample &b) { return a.rttNs < b.rttNs; });
    refControllerUs_ = best.controllerUs + (last.midNs - best.midNs) / 1e3 * rate_;
    refHostNs_ = last.midNs;
    residualUs_ = best.rttNs / 2e3;
    return;
  }
  std::vector<bool> used(bins_.size(), true);
  double a = 0, b = rate_, rms = 0;
  for (int pass = 0; pass < 2; pass++) {
    double sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (size_t i = 0; i < bins_.size(); i++) {
      if (!used[i])
        continue;
      const Sample &s = bins_[i];
      const double x = (s.midNs - last.midNs) / 1e3;
      const double y = s.controllerUs - last.controllerUs;
      const double w = 1.0 / std::pow(s.rttNs / 1e3 + 5.0, 2);
      sw += w, sx += w * x, sy += w * y, sxx += w * x * x, sxy += w * x * y;
    }
    const double det = sw * sxx - sx * sx;
    if (det <= 0)
      break;
    b = std::clamp((sw * sxy - sx * sy) / det, 1 - MAX_DRIFT, 1 + MAX_DRIFT);
    a = (sy - b * sx) / sw;
    double se = 0, n = 0;
    for (size_t i = 0; i < bins_.size(); i++) {
      if (!used[i])
        continue;
      const Sample &s = bins_[i];
      const double r = s.controllerUs - last.controllerUs -
                       (a + b * (s.midNs - last.midNs) / 1e3);
      se += r * r, n++;
    }
    rms = n ? std::sqrt(se / n) : 0;
    const double cut = std::max(3 * rms, 5.0);
    size_t kept = 0;
    for (size_t i = 0; i < bins_.size(); i++) {
      const Sample &s = bins_[i];
      const double r = s.controllerUs - last.controllerUs -
                       (a + b * (s.midNs - last.midNs) / 1e3);
      used[i] = std::fabs(r) <= cut;
      kept += used[i];
    }
    if (kept < 3)
      break;
  }
  rate_ = b;
  refHostNs_ = last.midNs;
  refControllerUs_ = last.controllerUs + a;
  residualUs_ = rms;
}

bool ClockModel::valid() const {
  std::scoped_lock lk(mtx_);
  return valid_;
}

double ClockModel::toController(int64_t hostNs) const {
  std::scoped_lock lk(mtx_);
  return refControllerUs_ + (hostNs - refHostNs_) / 1e3 * rate_;
}

int64_t ClockModel::toHost(double controllerUs) const {
  std::scoped_lock lk(mtx_);
  return refHostNs_ + int64_t(std::llround((controllerUs - refControllerUs_) / rate_ * 1e3));
}

double ClockModel::errorUs(int64_t hostNs) const {
  std::scoped_lock lk(mtx_);
  return errorAt(hostNs);
}

double ClockModel::errorAt(int64_t hostNs) const {
  double least = std::numeric_limits<double>::infinity();
  for (const Sample &s : bins_) {
    const double missed = std::fabs(refControllerUs_ + (s.midNs - refHostNs_) / 1e3 * rate_ - s.controllerUs);
    least = std::min(least, missed + s.rttNs / 2e3 + 2 * MAX_DRIFT * std::abs(hostNs - s.midNs) / 1e3);
  }
  return least;
}

ClockModel::Summary ClockModel::summary() const {
  std::scoped_lock lk(mtx_);
  Summary s;
  s.samples = samples_;
  s.bins = bins_.size();
  s.driftPpm = (rate_ - 1) * 1e6;
  s.residualUs = residualUs_;
  s.errorUs = bins_.empty() ? 0 : errorAt(refHostNs_);
  s.refHostNs = refHostNs_;
  s.refControllerUs = refControllerUs_;
  int64_t best = 0;
  for (const Sample &b : bins_)
    if (!best || b.rttNs < best)
      best = b.rttNs;
  s.rttMinUs = best / 1e3;
  return s;
}

} // namespace Motion
