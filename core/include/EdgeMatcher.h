// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#pragma once

// Finds one picture in another by its upright edges, and says how sure the place is.
// spec: docs/spec/orchestration/vision.md#template-match

#include <algorithm>
#include <cmath>
#include <functional>
#include <optional>
#include <vector>

#include "NormalizedMatch.h"

class EdgeMatcher {
public:
  /** A peak of its own: the scores fall below VALLEY of it before the next one. */
  struct Place {
    cv::Point2d corner;
    double score = 0;   // -1 to 1; 0 for a needle without texture
    bool sharp = false; // it counts, and the scores fall off to its left and right
    bool tall = false;  // it fits as well above or below: only its x means anything
  };
  /** The best place, and the others that score more than noise can. */
  struct Found : Place {
    bool faint = true; // noise may score as well: it is no place
    std::vector<Place> others;
  };

  void needle(cv::InputArray in) { edges(in, needle_); }
  cv::Size size() const { return needle_.size(); }
  /** Noise peaks at up to 12/sqrt(area) of the needle. */
  double floor() const { return FLOOR / std::sqrt(double(std::max(1, size().area()))); }
  /** Of the last find: the score of every corner. */
  const cv::Mat &scores() const { return scores_; }

  /** Nothing for a needle larger than the haystack. */
  std::optional<Found> find(cv::InputArray haystack) {
    edges(haystack, haystack_);
    if (needle_.empty() || needle_.cols > haystack_.cols || needle_.rows > haystack_.rows)
      return std::nullopt;
    Vision::matchNormalized(haystack_, needle_, raw_);
    // One noisy pixel must not win over a broader lobe.
    cv::GaussianBlur(raw_, scores_, {3, 3}, 1);
    // At the haystack's edge nobody can tell whether the scores go on rising.
    const cv::Point edge(scores_.cols > 2, scores_.rows > 2);
    inner_ = {edge, cv::Size(scores_.cols - 2 * edge.x, scores_.rows - 2 * edge.y)};
    peaks();
    Found f;
    for (size_t i = 0; i < peaks_.size(); ++i)
      if (const auto place = judge(int(i)))
        f.others.push_back(*place);
    if (f.others.empty()) {
      cv::Point top;
      cv::minMaxLoc(scores_(inner_), nullptr, nullptr, nullptr, &top);
      static_cast<Place &>(f) = finely(top + edge, false);
      return f;
    }
    const auto best = std::ranges::max_element(f.others, {}, &Place::score);
    static_cast<Place &>(f) = *best;
    f.faint = false;
    f.others.erase(best);
    return f;
  }

private:
  static constexpr double FLOOR = 21, VALLEY = 0.85;
  /** Of the needle: a sharp peak ends within one part in so many. */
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

  /** Every top of the scores that counts, the best first. */
  void peaks() {
    cv::dilate(scores_(inner_), around_, {}, {-1, -1}, 1, cv::BORDER_CONSTANT | cv::BORDER_ISOLATED);
    peaks_.clear();
    for (int y = inner_.y; y < inner_.y + inner_.height; ++y)
      for (int x = inner_.x; x < inner_.x + inner_.width; ++x)
        if (const float s = scores_.at<float>(y, x); s >= floor() && s == around_.at<float>(y - inner_.y, x - inner_.x))
          peaks_.push_back({x, y});
    std::ranges::stable_sort(peaks_, std::greater{}, [&](cv::Point p) { return scores_.at<float>(p); });
    lobes_.create(scores_.size(), CV_32S);
    lobes_.setTo(-1);
    own_.assign(peaks_.size(), false);
    tall_.clear();
  }

