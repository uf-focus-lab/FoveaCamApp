// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// Licensed under the MIT license.
#include <algorithm>
#include <deque>

#include <MotionExposures.h>
#include <napi-helper.h>
#include <opencv2/imgproc.hpp>

#include "Brick.h"
#include "Chain.h"
#include "RasterBands.h"
#include "RasterCadence.h"
#include "RasterJoin.h"

namespace Arv {
namespace {

class RasterStackStream : public FrameBrick<NoParams> {
public:
  RasterStackStream(Source source, std::string name,
                    std::vector<uint64_t> intervals, std::vector<double> widths,
                    std::vector<size_t> slots, bool ambient)
      : FrameBrick(std::move(source), name, "raster-stack", {}),
        cadence_(intervals), anchor_(std::move(intervals)),
        exposures_(Motion::ExposureInbox::create(std::move(name))),
        widths_(std::move(widths)), slots_(std::move(slots)),
        inOrder_(std::is_sorted(slots_.begin(), slots_.end())), ambient_(ambient),
        minWidth_(*std::min_element(widths_.begin(), widths_.end())),
        uniform_(*std::max_element(widths_.begin(), widths_.end()) ==
                 minWidth_) {}

  ~RasterStackStream() override {
    interrupt();
    shutdown();
  }

  std::shared_ptr<PortPipe::InPort> inPort(const std::string &name) const {
    return name == "exposures" ? exposures_->port() : nullptr;
  }

protected:
  double inputHz() override { return Demand::EVERY_FRAME; }
  void stop() override {
    FrameBrick::stop();
    resetStack();
    cadence_.reset();
    anchor_.reset();
    background_.release();
    scaled_.release();
    corrected_.release();
    pair_.release();
    previous_.release();
    shared_.release();
  }

  bool render(const NoParams &, const OwnedFrame &in,
              BrickOutput &out) override {
    if (in.mat.type() != CV_8UC4) return false;
    const auto [consecutive, phase] = locate(in);
    if (!consecutive || originX_ != in.originX || originY_ != in.originY ||
        (!frames_.empty() && frames_.back().size() != in.mat.size()) ||
        !bands_.fits(in.mat.size())) {
      resetStack();
    }
    originX_ = in.originX;
    originY_ = in.originY;

    if (widths_.size() > 8) {
      bands_.append(in.mat, phase, widths_, inOrder_, ambient_, buf_);
    } else if (widths_.size() == 1) {
      if (!ambient_) {
        out.mat = in.mat;
        return true;
      }
      enhanceSpatial(in.mat);
    } else {
      if (frames_.size() == widths_.size()) frames_.pop_front();
      frames_.push_back(in.mat);
      if (frames_.size() == widths_.size() &&
          ((uniform_ && inOrder_) || phase < widths_.size()))
        combine(phase);
      else {
        frames_.front().copyTo(buf_);
        for (size_t i = 1; i < frames_.size(); ++i)
          cv::max(buf_, frames_[i], buf_);
        // Equal or nearly equal intervals can hide unequal exposure widths.
        // Estimate local ambient from the stacked image in that case.
        if (ambient_ && frames_.size() == widths_.size()) enhanceSpatial(buf_);
      }
    }
    const int alpha[] = {3, 3};
    cv::mixChannels(in.mat, buf_, alpha, 1);
    out.mat = buf_;
    return true;
  }

private:
  // Linked to the motion stream, the batch is the slot of the frame's
  // exposure, or the exposure's exact schedule when it carries no slot.
  // Unlinked, the frame timestamps' cadence names it.
  std::pair<bool, size_t> locate(const OwnedFrame &in) {
    const bool linked = exposures_->linked();
    if (linked != linked_) {
      linked_ = linked;
      cadence_.reset();
      anchor_.reset();
    }
    if (!linked)
      return {cadence_.advance(in.deviceTimestamp, in.seq), cadence_.phase()};
    const auto e = exposures_->match(int64_t(in.deviceTimestamp), MATCH_NS, WAIT_NS);
    if (e && e->slot == Motion::ExposureEvent::UNLABELLED)
      return {cadence_.advance(e->plannedOpenUs * 1000, in.seq), cadence_.phase()};
    std::optional<RasterAnchor::Label> label;
    if (e)
      label = RasterAnchor::Label{e->slot, e->program, e->plannedOpenUs};
    return {anchor_.advance(label, in.seq), anchor_.phase()};
  }

  void resetStack() {
    frames_.clear();
    bands_.reset();
  }

  void enhanceSpatial(const Pixels &image) {
    // Bright features smaller than the opening survive subtraction.
    cv::morphologyEx(image, background_, cv::MORPH_OPEN, kernel_);
    cv::subtract(image, background_, buf_);
  }

