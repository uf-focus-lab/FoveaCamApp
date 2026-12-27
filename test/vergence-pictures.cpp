// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The vergence loop on pictures: each fovea's needle is cut where its mirror looks, matched
// in the wide strip, and the law steps on it. A lit bar without detail, a dark noisy scene
// and stray light hold the eyes; a strip that repeats keeps and finds the nearest place; a place
// that only one eye has, of a thing at another depth, does not count.

#include "../core/include/EdgeMatcher.h"
#include "../core/include/Vergence.h"

#include <iostream>
#include <stdexcept>
#include <string>

using V = Motion::Vergence;
using Motion::Dof, Motion::Vec2;

namespace {

void check(bool ok, const std::string &what) {
  if (!ok)
    throw std::runtime_error(what);
}

constexpr double FOCAL = 1900, ZOOM = 9;
constexpr int W = 1440, H = 600;
const Vec2 TARGET{700, 300};
cv::Size TILE(162, 121);

struct Scene {
  cv::Mat wide;                     // float, in the wide camera's px
  double noise = 2;                 // of either camera
  std::array<cv::Mat, 2> glare;     // stray light of each fovea, as large as TILE
  double smooth = 0;                // px: sigma of what a scaled picture spreads it over
  std::array<Vec2, 2> off{};        // where each fovea looks beside its command (px)
  cv::Mat front = {};               // things at another depth, 0 where there are none
  double frontTurned = 0;           // the turn that is right for them (rad)
  int covered = -1;                 // this eye sees nothing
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
  p.share = {{0.5, 0.5}, 0.5, 0.5};
  p.limits = {{0.087, 0.087}, 1.15, 0.035};
  p.minScore = 0.15;
  r.law.setParams(p);
  r.law.aim(TARGET, 0);
  r.law.set({{0, 0}, std::sqrt(turned), 0});
  r.law.seed(-V::MOVE_NS);
  return r;
}

cv::Mat seen(const cv::Mat &at, double noise, double smooth, cv::RNG &rng) {
  cv::Mat n(at.size(), CV_32F), out;
  rng.fill(n, cv::RNG::NORMAL, 0, noise);
  if (smooth)
    cv::GaussianBlur(n, n, {}, smooth);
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
    const auto over = [&](cv::Mat back, const cv::Mat &front) {
      if (!front.empty())
        front.copyTo(back, front > 0);
      return back;
    };
    const auto haystack = seen(over(s.wide(strip).clone(), s.front.empty() ? s.front : s.front(strip)), s.noise, s.smooth, r.rng);
    std::optional<V::Verdict> verdict;
    for (int eye = 0; eye < 2; ++eye) {
      const auto o = r.law.offset(eye);
      const double side = eye ? 1 : -1;
      const auto offBy = s.off[size_t(eye)];
      // Where this fovea looks in the wide picture, at things the eyes meet on when turned by `depth`.
      const auto at = [&](double depth) {
        return cv::Point2f(float(TARGET.x + offBy.x + FOCAL * (o.x + side * (depth - r.turned()) / 2) - 0.5), float(TARGET.y + offBy.y + FOCAL * o.y - 0.5));
      };
      cv::Mat view, front;
      cv::getRectSubPix(s.wide, TILE, at(turned), view);
      if (!s.front.empty()) {
        cv::getRectSubPix(s.front, TILE, at(s.frontTurned), front);
        view = over(view, front);
      }
      if (eye == s.covered)
        view.setTo(12);
      if (!s.glare[size_t(eye)].empty())
        view = view + s.glare[size_t(eye)];
      eyes[size_t(eye)].needle(seen(view, s.noise, s.smooth, r.rng));
      const auto place = eyes[size_t(eye)].find(haystack);
      const auto centerAt = [&](cv::Point2d c) { return Vec2{strip.x + c.x + TILE.width / 2., strip.y + c.y + TILE.height / 2.}; };
      V::Match m{centerAt(place->corner), place->score, r.seq, now};
      for (const auto &other : place->others)
        m.others.push_back({centerAt(other.corner), other.score, other.sharp, other.tall});
      m.sharp = place->sharp;
      m.tall = place->tall;
      m.width = TILE.width;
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

/** Dim things around the strip: boxes and labels, up to `level` above the wall. */
cv::Mat with(cv::Mat m, double level) {
  cv::RNG rng{11};
  for (int i = 0; i < 260; ++i) {
    const cv::Rect box(rng.uniform(0, W), rng.uniform(int(TARGET.y) - 90, int(TARGET.y) + 90), rng.uniform(4, 60), rng.uniform(4, 30));
    if (std::abs(box.y + box.height / 2. - TARGET.y) > 18 + box.height / 2.)
      m(box & cv::Rect(0, 0, W, H)) += cv::Scalar(rng.uniform(0.2, 1.) * level);
  }
  return m;
}

/** A lit pole through the whole height, `slant` px to the side per row; `period` px between its lamps, if any. */
cv::Mat pole(double slant, double period = 0) {
  auto m = dark(12);
  for (int y = 0; y < H; ++y)
    for (int x = 0; x < W; ++x) {
      const double from = x - TARGET.x - slant * (y - TARGET.y);
      m.at<float>(y, x) += float(120 * std::exp(-std::pow(from / 6., 4)) * (period ? .6 + .4 * std::cos(2 * CV_PI * y / period) : 1));
    }
  return m;
}

double deg(double rad) { return rad * 180 / CV_PI; }

void told(const char *what, const Run &r) {
  std::cout << what << ": " << deg(r.least) << ".." << deg(r.most) << " deg, ends " << deg(r.turned()) << ", score " << r.score
            << ", stepped " << r.stepped << " low " << r.low << " ambiguous " << r.ambiguous << " repeating " << r.repeating << ", settled at " << r.settledAt << " s" << "\n";
}

} // namespace

constexpr std::array<std::pair<int, int>, 5> LAGS{{{0, 0}, {20, 0}, {33, 8}, {45, 0}, {60, 0}}};

struct Rig {
  double right;    // the turn that is right (rad)
  double from = 0; // where a drag leaves the eyes; 0: they start at parallel
  double named = 0; // so often the right eye's match names the next LED
  double noise = 0.1; // of a place (px)
  int lag = 0, jitter = 0; // from a picture to its match (ms)
  int wides = 1;   // wide pictures per fovea picture
  double share = 0.5;
};

/** Ten seconds of places as the cameras would name them: the wide one may run faster than the foveas,
 *  a match comes `lag` after its pictures, and the mirrors take 10 ms. */
Run lagged(const Rig &rig) {
  auto r = start(0);
  auto p = r.law.params();
  p.share = {{rig.share, rig.share}, rig.share, rig.share};
  r.law.setParams(p);
  r.settledAt = 0;
  const double pan = rig.from > 0 ? 0 : 0.8 * V::SLACK / 2;
  cv::RNG rng{9};
  std::vector<std::pair<int64_t, Dof>> sent{{std::numeric_limits<int64_t>::min(), r.law.dof()}};
  std::array<double, 2> x{};
  int64_t view = 0, came = 0, began = 0;
  bool follow = rig.from <= 0;
  for (int i = 0; i < 300 * rig.wides; ++i) {
    const int64_t shown = int64_t(i + 1) * 33 * MS / rig.wides;
    if (i % rig.wides == 0) { // a new picture, from where the eyes stand
      const auto pose = std::ranges::find_if(sent.rbegin(), sent.rend(), [&](const auto &t) { return t.first <= shown - 10 * MS; })->second;
      for (int eye = 0; eye < 2; ++eye)
        x[size_t(eye)] = TARGET.x + FOCAL * (pose.pan.x + pan + (eye ? 1 : -1) * (rig.right - pose.verge * pose.verge) / 2);
      view = shown;
    }
    const int64_t now = came = std::max(came, shown + int64_t((rig.lag + rig.jitter * rng.uniform(-1., 1.)) * MS));
    if (!follow && shown >= 330 * MS) { // the hand lets go
      follow = true;
      began = now;
      r.law.set({{0, 0}, std::sqrt(rig.from), 0});
      r.law.seed(now);
    }
    for (int eye = 0; eye < 2; ++eye) {
      const double at = x[size_t(eye)];
      V::Match m{{at + rng.gaussian(rig.noise), TARGET.y}, eye ? 0.25 : 0.4, uint64_t(i + 1), shown};
      if (eye && rng.uniform(0., 1.) < rig.named)
        m.others.push_back({{at + 16, TARGET.y - rng.uniform(0, 12)}, m.score});
      if (eye && rig.named > 0 && rng.uniform(0., 1.) < 0.14)
        m.others.push_back({{at - 33, TARGET.y - 10}, m.score});
      m.width = TILE.width;
      m.viewNs = view;
      const auto verdict = r.law.match(eye, m, now, follow);
      r.stepped += verdict == V::Verdict::Stepped, r.ambiguous += verdict == V::Verdict::Ambiguous;
    }
    if (sent.back().second.verge != r.law.dof().verge || sent.back().second.pan.x != r.law.dof().pan.x)
      sent.emplace_back(now, r.law.dof());
    r.least = std::min(r.least, r.turned()), r.most = std::max(r.most, r.turned());
    if (!r.settledAt && r.law.settled())
      r.settledAt = double(now - began) / 1e9;
  }
  return r;
}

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

  // A blank wall: wrong places score above the right one, each for a moment, and name no other.
  for (const double from : {0.0, 0.03}) {
    auto r = start(from);
    cv::RNG where{3};
    std::array<Vec2, 2> at;
    for (int i = 1; i <= 1800; ++i) {
      const int64_t now = i * 33 * MS;
      for (int eye = 0; eye < 2; ++eye) {
        at[size_t(eye)] = {TARGET.x + where.uniform(-double(TILE.width), double(TILE.width)), TARGET.y};
        V::Match m{at[size_t(eye)], 0.21, uint64_t(i), now};
        m.width = TILE.width;
        r.low += r.law.match(eye, m, now) == V::Verdict::Stepped;
      }
      r.least = std::min(r.least, r.turned()), r.most = std::max(r.most, r.turned());
    }
    std::cout << "blank wall, wrong places: " << deg(r.least) << ".." << deg(r.most) << " deg, " << r.low << " steps\n";
    check(deg(r.most - r.least) < 0.1, "wrong places on a blank wall move the eyes");
  }
  for (const double stain : {0.7, 1.5, 3.}) {
    cv::RNG rng{5};
    cv::Mat blots(H, W, CV_32F);
    rng.fill(blots, cv::RNG::NORMAL, 0, 40 * stain);
    cv::GaussianBlur(blots, blots, {}, 12);
    Scene wall{dark(40) + blots, 2, {glareOf(0), glareOf(1)}};
    auto r = start(0.03);
    run(r, wall, 0.03, 10);
    told(("blank wall, stains " + std::to_string(stain)).c_str(), r);
    check(std::abs(deg(r.most - 0.03)) < 0.15 && std::abs(deg(r.least - 0.03)) < 0.15, "a blank wall moves the eyes off the target");
  }

  // The strip's end as the rig named its places from parallel, 2026-12-26: one LED further is not as
  // near, though both are far from the target, and one on the near side fits as well.
  for (const double share : {0.5, V::MOST_SHARE})
  for (const auto &[lag, jitter] : LAGS)
    for (const int wides : {1, 2, 3})
      for (const double named : {0.75, 1.}) {
        const auto r = lagged({.right = 142 / FOCAL, .named = named, .lag = lag, .jitter = jitter, .wides = wides, .share = share});
        told(("strip end, share " + std::to_string(share) + ", lag " + std::to_string(lag) + ", " + std::to_string(wides) + " wide per picture, a rival in " + std::to_string(named)).c_str(), r);
        check(std::abs(deg(r.turned()) - deg(142 / FOCAL)) < 0.1 && r.settledAt && r.most < 142 / FOCAL * 1.1, "the strip's end is not found from parallel");
        const auto measured = r.law.read(0).lagNs;
        check(measured && *measured >= lag * MS && *measured <= (lag + jitter + 10 + 2 * 33) * MS, "the lag is not measured");
      }
  // One place, from parallel and from where a drag left the eyes: how soon it locks. The largest share
  // follows more of the scatter: 95 of 100 runs lock within 5.2 s without any lag, and sooner with it.
  for (const double share : {0.5, V::MOST_SHARE})
  for (const auto &[lag, jitter] : LAGS)
    for (const int wides : {1, 3})
      for (const auto &[right, from, within] : {std::array{1., 0., 2.2}, {1.8, 0., 2.2}, {3., 0., 2.4}, {1.8, 1.5, 2.}, {1., 1.3, 2.}}) {
        const auto r = lagged({.right = right * M_PI / 180, .from = from * M_PI / 180, .noise = 0.5, .lag = lag, .jitter = jitter, .wides = wides, .share = share});
        told(("one place, share " + std::to_string(share) + ", lag " + std::to_string(lag) + ", " + std::to_string(wides) + " wide per picture, from " + std::to_string(from)).c_str(), r);
        check(std::abs(deg(r.turned()) - right) < 0.1 && r.settledAt && r.settledAt < (share < V::MOST_SHARE ? within : 5.2) && deg(r.most) < std::max(right, from) + 0.2, "one place takes too long");
      }

  // One place: it gets there.
  {
    Scene end{ledBar(5.2, RIPPLE, 690)};
    auto r = start(0);
    run(r, end, 0.032, 6);
    told("strip end", r);
    check(std::abs(deg(r.turned() - 0.032)) < 0.1 && r.settledAt > 0 && r.settledAt < 2.2, "the strip's end is not found");
  }

  // Dim things around the lamps say where along the strip the eyes are.
  for (const double from : {0., 0.026, 0.045}) {
    Scene room{with(ledBar(5.2, RIPPLE), 30), 2, {glareOf(0), glareOf(1)}};
    auto r = start(from);
    run(r, room, 0.032, 6);
    told(("mid strip in a room, from " + std::to_string(deg(from)) + " deg").c_str(), r);
    check(std::abs(deg(r.turned() - 0.032)) < 0.1 && r.settledAt > 0 && r.settledAt < 2.2, "the strip in a room is not found");
  }

  // The strip ends before a wall, and a dark cabinet stands at another depth: its edge outscores the
  // strip's end in one eye. And a box in front, brighter than what it stands before.
  for (const double depth : {0.032 + 32 / FOCAL, 0.032 - 32 / FOCAL, 0.032 + 44 / FOCAL, 0.032 - 44 / FOCAL}) {
    Scene two{with(ledBar(5.2, 0, 690) + 40, 4)};
    two.front = cv::Mat::zeros(H, W, CV_32F);
    for (const int y : {-280, 14})
      two.front(cv::Rect(int(TARGET.x) + 90, int(TARGET.y) + y, 300, 266)).setTo(6);
    two.frontTurned = depth;
    auto r = start(0);
    run(r, two, 0.032, 6);
    told(("strip end beside a cabinet at " + std::to_string(deg(depth)) + " deg").c_str(), r);
    // The far cabinet hides so much of the end that it scores about the floor: found, but late.
    check(std::abs(deg(r.turned() - 0.032)) < 0.1 && (depth > 0.05 || (r.settledAt > 0 && r.settledAt < 2.6)), "a thing at another depth draws the eyes off the strip's end");

    Scene desk{with(dark(40), 14)};
    desk.front = cv::Mat::zeros(H, W, CV_32F);
    desk.front(cv::Rect(int(TARGET.x) - 130, int(TARGET.y) - 70, 50, 110)).setTo(200);
    desk.frontTurned = depth;
    r = start(0);
    run(r, desk, 0.032, 6);
    told(("a desk before a box at " + std::to_string(deg(depth)) + " deg").c_str(), r);
    check(std::abs(deg(r.turned() - 0.032)) < 0.1 && r.settledAt > 0 && r.settledAt < 2.6, "a box at another depth draws the eyes off the desk");
  }

  // A calibration that is off within the slack is made up for; beyond it nothing counts.
  for (const double off : {0.4, -0.4, 0.8, -0.8, 1.3, -1.3, 2.5, -2.5})
    for (const bool up : {false, true}) {
      Scene room{with(dark(40), 30)};
      const double by = off * V::SLACK * FOCAL / 2;
      room.off = up ? std::array{Vec2{0, by}, Vec2{0, -by}} : std::array{Vec2{by, 0}, Vec2{by, 0}};
      auto r = start(0);
      run(r, room, 0.032, 6);
      told(((up ? "heights off by " : "sum off by ") + std::to_string(off) + " of the slack").c_str(), r);
      if (std::abs(off) < 1)
        check(std::abs(deg(r.turned() - 0.032)) < 0.1 && r.settledAt > 0 && r.settledAt < 2.6, "an offset within the slack is not made up for");
      else
        check(!r.stepped && r.law.read(0).named && !r.law.read(0).counted, "a place without a partner is stepped on");
    }

  // One eye covered: the other one's place alone moves nothing. At infinity they stay parallel.
  {
    Scene room{with(ledBar(5.2, RIPPLE, 690), 30)};
    for (const int eye : {0, 1}) {
      room.covered = eye;
      auto r = start(0);
      run(r, room, 0.032, 4);
      told("one eye covered", r);
      check(!r.stepped && r.law.read(1 - eye).named && !r.law.read(1 - eye).place, "one eye alone moves both");
    }
    room.covered = -1;
    auto r = start(0);
    run(r, room, 0, 4);
    told("strip end at infinity", r);
    check(deg(r.most) < 0.05 && r.settledAt > 0 && r.settledAt < 2.6, "not parallel at infinity");
  }

  // An edge as tall as the view fixes the vergence, though it fits everywhere along itself.
  for (const auto &[slant, period] : {std::pair{0., 0.}, {0.05, 0.}, {-0.05, 0.}, {0., 20.8}}) {
    Scene edge{pole(slant, period)};
    auto r = start(0);
    run(r, edge, 0.032, 6);
    told(("pole, slant " + std::to_string(slant) + ", period " + std::to_string(period)).c_str(), r);
    check(std::abs(deg(r.turned() - 0.032)) < 0.1 && r.settledAt > 0 && r.settledAt < 2.6, "a pole is not found");
    check(std::abs(deg(r.law.dof().shift)) < 0.05 && std::abs(deg(r.law.dof().pan.y)) < 0.05, "a pole moves the eyes up or down");
  }

  // Noise scores higher the smaller the needle.
  for (const cv::Size tile : {cv::Size{80, 60}, cv::Size{54, 40}, cv::Size{40, 30}}) {
    TILE = tile;
    auto r = start(0);
    run(r, Scene{dark(40), 12, {}, 1.5}, 0.03, 10);
    told(("noise, needle " + std::to_string(tile.width)).c_str(), r);
    check(!r.stepped && !r.repeating, "noise on a small needle passes for a match");
  }
  TILE = {162, 121};

  // At infinity matches scatter to both sides and the eyes can turn to one only.
  {
    auto r = start(0);
    for (int i = 1; i <= 1800; ++i) {
      const int64_t now = i * 33 * MS;
      for (int eye = 0; eye < 2; ++eye)
        r.law.match(eye, {{TARGET.x + r.rng.gaussian(1), TARGET.y}, 0.5, uint64_t(i), now}, now);
      r.most = std::max(r.most, r.turned());
    }
    std::cout << "scatter at infinity: up to " << deg(r.most) << " deg, ends " << deg(r.turned()) << "\n";
    check(deg(r.most) < 0.02, "scatter turns the eyes in from parallel");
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
  // Written beside another period: they stay on that one. Only the operator can tell.
  for (const int k : {-2, -1, 1, 2}) {
    const double alias = 0.032 + 2 * k * 14.4 / FOCAL;
    auto r = start(alias + 4 / FOCAL);
    run(r, Scene{ledBar(14.4, RIPPLE)}, 0.032, 6);
    told(("mid strip, written " + std::to_string(k) + " periods off").c_str(), r);
    check(std::abs(r.turned() - alias) * FOCAL < 1.5 && r.law.settled(), "not on the period it was written beside");
  }

  // A target on the move, which the aim trails: both eyes look behind it by the same, which the slack has
  // to hold twice. Faster than that the vergence stands, and goes on once the target slows down.
  for (const double speed : {2., 4., 6., 12.}) { // deg/s, aimed 30 ms late
    auto r = start(0.03);
    const double right = 0.034, behind = speed * 0.03 * M_PI / 180;
    for (int i = 1; i <= 300; ++i) {
      const int64_t now = i * 33 * MS;
      const double lag = i <= 150 ? behind : 0;
      const auto d = r.law.dof();
      for (int eye = 0; eye < 2; ++eye) {
        V::Match m{{TARGET.x + FOCAL * (d.pan.x - lag + (eye ? 1 : -1) * (right - d.verge * d.verge) / 2) + r.rng.gaussian(.3), TARGET.y}, 0.4, uint64_t(i), now};
        m.width = TILE.width;
        r.low += r.law.match(eye, m, now) == V::Verdict::LowScore;
      }
      if (i == 150)
        r.most = r.turned();
    }
    std::cout << "moving at " << speed << " deg/s: held " << r.low << " of 150 pairs, " << deg(r.most) << " deg while it moves, ends " << deg(r.turned()) << "\n";
    check(speed * 0.03 * M_PI / 90 < V::SLACK * 0.9 ? r.low < 5 && std::abs(deg(r.most - right)) < 0.1 : r.low > 140 && r.most == 0.03, "a moving target");
    check(std::abs(deg(r.turned() - right)) < 0.1 && r.law.settled(), "not back on the target that stopped");
  }
  std::cout << "vergence-pictures: ok\n";
  return 0;
} catch (const std::exception &e) {
  std::cerr << "FAIL: " << e.what() << "\n";
  return 1;
}
