// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#include "../core/include/LedStripTracker.h"
#include <chrono>
#include <functional>
#include <string>
#include <iostream>
#include <opencv2/imgcodecs.hpp>
#include <opencv2/tracking.hpp>
#include <stdexcept>

using Clock = std::chrono::steady_clock;

static void check(bool ok, const char *what) {
  if (!ok)
    throw std::runtime_error(what);
}

static void draw(cv::Mat &image, cv::Point2d center, double angle,
                 double length, double phase, double gain = 1) {
  const cv::Point2d axis(std::cos(angle), std::sin(angle));
  const auto r = int(length / 2 + 10);
  for (int y = int(center.y) - r; y <= int(center.y) + r; ++y)
    for (int x = int(center.x) - r; x <= int(center.x) + r; ++x) {
      const cv::Point2d p(x + .5 - center.x, y + .5 - center.y);
      const double u = p.dot(axis), v = p.cross(axis);
      const double d = std::max(0., std::abs(u) - length / 2);
      const double intensity =
          182 + 35 * std::cos(u * 1.3 + phase) + 46 * u / length;
      auto &pixel = image.at<uchar>(y, x);
      pixel = cv::saturate_cast<uchar>(
          pixel + gain * intensity * std::exp(-(d * d + v * v) / 3.5));
    }
}

static void bayer12(const cv::Mat &raw, cv::Mat &mono) {
  cv::cvtColor(raw, mono, cv::COLOR_BayerBG2GRAY);
  mono.convertTo(mono, CV_8U, 255. / 4095);
}

static void parity() {
  cv::Mat raw(220, 340, CV_16U), mono, whole;
  cv::randu(raw, 0, 4096);
  cv::Mat x(raw.size(), CV_32F), y(raw.size(), CV_32F);
  for (int i = 0; i < raw.rows; ++i)
    for (int j = 0; j < raw.cols; ++j) {
      x.at<float>(i, j) = j + 3.5f + i * .125f;
      y.at<float>(i, j) = i - 5.25f - j * .0625f;
    }
  bayer12(raw, mono);
  cv::remap(mono, whole, x, y, cv::INTER_LINEAR);
  StripFrame frame{raw, x, y, bayer12};
  for (auto roi : {cv::Rect(93, 69, 67, 101), cv::Rect(275, 0, 65, 57)})
    check(cv::norm(whole(roi), frame.read(roi), cv::NORM_INF) == 0,
          "Bayer crop parity");
}

static void detection() {
  cv::Mat image(192, 192, CV_8U, cv::Scalar(24));
  const cv::Rect roi(64, 64, 64, 64);
  LedStripTracker tracker;
  auto locate = [&](bool automatic = true) {
    return tracker.update({image, {}, {}, {}}, roi, automatic);
  };
  cv::circle(image, {96, 96}, 6, cv::Scalar(255), -1);
  check(!locate(), "spot matched a strip");
  image.setTo(24);
  draw(image, {96, 119}, 0, 52, 1);
  check(!locate() && locate(false), "off-axis manual acquisition");
  tracker.reset();
  image.setTo(218);
  draw(image, {96, 96}, 0, 52, 1);
  check(bool(locate()), "strip on bright background");
  image.colRange(0, 84).setTo(255);
  auto partial = locate();
  check(partial && cv::norm(partial->center - cv::Point2d(96, 96)) < 1.5,
        "one endpoint washed out");
  for (double angle : {0., .47, 1.57, 2.25}) {
    tracker.reset();
    image.setTo(24);
    cv::Point2d center(103.7, 90.35);
    draw(image, center, angle, 55, .3);
    auto found = locate();
    check(found && cv::norm(found->center - center) < 1, "centered strip acquisition");
    check(std::abs(std::sin(found->axisRad - angle)) < .03, "measured undirected orientation");
    check(std::abs(found->lengthPx - 55) < 6, "measured strip length");
    LedStripTracker auxiliaryTracker;
    const auto auxiliary = auxiliaryTracker.axisAt({image, {}, {}, {}}, roi);
    check(auxiliary && std::abs(std::sin(auxiliary->axisRad - angle)) < .03,
          "strip within a KCF box yields the same fitted orientation");
    image.setTo(24);
    check(!locate(), "dark interval emitted a position");
    center.x += 17;
    draw(image, center, angle, 55, 2);
    found = locate();
    check(found && cv::norm(found->center - center) < 1, "strip reacquisition");
  }
  image.setTo(24);
  tracker.reset();
  for (int x = 68; x <= 124; x += 4)
    cv::circle(image, {x, 96}, 1, cv::Scalar(235), -1);
  check(bool(locate()), "separated bright LEDs");
  tracker.reset();
  image.setTo(24);
  draw(image, {96, 96}, .3, 145, 1);
  auto bar = locate();
  check(bar && cv::norm(bar->center - cv::Point2d(96, 96)) < 1,
        "strip extends beyond seed patch");
}

