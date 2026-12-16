// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// Combines two RGBA8 sources of equal size per pixel: an anaglyph (each output
// channel taken from the left or right frame by style) or |L - R|. Output is
// RGBA8 in left-frame coordinates. spec: docs/spec/orchestration/pipes.md#composite-pipe

#include "Chain.h"

namespace Arv {

enum class CompositeMode { Anaglyph, Difference };

// "<left-eye color><right-eye color>": R red, B blue, C cyan; the order of
// docs/schema/anaglyph.ts `ANAGLYPH_STYLES`.
enum class AnaglyphStyle { RB, RC, BR, CR };

struct CompositeParams {
  CompositeMode mode = CompositeMode::Anaglyph;
  AnaglyphStyle style = AnaglyphStyle::RC;
};

// [style][R,G,B]: 0 = the left frame's channel, 1 = the right's, -1 = zero.
// Mirrors docs/schema/anaglyph.ts `ANAGLYPH_CHANNELS`; core test 27 pins it.
inline constexpr int kAnaglyphChannelSrc[4][3] = {
    /* RB */ {0, -1, 1}, // out.R←LEFT(red), out.G=0, out.B←RIGHT(blue)
    /* RC */ {0, 1, 1},  // out.R←LEFT(red), out.G←RIGHT, out.B←RIGHT (cyan)
    /* BR */ {1, -1, 0}, // out.R←RIGHT(red), out.G=0, out.B←LEFT(blue)
    /* CR */ {1, 0, 0},  // out.R←RIGHT(red), out.G←LEFT, out.B←LEFT (cyan)
};

class CompositeStream : public PairedBrick<CompositeParams> {
public:
  CompositeStream(Source left, Source right, std::string name,
                  const CompositeParams &params)
      : PairedBrick(std::move(left), std::move(right), std::move(name),
                    "composite", params) {}
  ~CompositeStream() override {
    interrupt();
    shutdown();
  }

protected:
  void park() override { buf_.release(); }

  bool render(const CompositeParams &p, const OwnedFrame &left,
              const OwnedFrame &right, BrickOutput &out) override {
    if (left.mat.type() != CV_8UC4 || right.mat.type() != CV_8UC4)
      return false;
    if (p.mode == CompositeMode::Difference) {
      cv::absdiff(left.mat, right.mat, buf_);
      setAlpha255(buf_);
    } else {
      buf_.create(left.mat.rows, left.mat.cols, CV_8UC4);
      buf_.setTo(cv::Scalar(0, 0, 0, 255));
      const int(&src)[3] = kAnaglyphChannelSrc[static_cast<int>(p.style)];
      int leftPairs[6], rightPairs[6];
      int nL = 0, nR = 0;
      for (int ch = 0; ch < 3; ++ch) {
        int *pairs = src[ch] == 0 ? leftPairs + 2 * nL++
                     : src[ch] == 1 ? rightPairs + 2 * nR++
                                    : nullptr;
        if (pairs)
          pairs[0] = pairs[1] = ch;
      }
      if (nL)
        cv::mixChannels(&left.mat, 1, &buf_, 1, leftPairs, nL);
      if (nR)
        cv::mixChannels(&right.mat, 1, &buf_, 1, rightPairs, nR);
    }
    out.mat = buf_;
    out.format = RGBA8;
    return true;
  }

private:
  void setAlpha255(cv::Mat &m) {
    if (alpha_.rows != m.rows || alpha_.cols != m.cols)
      alpha_ = cv::Mat(m.rows, m.cols, CV_8UC1, cv::Scalar(255));
    const int fromTo[] = {0, 3};
    cv::mixChannels(&alpha_, 1, &m, 1, fromTo, 1);
  }

  cv::Mat buf_, alpha_; // brick thread only
};

} // namespace Arv
