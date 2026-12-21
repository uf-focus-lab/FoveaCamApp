// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#pragma once

#include <algorithm>
#include <cmath>
#include <functional>
#include <limits>
#include <opencv2/imgproc.hpp>
#include <optional>
#include <vector>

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


// Follows one lit segment along an LED strip. While its velocity is known it
// searches a window around the predicted position whose margin grows with the
// recent speed and the elapsed time; after misses it widens to the segment's
// learned travel and then to the whole strip row, which is also where a fresh
// (re)lock looks next. `partition` keeps several trackers on one strip inside
// disjoint stretches of it.
class LedStripTracker {
  static constexpr double kFloorPx = 20, kLead = 2.5, kVelocityGain = .5,
                          kPaceDecay = .9, kLengthRate = .1;
  // A candidate must stand out from the window's background by both an
  // absolute contrast and a multiple of the sensor noise, so the exposure
  // sets neither and a dark or noise-only window yields nothing.
  static constexpr double kContrast = 10, kStrictContrast = 16, kSnr = 6,
                          kStrictSnr = 8, kMaskSnr = 4, kRampSnr = 2;
  static constexpr double kExcess = 6, kStrictExcess = 10, kRiseShare = .3;
  static constexpr int kSaturated = 248;
  static constexpr int kTravelSearchAfter = 2, kRowSearchAfter = 3;
  static constexpr double kNone = std::numeric_limits<double>::infinity();

  struct Bar {
    cv::Point2d center, axis;
    double length;
    cv::Size bounds;
    bool anchored = false;
    double rise = 0;
  };

  struct Fence {
    cv::Point2d dir;
    double lo = -kNone, hi = kNone;
    bool bounded() const { return std::isfinite(lo) || std::isfinite(hi); }
    bool contains(cv::Point2d p) const {
      const double u = p.dot(dir);
      return !bounded() || (u >= lo && u <= hi);
    }
    cv::Point2d clamp(cv::Point2d p) const {
      if (!bounded())
        return p;
      const double u = p.dot(dir);
      return p + dir * (std::clamp(u, lo, hi) - u);
    }
  };

  std::optional<Bar> last;
  double referenceLength = 0, referenceRise = 0, lastTime = 0, ticks = 0;
  // The strip's direction averaged over fits: one noisy fit of a short dim
  // segment must not tilt the row a re-lock searches along.
  cv::Point2d velocity, travelMin, travelMax, heading;
  double pace = 0;
  bool moving = false;
  Fence fence;
  int misses = 0;
  cv::Mat contrast, mask, joined, labels, stats, centroids;
  std::vector<cv::Point2d> pixels;
  std::vector<double> profile;

  static cv::Point2d normalOf(cv::Point2d axis) { return {-axis.y, axis.x}; }
  static cv::Point2d direction(cv::Point2d axis) {
    return axis.x > 0 || (axis.x == 0 && axis.y > 0) ? axis : -axis;
  }
  static double squared(cv::Point2d d) { return d.dot(d); }

  // Robust sensor noise sigma from differences of pixels two apart, beyond
  // the demosaic's correlation: smooth gradients and sparse edges leave their
  // median to the noise alone.
  static double noise(const cv::Mat &image) {
    int histogram[256] = {}, count = 0;
    for (int y = 0; y < image.rows; y += 2) {
      const auto *row = image.ptr<uchar>(y);
      for (int x = 2; x < image.cols; ++x)
        ++histogram[std::abs(row[x] - row[x - 2])];
      count += std::max(0, image.cols - 2);
    }
    double below = 0, half = count * .5;
    for (int d = 0; d < 256; ++d) {
      if (below + histogram[d] >= half && histogram[d]) {
        // Interpolate within the bin; |d| = 0 covers only [0, .5).
        const double lo = d ? d - .5 : 0, width = d ? 1 : .5;
        const double median = lo + width * (half - below) / histogram[d];
        return 1.4826 * median / std::sqrt(2.);
      }
      below += histogram[d];
    }
    return 0;
  }