static void run(const cv::Mat &background, int count, bool strip,
                bool synthetic, bool bayer) {
  cv::Mat raw, gray, mono, wide, bgr, mapX(background.size(), CV_32F),
      mapY(background.size(), CV_32F);
  for (int y = 0; y < background.rows; ++y)
    for (int x = 0; x < background.cols; ++x) {
      mapX.at<float>(y, x) = x;
      mapY.at<float>(y, x) = y;
    }
  std::vector<cv::Ptr<cv::TrackerKCF>> trackers(count);
  std::vector<LedStripTracker> leds(count);
  std::vector<cv::Rect> seeds;
  for (int i = 0; i < count; i++)
    seeds.emplace_back(325 + (i % 4) * 235, 235 + (i / 4) * 405, 64, 64);
  std::vector<double> elapsed, errors;
  int lost = 0;
  for (int frame = 0; frame <= 180; frame++) {
    background.copyTo(mono);
    std::vector<cv::Point2d> actual;
    for (int i = 0; i < count; i++) {
      const double t = frame * .05;
      actual.emplace_back(seeds[i].x + 39 + 41 * std::sin(t),
                          seeds[i].y + 28 + 19 * std::sin(t * .8));
      draw(mono, actual.back(), .34 * i + .075 * std::sin(t * .7), 46,
           frame * .9);
    }
    if (bayer)
      mono.convertTo(raw, CV_16U, 4095. / 255);
    auto start = Clock::now();
    StripFrame source{bayer ? raw : mono, mapX, mapY, {}};
    if (bayer)
      source.toMono = bayer12;
    if (!strip) {
      if (bayer)
        bayer12(raw, gray);
      cv::remap(bayer ? gray : mono, wide, mapX, mapY, cv::INTER_LINEAR);
      cv::cvtColor(wide, bgr, cv::COLOR_GRAY2BGR);
    }
    for (int i = 0; i < count; i++) {
      std::optional<cv::Point2d> p;
      if (strip) {
        if (const auto bar = leds[i].update(source, seeds[i], true))
          p = bar->center;
      } else {
        if (!frame) {
          cv::TrackerKCF::Params cfg;
          cfg.desc_pca = cfg.desc_npca = cv::TrackerKCF::GRAY;
          cfg.compressed_size = 1;
          trackers[i] = cv::TrackerKCF::create(cfg);
          trackers[i]->init(bgr, seeds[i]);
        }
        cv::Rect r;
        if (trackers[i]->update(bgr, r))
          p = cv::Point2d(r.x + r.width * .5, r.y + r.height * .5);
      }
      if (p)
        errors.push_back(cv::norm(*p - actual[i]));
      else
        ++lost;
    }
    if (frame)
      elapsed.push_back(
          std::chrono::duration<double, std::milli>(Clock::now() - start)
              .count());
  }
  auto percentile = [](std::vector<double> v, double f) {
    std::sort(v.begin(), v.end());
    return v.empty() ? -1. : v[size_t(f * (v.size() - 1))];
  };
  std::cout << (strip ? "strip" : "KCF") << " n=" << count
            << " ms p50=" << percentile(elapsed, .5)
            << " p95=" << percentile(elapsed, .95)
            << " err_px p50=" << percentile(errors, .5)
            << " p95=" << percentile(errors, .95) << " lost=" << lost << "/"
            << 181 * count << std::endl;
  if (strip && synthetic)
    check(lost == 0 && percentile(errors, .95) < 1, "moving strip accuracy");
}

struct Strip {
  double x0 = 200, y = 500, pitch = 5.11;
  int leds = 210;
};

