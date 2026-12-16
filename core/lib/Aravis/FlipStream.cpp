// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// attachBrick("flip", id, { inputs: [sourceId],
//                           params: { toleranceNs, anchorCap?, anchorFrom? } })
// Aravis.pushFlipAnchor(pipeId, { tStart, tEnd, flip })
// Aravis.flipProbe(pipeId)   counters; the matched skew window resets

#include <cmath>

#include <napi-helper.h>

#include "Brick.h"
#include "FlipStream.h"

using namespace Napi;

namespace Arv {

using FlipBrick = StreamBrick<FlipStream>;

Brick::Ptr makeFlipBrick(const BrickAttach &a) {
  const auto &p = a.params;
  if (!p.Has("toleranceNs"))
    throw std::invalid_argument("flip: `toleranceNs` (ns) required");
  const auto toleranceNs = convert<int64_t>(p.Get("toleranceNs"));
  if (toleranceNs < 0)
    throw std::range_error("flip: `toleranceNs` must be >= 0");
  constexpr double kMaxAnchorCap = 1024;
  double cap = 16;
  if (readNumber(p, "anchorCap", cap) && std::floor(cap) != cap)
    throw std::invalid_argument("flip: `anchorCap` must be an integer");
  cap = std::clamp(cap, 1.0, kMaxAnchorCap);
  std::vector<Brick::Input> inputs{{a.inputs.at(0)}};
  if (p.Has("anchorFrom") && !p.Get("anchorFrom").IsUndefined()) {
    if (!p.Get("anchorFrom").IsString())
      throw std::invalid_argument("flip: `anchorFrom` must be a string");
    inputs.push_back({p.Get("anchorFrom").As<Napi::String>().Utf8Value(),
                      "anchor", -1, "", "", "trajectory"});
  }
  auto stream = std::make_shared<FlipStream>(a.input(0), a.id, toleranceNs,
                                             static_cast<size_t>(cap));
  return std::make_shared<FlipBrick>(a.id, "flip", std::move(inputs),
                                     std::move(stream), a.spec);
}

FN(pushFlipAnchor) {
  auto env = info.Env();
  try {
    JS_ASSERT(info[0].IsString(), TypeError,
              "pushFlipAnchor: pipeId (string) required", env.Undefined());
    const auto pipeId = info[0].As<Napi::String>().Utf8Value();
    JS_ASSERT(info[1].IsObject(), TypeError,
              "pushFlipAnchor: anchor object required", env.Undefined());
    const auto o = info[1].As<Napi::Object>();
    JS_ASSERT(o.Has("tStart"), TypeError, "pushFlipAnchor: `tStart` (ns) required",
              env.Undefined());
    JS_ASSERT(o.Has("tEnd"), TypeError, "pushFlipAnchor: `tEnd` (ns) required",
              env.Undefined());
    FlipAnchor a;
    a.tStart = convert<int64_t>(o.Get("tStart"));
    a.tEnd = convert<int64_t>(o.Get("tEnd"));
    JS_ASSERT(a.tEnd >= a.tStart, RangeError,
              "pushFlipAnchor: `tEnd` must be >= `tStart`", env.Undefined());
    JS_ASSERT(o.Get("flip").IsBoolean(), TypeError,
              "pushFlipAnchor: `flip` (boolean) required", env.Undefined());
    a.flip = o.Get("flip").As<Napi::Boolean>().Value();
    auto brick = Bricks::find<FlipBrick>(pipeId);
    if (!brick)
      return Boolean::New(env, false);
    brick->stream->pushAnchor(a);
    return Boolean::New(env, true);
  }
  JS_EXCEPT(env.Undefined())
}

FN(flipProbe) {
  auto env = info.Env();
  try {
    JS_ASSERT(info[0].IsString(), TypeError,
              "flipProbe: pipeId (string) required", env.Undefined());
    auto brick = Bricks::find<FlipBrick>(info[0].As<Napi::String>().Utf8Value());
    if (!brick)
      return env.Null();
    const auto &s = brick->stream;
    auto o = meterSnapshotToJs(env, s->probe()).As<Napi::Object>();
    o.Set("frames", Number::New(env, static_cast<double>(s->frames())));
    o.Set("flipped", Number::New(env, static_cast<double>(s->flipped())));
    o.Set("unmatched", Number::New(env, static_cast<double>(s->unmatched())));
    o.Set("anchorPoolSize",
          Number::New(env, static_cast<double>(s->anchorPoolSize())));
    o.Set("anchorDrops", Number::New(env, static_cast<double>(s->anchorDrops())));
    o.Set("toleranceNs", Number::New(env, static_cast<double>(s->toleranceNs())));
    o.Set("matchedSkewNs", Number::New(env, s->takeMatchedSkewNs()));
    return o;
  }
  JS_EXCEPT(env.Undefined())
}

} // namespace Arv
