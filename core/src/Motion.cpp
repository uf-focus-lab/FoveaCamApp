// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include <cmath>
#include <cstdint>
#include <mutex>
#include <stdexcept>
#include <string>
#include <vector>

#include <napi.h>

#include "Cleanup.h"
#include "ControllerLink.h"
#include "Dispatcher.h"
#include "MotionStream.h"
#include "Topology.h"
#include "napi-helper.h"
#include "utils/debug.h"

using namespace Napi;

namespace {

using namespace Motion;

[[noreturn]] void fail(const std::string &message) { throw std::invalid_argument(message); }

double number(const Napi::Value &v, const char *what) {
  if (!v.IsNumber())
    fail(std::string(what) + " must be a number");
  const double d = v.As<Number>().DoubleValue();
  if (!std::isfinite(d))
    fail(std::string(what) + " must be finite");
  return d;
}

double numberOr(const Object &o, const char *key, double fallback) {
  const auto v = o.Get(key);
  return v.IsUndefined() || v.IsNull() ? fallback : number(v, key);
}

uint32_t micros(const Object &o, const char *key, uint32_t fallback) {
  const double d = numberOr(o, key, fallback);
  if (d < 0 || d > UINT32_MAX || d != std::floor(d))
    fail(std::string(key) + " must be a whole number of microseconds");
  return uint32_t(d);
}

int64_t nanos(const Napi::Value &v, const char *what) {
  if (v.IsBigInt()) {
    bool lossless = true;
    return v.As<BigInt>().Int64Value(&lossless);
  }
  return int64_t(number(v, what));
}

Object object(const Napi::Value &v, const char *what) {
  if (!v.IsObject() || v.IsArray())
    fail(std::string(what) + " must be an object");
  return v.As<Object>();
}

Vec2 vec2(const Napi::Value &v, const char *what) {
  const auto o = object(v, what);
  return {number(o.Get("x"), what), number(o.Get("y"), what)};
}

bool isPair(const Napi::Value &v) { return v.IsArray() && v.As<Array>().Length() == 2; }

uint8_t eyesOf(const Napi::Value &v) {
  const std::string name = v.IsString() ? v.As<String>().Utf8Value() : "";
  if (name == "L")
    return LEFT;
  if (name == "R")
    return RIGHT;
  if (name == "both")
    return LEFT | RIGHT;
  fail("eye must be \"L\", \"R\" or \"both\"");
}

uint8_t camerasOf(const Napi::Value &v) {
  if (!v.IsArray())
    fail("cameras must be an array of \"C\", \"L\" and \"R\"");
  uint8_t mask = 0;
  const auto list = v.As<Array>();
  for (uint32_t i = 0; i < list.Length(); i++) {
    const auto n = list.Get(i).ToString().Utf8Value();
    mask |= n == "C" ? CAMERA_C : n == "L" ? CAMERA_L : n == "R" ? CAMERA_R : 0;
    if (n != "C" && n != "L" && n != "R")
      fail("unknown camera " + n);
  }
  if (!mask)
    fail("cameras must not be empty");
  return mask;
}

std::optional<uint32_t> trackOf(const Object &o) {
  const auto v = o.Get("track");
  if (v.IsUndefined() || v.IsNull())
    return std::nullopt;
  const double id = number(v, "track");
  if (id < 0 || id > UINT32_MAX || id != std::floor(id))
    fail("track must be a track ID");
  return uint32_t(id);
}

// `{ volts } | { angles, distanceMm? } | { track }`, one aim per eye of `eyes`.
void aimsOf(uint8_t eyes, const Napi::Value &value, Aim (&aim)[2]) {
  const auto o = object(value, "target");
  if (const auto track = trackOf(o)) {
    aim[0].track = aim[1].track = track;
    return;
  }
  const bool both = eyes == (LEFT | RIGHT);
  if (o.Has("volts")) {
    const auto v = o.Get("volts");
    for (int e = 0; e < 2; e++)
      aim[e].target = Target::volts(isPair(v) ? vec2(v.As<Array>().Get(uint32_t(e)), "volts")
                                              : vec2(v, "volts"));
    return;
  }
  if (o.Has("angles")) {
    const auto v = o.Get("angles");
    if (isPair(v)) {
      for (int e = 0; e < 2; e++)
        aim[e].target = Target::angle(vec2(v.As<Array>().Get(uint32_t(e)), "angles"));
    } else if (both) {
      const double distance = numberOr(o, "distanceMm", PARALLEL);
      aim[0].target = aim[1].target = Target::direction(vec2(v, "angles"), distance);
    } else {
      aim[0].target = aim[1].target = Target::angle(vec2(v, "angles"));
    }
    return;
  }
  fail("target must carry volts, angles or track");
}

Aim sharedAim(const Napi::Value &value) {
  const auto o = object(value, "target");
  Aim aim;
  if (const auto track = trackOf(o)) {
    aim.track = track;
  } else if (o.Has("volts")) {
    aim.target = Target::volts(vec2(o.Get("volts"), "volts"));
  } else if (o.Has("angles")) {
    aim.target = Target::direction(vec2(o.Get("angles"), "angles"),
                                   numberOr(o, "distanceMm", PARALLEL));
  } else {
    fail("target must carry volts, angles or track");
  }
  return aim;
}

Shape shapeOf(const Napi::Value &value) {
  if (value.IsUndefined() || value.IsNull())
    return Shape::none();
  const auto o = object(value, "shape");
  const std::string kind = o.Get("kind").ToString().Utf8Value();
  Shape shape;
  if (kind == "ring") {
    shape = Shape::ellipse({micros(o, "periodUs", 0), number(o.Get("ampRad"), "ampRad"),
                            numberOr(o, "ratio", 1), numberOr(o, "axisRad", 0),
                            o.Get("invert").ToBoolean().Value()});
  } else if (kind == "line") {
    shape = Shape::line(number(o.Get("ampRad"), "ampRad"), micros(o, "sweepUs", 0),
                        micros(o, "turnUs", 0), numberOr(o, "axisRad", 0));
  } else if (kind == "snake" || kind == "raster") {
    const double rows = number(o.Get("rows"), "rows");
    if (rows < 1 || rows > UINT16_MAX || rows != std::floor(rows))
      fail("rows must be a positive integer");
    const auto make = kind == "snake" ? &Shape::snake : &Shape::rasterScan;
    shape = make(uint16_t(rows), micros(o, "rowUs", 0), micros(o, "blankUs", 0),
                 micros(o, "flybackUs", 0), number(o.Get("ampXRad"), "ampXRad"),
                 number(o.Get("ampYRad"), "ampYRad"), micros(o, "rampUs", 3000));
  } else {
    fail("shape kind must be ring, line, snake or raster");
  }
  if (const char *why = shape.invalid())
    fail(std::string("shape: ") + why);
  return shape;
}

Cubic2 cubicOf(const Napi::Value &value, const char *what) {
  const auto o = object(value, what);
  Cubic2 c;
  for (const char *axis : {"x", "y"}) {
    const auto list = o.Get(axis);
    if (!list.IsArray() || list.As<Array>().Length() != 10)
      fail(std::string(what) + "." + axis + " must list 10 coefficients");
    float *out = axis[0] == 'x' ? c.x : c.y;
    for (uint32_t i = 0; i < 10; i++)
      out[i] = float(number(list.As<Array>().Get(i), what));
  }
  return c;
}

EyeModel eyeModelOf(const Napi::Value &value) {
  EyeModel model;
  if (value.IsUndefined() || value.IsNull() ||
      (value.IsString() && value.As<String>().Utf8Value() == "identity"))
    return model;
  const auto o = object(value, "eye model");
  model.raw = false;
  model.a2v = cubicOf(o.Get("a2v"), "a2v");
  model.v2a = cubicOf(o.Get("v2a"), "v2a");
  if (o.Has("drift") && !o.Get("drift").IsUndefined())
    model.drift = vec2(o.Get("drift"), "drift");
  return model;
}

Limits limitsOf(const Napi::Value &value) {
  Limits l = baselineLimits();
  if (value.IsUndefined() || value.IsNull())
    return l;
  const auto o = object(value, "limits");
  const auto capped = [&](const char *key, uint32_t base) {
    return std::min<uint32_t>(base, micros(o, key, base));
  };
  l.range_d = int16_t(capped("rangeD", uint32_t(l.range_d)));
  l.slew_d_per_ms = capped("slewDPerMs", l.slew_d_per_ms);
  l.accel_d_per_ms2 = capped("accelDPerMs2", l.accel_d_per_ms2);
  l.join_d_per_ms = capped("joinDPerMs", l.join_d_per_ms);
  return l;
}

// ---- encoders ---------------------------------------------------------------

Napi::Value big(Napi::Env env, uint64_t v) { return BigInt::New(env, v); }
Napi::Value bigSigned(Napi::Env env, int64_t v) { return BigInt::New(env, v); }
Napi::Value optionalNs(Napi::Env env, int64_t v) { return v ? bigSigned(env, v) : env.Null(); }

Object point(Napi::Env env, double x, double y) {
  auto o = Object::New(env);
  o.Set("x", Number::New(env, x));
  o.Set("y", Number::New(env, y));
  return o;
}

Napi::Array cameraNames(Napi::Env env, uint8_t mask) {
  auto out = Array::New(env);
  uint32_t i = 0;
  if (mask & CAMERA_C)
    out.Set(i++, String::New(env, "C"));
  if (mask & CAMERA_L)
    out.Set(i++, String::New(env, "L"));
  if (mask & CAMERA_R)
    out.Set(i++, String::New(env, "R"));
  return out;
}

const char *statusName(Protocol::Status s) {
  static const char *names[] = {
      "Ok",        "Malformed", "Unknown",  "Disabled", "Busy",  "Range",   "Late",
      "Full",      "Timeout",   "Stale",    "Slew",     "Acceleration", "Join",
      "Gap",       "Cancelled", "Throttled", "SafeMode", "Storage", "Overlap"};
  const auto i = size_t(s);
  return i < sizeof(names) / sizeof(*names) ? names[i] : "unknown";
}

Object encodeEye(Napi::Env env, const EyeExposure &e) {
  auto o = Object::New(env);
  o.Set("riseUs", big(env, e.riseUs));
  o.Set("fallUs", big(env, e.fallUs));
  o.Set("riseNs", optionalNs(env, e.riseNs));
  o.Set("fallNs", optionalNs(env, e.fallNs));
  o.Set("seqAtRise", Number::New(env, e.seqAtRise));
  o.Set("seqAtFall", Number::New(env, e.seqAtFall));
  o.Set("atRise", point(env, e.atRise.x, e.atRise.y));
  o.Set("atFall", point(env, e.atFall.x, e.atFall.y));
  auto segments = Array::New(env, e.segments.size());
  for (uint32_t i = 0; i < e.segments.size(); i++) {
    const SentSegment &g = e.segments[i];
    auto s = Object::New(env);
    s.Set("seq", Number::New(env, g.seq));
    s.Set("tUs", big(env, g.tUs));
    s.Set("durationUs", Number::New(env, g.segment.duration_us));
    s.Set("p0", point(env, g.p0.x, g.p0.y));
    s.Set("p1", point(env, g.segment.p1x, g.segment.p1y));
    s.Set("p2", point(env, g.segment.p2x, g.segment.p2y));
    s.Set("p3", point(env, g.segment.p3x, g.segment.p3y));
    segments.Set(i, s);
  }
  o.Set("segments", segments);
  if (e.intended) {
    auto intended = Object::New(env);
    intended.Set("angles", point(env, e.intendedAngle.x, e.intendedAngle.y));
    intended.Set("volts", point(env, e.intendedVolts.x, e.intendedVolts.y));
    o.Set("intended", intended);
  } else {
    o.Set("intended", env.Null());
  }
  auto updates = Array::New(env, e.trackUpdates.size());
  for (uint32_t i = 0; i < e.trackUpdates.size(); i++)
    updates.Set(i, Number::New(env, double(e.trackUpdates[i])));
  o.Set("trackUpdates", updates);
  return o;
}

Object encodeExposure(Napi::Env env, const ExposureRecord &r) {
  auto o = Object::New(env);
  o.Set("id", Number::New(env, r.id));
  o.Set("frameId", Number::New(env, r.frameId));
  o.Set("status", String::New(env, statusName(r.status)));
  o.Set("cameras", cameraNames(env, r.cameras));
  const bool visit = r.origin == ExposureRecord::Origin::Visit;
  o.Set("origin", String::New(env, visit ? "visit" : "request"));
  o.Set("visitId", visit ? Number::New(env, r.visitId) : env.Null());
  o.Set("requestId", visit ? env.Null() : Number::New(env, double(r.requestId)));
  o.Set("triggerUs", big(env, r.triggerUs));
  o.Set("releaseUs", big(env, r.releaseUs));
  o.Set("triggerNs", optionalNs(env, r.triggerNs));
  o.Set("releaseNs", optionalNs(env, r.releaseNs));
  o.Set("plannedOpenUs", big(env, r.plannedOpenUs));
  o.Set("pulseUs", Number::New(env, r.pulseUs));
  o.Set("maxLateWriteUs", Number::New(env, r.maxLateWriteUs));
  o.Set("calibrationId", String::New(env, r.calibrationId));
  o.Set("lagUs", Number::New(env, r.lagUs));
  o.Set("left", r.eyes[0].present ? Napi::Value(encodeEye(env, r.eyes[0])) : env.Null());
  o.Set("right", r.eyes[1].present ? Napi::Value(encodeEye(env, r.eyes[1])) : env.Null());
  return o;
}

Napi::Value laneName(Napi::Env env, int lane) {
  return lane == 0 ? String::New(env, "L") : lane == 1 ? String::New(env, "R") : env.Null();
}

Object encodeFault(Napi::Env env, const FaultRecord &f) {
  auto o = Object::New(env);
  o.Set("source", String::New(
                      env, f.source == FaultRecord::Source::Controller ? "controller" : "planner"));
  o.Set("kind", String::New(env, f.kind));
  o.Set("lane", laneName(env, f.lane));
  o.Set("count", Number::New(env, f.count));
  o.Set("atUs", big(env, f.atUs));
  o.Set("atNs", bigSigned(env, f.atNs));
  o.Set("seq", Number::New(env, f.seq));
  o.Set("value", Number::New(env, f.value));
  o.Set("detail", String::New(env, f.detail));
  return o;
}

Napi::Value encodePose(Napi::Env env, const EyePose &p) {
  if (!p.valid)
    return env.Null();
  auto o = Object::New(env);
  o.Set("d", point(env, p.d.x, p.d.y));
  o.Set("volts", point(env, dToVolts(p.d.x), dToVolts(p.d.y)));
  o.Set("rate", point(env, p.rate.x, p.rate.y));
  o.Set("held", Boolean::New(env, p.held));
  return o;
}

Object encodeMetrics(Napi::Env env, const Metrics &m) {
  auto o = Object::New(env);
  o.Set("loop", Arv::meterSnapshotToJs(env, m.loop));
  auto clock = Object::New(env);
  clock.Set("samples", Number::New(env, double(m.clock.samples)));
  clock.Set("bins", Number::New(env, double(m.clock.bins)));
  clock.Set("driftPpm", Number::New(env, m.clock.driftPpm));
  clock.Set("residualUs", Number::New(env, m.clock.residualUs));
  clock.Set("rttMinUs", Number::New(env, m.clock.rttMinUs));
  clock.Set("refHostNs", bigSigned(env, m.clock.refHostNs));
  clock.Set("refControllerUs", Number::New(env, m.clock.refControllerUs));
  o.Set("clock", clock);
  auto lanes = Array::New(env, 2);
  for (uint32_t e = 0; e < 2; e++) {
    const LaneMetrics &l = m.lanes[e];
    auto lo = Object::New(env);
    lo.Set("state", String::New(env, l.state.empty() ? "idle" : l.state));
    lo.Set("depthUs", Number::New(env, l.depthUs));
    lo.Set("minDepthUs", l.minDepthUs < 0 ? env.Null() : Number::New(env, l.minDepthUs));
    lo.Set("playingSeq", Number::New(env, l.playingSeq));
    lo.Set("tailSeq", Number::New(env, l.tailSeq));
    lo.Set("free", Number::New(env, l.free));
    lo.Set("inFlight", Number::New(env, l.inFlight));
    lanes.Set(e, lo);
  }
  o.Set("lanes", lanes);
#define COUNT(NAME) o.Set(#NAME, Number::New(env, double(m.NAME)))
  COUNT(replans);
  COUNT(lateRetries);
  COUNT(underruns);
  COUNT(restarts);
  COUNT(faults);
  COUNT(segmentPackets);
  COUNT(segments);
  COUNT(triggerPackets);
  COUNT(statePackets);
  COUNT(exposures);
  COUNT(triggersQueued);
#undef COUNT
  o.Set("streaming", Boolean::New(env, m.streaming));
  o.Set("enabled", Boolean::New(env, m.enabled));
  o.Set("hostAlive", Boolean::New(env, m.hostAlive));
  auto controller = Object::New(env);
  controller.Set("maxLoopGapUs", Number::New(env, m.maxLoopGapUs));
  controller.Set("tickJitterUs", Number::New(env, m.tickJitterUs));
  controller.Set("maxLateWriteUs", Number::New(env, m.maxLateWriteUs));
  o.Set("controller", controller);
  return o;
}

// ---- JS bridge --------------------------------------------------------------

struct Bridge {
  explicit Bridge(Napi::Env env) : env(env) {}
  const Napi::Env env;
  std::mutex mtx;
  bool live = true;
  Napi::FunctionReference onExposure, onFault;
};

template <typename Make>
void forward(const std::shared_ptr<Bridge> &bridge, Napi::FunctionReference Bridge::*slot,
             Make make) {
  {
    std::scoped_lock lk(bridge->mtx);
    if (!bridge->live)
      return;
  }
  Dispatcher::tryDispatch(bridge->env, [bridge, slot, make = std::move(make)](Napi::Env env) {
    auto &ref = (*bridge).*slot;
    if (ref.IsEmpty())
      return;
    try {
      ref.Value().Call({make(env)});
    } catch (const Napi::Error &e) {
      ERROR("Motion handler failed: %s", e.Message().c_str());
    } catch (const std::exception &e) {
      ERROR("Motion handler failed: %s", e.what());
    }
  });
}

Isolated<Napi::FunctionReference> motionConstructor;

} // namespace

