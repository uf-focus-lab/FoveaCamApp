// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The `target` node kind: the target detector on its own thread, on a camera's
// newest raw frame. Vision.targetDetector(id): the handle of a running one.
// Vision.detectTarget(mat, { layout, pixelFormat, full?, markerScale? }): one
// recorded or averaged raw frame, on the async pool.
// spec: docs/spec/orchestration/core-frame-bricks.md#target

#include <atomic>
#include <chrono>

#include <napi.h>

#include <Aravis/Brick.h>
#include <Aravis/ClockCalibration.h>
#include <Aravis/Chain.h>
#include <Aravis/Frame.h>
#include <Aravis/Stream.h>

#include "AsyncTask.h"
#include "CoreObject.h"
#include "Iterator.h"
#include "TargetDetector.h"
#include "ThreadMeter.h"
#include "Vision.h"
#include "napi-helper.h"

namespace Arv {
Napi::Value meterSnapshotToJs(Napi::Env env, const Meter::Snapshot &s);
}

using namespace Napi;

namespace {

struct TargetResult : Shared<TargetResult> {
  Target::Detection found;
  uint64_t seq = 0, deviceTimestamp = 0, exposureMidpoint = 0;
  int width = 0, height = 0;
  double detectMs = 0;
};

Target::Options optionsOf(Arv::PixelFormat format, double markerScale) {
  Target::Options o;
  o.markerScale = markerScale;
  const int bits = Arv::significantBits(format);
  // 16-bit formats carry a 12-bit sensor value in the high bits.
  o.full = bits == 16 ? 4095 << 4 : (1 << bits) - 1;
  const auto name = convert<std::string>(format);
  if (name.starts_with("BayerRG") || name.starts_with("BayerBG"))
    o.greens = Target::Greens::OddSum;
  else if (name.starts_with("BayerGR") || name.starts_with("BayerGB"))
    o.greens = Target::Greens::EvenSum;
  else if (!name.starts_with("Mono"))
    throw std::runtime_error("The target detector reads raw Bayer or Mono frames, not " + name);
  return o;
}

TargetResult::Ptr detectIn(const cv::Mat &raw, const Target::Layout &layout, const Target::Options &options) {
  auto result = TargetResult::create();
  const auto start = std::chrono::steady_clock::now();
  result->found = Target::detect(raw, layout, options);
  result->detectMs = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - start).count();
  result->width = raw.cols;
  result->height = raw.rows;
  return result;
}

class TargetStream : public TransformStream<Arv::Frame::Ptr, TargetResult::Ptr> {
public:
  using Ptr = std::shared_ptr<TargetStream>;
  TargetStream(Arv::Stream::Ptr upstream, const std::string &name, Target::Layout layout, double markerScale)
      : upstream_(std::move(upstream)), live_({std::move(layout), markerScale}),
        meter_(name, {"frame"}, {"target"}, Arv::steadyNowMs()) {}
  ~TargetStream() override { shutdown(); }

  /** Ends the thread and every reader; the camera is free afterwards. */
  void finish() {
    shutdown();
    upstream_.reset();
  }
  void setParams(Target::Layout layout, double markerScale) {
    live_.set({std::move(layout), markerScale});
  }
  Meter::Snapshot probe() const { return meter_.probe(Arv::steadyNowMs()); }
  double detectMs() const { return detectMs_.load(std::memory_order_relaxed); }

protected:
  Stream<Arv::Frame::Ptr> *upstream() override { return upstream_ ? upstream_->get() : nullptr; }

  TargetResult::Ptr transform(const Arv::Frame::Ptr &frame) override {
    if (const uint64_t drops = upstreamDrops(); drops != lastDrops_) {
      meter_.drop(drops > lastDrops_ ? drops - lastDrops_ : drops); // a restart counts from zero
      lastDrops_ = drops;
    }
    const int64_t now = Arv::steadyNowMs();
    meter_.ingest("frame", now);
    meter_.begin(now);
    live_.take(params_);
    auto result = detectIn(frame->raw, params_.layout, optionsOf(frame->format, params_.markerScale));
    detectMs_.store(result->detectMs, std::memory_order_relaxed);
    result->seq = ++produced_;
    result->deviceTimestamp = frame->device_timestamp;
    result->exposureMidpoint = frame->exposure_midpoint();
    const int64_t done = Arv::steadyNowMs();
    meter_.end(done);
    meter_.emit("target", done);
    return result;
  }

private:
  struct Params {
    Target::Layout layout;
    double markerScale = 1;
  };
  std::optional<Arv::Stream::Ptr> upstream_; // until `finish`
  Arv::LiveParams<Params> live_;
  Params params_;             // stream thread only
  Meter::ThreadMeter meter_;  // single writer: the stream thread
  std::atomic<double> detectMs_{0};
  uint64_t produced_ = 0, lastDrops_ = 0; // stream thread only
};

