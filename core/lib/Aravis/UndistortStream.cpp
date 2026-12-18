// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// attachBrick("undistort", id, { inputs: [convertId], params })
//   params = { cal } (intrinsic) | { homography: true, ringCapacity?, transparentBorder? }
// Aravis.pushHomography(pipeId, hostNs, h: Float64Array[9])
// Testing.traceUndistort(pipeId, capacity), Testing.undistortTrace(pipeId)

#include <napi-helper.h>

#include "Brick.h"
#include "UndistortStream.h"

using namespace Napi;

namespace Arv {

using UndistortBrick = StreamBrick<UndistortStream>;

Brick::Ptr makeUndistortBrick(const BrickAttach &a) {
  auto source = a.input(0);
  const auto &p = a.params;
  std::shared_ptr<UndistortStream> stream;
  if (p.Has("homography") && p.Get("homography").ToBoolean().Value()) {
    double capacity = 4096;
    readNumber(p, "ringCapacity", capacity);
    const bool transparentBorder =
        p.Has("transparentBorder") && p.Get("transparentBorder").ToBoolean().Value();
    stream = std::make_shared<UndistortStream>(
        std::move(source), static_cast<size_t>(capacity), a.id, transparentBorder);
  } else {
    if (!p.Has("cal"))
      throw std::invalid_argument("undistort: params need `cal` or `homography`");
    stream = std::make_shared<UndistortStream>(
        std::move(source), convert<CameraCalibration::Ptr>(p.Get("cal")), a.id);
  }
  // Lossless and ordered: the fold must not default this edge to lossy.
  return std::make_shared<UndistortBrick>(
      a.id, "undistort", std::vector<Brick::Input>{{a.inputs[0], "frame", 0}},
      std::move(stream), a.spec);
}

FN(pushHomography) {
  auto env = info.Env();
  try {
    const auto pipeId = info[0].As<Napi::String>().Utf8Value();
    const int64_t hostNs = convert<int64_t>(info[1]);
    const auto h = bufferView<double>(info[2]);
    JS_ASSERT(h.size >= ParamRing::VALUES, TypeError,
              "pushHomography: expected 9 doubles (3x3 row-major)",
              env.Undefined());
    auto brick = Bricks::find<UndistortBrick>(pipeId);
    if (!brick || !brick->stream->homography())
      return Boolean::New(env, false);
    brick->stream->pushHomography(hostNs, h.data);
    return Boolean::New(env, true);
  }
  JS_EXCEPT(env.Undefined())
}

FN(undistortStall) {
  auto env = info.Env();
  try {
    auto brick = Bricks::find<UndistortBrick>(info[0].As<Napi::String>().Utf8Value());
    if (!brick)
      return Boolean::New(env, false);
    brick->stream->stall(info[1].As<Napi::Number>().DoubleValue());
    return Boolean::New(env, true);
  }
  JS_EXCEPT(env.Undefined())
}

FN(traceUndistort) {
  auto env = info.Env();
  try {
    auto brick = Bricks::find<UndistortBrick>(info[0].As<Napi::String>().Utf8Value());
    if (!brick)
      return Boolean::New(env, false);
    brick->stream->trace(static_cast<size_t>(info[1].As<Napi::Number>().Uint32Value()));
    return Boolean::New(env, true);
  }
  JS_EXCEPT(env.Undefined())
}

FN(undistortTrace) {
  auto env = info.Env();
  try {
    auto brick = Bricks::find<UndistortBrick>(info[0].As<Napi::String>().Utf8Value());
    if (!brick)
      return env.Null();
    const auto applied = brick->stream->takeTrace();
    auto out = Napi::Array::New(env, applied.size());
    static const char *SOURCES[] = {"none", "pose", "ring"};
    for (uint32_t i = 0; i < applied.size(); i++) {
      const auto &a = applied[i];
      auto o = Napi::Object::New(env);
      o.Set("stampNs", BigInt::New(env, a.stampNs));
      o.Set("hostNs", BigInt::New(env, a.hostNs));
      o.Set("exposed", Boolean::New(env, a.exposed));
      o.Set("source", String::New(env, SOURCES[static_cast<int>(a.source)]));
      if (a.pose) {
        o.Set("controllerUs", Number::New(env, a.pose->controllerUs));
        auto v = Napi::Object::New(env);
        v.Set("x", Number::New(env, a.pose->volts.x));
        v.Set("y", Number::New(env, a.pose->volts.y));
        o.Set("volts", v);
      } else {
        o.Set("controllerUs", env.Null());
        o.Set("volts", env.Null());
      }
      if (a.source != UndistortStream::HSource::None) {
        auto h = Napi::Array::New(env, a.h.size());
        for (uint32_t k = 0; k < a.h.size(); k++)
          h.Set(k, Number::New(env, a.h[k]));
        o.Set("h", h);
      } else {
        o.Set("h", env.Null());
      }
      out.Set(i, o);
    }
    return out;
  }
  JS_EXCEPT(env.Undefined())
}

FN(__paramRingSelfTest) {
  auto env = info.Env();
  try {
    auto expect = [](bool cond, const char *what) {
      if (!cond)
        throw std::runtime_error(std::string("ParamRing self-test: ") + what);
    };
    ParamRing ring(4);
    ParamRing::Params out{};
    expect(!ring.lookup(0, out), "empty ring must miss");
    auto entry = [](double v) {
      ParamRing::Params p{};
      for (size_t i = 0; i < ParamRing::VALUES; ++i)
        p[i] = v + static_cast<double>(i);
      return p;
    };
    const auto e10 = entry(10), e20 = entry(20);
    ring.push(1000, e10.data());
    ring.push(2000, e20.data());
    expect(ring.lookup(1000, out) && out == e10, "exact hit at oldest");
    expect(ring.lookup(2000, out) && out == e20, "exact hit at newest");
    expect(ring.lookup(500, out) && out == e10, "before-oldest clamps");
    expect(ring.lookup(9000, out) && out == e20, "after-newest clamps");
    expect(ring.lookup(1500, out), "midpoint hits");
    for (size_t i = 0; i < ParamRing::VALUES; ++i)
      expect(out[i] == (e10[i] + e20[i]) / 2, "midpoint interpolates");
    expect(ring.lookup(1250, out) && out[0] == 12.5, "quarter interpolates");
    // Capacity wrap: 4-slot ring keeps the NEWEST four samples.
    const auto e30 = entry(30), e40 = entry(40), e50 = entry(50);
    ring.push(3000, e30.data());
    ring.push(4000, e40.data());
    ring.push(5000, e50.data());
    expect(ring.size() == 4, "capacity bounds the ring");
    expect(ring.lookup(1000, out) && out == e20,
           "evicted oldest clamps to the surviving oldest");
    expect(ring.lookup(5000, out) && out == e50, "newest after wrap");
    expect(ring.lookup(4500, out) && out[0] == 45.0, "interp after wrap");
    return Boolean::New(env, true);
  }
  JS_EXCEPT(env.Undefined())
}

} // namespace Arv