class MotionObject : public ObjectWrap<MotionObject> {
public:
  static Function Init(Napi::Env env) {
    auto cls = DefineClass(env, "Motion",
                           {
                               INSTANCE_METHOD(MotionObject, setCalibration),
                               INSTANCE_METHOD(MotionObject, setTrack),
                               INSTANCE_METHOD(MotionObject, dropTrack),
                               INSTANCE_METHOD(MotionObject, follow),
                               INSTANCE_METHOD(MotionObject, scan),
                               INSTANCE_METHOD(MotionObject, visits),
                               INSTANCE_METHOD(MotionObject, expose),
                               INSTANCE_METHOD(MotionObject, halt),
                               INSTANCE_METHOD(MotionObject, onExposure),
                               INSTANCE_METHOD(MotionObject, onFault),
                               INSTANCE_METHOD(MotionObject, poseAt),
                               INSTANCE_METHOD(MotionObject, probe),
                               INSTANCE_METHOD(MotionObject, close),
                               INSTANCE_METHOD(MotionObject, __stall),
                           });
    motionConstructor.get(env) = Napi::Persistent(cls);
    return cls;
  }

  MotionObject(const CallbackInfo &info)
      : ObjectWrap<MotionObject>(info), env_(info.Env()),
        bridge_(std::make_shared<Bridge>(info.Env())) {
    auto env = info.Env();
    auto link = Controller::linkOf(info[0]);
    if (!link) {
      TypeError::New(env, "Motion needs an open controller Device").ThrowAsJavaScriptException();
      return;
    }
    Stream::Options options;
    try {
      if (info.Length() > 1 && info[1].IsObject()) {
        const auto o = info[1].As<Object>();
        options.leadUs = micros(o, "leadUs", options.leadUs);
        options.trackedDepthUs = micros(o, "trackedDepthUs", options.trackedDepthUs);
        options.periodicDepthUs = micros(o, "periodicDepthUs", options.periodicDepthUs);
        options.settleUs = micros(o, "settleUs", options.settleUs);
      }
    } catch (const std::exception &e) {
      TypeError::New(env, e.what()).ThrowAsJavaScriptException();
      return;
    }
    stream_ = Stream::open(link, options);
    auto bridge = bridge_;
    exposureSub_ = stream_->onExposure([bridge](const ExposureRecord &r) {
      forward(bridge, &Bridge::onExposure, [r](Napi::Env env) { return encodeExposure(env, r); });
    });
    faultSub_ = stream_->onFault([bridge](const FaultRecord &f) {
      forward(bridge, &Bridge::onFault, [f](Napi::Env env) { return encodeFault(env, f); });
    });
    std::weak_ptr<Stream> weak = stream_;
    stream_->setHostProbe([weak, env = env_] {
      Dispatcher::tryDispatch(env, [weak](Napi::Env) {
        if (auto s = weak.lock())
          s->hostAlive();
      });
    });
  }

