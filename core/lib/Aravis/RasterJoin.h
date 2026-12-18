// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// Licensed under the MIT license.
#pragma once

#include <algorithm>
#include <cmath>
#include <opencv2/core.hpp>
#include <vector>

namespace Arv {
// Locate a common brightness trough only where two neighboring exposures
// exchange dominance. Measure a gain profile across the join, using the
// median over independent column groups so local image detail survives.
// The correction belongs to this pair, never to the camera frames.
struct RasterJoin {
  static constexpr int block = 40, radius = 4;
  float slope = 0, intercept = 0;
  float gain[2 * radius + 3]{}; // zero at either end for interpolation
  bool valid = false;

  static RasterJoin measure(const cv::Mat &a, int ay, const cv::Mat &b,
                            int by) {
    RasterJoin join;
    const int y0 = std::max(ay, by), y1 = std::min(ay + a.rows, by + b.rows);
    if (y1 - y0 < 21 || a.cols < 4 * block) return join;
    struct Crossing {
      float x, y;
      float ratio[2 * radius + 1];
    };
    std::vector<Crossing> points;
    std::vector<float> u(y1 - y0), v(y1 - y0);
    for (int x = 0; x < a.cols; x += block) {
      const int stop = std::min(x + block, a.cols);
      for (int i = 0; i < y1 - y0; ++i) {
        const auto *p = a.ptr<cv::Vec4b>(y0 + i - ay);
        const auto *q = b.ptr<cv::Vec4b>(y0 + i - by);
        int l = 0, r = 0;
        for (int k = x; k < stop; k += 4) {
          l += p[k][1];
          r += q[k][1];
        }
        u[i] = float(l);
        v[i] = float(r);
      }
      int center = -1;
      float best = .10f;
      for (int i = 10; i < y1 - y0 - 10; ++i) {
        const float s = u[i] + v[i];
        if (s < 4 * block || (u[i - 4] - v[i - 4]) * (u[i + 4] - v[i + 4]) >= 0)
          continue;
        const float shared = std::min(u[i], v[i]) / s;
        if (shared > best) {
          best = shared;
          center = i;
        }
      }
      if (center < 0) continue;
      // The shoulders sample uncut light. Reject weak patches and pairs
      // too closely spaced to provide independent reference samples.
      float left = 0, right = 0;
      for (int i = 6; i <= 10; ++i) {
        left += u[center - i] + v[center - i];
        right += u[center + i] + v[center + i];
      }
      if (std::min(left, right) < 20 * block) continue;
      // Interpolate the zero of the normalized signal difference.
      const auto balance = [&](int i) {
        return (u[i] - v[i]) / std::max(1.f, u[i] + v[i]);
      };
      const float span = balance(center - 1) - balance(center + 1);
      const float offset =
          std::abs(span) > .05f
              ? std::clamp(2 * balance(center) / span, -.7f, .7f)
              : 0;
      Crossing pt{(x + stop - 1) * .5f, y0 + center + offset, {}};
      for (int j = -radius; j <= radius; ++j) {
        const float expected = (left * (8 - j) + right * (8 + j)) / 80;
        pt.ratio[j + radius] =
            expected / std::max(1.f, u[center + j] + v[center + j]);
      }
      points.push_back(pt);
    }
    // Fit each seam independently. Perspective changes the slope from
    // top to bottom. A common line bridges weak patches without steps.
    for (int pass = 0; pass < 2; ++pass) {
      if (points.size() < 4) return join;
      double x = 0, y = 0, xx = 0, xy = 0;
      for (const auto &pt : points) {
        x += pt.x;
        y += pt.y;
        xx += pt.x * pt.x;
        xy += pt.x * pt.y;
      }
      const double n = points.size();
      join.slope = float((n * xy - x * y) / (n * xx - x * x));
      join.intercept = float((y - join.slope * x) / n);
      points.erase(std::remove_if(points.begin(), points.end(),
                                  [&](const auto &pt) {
                                    return std::abs(pt.y - (join.slope * pt.x +
                                                            join.intercept)) >
                                           2;
                                  }),
                   points.end());
    }
    if (points.size() < 4) return join;
    std::vector<float> samples;

    for (int i = 0; i <= 2 * radius; ++i) {
      samples.clear();
      for (const auto &pt : points) samples.push_back(pt.ratio[i]);
      auto mid = samples.begin() + samples.size() / 2;
      std::nth_element(samples.begin(), mid, samples.end());
      join.gain[i + 1] = std::clamp(*mid - 1.f, 0.f, 1.f);
    }
    join.valid = join.gain[radius + 1] >= .10f;
    return join;
  }

  // A correction uses only the light contributed by its two frames.
  // Removing either frame also removes the correction from the sum.
  template <typename Pixel>
  void apply(cv::Mat &dest, const cv::Mat &a, int ay, const cv::Mat &b, int by,
             int sign = 1) const {
    if (!valid) return;
    for (int x = 0; x < dest.cols; ++x) {
      const float center = slope * x + intercept;
      const int row = int(std::floor(center));
      const float t = center - row;
      for (int i = 0; i <= 2 * radius + 1; ++i) {
        const float k = gain[i + 1] + t * (gain[i] - gain[i + 1]);
        const int y = row - radius + i;
        if (k <= 0 || y < ay || y < by || y >= ay + a.rows || y >= by + b.rows)
          continue;
        auto &p = dest.ptr<cv::Vec<Pixel, 4>>(y)[x];
        const auto &l = a.ptr<cv::Vec4b>(y - ay)[x];
        const auto &r = b.ptr<cv::Vec4b>(y - by)[x];
        if (l[1] + r[1] < 10) continue;
        for (int c = 0; c < 3; ++c) {
          int delta = cvRound((l[c] + r[c]) * k);
          p[c] = cv::saturate_cast<Pixel>(p[c] + sign * delta);
        }
      }
    }
  }
};
} // namespace Arv
