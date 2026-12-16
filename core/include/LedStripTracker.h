// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#pragma once

#include <algorithm>
#include <cmath>
#include <functional>
#include <opencv2/imgproc.hpp>
#include <optional>

struct StripFrame {
  cv::Mat raw, mapX, mapY;
  std::function<void(const cv::Mat &, cv::Mat &)> toMono;

  cv::Mat read(cv::Rect search) const {
    cv::Mat x, y, mono, result;
    if (!mapX.empty()) {
      x = mapX(search);
      y = mapY(search);
    }
    if (!toMono) {
      if (x.empty())
        return raw(search);
      cv::remap(raw, result, x, y, cv::INTER_LINEAR);
      return result;
    }

    // Keep Bayer parity and a halo for demosaicing and bilinear interpolation.
    auto extent = [](const cv::Mat &map, int offset, int size, int limit) {
      double lo = offset, hi = offset + size - 1;
      if (!map.empty())
        cv::minMaxLoc(map, &lo, &hi);
      return cv::Range(std::max(0, cvFloor(lo) - 2) & ~1,
                       std::min(limit, cvCeil(hi) + 3));
    };
    const auto cols = extent(x, search.x, search.width, raw.cols);
    const auto rows = extent(y, search.y, search.height, raw.rows);
    if (cols.size() <= 0 || rows.size() <= 0)
      return cv::Mat::zeros(search.size(), CV_8U);
    toMono(raw(rows, cols), mono);
    if (x.empty())
      return mono(cv::Rect(search.tl() - cv::Point(cols.start, rows.start),
                           search.size()));
    cv::remap(mono, result, x - cols.start, y - rows.start, cv::INTER_LINEAR);
    return result;
  }
};

class LedStripTracker {
  struct Bar {
    cv::Point2d center, axis;
    double length;
    cv::Size bounds;
  };
  std::optional<Bar> last;
  cv::Mat contrast, mask, joined, labels, stats, centroids;
  std::vector<cv::Point2d> pixels;
  int misses = 0;

  std::optional<Bar> fit(const cv::Mat &image, const cv::Mat &source, int label,
                         cv::Rect bounds, double background, bool strict) {
    pixels.clear();
    cv::Point2d sum, light;
    double weight = 0;
    int peak = 0, brightest = 0;
    for (int y = bounds.y; y < bounds.br().y; ++y) {
      const auto *row = image.ptr<uchar>(y);
      const auto *ids = labels.ptr<int>(y);
      const auto *on = mask.ptr<uchar>(y);
      for (int x = bounds.x; x < bounds.br().x; ++x) {
        if (!on[x] || ids[x] != label)
          continue;
        cv::Point2d p(x + .5, y + .5);
        pixels.push_back(p);
        if (strict) {
          peak = std::max(peak, int(row[x]));
          brightest = std::max(brightest, int(source.at<uchar>(y, x)));
        }
        sum += p;
        light += p * (row[x] - background);
        weight += row[x] - background;
      }
    }
    if (pixels.size() < 10 ||
        (strict &&
         (brightest < 150 || (image.data != source.data && peak < 165))))
      return {};
    const auto mean = sum * (1. / pixels.size());
    double xx = 0, xy = 0, yy = 0;
    for (auto p : pixels) {
      auto d = p - mean;
      xx += d.x * d.x;
      xy += d.x * d.y;
      yy += d.y * d.y;
    }
    const double theta = .5 * std::atan2(2 * xy, xx - yy);
    const cv::Point2d axis(std::cos(theta), std::sin(theta));
    const cv::Point2d normal(-axis.y, axis.x);
    if (last && std::abs(last->axis.dot(axis)) < .87)
      return {};
    double lo = 0, hi = 0, variance = 0;
    for (auto p : pixels) {
      const double u = (p - mean).dot(axis), v = (p - mean).dot(normal);
      lo = std::min(lo, u);
      hi = std::max(hi, u);
      variance += v * v;
    }
    double length = hi - lo + 1;
    const double width = std::sqrt(1 + 12 * variance / pixels.size());
    if (length < (strict ? 14 : 9) || length < (strict ? 4.5 : 3.) * width ||
        pixels.size() < length * width * (strict ? .45 : .28))
      return {};
    // A saturated background can hide one end. Anchor the previous span
    // at the visible end only while most of the bar remains measurable.
    if (last && length < last->length - 2) {
      auto clipped = [&](double u) {
        auto p = mean + axis * u;
        return p.x >= 0 && p.y >= 0 && p.x < source.cols && p.y < source.rows &&
               source.at<uchar>(int(p.y), int(p.x)) >= 248;
      };
      const bool left = clipped(lo - 2), right = clipped(hi + 2);
      if (left && right)
        return {};
      if (left || right) {
        if (length < .55 * last->length)
          return {};
        if (left)
          lo = hi - last->length + 1;
        else
          hi = lo + last->length - 1;
        length = last->length;
      }
    }
    if (last && (length < .85 * last->length || length > 1.28 * last->length))
      return {};

    // Weight only the transverse coordinate to tolerate brightness changes
    // along the code.
    const auto mid = mean + axis * ((lo + hi) * .5);
    const auto center = mid + normal * (light * (1 / weight) - mid).dot(normal);
    return Bar{center, axis, length, bounds.size()};
  }

public:
  struct Observation {
    cv::Point2d center;
    double axisRad, lengthPx;
  };