  ~MotionObject() {
    Cleanup::remove(env_, cleanupHook_);
    destroy(false);
  }

private:
  const Napi::Env env_;
  const std::shared_ptr<Bridge> bridge_;
  Stream::Ptr stream_;
  Controller::Listeners<ExposureRecord>::Subscription exposureSub_;
  Controller::Listeners<FaultRecord>::Subscription faultSub_;
  bool destroyed_ = false;
  Cleanup::UID cleanupHook_ = Cleanup::add(env_, [this] { destroy(true); }, "MotionObject");

  // Never enters JS: it runs from env cleanup hooks and finalizers too.
  void destroy(bool cleanup) noexcept {
    if (destroyed_)
      return;
    destroyed_ = true;
    {
      std::scoped_lock lk(bridge_->mtx);
      bridge_->live = false;
    }
    if (!cleanup) {
      bridge_->onExposure.Reset();
      bridge_->onFault.Reset();
    }
    exposureSub_.cancel();
    faultSub_.cancel();
    if (stream_) {
      stream_->setHostProbe(nullptr);
      stream_->close();
    }
  }

  Stream &stream() {
    if (destroyed_ || !stream_)
      fail("motion is closed");
    return *stream_;
  }

  FN(setCalibration) {
    auto env = info.Env();
    try {
      CalibrationInput c;
      if (info[0].IsArray()) {
        const auto models = info[0].As<Array>();
        if (models.Length() != 2)
          fail("eyeModels must list the L and R models");
        for (uint32_t e = 0; e < 2; e++)
          c.eyes[e] = eyeModelOf(models.Get(e));
      } else if (!info[0].IsUndefined() && !info[0].IsNull()) {
        fail("eyeModels must be [left, right] or null");
      }
      if (info[1].IsObject()) {
        const auto g = info[1].As<Object>();
        c.geometry = {numberOr(g, "baselineMm", 0), numberOr(g, "shiftRad", 0)};
      }
      c.limits = limitsOf(info[2]);
      c.lagUs = info[3].IsUndefined() ? 0 : uint32_t(std::max(0.0, number(info[3], "lagUs")));
      c.id = info[4].IsString() ? info[4].As<String>().Utf8Value() : "";
      stream().setCalibration(std::move(c));
      return env.Undefined();
    }
    JS_EXCEPT(env.Undefined())
  }

