// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The node kind `template-match`: the newest needle in every haystack.
// spec: docs/spec/orchestration/vision.md#template-match

#include "ControlNode.h"
#include "MatchResult.h"
#include "Vision.h"

#include <Aravis/Brick.h>
#include <Aravis/Chain.h>
#include <utils/thread.h>

#include <atomic>
#include <thread>

#include <opencv2/imgproc.hpp>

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
  static constexpr double RIVAL = 0.92, VALLEY = 0.85;
  /** Below it a second place is as likely noise. */
  static constexpr double RIVAL_SCORE = 0.35;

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
          gray(needle->mat, tile_);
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

  static void gray(const Arv::Pixels &in, cv::Mat &out) {
    if (in.channels() == 1)
      in.copyTo(out);
    else
      cv::cvtColor(in, out, in.channels() == 4 ? cv::COLOR_RGBA2GRAY : cv::COLOR_RGB2GRAY);
  }

  void match(const Arv::OwnedFrame &hay) {
    gray(hay.mat, strip_);
    // A needle larger than the haystack comes only while the scales change.
    if (tile_.empty() || tile_.cols > strip_.cols || tile_.rows > strip_.rows)
      return;
    Vision::matchNormalized(strip_, tile_, map_);
    // One noisy pixel must not win over a broader lobe.
    cv::GaussianBlur(map_, smooth_, {9, 9}, 10);
    cv::Point peak;
    double score = 0;
    cv::minMaxLoc(smooth_, nullptr, &score, nullptr, &peak);
    auto r = MatchResult::create();
    r->rect = {peak, tile_.size()};
    r->score = score;
    r->rivals = rivals(peak, score);
    r->origin = {int(hay.originX), int(hay.originY)};
    r->seq = hay.seq;
    r->stampNs = int64_t(hay.deviceTimestamp);
    send(r);
    show([&]() -> Value {
      Value::Object o{{"rect", Value::Object{{"x", r->rect.x}, {"y", r->rect.y}, {"width", r->rect.width}, {"height", r->rect.height}}},
                      {"score", r->score},
                      {"origin", valueOf(r->origin.x, r->origin.y)},
                      {"seq", double(r->seq)},
                      {"deviceTimestamp", double(r->stampNs)}};
      Value::Array rivals;
      for (const auto &at : r->rivals)
        rivals.push_back(valueOf(at.x, at.y));
      o["rivals"] = std::move(rivals);
      if (heatmap_)
        o["heatmap"] = heatmap();
      return o;
    });
  }

  /** The other places that score at least RIVAL of the peak, and RIVAL_SCORE, each on a
   *  lobe of its own: the scores fall below VALLEY of the peak all around it. */
  std::vector<cv::Point> rivals(cv::Point peak, double score) {
    std::vector<cv::Point> found;
    const double enough = std::max(RIVAL * score, RIVAL_SCORE);
    if (score < enough)
      return found;
    cv::compare(smooth_, VALLEY * score, high_, cv::CMP_GT);
    const int count = cv::connectedComponents(high_, lobes_);
    std::vector<std::pair<float, cv::Point>> best(size_t(count), {0, {}});
    for (int y = 0; y < lobes_.rows; ++y)
      for (int x = 0; x < lobes_.cols; ++x)
        if (auto &top = best[size_t(lobes_.at<int>(y, x))]; smooth_.at<float>(y, x) > top.first)
          top = {smooth_.at<float>(y, x), {x, y}};
    for (int lobe = 1; lobe < count; ++lobe)
      if (lobe != lobes_.at<int>(peak) && best[size_t(lobe)].first >= enough)
        found.push_back(best[size_t(lobe)].second);
    return found;
  }

  /** The scores where each pixel is the needle's middle, as large as the haystack. */
  Tensor heatmap() const {
    Tensor t;
    t.shape = {strip_.rows, strip_.cols};
    t.bytes.assign(strip_.total(), 0);
    cv::Mat all(strip_.size(), CV_8U, t.bytes.data());
    cv::Mat scores = all(cv::Rect({tile_.cols / 2, tile_.rows / 2}, smooth_.size()));
    smooth_.convertTo(scores, CV_8U, 255);
    return t;
  }

  Arv::ChainInput needle_, haystack_;
  std::atomic<bool> heatmap_{false};
  std::string fault_;
  // The node's thread only.
  cv::Mat tile_, strip_, map_, smooth_, high_, lobes_;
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