// A lit segment `wide` LEDs long centered at `x`: LEDs it only partly
// covers glow proportionally and then dimmer still, like the idle animation.
static void lightDot(std::vector<double> &levels, const Strip &strip, double x,
                     double wide = 4, double edge = .55) {
  for (int i = 0; i < strip.leds; ++i) {
    const double cover = std::clamp(
        wide / 2 + .5 - std::abs(strip.x0 + i * strip.pitch - x) / strip.pitch,
        0., 1.);
    levels[i] = std::max(levels[i], cover < 1 ? cover * edge : cover);
  }
}

// The wide camera's frame: a background level with Gaussian sensor noise and
// lit LEDs `gain` times as bright as at full exposure, read as Mono8 or as a
// 12-bit Bayer mosaic.
struct Scene {
  double level = 32, noise = 5, gain = 1;
  bool bayer = false;
};

static StripFrame capture(const cv::Mat &image, const Scene &scene,
                          cv::Mat &raw) {
  if (!scene.bayer)
    return {image, {}, {}, {}};
  image.convertTo(raw, CV_16U, 4095. / 255);
  return {raw, {}, {}, bayer12};
}

static void render(cv::Mat &image, const Strip &strip,
                   const std::vector<double> &levels, double gain = 1) {
  for (int i = 0; i < strip.leds; ++i) {
    if (levels[i] <= 0)
      continue;
    const cv::Point2d c(strip.x0 + i * strip.pitch, strip.y);
    for (int y = int(c.y) - 4; y <= int(c.y) + 4; ++y)
      for (int x = int(c.x) - 4; x <= int(c.x) + 4; ++x) {
        const double d2 = std::pow(x + .5 - c.x, 2) + std::pow(y + .5 - c.y, 2);
        auto &pixel = image.at<uchar>(y, x);
        pixel = cv::saturate_cast<uchar>(
            pixel + gain * 215 * levels[i] * std::exp(-d2 / 2.4));
      }
  }
}

struct Lane {
  std::function<double(int)> x;
  std::function<bool(int)> lit = [](int) { return true; };
  int locked = 0, frames = 0, swaps = 0, longestGap = 0, gap = 0;
  std::vector<double> errors, along;
};

static void play(std::vector<Lane> &lanes, int frames, const Strip &strip = {},
                 double wide = 4, double edge = .55, const Scene &scene = {}) {
  cv::Mat background(1080, 1440, CV_8U), image, raw;
  cv::RNG rng(7);
  rng.fill(background, cv::RNG::NORMAL, scene.level, scene.noise);
  std::vector<LedStripTracker> trackers(lanes.size());
  std::vector<LedStripTracker *> all;
  for (auto &t : trackers)
    all.push_back(&t);
  std::vector<cv::Rect> seeds;
  for (auto &lane : lanes)
    seeds.emplace_back(int(lane.x(0)) - 24, int(strip.y) - 12, 48, 24);
  for (int frame = 0; frame < frames; ++frame) {
    background.copyTo(image);
    std::vector<double> levels(strip.leds, 0.);
    for (auto &lane : lanes)
      if (lane.lit(frame))
        lightDot(levels, strip, lane.x(frame), wide, edge);
    render(image, strip, levels, scene.gain);
    const auto source = capture(image, scene, raw);
    LedStripTracker::partition(all);
    for (size_t i = 0; i < lanes.size(); ++i) {
      auto &lane = lanes[i];
      const auto found =
          trackers[i].update(source, seeds[i], false, frame * .01);
      if (!lane.lit(frame))
        continue;
      ++lane.frames;
      if (!found) {
        lane.longestGap = std::max(lane.longestGap, ++lane.gap);
        continue;
      }
      lane.gap = 0;
      ++lane.locked;
      const cv::Point2d truth(lane.x(frame), strip.y);
      lane.errors.push_back(cv::norm(found->center - truth));
      lane.along.push_back(found->center.x - truth.x);
      for (size_t j = 0; j < lanes.size(); ++j)
        if (j != i && lanes[j].lit(frame) &&
            cv::norm(found->center - cv::Point2d(lanes[j].x(frame), strip.y)) <
                lane.errors.back())
          ++lane.swaps;
    }
  }
}

static double percentile(std::vector<double> v, double f) {
  std::sort(v.begin(), v.end());
  return v.empty() ? -1. : v[size_t(f * (v.size() - 1))];
}

static double mean(const std::vector<double> &v) {
  double sum = 0;
  for (double x : v)
    sum += x;
  return v.empty() ? 0 : sum / v.size();
}

