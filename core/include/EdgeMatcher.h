// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#pragma once

// Finds one picture in another by its upright edges, and says how sure the place is.
// spec: docs/spec/orchestration/vision.md#template-match

#include <algorithm>
#include <cmath>
#include <optional>
#include <vector>

#include "NormalizedMatch.h"

class EdgeMatcher {
public:
  struct Rival {
    cv::Point2d corner;
    double score = 0;
  };
  struct Place {
    cv::Point2d corner;
    double score = 0;          // -1 to 1; 0 for a needle without texture
    bool faint = true;         // no better than noise can score
    bool sharp = false;        // not faint, and the scores fall off to its left and right
    bool tall = false;         // it fits as well above or below: only its x means anything
    std::vector<Rival> rivals; // other places that fit about as well
  };

  void needle(cv::InputArray in) { edges(in, needle_); }
  cv::Size size() const { return needle_.size(); }
  /** Noise peaks at up to 12/sqrt(area) of the needle. */
  double floor() const { return FLOOR / std::sqrt(double(std::max(1, size().area()))); }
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
    p.faint = p.score < floor();
    if (p.score > 0)
      peak = weigh(p, peak, inner);
    const auto top = finely(peak, p.tall);
    p.corner = top.corner;
    p.score = top.score;
    return p;
  }

private:
  static constexpr double FLOOR = 21, RIVAL = 0.92, VALLEY = 0.85;
  /** A sharp peak ends within this share of the needle. */
  static constexpr int SHARP = 4;
  /** Around an edge, the px that say how strong edges are there; and the slope, 8 per grey level and
   *  px, below which a picture is noise. */
  static constexpr double AROUND = 3, NOISE = 16;

  /** What changes along the rows: a lit bar, a glare or a shade that both pictures have says
   *  nothing about left and right. Each edge counts against those around it, so that a lamp
   *  does not outweigh all else in view. */
  void edges(cv::InputArray in, cv::Mat &out) {
    if (in.channels() == 1)
      in.copyTo(gray_);
    else
      cv::cvtColor(in, gray_, in.channels() == 4 ? cv::COLOR_RGBA2GRAY : cv::COLOR_RGB2GRAY);
    cv::GaussianBlur(gray_, calm_, {3, 3}, 0.8);
    cv::Sobel(calm_, out, CV_32F, 1, 0);
    cv::Sobel(calm_, down_, CV_32F, 0, 1);
    cv::magnitude(out, down_, strength_);
    cv::multiply(strength_, strength_, strength_, 1 / (NOISE * NOISE));
    cv::GaussianBlur(strength_, strength_, {}, AROUND);
    cv::add(strength_, 1, strength_);
    cv::sqrt(strength_, strength_);
    cv::divide(out, strength_, out);
  }

  /** Where the scores stand above VALLEY of the peak are lobes. The peak is sharp when it is the top
   *  of its own and that ends close by; a rival is the top of another, at least RIVAL of the
   *  peak. An upright edge longer than the needle is one long lobe, or several above each
   *  other: it is judged on the middle row alone, the same for both eyes. Returns the peak it judged. */
  cv::Point weigh(Place &p, cv::Point peak, const cv::Rect &inner) {
    lobesOf(scores_, p.score);
    p.tall = !ends(peak.y, needle_.rows, cv::CC_STAT_TOP, cv::CC_STAT_HEIGHT, own(peak)) || stacked(own(peak));
    int row = 0;
    if (p.tall) {
      row = scores_.rows / 2;
      const cv::Mat middle = scores_.row(row);
      cv::minMaxLoc(middle.colRange(inner.x, inner.x + inner.width), nullptr, &p.score, nullptr, &peak);
      peak = {peak.x + inner.x, 0};
      p.faint = p.score < floor();
      if (p.score <= 0)
        return {peak.x, row};
      lobesOf(middle, p.score);
    }
    const int mine = own(peak);
    p.sharp = !p.faint && tops_[size_t(mine)].score <= p.score && ends(peak.x, needle_.cols, cv::CC_STAT_LEFT, cv::CC_STAT_WIDTH, mine);
    peak.y += row;
    for (int lobe = 1; lobe < int(tops_.size()) && !p.faint; ++lobe) {
      const cv::Point at{tops_[size_t(lobe)].at.x, tops_[size_t(lobe)].at.y + row};
      if (lobe != mine && inner.contains(at))
        if (const auto rival = finely(at, p.tall); rival.score >= std::max(RIVAL * finely(peak, p.tall).score, floor()))
          p.rivals.push_back(rival);
    }
    return peak;
  }

  void lobesOf(const cv::Mat &scores, double peak) {
    cv::compare(scores, VALLEY * peak, high_, cv::CMP_GT);
    tops_.assign(size_t(cv::connectedComponentsWithStats(high_, lobes_, boxes_, centers_)), Top{});
    for (int y = 0; y < lobes_.rows; ++y)
      for (int x = 0; x < lobes_.cols; ++x)
        if (auto &top = tops_[size_t(lobes_.at<int>(y, x))]; scores.at<float>(y, x) > top.score)
          top = {{x, y}, scores.at<float>(y, x)};
  }
  int own(cv::Point peak) const { return lobes_.at<int>(peak); }
  bool ends(int at, int needle, int first, int size, int lobe) const {
    const int from = boxes_.at<int>(lobe, first), to = from + boxes_.at<int>(lobe, size) - 1;
    return std::max(at - from, to - at) * SHARP <= needle;
  }
  /** Whether another lobe stands over or under this one. */
  bool stacked(int lobe) const {
    const int from = boxes_.at<int>(lobe, cv::CC_STAT_LEFT), to = from + boxes_.at<int>(lobe, cv::CC_STAT_WIDTH);
    for (int i = 1; i < int(tops_.size()); ++i)
      if (i != lobe && tops_[size_t(i)].at.x >= from && tops_[size_t(i)].at.x < to)
        return true;
    return false;
  }

  /** The top of the parabola through a peak and its neighbours: a repeat may be only 5 px long. */
  Rival finely(cv::Point p, bool tall) const {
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
    if (scores_.rows > 2 && !tall)
      climb(r.corner.y, s(0, -1), s(0, 1));
    return r;
  }

  struct Top {
    cv::Point at;
    double score = 0;
  };
  std::vector<Top> tops_;
  cv::Mat needle_, haystack_, gray_, calm_, down_, strength_, raw_, scores_, high_, lobes_, boxes_, centers_;
};