double number(const Napi::Object &o, const char *key) {
  const auto v = o.Get(key);
  if (!v.IsNumber())
    throw std::invalid_argument(std::string("Target layout without ") + key);
  return v.As<Number>().DoubleValue();
}

Target::Layout layoutOf(const Napi::Value &value) {
  if (!value.IsObject())
    throw std::invalid_argument("Expected a target layout");
  const auto o = value.As<Napi::Object>();
  Target::Layout layout;
  layout.dot = number(o, "dot");
  layout.cell = number(o, "cell");
  layout.module = number(o, "module");
  const auto each = [&](const char *key, auto &&add) {
    if (!o.Get(key).IsArray())
      throw std::invalid_argument(std::string("Target layout without ") + key);
    const auto list = o.Get(key).As<Array>();
    for (uint32_t i = 0; i < list.Length(); i++) {
      const auto item = list.Get(i).As<Napi::Object>();
      add(int(number(item, "id")), cv::Point2d(number(item, "u"), number(item, "v")));
    }
  };
  each("dots", [&](int id, const cv::Point2d &at) {
    layout.ids.push_back(id);
    layout.uv.push_back(at);
  });
  each("markers", [&](int id, const cv::Point2d &at) { layout.markers.emplace_back(id, at); });
  return layout;
}

Target::Layout layoutIn(const Graph::Value &v) {
  const auto number = [](const Graph::Value &o, const char *key) {
    const auto n = o.number(key);
    if (!n)
      throw std::invalid_argument(std::string("Target layout without ") + key);
    return *n;
  };
  Target::Layout layout;
  layout.dot = number(v, "dot");
  layout.cell = number(v, "cell");
  layout.module = number(v, "module");
  const auto each = [&](const char *key, auto &&add) {
    const auto *list = v.array(key);
    if (!list)
      throw std::invalid_argument(std::string("Target layout without ") + key);
    for (const auto &item : *list)
      add(int(number(item, "id")), cv::Point2d(number(item, "u"), number(item, "v")));
  };
  each("dots", [&](int id, const cv::Point2d &at) {
    layout.ids.push_back(id);
    layout.uv.push_back(at);
  });
  each("markers", [&](int id, const cv::Point2d &at) { layout.markers.emplace_back(id, at); });
  return layout;
}

double markerScaleIn(std::optional<double> given) {
  const double scale = given.value_or(1);
  if (!(scale > 0 && scale <= 1))
    throw std::invalid_argument("markerScale must be in (0, 1]");
  return scale;
}

const Graph::Kind::Add target{{
    .name = "target",
    .ports = {{"frame", {"camera"}}},
    .params = {{"layout", "TargetDetectorLayout"}, {"markerScale", "number", true}},
    .live = true,
    .output = false,
    .emits = "target",
    .make = [](const Graph::Build &a) -> Graph::Node::Ptr {
      const auto &p = a.params;
      return std::make_shared<Arv::ResultBrick<TargetStream>>(
          a, std::make_shared<TargetStream>(Arv::cameraOf(a, 0).stream, a.id, layoutIn(p["layout"]),
                                            markerScaleIn(p.number("markerScale"))),
          [](TargetStream &s, const Graph::Value &p) {
            s.setParams(layoutIn(p["layout"]), markerScaleIn(p.number("markerScale")));
          });
    },
}};

template <class T, class Fill> auto column(Napi::Env env, size_t n, Fill &&fill) {
  auto out = TypedArrayOf<T>::New(env, n);
  fill(out.Data());
  return out;
}

} // namespace