static void report(const char *name, const std::vector<Lane> &lanes) {
  for (size_t i = 0; i < lanes.size(); ++i) {
    const auto &l = lanes[i];
    std::cout << name << "[" << i << "] lock=" << double(l.locked) / l.frames
              << " err_px p50=" << percentile(l.errors, .5)
              << " p95=" << percentile(l.errors, .95)
              << " max=" << percentile(l.errors, 1)
              << " bias=" << mean(l.along) << " longest_gap=" << l.longestGap
              << " swaps=" << l.swaps
              << std::endl;
  }
}

static double triangle(double phase) {
  phase -= std::floor(phase);
  return phase < .5 ? 4 * phase - 1 : 3 - 4 * phase;
}

static void idleDimmedEdges() {
  std::vector<Lane> lanes{{[](int f) {
    return 768 + 195 * std::sin(2 * CV_PI * f * .01 / 2);
  }}};
  play(lanes, 600);
  report("idle-dimmed-edges", lanes);
  check(lanes[0].locked == lanes[0].frames, "idle dot with dimmed edges stays locked");
  check(percentile(lanes[0].errors, .95) < 1.5, "dimmed edges do not bias the center");
  check(std::abs(mean(lanes[0].along)) < .2, "idle dot center is unbiased");
}

static void fastTriangle() {
  for (double ledsPerSecond : {250., 400., 600.}) {
    const double span = 420, period = 4 * span / (ledsPerSecond * 5.11);
    std::vector<Lane> lanes{{[=](int f) {
      return 740 + span * triangle(f * .01 / period + .25);
    }}};
    play(lanes, 600);
    report(("triangle-" + std::to_string(int(ledsPerSecond))).c_str(), lanes);
    check(lanes[0].locked == lanes[0].frames, "fast triangle stays locked");
    check(percentile(lanes[0].errors, .95) < 1.5, "fast triangle accuracy");
    check(std::abs(mean(lanes[0].along)) < .2, "fast triangle center is unbiased");
  }
}

static void lossAndReacquire() {
  std::vector<Lane> lanes{{
      [](int f) { return 768 + 300 * std::sin(2 * CV_PI * f * .01 / 3); },
      [](int f) { return f % 150 < 120; },
  }};
  play(lanes, 900);
  report("loss-reacquire", lanes);
  check(lanes[0].longestGap <= 3, "re-found within three frames of reappearing");
  check(percentile(lanes[0].errors, 1) < 2, "re-found on the segment itself");
}

static void randomJumps() {
  cv::RNG rng(11);
  std::vector<double> stops;
  for (int i = 0; i < 40; ++i)
    stops.push_back(rng.uniform(300., 1200.));
  std::vector<Lane> lanes{{[=](int f) {
    return stops[f / 30] + 40 * std::sin(f * .2);
  }}};
  play(lanes, 1200);
  report("random-jumps", lanes);
  check(lanes[0].longestGap <= 3, "jump re-found within three frames");
  check(lanes[0].locked >= lanes[0].frames - 3 * 40, "jumps cost at most three frames");
  check(percentile(lanes[0].errors, 1) < 2, "jump re-found on the segment itself");
}

static void ownRegions() {
  for (int count : {2, 3}) {
    std::vector<Lane> lanes;
    for (int i = 0; i < count; ++i) {
      const double lo = 300 + i * 300, hi = lo + 270;
      lanes.push_back({[=](int f) {
                         const double phase = f * .01 * (.6 + .25 * i) + i * .3;
                         return lo + (hi - lo) * (.5 + .5 * triangle(phase));
                       },
                       [=](int f) { return (f + 70 * i) % 200 < 175; }});
    }
    cv::RNG rng(5);
    std::vector<double> stops;
    for (int i = 0; i < 60; ++i)
      stops.push_back(rng.uniform(0., 1.));
    play(lanes, 1500);
    report(("regions-" + std::to_string(count)).c_str(), lanes);
    std::vector<Lane> jumping;
    for (int i = 0; i < count; ++i) {
      const double lo = 300 + i * 300 + 15, hi = lo + 240;
      jumping.push_back({[=](int f) {
        return lo + (hi - lo) * stops[(f / 25 + 7 * i) % stops.size()];
      }});
    }
    play(jumping, 1500);
    report(("regions-jumps-" + std::to_string(count)).c_str(), jumping);
    for (auto *set : {&lanes, &jumping})
      for (auto &lane : *set) {
        check(!lane.swaps, "segments in their own regions never swap");
        check(lane.longestGap <= 3, "each segment re-found within three frames");
        check(percentile(lane.errors, 1) < 2, "each segment tracked on itself");
      }
  }
}

