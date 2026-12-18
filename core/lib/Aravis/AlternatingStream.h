// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// Licensed under the MIT license.
#pragma once

#include <MotionExposures.h>

#include "Chain.h"

namespace Arv {

// One scheduled exposure per period. The device clock detects frames lost
// before the tap, and tap sequence detects overwritten intermediate frames.
class AlternatingPhase {
public:
  explicit AlternatingPhase(uint64_t periodNs) : periodNs_(periodNs) {}
  // Zero means no valid pair. Nonzero selects the subtraction order.
  int advance(uint64_t stamp, uint64_t sequence) {
    int direction = 0;
    if (sequence > sequence_ && sequence_) {
      const auto step = sequence - sequence_;
      auto phaseStep = step;
      bool consecutive = false;
      if (stamp_ && stamp > stamp_) {
        const auto elapsed = stamp - stamp_;
        const auto remainder = elapsed % periodNs_;
        const bool roundUp = remainder > periodNs_ / 2;
        const auto periods = elapsed / periodNs_ + roundUp;
        const auto error = roundUp ? periodNs_ - remainder : remainder;
        if (periods >= step && error <= periodNs_ / 4) {
          phaseStep = periods;
          consecutive = periods == 1;
        }
      }
      // An unreliable cadence blanks this pair. Carry phase forward using
      // the number of frames published by the tap until time is usable again.
      if (phaseStep % 2)
        polarity_ = -polarity_;
      if (consecutive)
        direction = polarity_;
    } else {
      polarity_ = -1;
    }
    stamp_ = stamp;
    sequence_ = sequence;
    return direction;
  }

private:
  const uint64_t periodNs_;
  uint64_t stamp_ = 0;
  uint64_t sequence_ = 0;
  int polarity_ = -1;
};

inline void alternatingDifference(const cv::Mat &current,
                                  const cv::Mat &previous, int direction,
                                  cv::Mat &output) {
  // Do the weighted subtraction in one vectorized pass, before saturation.
  // Restore opacity from the current frame after processing RGB.
  cv::addWeighted(current, direction, previous, -direction, 128, output);
  const int alpha[] = {3, 3};
  cv::mixChannels(&current, 1, &output, 1, alpha, 1);
}

class AlternatingStream : public FrameBrick<NoParams> {
public:
  AlternatingStream(Source source, std::string name, uint64_t periodNs)
      : FrameBrick(std::move(source), name, "alternating", {}), phase_(periodNs),
        exposures_(Motion::ExposureInbox::create(std::move(name))) {}
  ~AlternatingStream() override {
    interrupt();
    shutdown();
  }

  std::shared_ptr<PortPipe::InPort> inPort(const std::string &name) const {
    return name == "exposures" ? exposures_->port() : nullptr;
  }

protected:
  void stop() override {
    FrameBrick::stop();
    previous_.release();
    phase_.advance(0, 0);
  }

  bool render(const NoParams &, const OwnedFrame &in, BrickOutput &out) override {
    if (in.mat.type() != CV_8UC4)
      return false;
    const int direction = phase_.advance(stampOf(in), in.seq);
    if (!direction || previous_.size() != in.mat.size() ||
        originX_ != in.originX || originY_ != in.originY) {
      buf_.create(in.mat.size(), CV_8UC4);
      buf_.setTo(cv::Scalar(128, 128, 128, 255));
    } else {
      alternatingDifference(in.mat, previous_, direction, buf_);
    }
    previous_ = in.mat; // tap copy is owned and can outlive this render
    originX_ = in.originX;
    originY_ = in.originY;
    out.mat = buf_;
    return true;
  }

private:
  // Linked to the motion stream, the exact schedule of the frame's
  // exposure; zero, which breaks the pair, when none matches.
  uint64_t stampOf(const OwnedFrame &in) {
    if (!exposures_->linked())
      return in.deviceTimestamp;
    const auto e = exposures_->match(int64_t(in.deviceTimestamp), MATCH_NS, WAIT_NS);
    return e ? e->plannedOpenUs * 1000 : 0;
  }

  static constexpr int64_t MATCH_NS = 2'000'000, WAIT_NS = 40'000'000;
  AlternatingPhase phase_;
  const Motion::ExposureInbox::Ptr exposures_;
  cv::Mat previous_;
  uint32_t originX_ = 0;
  uint32_t originY_ = 0;
};

} // namespace Arv
