// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include <cstddef>
#include <cstring>

#include <napi.h>
#include <opencv2/core.hpp>
#include <opencv2/core/version.hpp>

// The ArUco module was refactored in OpenCV 4.7: Dictionary moved into the
// objdetect module, the enum was renamed PREDEFINED_DICTIONARY_NAME ->
// PredefinedDictionaryType, DICT_ARUCO_MIP_36h12 was added, and
// getPredefinedDictionary() now returns a Dictionary by value instead of a
// Ptr<Dictionary>. Ubuntu 24.04 ships 4.6; macOS/Homebrew ships >= 4.7.
#define CV_ARUCO_OBJDETECT                                                     \
  (CV_VERSION_MAJOR > 4 || (CV_VERSION_MAJOR == 4 && CV_VERSION_MINOR >= 7))

#include <opencv2/aruco.hpp>
#if CV_ARUCO_OBJDETECT
#include <opencv2/objdetect/aruco_dictionary.hpp>
#endif

#include <Aravis/Brick.h>
#include <Aravis/ClockCalibration.h>
#include "MarkerResult.h"
#include "PortPipe.h"
#include <Aravis/Frame.h>
#include <Aravis/PixelFormat.h>
#include <Aravis/Stream.h>
#include <pointer.h>
#include <stdexcept>

#include "AsyncTask.h"
#include "Iterator.h"
#include "ThreadMeter.h" // B-24: detector node meter (graph stats)
#include "napi-helper.h"

// Defined in core/lib/Aravis/ConverterStream.cpp (shared snapshot serializer;
// forward-declared to avoid pulling the pipe headers into this TU).
namespace Arv {
Napi::Value meterSnapshotToJs(Napi::Env env, const Meter::Snapshot &s);
}

using namespace Napi;
using namespace cv;
#if CV_ARUCO_OBJDETECT
using DictType = aruco::PredefinedDictionaryType;
#else
using DictType = aruco::PREDEFINED_DICTIONARY_NAME;
#endif

template <> std::string convert(const DictType &type) {
#define CASE(NAME)                                                             \
  case DictType::DICT_##NAME:                                                  \
    return #NAME;
  switch (type) {
    CASE(4X4_50);
    CASE(4X4_100);
    CASE(4X4_250);
    CASE(4X4_1000);
    CASE(5X5_50);
    CASE(5X5_100);
    CASE(5X5_250);
    CASE(5X5_1000);
    CASE(6X6_50);
    CASE(6X6_100);
    CASE(6X6_250);
    CASE(6X6_1000);
    CASE(7X7_50);
    CASE(7X7_100);
    CASE(7X7_250);
    CASE(7X7_1000);
    CASE(ARUCO_ORIGINAL);
    CASE(APRILTAG_16h5);
    CASE(APRILTAG_25h9);
    CASE(APRILTAG_36h10);
    CASE(APRILTAG_36h11);
#if CV_ARUCO_OBJDETECT
    CASE(ARUCO_MIP_36h12); // added in OpenCV 4.7
#endif
  default:
    throw std::invalid_argument("Invalid marker dictionary type: " +
                                std::to_string(type));
  }
#undef CASE
}