  std::optional<Bar> fit(const cv::Mat &image, const cv::Mat &source, int label,
                         cv::Rect bounds, double background, double sigma,
                         double floor, bool strict) {
    pixels.clear();
    cv::Point2d sum;
    int peak = 0, sourcePeak = 0;
    for (int y = bounds.y; y < bounds.br().y; ++y) {
      const auto *row = image.ptr<uchar>(y);
      const auto *raw = source.ptr<uchar>(y);
      const auto *ids = labels.ptr<int>(y);
      const auto *on = mask.ptr<uchar>(y);
      for (int x = bounds.x; x < bounds.br().x; ++x) {
        if (!on[x] || ids[x] != label)
          continue;
        cv::Point2d p(x + .5, y + .5);
        pixels.push_back(p);
        peak = std::max(peak, int(row[x]));
        sourcePeak = std::max(sourcePeak, int(raw[x]));
        sum += p;
      }
    }
    // Once locked, a candidate must be about as bright as the segment was:
    // lit fixtures and edges in the scene clear the noise floor too.
    if (pixels.size() < 10 || (strict && peak - background < floor) ||
        (last && peak - background < kRiseShare * referenceRise))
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
    const cv::Point2d normal = normalOf(axis);
    if (last && std::abs(last->axis.dot(axis)) < .87)
      return {};
    double lo = 0, hi = 0, variance = 0, side = 0;
    for (auto p : pixels) {
      const double u = (p - mean).dot(axis), v = (p - mean).dot(normal);
      lo = std::min(lo, u);
      hi = std::max(hi, u);
      variance += v * v;
      side = std::max(side, std::abs(v));
    }
    double length = hi - lo + 1;
    const double width = std::sqrt(1 + 12 * variance / pixels.size());
    // Blooming widens a saturated bar by about the same margin on every
    // side: how much longer than wide it is still tells a bar from a spot,
    // though its aspect ratio falls with the exposure.
    const bool elongated =
        sourcePeak >= kSaturated
            ? length - width >= (strict ? kStrictExcess : kExcess) &&
                  length >= (strict ? 1.5 : 1.3) * width
            : length >= (strict ? 4.5 : 3.) * width;
    if (length < (strict ? 14 : 9) || !elongated ||
        pixels.size() < length * width * (strict ? .45 : .28))
      return {};
    // A saturated background can hide one end. Anchor the reference span
    // at the visible end only while most of the bar remains measurable.
    bool anchored = false;
    if (last && length < referenceLength - 2) {
      auto clipped = [&](double u) {
        auto p = mean + axis * u;
        return p.x >= 0 && p.y >= 0 && p.x < source.cols && p.y < source.rows &&
               source.at<uchar>(int(p.y), int(p.x)) >= kSaturated;
      };
      const bool left = clipped(lo - 2), right = clipped(hi + 2);
      if (left && right)
        return {};
      if (left || right) {
        if (length < .55 * referenceLength)
          return {};
        if (left)
          lo = hi - referenceLength + 1;
        else
          hi = lo + referenceLength - 1;
        length = referenceLength;
        anchored = true;
      }
    }
    if (last) {
      const bool relocking = misses >= kTravelSearchAfter;
      const double ratio = length / referenceLength;
      if (ratio < (relocking ? .6 : .45) || ratio > (relocking ? 1.6 : 2.2))
        return {};
    }

    // Weight only the transverse coordinate by brightness so code along the
    // bar does not pull the center; the axial center comes from the profile.
    cv::Point2d light;
    double weight = 0;
    for (auto p : pixels) {
      const double w = image.at<uchar>(int(p.y), int(p.x)) - background;
      light += p * w;
      weight += w;
    }
    const double across = (light * (1 / weight) - mean).dot(normal);
    const double along =
        anchored ? (lo + hi) * .5
                 : profileCenter(image, label, bounds, mean, axis, lo, hi,
                                 side + 1.5, background, sigma, peak);
    return Bar{mean + axis * along + normal * across, axis, length,
               bounds.size(), anchored, peak - background};
  }