template <> Napi::Value convert(Napi::Env env, const TargetResult::Ptr &r) {
  const auto &d = r->found;
  const size_t n = d.dots.size();
  const auto point = [&](const cv::Point2d &p, const char *x, const char *y) {
    auto o = Napi::Object::New(env);
    o.Set(x, p.x);
    o.Set(y, p.y);
    return o;
  };
  auto o = Napi::Object::New(env);
  if (r->seq) { // from a camera
    o.Set("seq", double(r->seq));
    o.Set("deviceTimestamp", convert(env, r->deviceTimestamp));
    o.Set("exposureMidpoint", convert(env, r->exposureMidpoint));
  }
  o.Set("width", r->width);
  o.Set("height", r->height);
  o.Set("detectMs", r->detectMs);
  o.Set("fault", d.fault.empty() ? env.Null() : String::New(env, d.fault));
  o.Set("revision", d.revision ? Number::New(env, *d.revision) : env.Null());
  o.Set("middle", d.middle ? point(*d.middle, "u", "v") : env.Null());
  auto markers = Array::New(env, d.markers.size());
  for (uint32_t i = 0; i < d.markers.size(); i++) {
    auto corners = Array::New(env, 4);
    for (uint32_t k = 0; k < 4; k++)
      corners.Set(k, point(d.markers[i].corners[k], "x", "y"));
    auto marker = Napi::Object::New(env);
    marker.Set("id", d.markers[i].id);
    marker.Set("corners", corners);
    markers.Set(i, marker);
  }
  o.Set("markers", markers);
  auto misread = Array::New(env, d.misread.size());
  for (uint32_t i = 0; i < d.misread.size(); i++)
    misread.Set(i, d.misread[i]);
  o.Set("misread", misread);

  auto dots = Napi::Object::New(env);
  dots.Set("ids", column<int32_t>(env, n, [&](int32_t *to) { for (const auto &dot : d.dots) *to++ = dot.id; }));
  dots.Set("xy", column<double>(env, 2 * n, [&](double *to) { for (const auto &dot : d.dots) *to++ = dot.center.x, *to++ = dot.center.y; }));
  dots.Set("shift", column<double>(env, 2 * n, [&](double *to) { for (const auto &dot : d.dots) *to++ = dot.shift.x, *to++ = dot.shift.y; }));
  dots.Set("sigma", column<float>(env, n, [&](float *to) { for (const auto &dot : d.dots) *to++ = float(dot.sigma); }));
  dots.Set("peak", column<float>(env, n, [&](float *to) { for (const auto &dot : d.dots) *to++ = float(dot.peak); }));
  o.Set("dots", dots);
  auto counts = Napi::Object::New(env);
  counts.Set("predicted", d.predicted);
  counts.Set("found", double(n));
  counts.Set("missing", d.missing);
  counts.Set("saturated", d.saturated);
  counts.Set("misshapen", d.misshapen);
  o.Set("counts", counts);
  return o;
}
template <> Napi::Value convert(Napi::Env env, const Napi::Value &, const TargetResult::Ptr &r) {
  return convert(env, r);
}

class TargetDetectorObject : public CoreObject<TargetDetectorObject, TargetStream::Ptr> {
public:
  static inline const std::string name = "TargetDetector";
  static std::string describe(const TargetDetectorObject *) { return name; }

  static Napi::Function Init(Napi::Env env) {
    return DefineClass(env, name.c_str(),
                       {
                           CORE_OBJECT_REGISTER(TargetDetectorObject, env),
                           INSTANCE_METHOD(TargetDetectorObject, probe),
                           Napi::InstanceWrap<TargetDetectorObject>::template InstanceMethod<&TargetDetectorObject::asyncIterator>(
                               Napi::Symbol::WellKnown(env, "asyncIterator")),
                       });
  }

  CORE_OBJECT_DECL(TargetDetectorObject)

  TargetDetectorObject(const Napi::CallbackInfo &info) : CoreObject(info) {}

  FN(probe) {
    auto env = info.Env();
    try {
      auto o = Arv::meterSnapshotToJs(env, core()->probe()).As<Napi::Object>();
      o.Set("detectMs", core()->detectMs());
      return o;
    }
    JS_EXCEPT(env.Undefined())
  }
  FN(asyncIterator) {
    auto env = info.Env();
    try {
      return streamIterator(info, core().get());
    }
    JS_EXCEPT(env.Undefined())
  }
};

CORE_OBJECT(TargetDetectorObject)

static FN(detectTarget) {
  auto env = info.Env();
  try {
    JS_ASSERT(info[1].IsObject(), TypeError, "Expected { layout, pixelFormat, full?, markerScale? }", env.Undefined());
    const auto given = info[1].As<Napi::Object>();
    auto mat = std::make_shared<cv::MatView>(convert<cv::MatView>(info[0]));
    auto options = optionsOf(convert<Arv::PixelFormat>(given.Get("pixelFormat").As<String>().Utf8Value()), 
                              markerScaleIn(given.Get("markerScale").IsNumber() ? std::optional(given.Get("markerScale").As<Number>().DoubleValue()) : std::nullopt));
    if (given.Get("full").IsNumber())
      options.full = given.Get("full").As<Number>().DoubleValue();
    return AsyncTask<TargetResult::Ptr>::run(
        env, [mat, options, layout = layoutOf(given.Get("layout"))] { return detectIn(*mat, layout, options); }, "detectTarget");
  }
  JS_EXCEPT(env.Undefined())
}

static FN(targetDetector) {
  auto env = info.Env();
  try {
    return TargetDetectorObject::Create(env, Arv::Bricks::results<TargetStream>(info[0].As<String>().Utf8Value()));
  }
  JS_EXCEPT(env.Undefined())
}

void exportTargetNamespace(Napi::Env env, Napi::Object &exports) {
  TargetDetectorObject::Export(env, exports);
  exports.Set("detectTarget", Function::New<detectTarget>(env, "detectTarget"));
  exports.Set("targetDetector", Function::New<targetDetector>(env, "targetDetector"));
}
