// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The native target detector against scripts/target-detect.py, on the frames
// `target-detect.py cases DIR` rendered: the same dots under the same names,
// centers within 0.003 px rms.
//   target-detector DIR
#include "../core/include/TargetDetector.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <filesystem>
#include <opencv2/imgcodecs.hpp>

static constexpr double AGREE = 0.003;

static int failures = 0;
static void check(bool ok, const std::string &name, const char *what) {
  if (ok)
    return;
  failures++;
  std::printf("  FAIL %s: %s\n", name.c_str(), what);
}

struct Rms {
  double sum = 0;
  int n = 0;
  void add(const cv::Point2d &e) { sum += e.dot(e), n += 2; }
  double value() const { return n ? std::sqrt(sum / n) : 0; }
};

static cv::Mat read(const cv::FileStorage &file, const char *key) {
  cv::Mat m;
  if (!file[key].empty())
    file[key] >> m;
  return m;
}

static Target::Layout layoutOf(const cv::FileStorage &file) {
  Target::Layout layout;
  layout.dot = file["dot"], layout.cell = file["cell"], layout.module = file["module"];
  const cv::Mat ids = read(file, "ids"), uv = read(file, "uv");
  for (int i = 0; i < ids.rows; i++) {
    layout.ids.push_back(ids.at<int>(i));
    layout.uv.emplace_back(uv.at<double>(i, 0), uv.at<double>(i, 1));
  }
  const cv::Mat markers = read(file, "markerIds"), at = read(file, "markerUv");
  for (int i = 0; i < markers.rows; i++)
    layout.markers.emplace_back(markers.at<int>(i), cv::Point2d(at.at<double>(i, 0), at.at<double>(i, 1)));
  return layout;
}

static std::vector<int> list(const cv::Mat &m) {
  return m.empty() ? std::vector<int>() : std::vector<int>(m.begin<int>(), m.end<int>());
}

static void run(const std::filesystem::path &path) {
  const auto name = path.stem().string();
  const cv::FileStorage file(path.string(), cv::FileStorage::READ);
  const cv::Mat raw = cv::imread(std::filesystem::path(path).replace_extension(".png").string(), cv::IMREAD_UNCHANGED);
  const auto layout = layoutOf(file);
  const Target::Options options{Target::Greens::OddSum, double(file["full"]), double(file["markerScale"])};
  Target::Detection d;
  double best = 1e9;
  for (int i = 0; i < 5; i++) {
    const auto start = std::chrono::steady_clock::now();
    d = Target::detect(raw, layout, options);
    best = std::min(best, std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - start).count());
  }

  check(d.fault == std::string(file["fault"]), name, ("fault " + d.fault).c_str());
  check(d.revision.value_or(-1) == int(file["revision"]) || d.fault == "revision_mixed", name, "revision");
  check(d.misread == list(read(file, "misread")), name, "misread markers");
  std::vector<int> seen, found;
  for (const auto &m : d.markers)
    seen.push_back(m.id);
  std::sort(seen.begin(), seen.end());
  check(seen == list(read(file, "seen")), name, "markers");
  check(d.missing == int(file["missing"]) && d.saturated == int(file["saturated"]) && d.misshapen == int(file["misshapen"]), name, "rejected counts");
  for (const auto &dot : d.dots)
    found.push_back(dot.id);
  const bool same = found == list(read(file, "found"));
  check(same, name, "dot names");
  if (!same || found.empty()) {
    std::printf("%-22s%6zu %s\n", name.c_str(), found.size(), d.fault.c_str());
    return;
  }

  const cv::Mat xy = read(file, "xy"), shift = read(file, "shift"), sigma = read(file, "sigma"), peak = read(file, "peak"), truth = read(file, "truth");
  Rms oracle, native, port, shifts, uncorrected, corrected;
  double quality = 0;
  for (int i = 0; i < int(d.dots.size()); i++) {
    const auto &dot = d.dots[i];
    const cv::Point2d reference(xy.at<double>(i, 0), xy.at<double>(i, 1)), disc(truth.at<double>(i, 0), truth.at<double>(i, 1)),
        center(truth.at<double>(i, 2), truth.at<double>(i, 3));
    port.add(dot.center - reference);
    oracle.add(reference - disc);
    native.add(dot.center - disc);
    shifts.add(dot.shift - cv::Point2d(shift.at<double>(i, 0), shift.at<double>(i, 1)));
    uncorrected.add(disc - center);
    corrected.add(disc - dot.shift - center);
    quality = std::max({quality, std::abs(dot.sigma / sigma.at<double>(i) - 1), std::abs(dot.peak / peak.at<double>(i) - 1)});
  }
  std::printf("%-22s%6zu%10.4f%10.4f%12.6f%11.4f%11.4f%8.1f\n", name.c_str(), found.size(), native.value(), oracle.value(), port.value(),
              uncorrected.value(), corrected.value(), best);
  check(port.value() < AGREE, name, "centers differ from the reference");
  check(shifts.value() < 1e-4, name, "circle shifts differ from the reference");
  check(quality < 0.01, name, "sigma or peak differs from the reference");
  check(corrected.value() < 0.002, name, "the shift does not lead to the dot's own center");
}

int main(int argc, char **argv) {
  if (argc != 2)
    return 2;
  std::vector<std::filesystem::path> cases;
  for (const auto &entry : std::filesystem::directory_iterator(argv[1]))
    if (entry.path().extension() == ".yml")
      cases.push_back(entry.path());
  std::sort(cases.begin(), cases.end());
  check(!cases.empty(), argv[1], "no cases");
  std::printf("rms, px%21s%10s%10s%12s%11s%11s%8s\n", "dots", "native", "oracle", "difference", "ellipse", "corrected", "ms");
  for (const auto &path : cases)
    run(path);
  return failures ? 1 : 0;
}