  // Each step along the axis weighs by its brightest pixel within the bar's
  // band on a ramp that saturates at a third of the peak: lit code reads
  // uniformly while dimmed end LEDs shift the center continuously instead of
  // by whole LEDs.
  double profileCenter(const cv::Mat &image, int label, cv::Rect bounds,
                       cv::Point2d mean, cv::Point2d axis, double lo, double hi,
                       double side, double background, double sigma,
                       int peak) {
    // Steps are centred on both end pixels, so the two ends sample their
    // falloff at the same phase; an axis-aligned bar gets one column each.
    const int pad = 6, inner = std::max(1L, std::lround(hi - lo));
    const double pitch = (hi - lo) / inner, start = lo - pad * pitch;
    profile.assign(inner + 2 * pad + 1, 0.);
    const cv::Point2d normal = normalOf(axis);
    const cv::Rect area =
        cv::Rect(bounds.x - pad, bounds.y - pad, bounds.width + 2 * pad,
                 bounds.height + 2 * pad) &
        cv::Rect(0, 0, image.cols, image.rows);
    for (int y = area.y; y < area.br().y; ++y) {
      const auto *row = image.ptr<uchar>(y);
      const auto *ids = labels.ptr<int>(y);
      for (int x = area.x; x < area.br().x; ++x) {
        if (ids[x] && ids[x] != label)
          continue;
        const auto d = cv::Point2d(x + .5, y + .5) - mean;
        if (std::abs(d.dot(normal)) > side)
          continue;
        const long step = std::lround((d.dot(axis) - start) / pitch);
        if (step < 0 || step >= long(profile.size()))
          continue;
        profile[step] = std::max(profile[step], double(row[x]));
      }
    }
    // Lift the ramp above the noise maxima of unlit steps.
    const double rise = peak - background,
                 lift = std::max(0., kRampSnr * sigma - .08 * rise),
                 low = background + lift + .08 * rise,
                 high = background + lift + .33 * rise;
    double sum = 0, weight = 0;
    for (size_t i = 0; i < profile.size(); ++i) {
      const double w = std::clamp((profile[i] - low) / (high - low), 0., 1.);
      sum += (start + i * pitch) * w;
      weight += w;
    }
    return sum / weight;
  }

public:
  struct Observation {
    cv::Point2d center;
    double axisRad, lengthPx;
  };

  void reset() {
    last.reset();
    referenceLength = referenceRise = lastTime = ticks = 0;
    velocity = travelMin = travelMax = heading = {};
    pace = 0;
    moving = false;
    fence = {};
    misses = 0;
  }

  // `time` is any monotonic clock (seconds suit callers); without one each
  // call counts as one frame interval.
  std::optional<Observation> update(const StripFrame &frame, cv::Rect seed,
                                    bool automatic,
                                    double time = std::nan("")) {
    if (std::isnan(time))
      time = ++ticks;
    if (!last)
      return acquire(frame, seed, automatic, time);

    const double dt = std::max(0., time - lastTime);
    const auto prior = fence.clamp(last->center + velocity * dt);
    // The segment moves along the strip: a candidate off its row, such as
    // its reflection on a nearby edge, ranks behind one on it.
    const auto normal = normalOf(heading);
    auto across = [&](cv::Point2d d) {
      const double v = d.dot(normal) / kFloorPx;
      return v * v;
    };
    bool truncated = false;
    std::optional<Bar> best;
    if (moving && misses < kTravelSearchAfter) {
      const double margin = kFloorPx * (1 + misses) + kLead * pace * dt;
      best = find(frame, {}, around(prior, last->bounds, margin), false,
                  truncated, [&](const Bar &bar) {
                    if (!fence.contains(bar.center))
                      return kNone;
                    const auto d = bar.center - prior;
                    const double along = d.dot(heading) / margin;
                    return along * along + across(d);
                  });
    } else {
      const cv::Rect search =
          moving && misses < kRowSearchAfter ? travelArea()
                                             : rowArea(frame.raw.size());
      const double reach =
          std::hypot(search.width, search.height) + kFloorPx;
      // After a long gap the extrapolated position leaves the frame; the
      // nearest point of the searched stretch keeps the preference for the
      // predicted side without ruling out the rest.
      const cv::Point2d nearest(
          std::clamp<double>(prior.x, search.x, search.br().x),
          std::clamp<double>(prior.y, search.y, search.br().y));
      best = find(frame, {}, search, false, truncated, [&](const Bar &bar) {
        const double offRow = across(bar.center - last->center);
        if (!fence.contains(bar.center) || offRow > 1)
          return kNone;
        return .5 * (squared(bar.center - nearest) / (reach * reach) + offRow);
      });
    }
    if (!best) {
      ++misses;
      return {};
    }
    accept(*best, time);
    return observation(*last);
  }