template <> DictType convert(const std::string &type) {
#define CASE(NAME)                                                             \
  if (type == #NAME)                                                           \
    return DictType::DICT_##NAME;
  CASE(4X4_50);
  CASE(4X4_100);
  CASE(4X4_250);
  CASE(4X4_1000);
  CASE(5X5_50);
  CASE(5X5_100);
  CASE(5X5_250);
  CASE(5X5_1000);
  CASE(6X6_50);
  CASE(6X6_100);
  CASE(6X6_250);
  CASE(6X6_1000);
  CASE(7X7_50);
  CASE(7X7_100);
  CASE(7X7_250);
  CASE(7X7_1000);
  CASE(ARUCO_ORIGINAL);
  CASE(APRILTAG_16h5);
  CASE(APRILTAG_25h9);
  CASE(APRILTAG_36h10);
  CASE(APRILTAG_36h11);
#if CV_ARUCO_OBJDETECT
  CASE(ARUCO_MIP_36h12); // added in OpenCV 4.7
#endif
  throw std::invalid_argument("Invalid marker dictionary type: " + type);
#undef CASE
}

template <> DictType convert(const Napi::Value &value) {
  return convert<DictType>(convert<std::string>(value));
}

template <> Napi::Value convert(Napi::Env env, const DictType &type) {
  try {
    return convert(env, convert<std::string>(type));
  }
  JS_EXCEPT(env.Undefined())
}

template <>
Napi::Value convert(Napi::Env env, const Napi::Value &container,
                    const DictType &type) {
  return convert(env, type);
}

using Result = MarkerDetectionResult;

template <> Value convert(Napi::Env env, const Result::Ptr &results) {
  VERBOSE("Converting MarkerDetectionResult[%p] to JS object (%lu results)",
          results.get(), results->detections.size());
  auto arr = Array::New(env, results->detections.size());
  for (size_t i = 0; i < results->detections.size(); ++i) {
    const auto &result = results->detections[i];
    auto el = Array::New(env, result.corners.size());
    const auto w = Number::New(env, results->frame->width());
    const auto h = Number::New(env, results->frame->height());
    el.Set("id", Number::New(env, result.id));
    el.Set("width", w);
    el.Set("height", h);
    for (size_t j = 0; j < result.corners.size(); ++j) {
      auto pt = Napi::Object::New(env);
      pt.Set("x", Number::New(env, result.corners[j].x));
      pt.Set("y", Number::New(env, result.corners[j].y));
      pt.Freeze();
      el.Set(j, pt);
    }
    el.Freeze();
    arr.Set(i, el);
  }
  arr.Set("frame", convert(env, results->frame));
  arr.Freeze();
  return arr;
};

template <>
Value convert(Napi::Env env, const Napi::Value &container,
              const Result::Ptr &results) {
  return convert(env, results);
};

inline Result::Ptr detect(const Arv::Frame::Ptr &frame,
                          const cv::Ptr<aruco::Dictionary> &dict,
                          double scale = 1.0) {
  auto gray = frame->view(Arv::PixelFormat::Mono8);
  cv::Mat mat;
  if (scale != 1.0) {
    // The resize output is a private buffer — in-place normalize is safe.
    cv::resize(gray, mat, {}, scale, scale, cv::INTER_AREA);
    cv::normalize(mat, mat, 0, 255, cv::NORM_MINMAX);
  } else {
    // At scale 1.0 `gray` is a HEADER OVER THE LIVE SHARED Mono8 frame
    // buffer — an in-place normalize would contrast-stretch the frame under
    // concurrent preview/recording/capture consumers (data race + visible
    // corruption). Normalize into a DISTINCT mat.
    cv::normalize(gray, mat, 0, 255, cv::NORM_MINMAX);
  }
  std::vector<int> ids;
  std::vector<std::vector<cv::Point2f>> corners;
  aruco::detectMarkers(mat, dict, corners, ids);
  if (ids.size() != corners.size())
    throw std::runtime_error("Detected ids and corners size mismatch");
  auto n = ids.size();
  // Scale corners back to original size. CLAMP into the full-res rect: the
  // sub-pixel corner of an edge-touching marker can rescale marginally past
  // cols-1/rows-1, and downstream cornerSubPix ASSERTS on any out-of-rect
  // point.
  if (scale != 1.0) {
    const float xMax = static_cast<float>(gray.cols - 1);
    const float yMax = static_cast<float>(gray.rows - 1);
    for (auto &corner_set : corners)
      for (auto &pt : corner_set) {
        pt /= scale;
        pt.x = std::min(std::max(pt.x, 0.0f), xMax);
        pt.y = std::min(std::max(pt.y, 0.0f), yMax);
      }
  }
  // Save results
  auto results = Result::create(frame);
  results->detections.reserve(n);
  for (size_t i = 0; i < n; ++i)
    results->detections.push_back({ids[i], corners[i]});
  return results;
}


class MarkerStream : public TransformStream<Arv::Frame::Ptr, Result::Ptr>,
                     public Shared<MarkerStream> {
public:
  std::optional<Arv::Stream::Ptr> stream; // until `finish`
  const cv::Ptr<aruco::Dictionary> dict;
  std::atomic<double> scale;
  // Optional `name` = the graph node id (B-24: meter names ARE node ids).
  MarkerStream(const Arv::Stream::Ptr &upstream,
               const cv::Ptr<aruco::Dictionary> &dict, double scale,
               std::string name = "detector")
      : stream(upstream), dict(dict), scale(scale),
        name_(name), meter_(std::move(name), {"frame"}, {"detect"}, Arv::steadyNowMs()) {}
  ~MarkerStream() { shutdown(); }
  /** Ends the thread and every reader; the camera is free afterwards. */
  void finish() {
    shutdown();
    stream.reset();
  }
  static std::shared_ptr<PortPipe::OutPort> outPort(const std::shared_ptr<MarkerStream> &self, const std::string &) {
    return PortPipe::makeOutPort<Result::Ptr>(self->name_, MARKER_TAG, MARKER_TAG, self, self.get());
  }
  Meter::Snapshot probe() const { return meter_.probe(Arv::steadyNowMs()); }
  Stream<Arv::Frame::Ptr> *upstream() override { return stream ? stream->get() : nullptr; }
  Meter::ThreadMeter *dispatchMeter() override { return &meter_; }
  Result::Ptr transform(const Arv::Frame::Ptr &input) override {
    const int64_t t = Arv::steadyNowMs();
    const uint64_t d = upstreamDrops();
    if (d > lastDrops_) { // camera outran detection (latest-wins overwrote)
      meter_.drop(d - lastDrops_);
      lastDrops_ = d;
    }
    meter_.ingest("frame", t);
    std::string name = "Frame[" + input->tag + "]";
    VERBOSE("MarkerStream::transform(%s) start", name.c_str());
    meter_.begin(t);
    auto result = detect(input, dict, scale);
    meter_.end(Arv::steadyNowMs());
    VERBOSE("MarkerStream::transform(%s) done", name.c_str());
    meter_.emit("detect", Arv::steadyNowMs());
    return result;
  }

private:
  const std::string name_;
  Meter::ThreadMeter meter_; // single writer = the transform thread
  uint64_t lastDrops_ = 0;   // transform-thread only
};

namespace {

cv::Ptr<aruco::Dictionary> dictionaryOf(DictType type) {
#if CV_ARUCO_OBJDETECT
  // >= 4.7: getPredefinedDictionary returns a Dictionary by value.
  return makePtr<aruco::Dictionary>(aruco::getPredefinedDictionary(type));
#else
  // <= 4.6: getPredefinedDictionary already returns a Ptr<Dictionary>.
  return aruco::getPredefinedDictionary(type);
#endif
}

double scaleIn(const Graph::Value &p) {
  const double scale = p.number("scale").value_or(1);
  if (!(scale > 0 && scale <= 1))
    throw std::invalid_argument("graph: `scale` of a marker detector must be in (0, 1]");
  return scale;
}

const Graph::Kind::Add marker{{
    .name = "marker",
    .ports = {{"frame", {"camera"}}},
    .params = {{"scale", "number", true}},
    .live = true,
    .output = false,
    .emits = MARKER_TAG,
    .make = [](const Graph::Build &a) -> Graph::Node::Ptr {
      return std::make_shared<Arv::ResultBrick<MarkerStream>>(
          a, MarkerStream::create(Arv::cameraOf(a, 0).stream, dictionaryOf(DictType::DICT_4X4_50), scaleIn(a.params), a.id),
          [](MarkerStream &s, const Graph::Value &p) { s.scale = scaleIn(p); });
    },
}};

/** `stream` as JS reads it; `probe` does not keep it alive. */
Napi::Value markerStreamToJs(Napi::Env env, const MarkerStream::Ptr &stream) {
  auto out = StreamObject<MarkerStream>::Create(env, stream);
  if (out.IsObject())
    out.As<Napi::Object>().Set("probe", Napi::Function::New(env, [weak = std::weak_ptr(stream)](const Napi::CallbackInfo &cb) -> Napi::Value {
      if (auto s = weak.lock())
        return Arv::meterSnapshotToJs(cb.Env(), s->probe());
      return cb.Env().Null();
    }, "probe"));
  return out;
}

FN(markers) {
  auto env = info.Env();
  try {
    return markerStreamToJs(env, Arv::Bricks::results<MarkerStream>(info[0].As<Napi::String>().Utf8Value()));
  }
  JS_EXCEPT(env.Undefined())
}

} // namespace

class MarkerDetectorObject : public ObjectWrap<MarkerDetectorObject> {
public:
  static Function Init(Napi::Env env) {
    return DefineClass(env, "MarkerDetector",
                       {
                           INSTANCE_GETTER(MarkerDetectorObject, type),       //
                           INSTANCE_GETTER(MarkerDetectorObject, markerSize), //
                           INSTANCE_METHOD(MarkerDetectorObject, detect),     //
                           INSTANCE_METHOD(MarkerDetectorObject, stream),     //
                           INSTANCE_METHOD(MarkerDetectorObject, pattern),    //
                       });
  }

  MarkerDetectorObject(const Napi::CallbackInfo &info)
      : Napi::ObjectWrap<MarkerDetectorObject>(info) {
    auto env = info.Env();
    try {
      const auto type = convert<DictType>(info[0]);
      dictType = type;
      dict = dictionaryOf(type);
    }
    JS_EXCEPT()
  }

private:
  DictType dictType;
  Ptr<aruco::Dictionary> dict;

  GET(type) {
    const auto env = info.Env();
    try {
      return convert(env, dictType);
    }
    JS_EXCEPT(env.Undefined())
  }

  GET(markerSize) {
    const auto env = info.Env();
    try {
      return Number::New(env, dict->markerSize);
    }
    JS_EXCEPT(env.Undefined())
  }

  FN(detect) {
    auto env = info.Env();
    try {
      auto frame = convert<Arv::Frame::Ptr>(info[0]);
      double scale = 1.0;
      if (info.Length() >= 2)
        scale = info[1].As<Napi::Number>().DoubleValue();
      if (scale <= 0.0)
        throw std::invalid_argument("Scale must be positive");
      auto task = [dict = dict, frame, scale] {
        auto result = ::detect(frame, dict, scale);
        return result;
      };
      return AsyncTask<Result::Ptr>::run(
          env, task, "MarkerDetector.detect(" + frame->tag + ")");
    }
    JS_EXCEPT(env.Undefined())
  }

  FN(stream) {
    auto env = info.Env();
    try {
      const double scale =
          info.Length() >= 2 ? info[1].As<Napi::Number>().DoubleValue() : 1.0;
      if (scale <= 0.0)
        throw std::invalid_argument("Scale must be positive");
      const auto upstream = convert<Arv::Stream::Ptr>(info[0]);
      // Optional info[2]: the graph node id → meter/probe name (B-24).
      const auto downstream =
          info.Length() >= 3 && info[2].IsString()
              ? MarkerStream::create(upstream, dict, scale,
                                     info[2].As<Napi::String>().Utf8Value())
              : MarkerStream::create(upstream, dict, scale);
      auto stream = markerStreamToJs(env, downstream);
      if (stream.IsObject())
        stream.As<Napi::Object>().Set("upstream", info[0]);
      return stream;
    }
    JS_EXCEPT(env.Undefined())
  }

  FN(pattern) {
    auto env = info.Env();
    try {
      const auto id = convert<int>(info[0]);
      if (id < 0 || id >= dict->bytesList.rows)
        throw JS::Error(env,
                        "Marker ID " + std::to_string(id) + " out of range");
      const auto &markerSize = dict->markerSize;
      const uchar *bytes = dict->bytesList.row(id).data;
      auto ret = Napi::Array::New(env, markerSize);
      unsigned index = 0;
      for (unsigned y = 0; y < markerSize; y++) {
        auto row = Array::New(env, markerSize);
        for (unsigned x = 0; x < markerSize; x++) {
          const auto byteIndex = index >> 3;
          const auto bitIndex = 0b111 - (index & 0b111);
          unsigned bit = (bytes[byteIndex] >> bitIndex) & 0b1;
          row.Set(x, Number::New(env, bit));
          index++;
        }
        ret.Set(y, row);
      }
      ret.Set("width", Number::New(env, markerSize));
      ret.Set("height", Number::New(env, markerSize));
      return ret;
    }
    JS_EXCEPT(env.Undefined())
  }
};

void exportMarkerDetectorObject(Napi::Env env, Napi::Object &exports) {
  exports.Set("MarkerDetector", MarkerDetectorObject::Init(env));
  exports.Set("markers", Function::New<markers>(env, "markers"));
}
