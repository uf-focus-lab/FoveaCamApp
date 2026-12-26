// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

#include <optional>

#include <PortPipe.h>
#include <TrackResult.h>

#include "Brick.h"
#include "FoveaStream.h"

namespace Arv {

namespace {

cv::Rect rectIn(const Graph::Value &params) {
  const auto &rect = params["rect"];
  const auto side = [&](const char *key) {
    rect.need(key);
    return static_cast<int>(*rect.number(key));
  };
  return {side("x"), side("y"), side("width"), side("height")};
}

/** While `track.follow` names a run, the crop is `track`'s size around the object the
 *  tracker found last in that run; before that, and otherwise, it is `rect`. */
class CropBrick final : public StreamBrick<FoveaStream> {
public:
  CropBrick(const Graph::Build &a, std::shared_ptr<FoveaStream> crop)
      : StreamBrick(a, std::move(crop)) {
    setParams(a.params);
    connect(a.inputs);
  }
  ~CropBrick() override { connect({}); }

  void detach() override {
    connect({});
    StreamBrick::detach();
  }
  void relink(const std::vector<Ptr> &inputs) override { connect(inputs); }

  void setParams(const Graph::Value &p) override {
    const auto rect = rectIn(p);
    const auto &track = p["track"];
    const int64_t follow = track.present() ? int64_t(track.need("follow").asNumber().value()) : 0;
    const cv::Size size = track.present() ? cv::Size(int(track.need("width").asNumber().value()),
                                                     int(track.need("height").asNumber().value()))
                                          : cv::Size();
    std::scoped_lock lock(mutex_);
    if (follow != follow_)
      found_.reset();
    follow_ = follow;
    rect_ = rect;
    size_ = size;
    steer();
  }

private:
  void connect(const std::vector<Ptr> &inputs) {
    PortPipe::Link::Ptr next;
    if (inputs.size() > 1) {
      const auto from = inputs[1]->outPort();
      if (!from)
        throw std::invalid_argument("graph: " + id + " cannot read the results of " + inputs[1]->id);
      const auto in = PortPipe::makeInPort<TrackResult::Ptr>(id, "track", "track", [this](const TrackResult::Ptr &r) {
        if (r)
          take(*r);
      });
      next = from->connect(*in, {});
    }
    link_.swap(next);
    if (next)
      next->release();
  }

  void take(const TrackResult &r) {
    std::scoped_lock lock(mutex_);
    if (!follow_ || !r.found || r.overridden)
      return;
    found_ = r.center;
    steer();
  }

  void steer() {
    stream->setParams(found_ ? cv::Rect(int(found_->x - size_.width / 2.0), int(found_->y - size_.height / 2.0),
                                        size_.width, size_.height)
                             : rect_);
  }

  std::mutex mutex_;
  int64_t follow_ = 0;
  cv::Rect rect_;
  cv::Size size_;
  std::optional<cv::Point2d> found_;
  PortPipe::Link::Ptr link_; // the JS thread's
};

const Graph::Kind::Add fovea{{
    .name = "fovea",
    .ports = {{"frame", Graph::PICTURES}, {.name = "track", .accepts = {"track"}, .optional = true}},
    .params = {{"rect", "Rect"}, {"track", "{ follow: number; width: number; height: number }", true}},
    .live = true,
    .make = [](const Graph::Build &a) -> Graph::Node::Ptr {
      return std::make_shared<CropBrick>(
          a, std::make_shared<FoveaStream>(framesOf(a, 0), a.id, rectIn(a.params), a.maxWidth(), a.maxHeight()));
    },
}};

} // namespace

} // namespace Arv