  FN(setTrack) {
    auto env = info.Env();
    try {
      const double id = number(info[0], "track ID");
      if (id < 0 || id > UINT32_MAX || id != std::floor(id))
        fail("track ID must be an integer");
      const auto o = object(info[1], "track");
      TrackInput t;
      t.direction = vec2(o.Get("direction"), "direction");
      t.velocity = o.Has("velocity") ? vec2(o.Get("velocity"), "velocity") : Vec2{};
      t.distanceMm = numberOr(o, "distanceMm", PARALLEL);
      t.atNs = nanos(o.Get("atNs"), "atNs");
      t.maxAgeUs = micros(o, "maxAgeUs", t.maxAgeUs);
      return Number::New(env, double(stream().setTrack(uint32_t(id), t)));
    }
    JS_EXCEPT(env.Undefined())
  }

  FN(dropTrack) {
    auto env = info.Env();
    try {
      stream().dropTrack(uint32_t(number(info[0], "track ID")));
      return env.Undefined();
    }
    JS_EXCEPT(env.Undefined())
  }

  FN(follow) {
    auto env = info.Env();
    try {
      const uint8_t eyes = eyesOf(info[0]);
      Aim aim[2];
      aimsOf(eyes, info[1], aim);
      stream().follow(eyes, aim);
      return env.Undefined();
    }
    JS_EXCEPT(env.Undefined())
  }

