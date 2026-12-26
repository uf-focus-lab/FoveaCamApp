// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#pragma once

// Finds one picture in another by its upright edges, and says how sure the place is.
// spec: docs/spec/orchestration/vision.md#template-match

#include <algorithm>
#include <optional>
#include <vector>

#include "NormalizedMatch.h"

/** A needle of 160 px scores 0.05 in noise: below this a second place is as likely noise, and none is named. */
constexpr double RIVAL_SCORE = 0.15;

class EdgeMatcher {
public:
  struct Rival {
    cv::Point2d corner;
    double score = 0;
  };
  struct Place {
    cv::Point2d corner;
    double score = 0;          // -1 to 1; 0 for a needle without texture
    bool sharp = false;        // the scores fall off all around it, within the haystack
    std::vector<Rival> rivals; // other places that fit about as well
  };

  void needle(cv::InputArray in) { edges(in, needle_); }
  cv::Size size() const { return needle_.size(); }
  /** Of the last find: the score of every corner. */
  const cv::Mat &scores() const { return scores_; }

  /** Nothing for a needle larger than the haystack. */
  std::optional<Place> find(cv::InputArray haystack) {
    edges(haystack, haystack_);
    if (needle_.empty() || needle_.cols > haystack_.cols || needle_.rows > haystack_.rows)
      return std::nullopt;
    Vision::matchNormalized(haystack_, needle_, raw_);
    // One noisy pixel must not win over a broader lobe.
    cv::GaussianBlur(raw_, scores_, {3, 3}, 1);
    // At the haystack's edge nobody can tell whether the scores go on rising.
    const cv::Point edge(scores_.cols > 2, scores_.rows > 2);
    const cv::Rect inner(edge, cv::Size(scores_.cols - 2 * edge.x, scores_.rows - 2 * edge.y));
    cv::Point peak;
    Place p;
    cv::minMaxLoc(scores_(inner), nullptr, &p.score, nullptr, &peak);
    peak += edge;
    if (p.score > 0)
      weigh(p, peak, inner);
    const auto top = finely(peak);
    p.corner = top.corner;
    p.score = top.score;
    return p;
  }

private:
  static constexpr double RIVAL = 0.92, VALLEY = 0.85;
  /** A sharp peak ends within this share of the needle. */
  static constexpr int SHARP = 4;

  /** What changes along the rows: a lit bar, a glare or a shade that both pictures have says
   *  nothing about left and right. */
  void edges(cv::InputArray in, cv::Mat &out) {
    if (in.channels() == 1)
      in.copyTo(gray_);
    else
      cv::cvtColor(in, gray_, in.channels() == 4 ? cv::COLOR_RGBA2GRAY : cv::COLOR_RGB2GRAY);
    cv::GaussianBlur(gray_, calm_, {3, 3}, 0.8);
    cv::Sobel(calm_, out, CV_32F, 1, 0);
  }

  /** Where the scores stand above VALLEY of the peak are lobes. The peak is sharp when it is the top
   *  of its own and that ends close by; a rival is the top of another, at least RIVAL of the
   *  peak and RIVAL_SCORE. */
  void weigh(Place &p, cv::Point peak, const cv::Rect &inner) {
    cv::compare(scores_, VALLEY * p.score, high_, cv::CMP_GT);
    const int count = cv::connectedComponentsWithStats(high_, lobes_, boxes_, centers_);
    const int own = lobes_.at<int>(peak);
    const auto ends = [&](int at, int needle, int first, int size) {
      const int from = boxes_.at<int>(own, first), to = from + boxes_.at<int>(own, size) - 1;
      return std::max(at - from, to - at) * SHARP <= needle;
    };
    struct Top {
      cv::Point at;
      double score = 0;
    };
    std::vector<Top> best(size_t(count), Top{});
    for (int y = 0; y < lobes_.rows; ++y)
      for (int x = 0; x < lobes_.cols; ++x)
        if (auto &top = best[size_t(lobes_.at<int>(y, x))]; scores_.at<float>(y, x) > top.score)
          top = {{x, y}, scores_.at<float>(y, x)};
    p.sharp = best[size_t(own)].score <= p.score && ends(peak.x, needle_.cols, cv::CC_STAT_LEFT, cv::CC_STAT_WIDTH) &&
              ends(peak.y, needle_.rows, cv::CC_STAT_TOP, cv::CC_STAT_HEIGHT);
    for (int lobe = 1; lobe < count; ++lobe)
      if (const auto at = best[size_t(lobe)].at; lobe != own && inner.contains(at))
        if (const auto rival = finely(at); rival.score >= std::max(RIVAL * finely(peak).score, RIVAL_SCORE))
          p.rivals.push_back(rival);
  }

  /** The top of the parabola through a peak and its neighbours: a repeat may be only 5 px long. */
  Rival finely(cv::Point p) const {
    const auto s = [&](int dx, int dy) { return double(scores_.at<float>(p.y + dy, p.x + dx)); };
    Rival r{p, s(0, 0)};
    const auto climb = [&](double &at, double before, double after) {
      const double bend = before - 2 * s(0, 0) + after;
      if (bend >= 0)
        return;
      const double by = std::clamp((before - after) / (2 * bend), -0.5, 0.5);
      at += by;
      r.score -= (before - after) * by / 4;
    };
    if (scores_.cols > 2)
      climb(r.corner.x, s(-1, 0), s(1, 0));
    if (scores_.rows > 2)
      climb(r.corner.y, s(0, -1), s(0, 1));
    return r;
  }

  cv::Mat needle_, haystack_, gray_, calm_, raw_, scores_, high_, lobes_, boxes_, centers_;
};
