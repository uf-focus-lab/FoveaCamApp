// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The vergence loop on pictures: each fovea's needle is cut where its mirror looks, matched
// in the wide strip, and the law steps on it. A lit bar without detail, a dark noisy scene
// and stray light hold the eyes; a strip that repeats keeps and finds the nearest place.

#include "../core/include/EdgeMatcher.h"
#include "../core/include/Vergence.h"

#include <iostream>
#include <stdexcept>
#include <string>

using V = Motion::Vergence;
using Motion::Vec2;

namespace {

void check(bool ok, const std::string &what) {
  if (!ok)
    throw std::runtime_error(what);
}

constexpr double FOCAL = 1900, ZOOM = 9;
constexpr int W = 1440, H = 600;
const Vec2 TARGET{700, 300};
const cv::Size TILE(162, 121);

struct Scene {
  cv::Mat wide;                     // float, in the wide camera's px
  double noise = 2;                 // of either camera
  std::array<cv::Mat, 2> glare;     // stray light of each fovea, as large as TILE
  double left = 0, right = 0;       // each fovea's own offset at the right pose (rad)
};

struct Run {
  V law;
  cv::RNG rng{7};
  uint64_t seq = 0;
  double least = 1e9, most = -1e9, score = 0;
  int stepped = 0, low = 0, ambiguous = 0, repeating = 0;
  double settledAt = 0; // s, the first time
  double turned() const { return law.dof().verge * law.dof().verge; }
};

constexpr int64_t MS = 1'000'000;

Run start(double turned) {
  Run r;
  V::Params p;
  p.lens = V::Lens{{FOCAL, FOCAL}, {W / 2., H / 2.}};
  p.gains = {{0.02, 0.02}, 0.2, 0.02};
  p.limits = {{0.087, 0.087}, 1.15, 0.035};
  p.sensitivity = 0.1;
  p.minScore = 0.15;
  r.law.setParams(p);
  r.law.aim(TARGET, 0);
  r.law.set({{0, 0}, std::sqrt(turned), 0});
  r.law.seed();
  return r;
}

cv::Mat seen(const cv::Mat &at, double noise, cv::RNG &rng) {
  cv::Mat n(at.size(), CV_32F), out;
  rng.fill(n, cv::RNG::NORMAL, 0, noise);
  cv::Mat(at + n).convertTo(out, CV_8U);
  return out;
}

/** `seconds` at 30 frames/s; the right pose turns the eyes `turned` rad towards each other. */
void run(Run &r, const Scene &s, double turned, double seconds) {
  std::array<EdgeMatcher, 2> eyes;
  const cv::Rect strip(int(TARGET.x) - 3 * TILE.width / 2, int(TARGET.y) - TILE.height, 3 * TILE.width, 2 * TILE.height);
  for (int i = 0; i < int(seconds * 30); ++i) {
    ++r.seq;
    const int64_t now = int64_t(r.seq) * 33 * MS;
    const auto haystack = seen(s.wide(strip), s.noise, r.rng);
    std::optional<V::Verdict> verdict;
    for (int eye = 0; eye < 2; ++eye) {
      const auto o = r.law.offset(eye);
      const double side = eye ? 1 : -1;
      // Where this fovea looks in the wide picture.
      const Vec2 at{TARGET.x + FOCAL * (o.x + side * (turned - r.turned()) / 2), TARGET.y + FOCAL * o.y};
      cv::Mat view;
      cv::getRectSubPix(s.wide, TILE, {float(at.x - 0.5), float(at.y - 0.5)}, view);
      if (!s.glare[size_t(eye)].empty())
        view = view + s.glare[size_t(eye)];
      eyes[size_t(eye)].needle(seen(view, s.noise, r.rng));
      const auto place = eyes[size_t(eye)].find(haystack);
      const auto centerAt = [&](cv::Point2d c) { return Vec2{strip.x + c.x + TILE.width / 2., strip.y + c.y + TILE.height / 2.}; };
      V::Match m{centerAt(place->corner), place->score, r.seq, now};
      for (const auto &rival : place->rivals)
        m.rivals.push_back(centerAt(rival.corner));
      m.faint = place->score < RIVAL_SCORE;
      m.sharp = place->sharp;
      verdict = r.law.match(eye, m, now);
      r.score = place->score;
    }
    r.stepped += verdict == V::Verdict::Stepped;
    r.low += verdict == V::Verdict::LowScore;
    r.ambiguous += verdict == V::Verdict::Ambiguous;
    r.repeating += r.law.repeating();
    if (!r.settledAt && r.law.settled())
      r.settledAt = double(now) / 1e9;
    r.least = std::min(r.least, r.turned());
    r.most = std::max(r.most, r.turned());
  }
}

/** On the rig, 2026-12-25: the bar's detail varies by 20 of 255, each fovea's stray light by 13. */
constexpr double RIPPLE = 0.11;

cv::Mat dark(double level) { return cv::Mat(H, W, CV_32F, cv::Scalar(level)); }

/** The strip mid-way: LEDs `pitch` px apart that saturate into a bar, `ripple` of it left. */
cv::Mat ledBar(double pitch, double ripple, int from = 0, int to = W) {
  auto m = dark(12);
  for (int y = 0; y < H; ++y)
    for (int x = from; x < to; ++x) {
      const double v = std::exp(-std::pow((y - TARGET.y) / 11., 2));
      m.at<float>(y, x) += float(230 * v * (1 - ripple + ripple * std::cos(2 * CV_PI * (x - TARGET.x) / pitch)));
    }
  return m;
}

/** Stray light at the outer side of a fovea: a comb that moves with the mirror, not the scene. */
cv::Mat glareOf(int eye) {
  cv::Mat m(TILE, CV_32F, cv::Scalar(0));
  for (int y = 0; y < m.rows; ++y)
    for (int x = 0; x < m.cols; ++x) {
      const double in = eye ? x : m.cols - 1 - x;
      m.at<float>(y, x) = float(60 * std::exp(-std::pow((y - 95) / 6., 2)) * std::max(0., 1 - in / 110) * (1 + .6 * std::cos(2 * CV_PI * x / 5.2)));
    }
  return m;
}

double deg(double rad) { return rad * 180 / CV_PI; }

void told(const char *what, const Run &r) {
  std::cout << what << ": " << deg(r.least) << ".." << deg(r.most) << " deg, ends " << deg(r.turned()) << ", score " << r.score
            << ", stepped " << r.stepped << " low " << r.low << " ambiguous " << r.ambiguous << " repeating " << r.repeating << ", settled at " << r.settledAt << " s" << "\n";
}

} // namespace