  /** Where the scores stand above VALLEY of peak `i` is its lobe; nothing where that reaches a
   *  better one. An upright edge longer than the needle is one long lobe, or several above each other:
   *  it is judged on the middle row alone, the same for both eyes. */
  std::optional<Place> judge(int i) {
    const cv::Point peak = peaks_[size_t(i)];
    bool rises = false; // on to the haystack's edge
    const auto lobe = lobeOf(i, rises);
    if (!lobe)
      return std::nullopt;
    own_[size_t(i)] = true;
    if (within(peak.y, lobe->y, lobe->height, needle_.rows) && !stacked(i, *lobe)) {
      auto p = finely(peak, false);
      p.sharp = !rises && within(peak.x, lobe->x, lobe->width, needle_.cols);
      return p;
    }
    const int row = scores_.rows / 2, left = inner_.x, right = inner_.x + inner_.width - 1;
    const auto at = [&](int x) { return scores_.at<float>(row, x); };
    int x = std::clamp(lobe->x, left, right);
    for (int c = x; c <= std::min(right, lobe->x + lobe->width - 1); ++c)
      x = at(c) > at(x) ? c : x;
    while (x > left && at(x - 1) > at(x))
      --x;
    while (x < right && at(x + 1) > at(x))
      ++x;
    const int of = lobes_.at<int>(row, x);
    if (at(x) < floor() || std::ranges::find(tall_, x) != tall_.end() || (of >= 0 && of != i && own_[size_t(of)]))
      return std::nullopt; // named already
    tall_.push_back(x);
    rises = false;
    int from = x, to = x;
    while (from > 0 && at(from - 1) > VALLEY * at(x))
      rises |= at(--from) > at(x);
    while (to < scores_.cols - 1 && at(to + 1) > VALLEY * at(x))
      rises |= at(++to) > at(x);
    auto p = finely({x, row}, true);
    p.sharp = !rises && within(x, from, to - from + 1, needle_.cols);
    return p;
  }

  std::optional<cv::Rect> lobeOf(int i, bool &rises) {
    const cv::Point peak = peaks_[size_t(i)];
    const float top = scores_.at<float>(peak);
    cv::Point low = peak, high = peak;
    lobes_.at<int>(peak) = i;
    open_.assign(1, peak);
    while (!open_.empty()) {
      const cv::Point p = open_.back();
      open_.pop_back();
      low = {std::min(low.x, p.x), std::min(low.y, p.y)};
      high = {std::max(high.x, p.x), std::max(high.y, p.y)};
      for (int y = std::max(0, p.y - 1); y <= std::min(scores_.rows - 1, p.y + 1); ++y)
        for (int x = std::max(0, p.x - 1); x <= std::min(scores_.cols - 1, p.x + 1); ++x) {
          int &of = lobes_.at<int>(y, x);
          const float s = scores_.at<float>(y, x);
          if (of == i || !(s > VALLEY * top))
            continue;
          const bool inside = inner_.contains(cv::Point(x, y));
          if ((s > top && inside) || (of >= 0 && own_[size_t(of)]))
            return std::nullopt;
          rises |= s > top;
          of = i;
          open_.push_back({x, y});
        }
    }
    return cv::Rect(low, high + cv::Point(1, 1));
  }
  /** A lobe ends within this share of the needle around its peak. */
  static bool within(int at, int from, int size, int needle) { return std::max(at - from, from + size - 1 - at) * SHARP <= needle; }
  /** Whether another one that is about as good stands over or under peak `i`. */
  bool stacked(int i, const cv::Rect &lobe) const {
    const float mine = scores_.at<float>(peaks_[size_t(i)]);
    return std::ranges::any_of(peaks_, [&](cv::Point p) {
      const float other = scores_.at<float>(p);
      return p.x >= lobe.x && p.x < lobe.x + lobe.width && lobes_.at<int>(p) != i && std::min(mine, other) > VALLEY * std::max(mine, other);
    });
  }

  /** The top of the parabola through a peak and its neighbours: a repeat may be only 5 px long. */
  Place finely(cv::Point p, bool tall) const {
    const auto s = [&](int dx, int dy) { return double(scores_.at<float>(p.y + dy, p.x + dx)); };
    Place r{.corner = p, .score = s(0, 0), .tall = tall};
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

  cv::Rect inner_;
  std::vector<cv::Point> peaks_, open_;
  std::vector<bool> own_;  // of each peak: its lobe is no better one's
  std::vector<int> tall_;  // the columns already named for an upright edge
  cv::Mat needle_, haystack_, gray_, calm_, down_, strength_, raw_, scores_, around_, lobes_;
};