  FN(scan) {
    auto env = info.Env();
    try {
      const uint8_t eyes = eyesOf(info[0]);
      const auto program = object(info[1], "program");
      Program programs[2];
      Aim aim[2];
      const auto center = program.Get("center");
      if (center.IsUndefined() || center.IsNull())
        aim[0].target = aim[1].target =
            eyes == (LEFT | RIGHT) ? Target::direction({}) : Target::angle({});
      else
        aimsOf(eyes, center, aim);
      const Shape shape = shapeOf(program.Get("shape"));
      int64_t anchor = 0;
      if (info[2].IsObject() && info[2].As<Object>().Has("phaseAnchorNs"))
        anchor = nanos(info[2].As<Object>().Get("phaseAnchorNs"), "phaseAnchorNs");
      std::optional<uint32_t> fastest;
      const auto turns = program.Get("fastest");
      if (turns.IsObject())
        fastest = micros(turns.As<Object>(), "periodUs", 0);
      else if (turns.ToBoolean().Value())
        fastest = 0;
      if (fastest && shape.kind != Shape::Kind::Raster)
        fail("fastest applies to snake and raster shapes");
      for (int e = 0; e < 2; e++) {
        if (aim[e].target.kind == Target::Kind::Volts)
          fail("a scan needs an angle, direction or track center");
        programs[e] = {Program::Kind::Scan, aim[e], shape, anchor, fastest};
      }
      stream().scan(eyes, programs);
      return env.Undefined();
    }
    JS_EXCEPT(env.Undefined())
  }

