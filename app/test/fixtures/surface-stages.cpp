// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Writes surface-stages.json: what the bricks that drew these pictures on the CPU made of
// fixed noise, and OpenCV's Turbo table. The bricks are those of commit 5181a3a5, compiled
// as they were on the stand-ins below. From the repository root:
//   T=$(mktemp -d) && touch $T/Chain.h
//   for n in Composite Heatmap; do git show 5181a3a5:core/lib/Aravis/${n}Stream.h > $T/${n}Stream.h; done
//   CV=/opt/homebrew/opt/opencv
//   /usr/bin/clang++ -std=c++20 -I $T -I $CV/include/opencv4 -L $CV/lib -lopencv_core -lopencv_imgproc \
//     app/test/fixtures/surface-stages.cpp -o $T/run && $T/run > app/test/fixtures/surface-stages.json

#include <cstdio>
#include <opencv2/imgproc.hpp>
#include <string>

namespace Arv {
enum Format { RGBA8 };
struct OwnedFrame { cv::Mat mat; };
struct BrickOutput { cv::Mat mat; Format format; };
struct ChainInput { struct Source {}; };
template <class P> struct PairedBrick {
  using Source = ChainInput::Source;
  PairedBrick(Source, Source, std::string, std::string, P) {}
  virtual ~PairedBrick() = default;
  virtual void park() {}
  virtual bool render(const P &, const OwnedFrame &, const OwnedFrame &, BrickOutput &) = 0;
  void interrupt() {}
  void shutdown() {}
};
template <class P> struct FrameBrick {
  using Source = ChainInput::Source;
  FrameBrick(Source, std::string, std::string, P) {}
  virtual ~FrameBrick() = default;
  virtual bool render(const P &, const OwnedFrame &, BrickOutput &) = 0;
  cv::Mat buf_;
  void interrupt() {}
  void shutdown() {}
};
} // namespace Arv

#include "CompositeStream.h"
#include "HeatmapStream.h"
using namespace Arv;

constexpr int W = 24, H = 16;
static void put(const char *name, const cv::Mat &m, const char *end = ",") {
  std::printf("  \"%s\": \"", name);
  for (int y = 0; y < m.rows; ++y)
    for (size_t i = 0; i < m.cols * m.elemSize(); ++i)
      std::printf("%02x", m.ptr(y)[i]);
  std::printf("\"%s\n", end);
}

struct Composite : CompositeStream {
  Composite() : CompositeStream({}, {}, "", {}) {}
  cv::Mat of(CompositeParams p, cv::Mat l, cv::Mat r) {
    BrickOutput out;
    render(p, {l}, {r}, out);
    return out.mat.clone();
  }
};
struct Heatmap : HeatmapStream {
  Heatmap() : HeatmapStream({}, "", {}) {}
  cv::Mat of(HeatmapParams p, cv::Mat in) {
    BrickOutput out;
    render(p, {in}, out);
    return out.mat.clone();
  }
};

int main() {
  cv::RNG random(7);
  cv::Mat left(H, W, CV_8UC4), right(H, W, CV_8UC4), disparity(H, W, CV_32FC1), ramp(1, 256, CV_8UC1), turbo;
  random.fill(left, cv::RNG::UNIFORM, 0, 256);
  random.fill(right, cv::RNG::UNIFORM, 0, 256);
  // Below, inside and above the matcher's window of -256 … 255.
  random.fill(disparity, cv::RNG::UNIFORM, -300, 300);
  for (cv::Mat *m : {&left, &right})
    m->forEach<cv::Vec4b>([](cv::Vec4b &p, const int *) { p[3] = 255; });
  for (int i = 0; i < 256; ++i)
    ramp.at<uchar>(i) = i;
  cv::applyColorMap(ramp, turbo, cv::COLORMAP_TURBO);
  cv::cvtColor(turbo, turbo, cv::COLOR_BGR2RGB);

  Composite composite;
  std::printf("{\n  \"width\": %d,\n  \"height\": %d,\n", W, H);
  put("left", left);
  put("right", right);
  put("depth", disparity);
  put("RB", composite.of({CompositeMode::Anaglyph, AnaglyphStyle::RB}, left, right));
  put("RC", composite.of({CompositeMode::Anaglyph, AnaglyphStyle::RC}, left, right));
  put("BR", composite.of({CompositeMode::Anaglyph, AnaglyphStyle::BR}, left, right));
  put("CR", composite.of({CompositeMode::Anaglyph, AnaglyphStyle::CR}, left, right));
  put("difference", composite.of({CompositeMode::Difference, {}}, left, right));
  put("disparity", Heatmap().of({true, true, -256, 255}, disparity));
  put("turbo", turbo, "");
  std::printf("}\n");
}