// Signed error along the strip against the true dot center: moving either
// way, with and without dimmed edge LEDs, across many sub-pixel phases.
static void centerBias() {
  for (double edge : {1., .55})
    for (double wide : {4., 5.})
      for (double velocity : {1.37, -1.37}) {
        std::vector<Lane> lanes{{[=](int f) {
          return 750 + velocity * (f - 150);
        }}};
        play(lanes, 300, {}, wide, edge);
        const double bias = mean(lanes[0].along);
        std::cout << "bias edge=" << edge << " wide=" << wide
                  << " velocity=" << velocity << " along=" << bias << std::endl;
        check(lanes[0].locked == lanes[0].frames && std::abs(bias) < .2,
              "segment center is unbiased along the strip");
      }
  for (bool bayer : {false, true})
    for (double angle : {0., .2, .47, 1.57, 2.25, 3.}) {
      const cv::Point2d axis(std::cos(angle), std::sin(angle));
      std::vector<double> along;
      for (int k = 0; k < 64; ++k) {
        cv::Mat image(192, 192, CV_8U, cv::Scalar(24)), raw;
        const cv::Point2d center(90.0625 + k / 8 * .125, 95 + k % 8 * .125);
        draw(image, center, angle, 55, k * .7);
        StripFrame frame{image, {}, {}, {}};
        if (bayer) {
          image.convertTo(raw, CV_16U, 4095. / 255);
          frame = {raw, {}, {}, bayer12};
        }
        LedStripTracker tracker;
        const auto found = tracker.update(frame, {64, 64, 64, 64}, true);
        check(bool(found), "tilted strip acquisition");
        along.push_back((found->center - center).dot(axis));
      }
      const double bias = mean(along);
      std::cout << "bias " << (bayer ? "bayer" : "mono") << " angle=" << angle
                << " along=" << bias << std::endl;
      check(std::abs(bias) < .2, "tilted strip center is unbiased along its axis");
    }
}

static const char *sceneName(const Scene &scene, double full = 215) {
  static std::string name;
  name = std::string(scene.bayer ? "bayer" : "mono") +
         " bg=" + std::to_string(int(scene.level)) +
         " peak=" + std::to_string(int(std::lround(scene.level + full * scene.gain))) +
         " noise=" + std::to_string(scene.noise).substr(0, 3);
  return name.c_str();
}

// A short wide-camera exposure: the dot peaks at 40-120 over a background of
// 5-20 with sensor noise. Locking, centering and region ownership must hold
// exactly as they do at full exposure.
static void dimStrips() {
  for (bool bayer : {false, true})
    for (auto [level, peak] : {std::pair{5., 40.}, {5., 120.}, {12., 70.},
                                {20., 40.}, {20., 120.}})
      for (double noise : {1., 2.5}) {
        const Scene scene{level, noise, (peak - level) / 215, bayer};
        const std::string name = sceneName(scene);
        std::vector<Lane> idle{{[](int f) {
          return 768 + 195 * std::sin(2 * CV_PI * f * .01 / 2);
        }}};
        play(idle, 600, {}, 4, .55, scene);
        report((name + " idle").c_str(), idle);
        std::vector<Lane> fast{{[](int f) {
          const double span = 420, period = 4 * span / (400 * 5.11);
          return 740 + span * triangle(f * .01 / period + .25);
        }}};
        play(fast, 600, {}, 4, .55, scene);
        report((name + " triangle-400").c_str(), fast);
        for (auto *lanes : {&idle, &fast}) {
          auto &lane = (*lanes)[0];
          check(lane.locked == lane.frames, "dim dot stays locked");
          check(percentile(lane.errors, .95) < 1.5, "dim dot accuracy");
          check(std::abs(mean(lane.along)) < .2, "dim dot center is unbiased");
        }
        std::vector<Lane> blinking{{
            [](int f) { return 768 + 300 * std::sin(2 * CV_PI * f * .01 / 3); },
            [](int f) { return f % 150 < 120; },
        }};
        play(blinking, 900, {}, 4, .55, scene);
        report((name + " loss-reacquire").c_str(), blinking);
        check(blinking[0].longestGap <= 3, "dim dot re-found within three frames");
        check(percentile(blinking[0].errors, 1) < 2, "dim dot re-found on itself");
        cv::RNG rng(11);
        std::vector<double> stops;
        for (int i = 0; i < 40; ++i)
          stops.push_back(rng.uniform(300., 1200.));
        std::vector<Lane> jumps{{[=](int f) {
          return stops[f / 30] + 40 * std::sin(f * .2);
        }}};
        play(jumps, 1200, {}, 4, .55, scene);
        report((name + " random-jumps").c_str(), jumps);
        check(jumps[0].locked >= jumps[0].frames - 3 * 40,
              "dim jumps cost at most three frames");
        // A re-lock may miss one partly lit end LED under the noise: within
        // half an LED pitch is still the segment itself.
        check(percentile(jumps[0].errors, 1) < Strip{}.pitch / 2,
              "dim jump re-found on itself");
        std::vector<Lane> regions;
        for (int i = 0; i < 2; ++i) {
          const double lo = 300 + i * 300 + 15, hi = lo + 240;
          regions.push_back({[=](int f) {
            const double stop = stops[(f / 25 + 7 * i) % stops.size()];
            return lo + (hi - lo) * (stop - 300) / 900;
          }});
        }
        play(regions, 1000, {}, 4, .55, scene);
        report((name + " regions-jumps-2").c_str(), regions);
        for (auto &lane : regions) {
          check(!lane.swaps, "dim segments never swap");
          check(lane.longestGap <= 3, "dim segment re-found within three frames");
        }
      }
}

