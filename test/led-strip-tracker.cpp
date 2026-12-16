// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#include "../core/include/LedStripTracker.h"
#include <chrono>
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
                 double length, double phase) {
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
          pixel + intensity * std::exp(-(d * d + v * v) / 3.5));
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

int main(int argc, char **argv) {
  parity();
  detection();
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