  FN(visits) {
    auto env = info.Env();
    try {
      if (!info[0].IsArray())
        fail("visits expects an array");
      const auto list = info[0].As<Array>();
      std::vector<VisitRequest> out;
      for (uint32_t i = 0; i < list.Length(); i++) {
        const auto o = object(list.Get(i), "visit");
        VisitRequest v;
        v.id = uint32_t(numberOr(o, "id", i));
        v.eyes = o.Has("eye") ? eyesOf(o.Get("eye")) : LEFT | RIGHT;
        v.aim = sharedAim(o.Get("target"));
        v.shape = shapeOf(o.Get("shape"));
        if (o.Has("phaseAnchorNs"))
          v.phaseAnchorNs = nanos(o.Get("phaseAnchorNs"), "phaseAnchorNs");
        v.settleUs = micros(o, "settleUs", 0);
        v.dwellUs = micros(o, "dwellUs", 0);
        v.cameras = o.Has("cameras") ? camerasOf(o.Get("cameras")) : 0;
        out.push_back(std::move(v));
      }
      const bool repeat =
          info[1].IsObject() && info[1].As<Object>().Get("repeat").ToBoolean().Value();
      stream().visits(std::move(out), repeat);
      return env.Undefined();
    }
    JS_EXCEPT(env.Undefined())
  }

