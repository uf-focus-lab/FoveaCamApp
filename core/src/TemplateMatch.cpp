// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The node kind `template-match`: the newest needle in every haystack.
// spec: docs/spec/orchestration/vision.md#template-match

#include "ControlNode.h"
#include "MatchResult.h"

#include <Aravis/Brick.h>
#include <Aravis/Chain.h>
#include <utils/thread.h>

#include <atomic>
#include <thread>

namespace {

using namespace Graph;

class TemplateMatch final : public ControlNode<MatchResult::Ptr> {
public:
  explicit TemplateMatch(const Build &a)
      : ControlNode(a, "match", MATCH_TAG), needle_(Arv::framesOf(a, 0), Arv::ChannelKind::leaky()),
        haystack_(Arv::framesOf(a, 1), Arv::ChannelKind::leaky()) {
    setParams(a.params);
    thread_ = std::thread([this] { run(); });
  }
  ~TemplateMatch() override { finish(); }

  void detach() override {
    finish();
    ControlNode::detach();
  }
  void relink(const std::vector<Ptr> &inputs) override {
    needle_.relink(framesOf(inputs[0]));
    haystack_.relink(framesOf(inputs[1]));
  }
  void setParams(const Value &p) override { heatmap_ = p.flag("heatmap").value_or(false); }
  Status status() override {
    std::scoped_lock lock(mutex_);
    return fault_.empty() ? Status{"running", {}} : Status{"failed", fault_};
  }

protected:
  std::shared_ptr<PortPipe::InPort> reader(size_t, const PortPipe::OutPort &) override { return nullptr; }

private:
  static Arv::FrameSource framesOf(const Ptr &node) {
    const auto brick = std::dynamic_pointer_cast<Arv::Brick>(node);
    return brick ? brick->frames() : nullptr;
  }

  void finish() {
    needle_.interrupt();
    haystack_.interrupt();
    if (thread_.joinable())
      thread_.join();
    needle_.release();
    haystack_.release();
  }

  void run() {
    set_thread_name(id.c_str());
    const auto every = [] { return Demand::EVERY_FRAME; };
    try {
      needle_.open(every);
      haystack_.open(every);
      for (;;) {
        const auto hay = haystack_.poll(/*wait=*/true);
        if (!hay)
          continue;
        const auto now = Arv::steadyNowMs();
        if (const auto needle = needle_.poll(/*wait=*/false)) {
          meter_.ingest(inputs[0].port, now);
          matcher_.needle(needle->mat);
          needleNs_ = int64_t(needle->deviceTimestamp);
        }
        meter_.ingest(inputs[1].port, now);
        if (const auto gap = haystack_.seqGap(hay))
          meter_.drop(gap);
        meter_.begin(now);
        match(*hay);
        meter_.end(Arv::steadyNowMs());
      }
    } catch (StopIteration &) {
    } catch (const std::exception &e) {
      std::scoped_lock lock(mutex_);
      fault_ = e.what();
    }
    needle_.close();
    haystack_.close();
  }

  void match(const Arv::OwnedFrame &hay) {
    auto place = matcher_.find(hay.mat);
    if (!place)
      return;
    auto r = MatchResult::create();
    r->rect = {place->corner, cv::Size2d(matcher_.size())};
    r->score = place->score;
    r->sharp = place->sharp;
    r->tall = place->tall;
    r->rivals = std::move(place->others);
    r->origin = {int(hay.originX), int(hay.originY)};
    r->seq = hay.seq;
    r->stampNs = int64_t(hay.deviceTimestamp);
    r->needleNs = needleNs_;
    send(r);
    show([&]() -> Value {
      Value::Object o{{"rect", Value::Object{{"x", r->rect.x}, {"y", r->rect.y}, {"width", r->rect.width}, {"height", r->rect.height}}},
                      {"score", r->score},
                      {"sharp", r->sharp},
                      {"tall", r->tall},
                      {"origin", valueOf(r->origin.x, r->origin.y)},
                      {"seq", double(r->seq)},
                      {"deviceTimestamp", double(r->stampNs)}};
      Value::Array rivals;
      for (const auto &at : r->rivals)
        rivals.push_back(Value::Object{{"x", at.corner.x}, {"y", at.corner.y}, {"score", at.score}, {"sharp", at.sharp}, {"tall", at.tall}});
      o["rivals"] = std::move(rivals);
      if (heatmap_)
        o["heatmap"] = heatmap();
      return o;
    });
  }

  /** The scores where each pixel is the needle's middle, as large as the haystack. */
  Tensor heatmap() const {
    Tensor t;
    const auto &scores = matcher_.scores();
    const auto needle = matcher_.size();
    const cv::Size all(scores.cols + needle.width - 1, scores.rows + needle.height - 1);
    t.shape = {all.height, all.width};
    t.bytes.assign(size_t(all.area()), 0);
    cv::Mat shown = cv::Mat(all, CV_8U, t.bytes.data())(cv::Rect({needle.width / 2, needle.height / 2}, scores.size()));
    scores.convertTo(shown, CV_8U, 255);
    return t;
  }

  Arv::ChainInput needle_, haystack_;
  std::atomic<bool> heatmap_{false};
  std::string fault_;
  // The node's thread only.
  EdgeMatcher matcher_;
  int64_t needleNs_ = 0;
  std::thread thread_;
};

const Kind::Add templateMatch{{
    .name = "template-match",
    .ports = {{"needle", PICTURES}, {"haystack", PICTURES}},
    .params = {{"heatmap", "boolean", true}},
    .live = true,
    .output = false,
    .follows = true,
    .emits = MATCH_TAG,
    .make = [](const Build &a) -> Node::Ptr { return std::make_shared<TemplateMatch>(a); },
}};

} // namespace