  void reset() {
    last.reset();
    misses = 0;
  }

  std::optional<Observation> update(const StripFrame &frame, cv::Rect seed,
                                    bool automatic) {
    const bool strict = automatic && !last;
    const auto origin =
        last ? last->center
             : cv::Point2d(seed.x + seed.width * .5, seed.y + seed.height * .5);
    const auto extent = last ? last->bounds : seed.size();
    const int margin =
        last ? 20 + 12 * std::min(misses, 3)
             : std::max(16, std::max(seed.width, seed.height) / 2);
    if (last)
      misses = std::min(3, misses + 1);
    bool truncated = false;
    auto best = find(frame, seed, origin, extent, margin, strict, truncated);
    if (!best && !last && truncated && margin < 192)
      best = find(frame, seed, origin, extent, 192, strict, truncated);
    if (!best)
      return {};
    last = best;
    misses = 0;
    return observation(*last);
  }

  std::optional<Observation> axisAt(const StripFrame &frame, cv::Rect roi) {
    // KCF owns the center; a bright neighboring strip must not steer its scan.
    last.reset();
    bool truncated = false;
    auto bar = find(frame, roi, cv::Point2d(roi.x + roi.width * .5, roi.y + roi.height * .5),
                    roi.size(), 20, true, truncated);
    if (bar)
      return observation(*bar);
    return {};
  }

private:
  static Observation observation(const Bar &bar) {
    return {bar.center, std::atan2(bar.axis.y, bar.axis.x), bar.length};
  }

  std::optional<Bar> find(const StripFrame &frame, cv::Rect seed,
                          cv::Point2d origin, cv::Size extent, int margin,
                          bool strict, bool &truncated) {
    const cv::Rect search =
        cv::Rect(cvRound(origin.x - extent.width * .5) - margin,
                 cvRound(origin.y - extent.height * .5) - margin,
                 extent.width + 2 * margin, extent.height + 2 * margin) &
        cv::Rect(0, 0, frame.raw.cols, frame.raw.rows);
    if (search.empty())
      return {};
    cv::Mat image = frame.read(search);
    const cv::Mat source = image;
    double bg = cv::mean(image)[0];
    double peak;
    cv::minMaxLoc(image, nullptr, &peak);
    if (peak < (strict ? 150 : 40))
      return {};
    if (bg > 90) {
      // Measure local contrast relative to the remaining sensor headroom.
      cv::morphologyEx(image, contrast, cv::MORPH_OPEN,
                       cv::getStructuringElement(cv::MORPH_RECT, {15, 15}));
      for (int y = 0; y < image.rows; ++y) {
        const auto *row = image.ptr<uchar>(y);
        auto *base = contrast.ptr<uchar>(y);
        for (int x = 0; x < image.cols; ++x)
          base[x] = 255 * (row[x] - base[x]) / std::max(16, 255 - base[x]);
      }
      image = contrast;
      bg = cv::mean(image)[0];
      cv::minMaxLoc(image, nullptr, &peak);
    }
    if (peak - bg < (strict ? 48 : 22))
      return {};
    cv::threshold(image, mask, bg + .38 * (peak - bg), 255, cv::THRESH_BINARY);
    // Join small LED gaps for grouping only. Fit the undilated bright pixels.
    cv::dilate(mask, joined, cv::Mat(), cv::Point(-1, -1), 2);
    const int count = cv::connectedComponentsWithStats(joined, labels, stats,
                                                       centroids, 8, CV_32S);
    std::optional<Bar> best;
    double bestScore = 1;
    for (int id = 1; id < count; ++id) {
      const int *s = stats.ptr<int>(id);
      cv::Rect bounds(s[0], s[1], s[2], s[3]);
      if (std::max(bounds.width, bounds.height) < 12)
        continue;
      if (!bounds.x || !bounds.y || bounds.br().x >= image.cols ||
          bounds.br().y >= image.rows) {
        if ((bounds & cv::Rect(seed.tl() - search.tl(), seed.size())).area() &&
            s[cv::CC_STAT_AREA] < image.total() / 5)
          truncated = true;
        continue;
      }
      auto bar = fit(image, source, id, bounds, bg, strict);
      if (!bar)
        continue;
      bar->center += cv::Point2d(search.tl());
      auto d = bar->center - origin;
      if (!last) {
        const double radius = strict ? .26 : .5;
        d.x /= radius * seed.width;
        d.y /= radius * seed.height;
      } else
        d *= 1. / margin;
      const double score = d.dot(d);
      if (score < bestScore) {
        bestScore = score;
        best = bar;
      }
    }
    return best;
  }
};