// Automatic acquisition of a dim tilted strip, as at a fresh lock.
static void dimTilted() {
  for (bool bayer : {false, true})
    for (auto [level, peak] : {std::pair{5., 40.}, {20., 40.}, {12., 120.}})
      for (double angle : {0., .47, 1.57, 2.25}) {
        const Scene scene{level, 2, (peak - level) / 182, bayer};
        const cv::Point2d axis(std::cos(angle), std::sin(angle));
        cv::RNG rng(3);
        std::vector<double> along;
        for (int k = 0; k < 64; ++k) {
          cv::Mat image(192, 192, CV_8U), raw;
          rng.fill(image, cv::RNG::NORMAL, scene.level, scene.noise);
          const cv::Point2d center(90.0625 + k / 8 * .125, 95 + k % 8 * .125);
          draw(image, center, angle, 55, k * .7, scene.gain);
          LedStripTracker tracker;
          const auto found =
              tracker.update(capture(image, scene, raw), {64, 64, 64, 64}, true);
          check(bool(found), "dim tilted strip acquisition");
          if (found)
            along.push_back((found->center - center).dot(axis));
        }
        std::cout << "bias " << sceneName(scene, 182) << " angle=" << angle
                  << " along=" << mean(along) << std::endl;
        check(std::abs(mean(along)) < .2, "dim tilted strip center is unbiased");
      }
}

// Frames with no lit segment: no candidate from a fresh tracker anywhere in
// the frame, automatic or manual, and none for a tracker that lost its dot.
static int candidates(const cv::Mat &image, const Scene &scene,
                      LedStripTracker *locked) {
  cv::Mat raw;
  const auto source = capture(image, scene, raw);
  int found = 0;
  for (int y = 64; y < image.rows - 64; y += 96)
    for (int x = 64; x < image.cols - 64; x += 96)
      for (bool automatic : {true, false}) {
        LedStripTracker t;
        found += bool(t.update(source, {x - 32, y - 32, 64, 64}, automatic));
      }
  for (int i = 0; i < 6; ++i)
    found += bool(locked->update(source, {}, false, 100 + i * .01));
  return found;
}

static LedStripTracker lockedOn(const Scene &scene) {
  cv::Mat image(1080, 1440, CV_8U), raw;
  cv::RNG rng(9);
  rng.fill(image, cv::RNG::NORMAL, scene.level, scene.noise);
  const Strip strip;
  std::vector<double> levels(strip.leds, 0.);
  lightDot(levels, strip, 768);
  render(image, strip, levels, scene.gain);
  LedStripTracker tracker;
  check(bool(tracker.update(capture(image, scene, raw), {744, 488, 48, 24},
                            false, 99.99)),
        "lock before the dot goes dark");
  return tracker;
}