  std::optional<Observation> axisAt(const StripFrame &frame, cv::Rect roi) {
    // KCF owns the center; a bright neighboring strip must not steer its scan.
    reset();
    const cv::Point2d origin(roi.x + roi.width * .5, roi.y + roi.height * .5);
    bool truncated = false;
    auto bar = find(frame, roi, around(origin, roi.size(), 20), true,
                    truncated, [&](const Bar &b) {
                      const auto d = b.center - origin;
                      return squared({d.x / (.26 * roi.width),
                                      d.y / (.26 * roi.height)});
                    });
    if (bar)
      return observation(*bar);
    return {};
  }

  // Bounds each locked tracker to its side of the midpoint between it and
  // every neighbour on the same strip row. While either neighbour is lost
  // the boundary moves to the middle of the gap between their learned
  // travels, so a lost segment is re-found only inside its own stretch.
  static void partition(const std::vector<LedStripTracker *> &trackers) {
    for (auto *t : trackers)
      t->fence = {};
    for (size_t i = 0; i < trackers.size(); ++i)
      for (size_t j = i + 1; j < trackers.size(); ++j) {
        auto &a = *trackers[i], &b = *trackers[j];
        if (!a.last || !b.last ||
            std::abs((b.last->center - a.last->center)
                         .dot(normalOf(a.last->axis))) > kFloorPx)
          continue;
        a.bound(b);
        b.bound(a);
      }
  }

private:
  static Observation observation(const Bar &bar) {
    return {bar.center, std::atan2(bar.axis.y, bar.axis.x), bar.length};
  }

  static cv::Rect around(cv::Point2d center, cv::Size extent, double margin) {
    return {cvRound(center.x - extent.width * .5 - margin),
            cvRound(center.y - extent.height * .5 - margin),
            cvRound(extent.width + 2 * margin),
            cvRound(extent.height + 2 * margin)};
  }

  std::pair<double, double> travelAlong(cv::Point2d dir) const {
    const double a = travelMin.dot(dir), b = travelMax.dot(dir),
                 c = cv::Point2d(travelMin.x, travelMax.y).dot(dir),
                 d = cv::Point2d(travelMax.x, travelMin.y).dot(dir);
    return {std::min({a, b, c, d}), std::max({a, b, c, d})};
  }

  void bound(const LedStripTracker &other) {
    if (!fence.bounded())
      fence.dir = direction(last->axis);
    const double self = last->center.dot(fence.dir),
                 them = other.last->center.dot(fence.dir);
    if (self == them)
      return;
    double edge = (self + them) * .5;
    if (misses || other.misses) {
      const auto [selfLo, selfHi] = travelAlong(fence.dir);
      const auto [themLo, themHi] = other.travelAlong(fence.dir);
      const double gap =
          self < them ? (selfHi + themLo) * .5 : (themHi + selfLo) * .5;
      edge = std::clamp(gap, std::min(self, them), std::max(self, them));
    }
    if (self < them)
      fence.hi = std::min(fence.hi, edge);
    else
      fence.lo = std::max(fence.lo, edge);
  }

  double reach() const {
    return kFloorPx + .5 * std::max(last->bounds.width, last->bounds.height);
  }

  cv::Rect travelArea() const {
    const double pad = reach();
    return cv::Rect(cv::Point(cvFloor(travelMin.x - pad), cvFloor(travelMin.y - pad)),
                    cv::Point(cvCeil(travelMax.x + pad), cvCeil(travelMax.y + pad)));
  }