  // Adjacent batches split the optical spot at a shutter boundary. Taking
  // their maximum loses up to half the light. Add the two signal components
  // before clipping, retaining one background in the unenhanced preview.
  void combine(size_t phase) {
    const auto count = widths_.size();
    const auto width = [&](size_t i) {
      return widths_[(phase + 1 + i) % count];
    };
    // For a shorter last batch, estimate ambient at the shortest exposure
    // with fractional precision, then scale back before subtracting.
    for (size_t i = 0; i < count; ++i) {
      if (!uniform_)
        frames_[i].convertTo(scaled_, CV_16U, 256 * minWidth_ / width(i));
      const Pixels sample = uniform_ ? frames_[i] : Pixels(scaled_);
      if (i == 0)
        sample.copyTo(background_);
      else
        cv::min(background_, sample, background_);
    }
    // With only two exposures there is no third sample of the background
    // at the seam. Remove the narrow shared ridge from the estimate.
    if (count == 2)
      cv::morphologyEx(background_, background_, cv::MORPH_OPEN, kernel_);

    // Pair the batches top to bottom. Until the cadence names them, the
    // rolling window's order, its newest and oldest also being neighbors.
    const bool located = phase < count;
    const bool includeWrap = !located && count > 2;
    for (size_t i = 0, last = 0; i < count + includeWrap; ++i) {
      const size_t j = located ? (slots_[i] + count - 1 - phase) % count : i % count;
      if (!uniform_)
        background_.convertTo(scaled_, CV_8U, width(j) / (256 * minWidth_));
      cv::subtract(frames_[j], uniform_ ? background_ : scaled_, corrected_);
      if (i > 0) {
        if (ambient_) {
          cv::add(previous_, corrected_, pair_);
        } else {
          // Preserve the brighter sample even when the tail exposure is
          // shorter. Only the signal shared by the pair is added back.
          cv::max(cv::InputArray(frames_[last]), frames_[j], pair_);
          cv::min(previous_, corrected_, shared_);
          cv::add(pair_, shared_, pair_);
        }
        RasterJoin::measure(previous_, 0, corrected_, 0)
            .apply<uint8_t>(pair_, previous_, 0, corrected_, 0);
        if (i == 1)
          pair_.copyTo(buf_);
        else
          cv::max(buf_, pair_, buf_);
      }
      std::swap(previous_, corrected_);
      last = j;
    }
  }

  static constexpr int64_t MATCH_NS = 2'000'000, WAIT_NS = 40'000'000;
  RasterCadence cadence_;
  RasterAnchor anchor_;
  const Motion::ExposureInbox::Ptr exposures_;
  bool linked_ = false;
  RasterBands bands_;
  const std::vector<double> widths_;
  // The slot that exposes each batch, top to bottom.
  const std::vector<size_t> slots_;
  const bool inOrder_;
  const bool ambient_;
  const double minWidth_;
  const bool uniform_;
  const cv::Mat kernel_ = cv::getStructuringElement(cv::MORPH_RECT, {9, 9});
  std::deque<Pixels> frames_;
  cv::Mat background_, scaled_, corrected_, pair_, previous_, shared_;
  uint32_t originX_ = 0, originY_ = 0;
};

const Graph::Kind::Add rasterStack{{
    .name = "raster-stack",
    .ports = {{"frame", {"RGBA8"}}},
    .params = {{"intervalsNs", "readonly bigint[]"},
               {"pulseWidthsUs", "readonly number[]"},
               {"batches", "readonly number[]", true},
               {"ambient", "boolean", true}},
    .make = [](const Graph::Build &a) -> Graph::Node::Ptr {
      const auto &gaps = *a.params.array("intervalsNs");
      const auto &pulses = *a.params.array("pulseWidthsUs");
      if (gaps.empty() || gaps.size() > RasterCadence::capacity || gaps.size() != pulses.size())
        throw std::invalid_argument(
            "raster-stack: expected 1–256 matching intervalsNs and pulseWidthsUs");
      std::vector<uint64_t> intervals;
      std::vector<double> widths;
      for (size_t i = 0; i < gaps.size(); ++i) {
        const auto interval = gaps[i].asInteger().value_or(0);
        const auto width = pulses[i].asNumber().value_or(0);
        if (interval <= 0 || width < 1 || width > interval / 1000.0)
          throw std::invalid_argument("raster-stack: invalid interval or exposure width");
        intervals.push_back(static_cast<uint64_t>(interval));
        widths.push_back(width);
      }
      // The batch each slot exposes; without `batches`, top to bottom.
      std::vector<size_t> slots(gaps.size(), gaps.size());
      const auto *batches = a.params.array("batches");
      if (batches && batches->size() != slots.size())
        throw std::invalid_argument("raster-stack: batches must name each exposure's batch once");
      for (size_t i = 0; i < slots.size(); ++i) {
        const auto batch = batches ? (*batches)[i].asInteger().value_or(-1) : int64_t(i);
        if (batch < 0 || size_t(batch) >= slots.size() || slots[batch] != slots.size())
          throw std::invalid_argument("raster-stack: batches must name each exposure's batch once");
        slots[batch] = i;
      }
      return std::make_shared<StreamBrick<RasterStackStream>>(
          a, std::make_shared<RasterStackStream>(framesOf(a, 0), a.id, std::move(intervals),
                                                 std::move(widths), std::move(slots),
                                                 a.params.flag("ambient").value_or(true)));
    },
}};

} // namespace

} // namespace Arv