static void noFalseCandidates() {
  int total = 0;
  for (bool bayer : {false, true}) {
    for (double level : {0., 5., 20., 60., 128.})
      for (double noise : {0., .5, 1., 2., 4., 8.}) {
        const Scene scene{level, noise, 40. / 215, bayer};
        cv::Mat image(1080, 1440, CV_8U);
        cv::RNG rng(13);
        rng.fill(image, cv::RNG::NORMAL, level, noise);
        auto tracker =
            lockedOn({level, noise, std::max(60., 15 * noise) / 215, bayer});
        const int n = candidates(image, scene, &tracker);
        std::cout << "noise-only " << sceneName(scene)
                  << " candidates=" << n << std::endl;
        total += n;
      }
    cv::Mat x(1080, 1440, CV_32F), y(x.size(), CV_32F), image, noise(x.size(), CV_8U);
    for (int r = 0; r < x.rows; ++r)
      for (int c = 0; c < x.cols; ++c) {
        x.at<float>(r, c) = c;
        y.at<float>(r, c) = r;
      }
    cv::RNG rng(17);
    rng.fill(noise, cv::RNG::NORMAL, 0, 1);
    cv::Mat radius;
    cv::magnitude(x - 720.f, y - 540.f, radius);
    const std::vector<std::pair<const char *, cv::Mat>> gradients{
        {"ramp-x", 5 + x * (150. / 1440)},
        {"ramp-xy", 5 + x * (60. / 1440) + y * (90. / 1080)},
        {"vignette", 140 - radius * (130. / 900)},
        {"spotlight", 8 + 160 / (1 + radius.mul(radius) / 3000.f)},
    };
    for (const auto &[name, field] : gradients) {
      field.convertTo(image, CV_8U);
      cv::add(image, noise, image, cv::noArray(), CV_8U);
      const Scene scene{0, 1, 0, bayer};
      auto tracker = lockedOn({20, 1, 40. / 215, bayer});
      const int n = candidates(image, scene, &tracker);
      std::cout << "gradient " << (bayer ? "bayer " : "mono ") << name
                << " candidates=" << n << std::endl;
      total += n;
    }
  }
  check(!total, "noise, dark or gradient frames yield no candidate");
}

// The rig's wide camera at the exposures the app runs: the lit segment
// saturates and blooms into a stadium about 16 px wide whose length grows
// with the motion blur; the shelf edge below mirrors it as a thin line
// while the dot crosses the middle, and faint fixtures on the strip row
// stand out of the dark background by about the noise floor.
struct Exposure {
  const char *name;
  double seconds, interval, halo = 4;
};

static void renderBloom(cv::Mat &image, const Strip &strip, double x,
                        const std::function<double(double)> &law, double t,
                        const Exposure &exposure) {
  constexpr int steps = 12;
  cv::Mat light(image.size(), CV_32F, cv::Scalar(0));
  const int reach = int(4 * exposure.halo) + 2;
  for (int k = 0; k < steps; ++k) {
    const double at = law(t - exposure.seconds * (k + .5) / steps);
    std::vector<double> levels(strip.leds, 0.);
    lightDot(levels, strip, at);
    for (int i = 0; i < strip.leds; ++i) {
      if (levels[i] <= 0)
        continue;
      const cv::Point2d c(strip.x0 + i * strip.pitch, strip.y);
      for (int y = int(c.y) - reach; y <= int(c.y) + reach; ++y)
        for (int px = int(c.x) - reach; px <= int(c.x) + reach; ++px) {
          const double d2 =
              std::pow(px + .5 - c.x, 2) + std::pow(y + .5 - c.y, 2);
          light.at<float>(y, px) += float(
              levels[i] / steps *
              (2000 * std::exp(-d2 / 2.4) +
               900 * std::exp(-d2 / (2 * exposure.halo * exposure.halo))));
        }
    }
  }
  if (std::abs(x - 760) < 140)
    for (int px = int(x) - 12; px <= int(x) + 12; ++px)
      light.at<float>(int(strip.y) + 19, px) += 150;
  cv::Mat base;
  image.convertTo(base, CV_32F);
  cv::Mat(base + light).convertTo(image, CV_8U);
}