  FN(expose) {
    auto env = info.Env();
    try {
      const auto o = object(info[0], "exposure");
      ExposeRequest r;
      r.cameras = camerasOf(o.Get("cameras"));
      r.pulseUs = micros(o, "pulseUs", 0);
      if (!r.pulseUs)
        fail("pulseUs must be positive");
      if (o.Has("atNs") && !o.Get("atNs").IsUndefined())
        r.atNs = nanos(o.Get("atNs"), "atNs");
      r.afterSettleUs = micros(o, "afterSettleUs", 0);
      return Number::New(env, double(stream().expose(r)));
    }
    JS_EXCEPT(env.Undefined())
  }

  FN(halt) {
    auto env = info.Env();
    try {
      stream().halt();
      return env.Undefined();
    }
    JS_EXCEPT(env.Undefined())
  }

  Napi::Value subscribe(const CallbackInfo &info, Napi::FunctionReference Bridge::*slot) {
    auto env = info.Env();
    auto &ref = (*bridge_).*slot;
    if (info.Length() < 1 || info[0].IsNull() || info[0].IsUndefined()) {
      ref.Reset();
      return env.Undefined();
    }
    if (!info[0].IsFunction())
      JS_THROW(TypeError, "expects a callback or null", env.Undefined());
    if (!destroyed_)
      ref = Napi::Persistent(info[0].As<Function>());
    return env.Undefined();
  }