  cv::Rect rowArea(cv::Size size) const {
    const auto c = last->center, a = heading;
    double t0 = -kNone, t1 = kNone;
    auto limit = [&](double p, double d, double lo, double hi) {
      if (std::abs(d) < 1e-9)
        return;
      double u = (lo - p) / d, v = (hi - p) / d;
      if (u > v)
        std::swap(u, v);
      t0 = std::max(t0, u);
      t1 = std::min(t1, v);
    };
    limit(c.x, a.x, 0, size.width);
    limit(c.y, a.y, 0, size.height);
    if (fence.bounded() && std::abs(a.dot(fence.dir)) > .5)
      limit(c.dot(fence.dir), a.dot(fence.dir), fence.lo, fence.hi);
    if (!(t0 <= t1))
      t0 = t1 = 0;
    const auto p0 = c + a * t0, p1 = c + a * t1;
    const double pad = reach();
    return cv::Rect(cv::Point(cvFloor(std::min(p0.x, p1.x) - pad),
                              cvFloor(std::min(p0.y, p1.y) - pad)),
                    cv::Point(cvCeil(std::max(p0.x, p1.x) + pad),
                              cvCeil(std::max(p0.y, p1.y) + pad)));
  }

  std::optional<Observation> acquire(const StripFrame &frame, cv::Rect seed,
                                     bool automatic, double time) {
    const bool strict = automatic;
    const cv::Point2d origin(seed.x + seed.width * .5,
                             seed.y + seed.height * .5);
    const double radius = strict ? .26 : .5;
    auto score = [&](const Bar &bar) {
      const auto d = bar.center - origin;
      return squared({d.x / (radius * seed.width), d.y / (radius * seed.height)});
    };
    const int margin = std::max(16, std::max(seed.width, seed.height) / 2);
    bool truncated = false;
    auto best =
        find(frame, seed, around(origin, seed.size(), margin), strict,
             truncated, score);
    if (!best && truncated && margin < 192)
      best = find(frame, seed, around(origin, seed.size(), 192), strict,
                  truncated, score);
    if (!best)
      return {};
    accept(*best, time);
    return observation(*last);
  }

  void accept(const Bar &bar, double time) {
    if (!last) {
      referenceLength = bar.length;
      referenceRise = bar.rise;
      heading = bar.axis;
      velocity = {};
      travelMin = travelMax = bar.center;
    } else {
      const double dt = time - lastTime;
      const bool tracked = misses < kTravelSearchAfter && dt > 0;
      if (tracked) {
        const auto step = bar.center - last->center;
        const auto measured = heading * (step.dot(heading) / dt);
        velocity = moving ? velocity + (measured - velocity) * kVelocityGain
                          : measured;
      } else
        velocity = {};
      moving = tracked;
      pace = std::max(cv::norm(velocity), pace * kPaceDecay);
      if (!bar.anchored)
        referenceLength += (bar.length - referenceLength) * kLengthRate;
      referenceRise += (bar.rise - referenceRise) * kLengthRate;
      const auto axis = bar.axis.dot(heading) < 0 ? -bar.axis : bar.axis;
      heading += (axis - heading) * kLengthRate;
      heading *= 1 / cv::norm(heading);
      travelMin = {std::min(travelMin.x, bar.center.x),
                   std::min(travelMin.y, bar.center.y)};
      travelMax = {std::max(travelMax.x, bar.center.x),
                   std::max(travelMax.y, bar.center.y)};
    }
    last = bar;
    lastTime = time;
    misses = 0;
  }

  template <class Score>
  std::optional<Bar> find(const StripFrame &frame, cv::Rect seed,
                          cv::Rect search, bool strict, bool &truncated,
                          Score score) {
    search &= cv::Rect(0, 0, frame.raw.cols, frame.raw.rows);
    if (search.empty())
      return {};
    cv::Mat image = frame.read(search);
    const cv::Mat source = image;
    double bg = cv::mean(image)[0];
    double peak;
    cv::minMaxLoc(image, nullptr, &peak);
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
    const double sigma = noise(image),
                 floor = std::max(strict ? kStrictContrast : kContrast,
                                  (strict ? kStrictSnr : kSnr) * sigma);
    if (peak - bg < floor)
      return {};
    cv::threshold(image, mask,
                  bg + std::max(.38 * (peak - bg), kMaskSnr * sigma), 255,
                  cv::THRESH_BINARY);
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
      auto bar = fit(image, source, id, bounds, bg, sigma, floor, strict);
      if (!bar)
        continue;
      bar->center += cv::Point2d(search.tl());
      const double value = score(*bar);
      if (value < bestScore) {
        bestScore = value;
        best = bar;
      }
    }
    return best;
  }
};