static void bloomedDot() {
  const Strip strip;
  cv::Mat scene(1080, 1440, CV_8U), image;
  cv::RNG rng(23);
  rng.fill(scene, cv::RNG::NORMAL, 20, 1.5);
  for (double x : {650., 850., 1000.})
    scene(cv::Rect(int(x) - 15, int(strip.y) - 7, 30, 3)) += 12;
  const auto idle = [](double t) {
    return 768 + 195 * std::sin(2 * CV_PI * t / 2);
  };
  for (const Exposure exposure :
       {Exposure{"33ms", .033246, 1 / 30.}, Exposure{"8ms+12dB", .007998, 1 / 60.}}) {
    for (bool automatic : {true, false}) {
      // Seeded as a drag in the wide view does: a 64 px patch on the dot;
      // dark from 5 s to 8 s, as when the pattern is covered.
      LedStripTracker tracker;
      const cv::Rect seed(int(idle(0)) - 32, int(strip.y) - 32, 64, 64);
      int frames = 0, locked = 0, dark = 0, darkFound = 0;
      double returned = -1, reacquired = -1;
      std::vector<double> along, across;
      for (int frame = 0;; ++frame) {
        const double t = frame * exposure.interval;
        if (t > 12)
          break;
        const bool lit = t < 5 || t >= 8;
        scene.copyTo(image);
        const double mid = idle(t - exposure.seconds / 2);
        if (lit)
          renderBloom(image, strip, mid, idle, t, exposure);
        const auto found =
            tracker.update({image, {}, {}, {}}, seed, automatic, t);
        if (!lit) {
          ++dark;
          darkFound += bool(found);
          continue;
        }
        if (t >= 8 && returned < 0)
          returned = t;
        const bool on = found && cv::norm(found->center - cv::Point2d(mid, strip.y)) < 3;
        if (on && returned >= 0 && reacquired < 0)
          reacquired = t - returned;
        if (t < 5 || (returned >= 0 && reacquired >= 0)) {
          ++frames;
          locked += on;
          if (on) {
            along.push_back(found->center.x - mid);
            across.push_back(found->center.y - strip.y);
          }
        }
      }
      std::cout << "bloomed " << exposure.name << (automatic ? " auto" : " strip")
                << " lock=" << double(locked) / frames << " dark_found=" << darkFound
                << "/" << dark << " reacquire_ms=" << reacquired * 1000
                << " bias along=" << mean(along) << " across=" << mean(across)
                << std::endl;
      check(locked >= .98 * frames, "bloomed moving dot stays locked");
      check(!darkFound, "dark strip yields no position for a lost dot");
      check(reacquired >= 0 && reacquired < .1, "bloomed dot re-found within 100 ms");
      check(std::abs(mean(along)) < .5 && std::abs(mean(across)) < .5,
            "bloomed dot center is unbiased");
    }
    for (bool automatic : {true, false}) {
      const double x = strip.x0 + 75.5 * strip.pitch;
      scene.copyTo(image);
      renderBloom(image, strip, x, [&](double) { return x; }, 0, exposure);
      LedStripTracker tracker;
      const auto found = tracker.update(
          {image, {}, {}, {}}, {int(x) - 32, int(strip.y) - 32, 64, 64},
          automatic);
      check(found && cv::norm(found->center - cv::Point2d(x, strip.y)) < 1,
            "static bloomed dot acquired");
    }
  }
}

int main(int argc, char **argv) {
  parity();
  detection();
  idleDimmedEdges();
  centerBias();
  fastTriangle();
  lossAndReacquire();
  randomJumps();
  ownRegions();
  dimTilted();
  dimStrips();
  noFalseCandidates();
  bloomedDot();
  cv::Mat background(1080, 1440, CV_8U);
  cv::RNG rng(72);
  rng.fill(background, cv::RNG::NORMAL, 32, 5);
  if (argc > 1) {
    auto scene = cv::imread(argv[1], cv::IMREAD_GRAYSCALE);
    cv::resize(scene, background, background.size());
    int falseLocks = 0, total = 0;
    for (int y = 64; y < background.rows - 64; y += 64)
      for (int x = 64; x < background.cols - 64; x += 64) {
        LedStripTracker t;
        if (t.update({background, {}, {}, {}}, {x - 32, y - 32, 64, 64},
                     true)) {
          ++falseLocks;
          std::cout << "false " << x << " " << y << std::endl;
        }
        ++total;
      }
    std::cout << "Shelf false locks " << falseLocks << "/" << total
              << std::endl;
  }
  for (bool bayer : {false, true}) {
    std::cout << (bayer ? "BayerRG12p" : "Mono8") << std::endl;
    for (int n : {1, 8})
      for (bool strip : {false, true})
        run(background, n, strip, argc == 1, bayer);
  }
}