  FN(onExposure) { return subscribe(info, &Bridge::onExposure); }
  FN(onFault) { return subscribe(info, &Bridge::onFault); }

  FN(poseAt) {
    auto env = info.Env();
    try {
      const auto pose = stream().poseAt(nanos(info[0], "hostNs"));
      if (!pose)
        return env.Null();
      auto o = Object::New(env);
      o.Set("controllerUs", Number::New(env, pose->controllerUs));
      o.Set("left", encodePose(env, pose->eyes[0]));
      o.Set("right", encodePose(env, pose->eyes[1]));
      return o;
    }
    JS_EXCEPT(env.Undefined())
  }

  FN(probe) {
    auto env = info.Env();
    try {
      return encodeMetrics(env, stream().probe());
    }
    JS_EXCEPT(env.Undefined())
  }

  FN(close) {
    destroy(false);
    return info.Env().Undefined();
  }

  FN(__stall) {
    auto env = info.Env();
    try {
      stream().stall(uint32_t(number(info[0], "ms")));
      return env.Undefined();
    }
    JS_EXCEPT(env.Undefined())
  }
};

static FN(open) {
  auto env = info.Env();
  auto &ctor = motionConstructor.get(env);
  if (info.Length() > 1)
    return ctor.New({info[0], info[1]});
  return ctor.New({info[0]});
}

void exportMotionModule(Napi::Env env, Napi::Object &exports) {
  exports.Set("Motion", MotionObject::Init(env));
  exports.Set("open", Function::New<open>(env, "open"));
}