int main() try {
  // Nothing to see: the eyes stay for 10 s, from parallel and from a pose.
  for (const double from : {0.0, 0.03}) {
    Scene flat{dark(12)};
    auto r = start(from);
    run(r, flat, 0.03, 10);
    told("noise", r);
    check(std::abs(deg(r.most - r.least)) < 0.1, "noise moves the eyes");

    Scene stray{dark(12), 2, {glareOf(0), glareOf(1)}};
    for (int y = 0; y < H; ++y)
      for (int x = 400; x < W; ++x)
        stray.wide.at<float>(y, x) += float(12 * std::exp(-std::pow((y - 330) / 12., 2)));
    r = start(from);
    run(r, stray, 0.03, 10);
    told("stray light", r);
    check(std::abs(deg(r.most - r.least)) < 0.1, "stray light moves the eyes");

    Scene bar{ledBar(5.2, 0)};
    r = start(from);
    run(r, bar, 0.03, 10);
    told("bar without detail", r);
    check(std::abs(deg(r.most - r.least)) < 0.1, "a bar moves the eyes");
  }

  // One place: it gets there.
  {
    Scene end{ledBar(5.2, RIPPLE, 690)};
    auto r = start(0);
    run(r, end, 0.032, 6);
    told("strip end", r);
    check(std::abs(deg(r.turned() - 0.032)) < 0.1 && r.settledAt > 0 && r.settledAt < 1.8, "the strip's end is not found");
  }

  // A strip over the whole view: from the right pose, and from a pose half a period off, which each eye shares.
  for (const double pitch : {5.2, 14.4, 20.8})
    for (const double off : {0., 0.25, -0.25}) {
      const double period = pitch / FOCAL, right = 0.032;
      Scene mid{ledBar(pitch, RIPPLE), 2, {glareOf(0), glareOf(1)}};
      auto r = start(right + 2 * off * period);
      run(r, mid, right, 10);
      told(("mid strip, pitch " + std::to_string(pitch) + ", " + std::to_string(off) + " periods off").c_str(), r);
      check(std::abs(r.turned() - right) * FOCAL < 1.5, "not on the nearest place");
      check(r.repeating > 250 && r.law.repeating(), "it does not say that the target repeats");
      check(r.law.settled(), "not settled");
    }
  std::cout << "vergence-pictures: ok\n";
  return 0;
} catch (const std::exception &e) {
  std::cerr << "FAIL: " << e.what() << "\n";
  return 1;
}
