// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// Licensed under the MIT license.
#include "RasterBands.h"

namespace Arv {
void RasterBands::join(Strip &a, const Strip &b, int sign) {
  if (!joined_) return;
  if (sign > 0) a.next = RasterJoin::measure(a.signal, a.y, b.signal, b.y);
  a.next.apply<int>(total_, a.signal, a.y, b.signal, b.y, sign);
  if (sign < 0) a.next.valid = false;
}

cv::Range RasterBands::locate(const Pixels &image, int count,
                              double exposure) const {
  const int h = image.rows(), n = count;
  const int core = std::min(h, (2 * h + n - 1) / (n - 1));
  const int span = std::min(h, core + 32);
  // Locate the strongest band using sparse samples of temporal contrast.
  // The first picture can contain the signal itself, so use luminance
  // during startup. Update the background from widely spaced exposures.
  const bool first = strips_.empty();
  std::vector<int> energy(h);
  int sum = 0, best = -1, top = 0;
  for (int y = 0; y < h; ++y) {
    const auto *row = image.ptr<cv::Vec4b>(y);
    const auto *bg = background_.ptr<cv::Vec4b>(y);
    for (int x = 0; x < image.cols(); x += 8) {
      int contrast = 0;
      for (int c = 0; c < 3; ++c)
        contrast = std::max(
            contrast, int(row[x][c]) - (first ? 0 : int(bg[x][c] * exposure)));
      energy[y] += std::max(0, contrast - 8);
    }
    sum += energy[y];
    if (y >= core) sum -= energy[y - core];
    if (y >= core - 1 && sum > best) {
      best = sum;
      top = std::clamp(y + 1 - core - 16, 0, h - span);
    }
  }
  return {top, top + span};
}

void RasterBands::evict() {
  join(strips_.back(), strips_.front(), -1);
  join(strips_.front(), strips_[1], -1);
  const auto &old = strips_.front();
  auto dest = total_.rowRange(old.y, old.y + old.signal.rows);
  cv::subtract(dest, old.signal, dest, cv::noArray(), CV_32S);
  strips_.pop_front();
}

void RasterBands::accumulate(Strip &strip, const Pixels &band,
                             double exposure) {
  auto region = total_.rowRange(strip.y, strip.y + band.rows());
  if (!strip.signal.empty())
    cv::subtract(region, strip.signal, region, cv::noArray(), CV_32S);
  auto bg = background_.rowRange(strip.y, strip.y + band.rows());
  if (exposure != 1) bg.convertTo(scaled_, CV_8U, exposure);
  cv::subtract(band, exposure == 1 ? bg : scaled_, strip.signal);
  cv::add(region, strip.signal, region, cv::noArray(), CV_32S);
}

// At most two neighboring bands illuminate the same pixel. For equal
// exposures the minimum of three samples is ambient. A short tail may
// arrive before we know the phase, so discard one low outlier among four.
// Keep the estimate in full-exposure units to avoid amplifying rounding.
void RasterBands::learnBackground(const Pixels &image, bool uneven,
                                  bool last) {
  if (strips_.empty()) return;
  if (uneven) {
    cv::max(background_, image, scaled_);
    if (second_.empty())
      scaled_.copyTo(second_);
    else
      cv::min(second_, scaled_, second_);
    if (last) {
      background_ = std::move(second_);
      return;
    }
  }
  cv::min(background_, image, background_);
}

void RasterBands::append(const Pixels &image, size_t phase,
                         const std::vector<double> &widths, bool inOrder,
                         bool ambient, cv::Mat &output) {
  joined_ = inOrder;
  const auto count = widths.size();
  const bool uneven = widths.back() != widths.front();
  const size_t warmup = uneven ? 4 : 3;
  const auto exposure = [&](size_t age) {
    if (phase == count) return 1.;
    return widths[(phase + count - age) % count] / widths.front();
  };
  if (total_.empty()) {
    // 256 raw contributions fit in 16 bits, their seam adjustments may not.
    total_ = cv::Mat::zeros(image.size(), CV_32SC4);
    image.copyTo(background_);
  }
  const auto rows = locate(image, int(count), exposure(0));
  if (strips_.size() == count) evict();

  const size_t n = strips_.size();
  if (n < warmup) {
    const bool ready = n + 1 == warmup;
    learnBackground(image, uneven, ready);
    for (size_t i = 0; i < n; ++i) {
      auto &old = strips_[i];
      accumulate(old, old.raw, exposure(n - i));
      if (ready) {
        old.raw.release();
        if (i && phase != n - i) join(strips_[i - 1], old, 1);
      }
    }
  } else {
    // If the first observed flyback identifies our previous provisional
    // band as the short tail, replace its signal and the join it touches.
    auto &previous = strips_.back();
    if (!previous.raw.empty()) {
      if (phase == 0) {
        auto &neighbor = strips_[n - 2];
        join(neighbor, previous, -1);
        accumulate(previous, previous.raw, exposure(1));
        join(neighbor, previous, 1);
      }
      previous.raw.release();
    }
    if (phase == 0 || phase == count / 2)
      cv::min(background_, image, background_);
  }

  const auto band = image.rowRange(rows);
  strips_.push_back({rows.start, {}, {}, {}});
  auto &current = strips_.back();
  if (n + 1 < warmup || (uneven && phase == count)) band.copyTo(current.raw);
  accumulate(current, band, exposure(0));
  if (n + 1 >= warmup && phase != 0) join(strips_[n - 1], current, 1);
  if (strips_.size() == count && phase != count - 1)
    join(current, strips_.front(), 1);
  if (strips_.size() == 1)
    image.copyTo(output);
  else if (ambient)
    total_.convertTo(output, CV_8U);
  else
    cv::add(total_, background_, output, cv::noArray(), CV_8U);
}
} // namespace Arv
