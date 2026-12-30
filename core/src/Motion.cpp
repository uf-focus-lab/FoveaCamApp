// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include <chrono>
#include <cmath>
#include <cstdint>
#include <map>
#include <mutex>
#include <thread>
#include <stdexcept>
#include <string>
#include <vector>

#include <napi.h>

#include "Cleanup.h"
#include "ControllerLink.h"
#include "CoreObject.h"
#include "Dispatcher.h"
#include "AsyncTask.h"
#include "MotionStream.h"
#include "PortPipe.h"
#include "GraphModule.h"
#include <Graph/Graph.h>
#include "napi-helper.h"
#include "utils/debug.h"
#include <Aravis/ClockCalibration.h>
#include <Protocol/Names.h>

using namespace Napi;

// Defined with the OutPort CoreObject in PortPipe.cpp.
template <> PortPipe::OutPort::Ptr convert(const Napi::Value &value);
template <> PortPipe::InPort::Ptr convert(const Napi::Value &value);

namespace Arv::Bricks {
PortPipe::InPort::Ptr inPort(const std::string &pipeId, const std::string &name);
}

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

// A request's `sweepToleranceD`, 0 when absent.
double sweepTolerance(const Object &o) {
  const double d = numberOr(o, "sweepToleranceD", 0);
  if (d < 0)
    fail("sweepToleranceD must not be negative");
  return d;
}

// A µs argument is rounded up to the next whole microsecond.
uint32_t wholeMicros(double d, const char *key) {
  const double us = std::ceil(d);
  if (us < 0 || us > UINT32_MAX)
    fail(std::string(key) + " must be between 0 and " + std::to_string(UINT32_MAX) + " µs");
  return uint32_t(us);
}

uint32_t micros(const Object &o, const char *key, uint32_t fallback) {
  return wholeMicros(numberOr(o, key, fallback), key);
}

uint32_t microsOf(const Napi::Value &v, const char *key) {
  return wholeMicros(number(v, key), key);
}

// Whether `v`, a Laps, has settled scans repeated; `fallback` if it is not given.
bool repeats(const Napi::Value &v, std::optional<bool> fallback) {
  if (v.IsUndefined() && fallback)
    return *fallback;
  const std::string laps = v.IsString() ? v.As<String>().Utf8Value() : "";
  if (laps != "streamed" && laps != "repeated")
    fail("laps must be \"streamed\" or \"repeated\"");
  return laps == "repeated";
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

uint8_t cameraOf(const Napi::Value &v) {
  const std::string name = v.IsString() ? v.As<String>().Utf8Value() : "";
  if (name == "C")
    return CAMERA_C;
  if (name == "L")
    return CAMERA_L;
  if (name == "R")
    return CAMERA_R;
  fail("camera must be \"C\", \"L\" or \"R\"");
}

uint32_t labelOf(const Object &o, const char *key) {
  const auto v = o.Get(key);
  if (v.IsUndefined() || v.IsNull())
    return ExposureEvent::UNLABELLED;
  const double n = number(v, key);
  if (n < 0 || n >= ExposureEvent::UNLABELLED || n != std::floor(n))
    fail(std::string(key) + " must be a whole number below 2^32 - 1");
  return uint32_t(n);
}

Napi::Value labelValue(Napi::Env env, uint32_t label) {
  return label == ExposureEvent::UNLABELLED ? env.Null() : Number::New(env, label);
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

// A brick's OUT port `accessor`, or the OUT port itself.
PortPipe::OutPort::Ptr outPortOf(const Napi::Value &value, const char *accessor) {
  if (value.IsString()) {
    const auto id = value.As<String>().Utf8Value();
    const auto node = Graph::Engine::instance().find(id);
    auto port = node ? node->outPort() : nullptr;
    if (!port)
      fail("graph: there is no node of results " + id);
    return port;
  }
  const auto o = object(value, "source");
  const auto port = o.Get(accessor);
  return convert<PortPipe::OutPort::Ptr>(port.IsObject() ? port : value);
}

// The IN port `name` of the brick on pipe `value`, or the IN port itself.
PortPipe::InPort::Ptr inPortOf(const Napi::Value &value, const char *name) {
  if (value.IsString())
    return Arv::Bricks::inPort(value.As<String>().Utf8Value(), name);
  object(value, "sink");
  return convert<PortPipe::InPort::Ptr>(value);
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
    Ring ring{micros(o, "periodUs", 0), number(o.Get("ampRad"), "ampRad"), numberOr(o, "ratio", 1),
              numberOr(o, "axisRad", 0), o.Get("invert").ToBoolean().Value()};
    if (o.Has("cycles")) {
      const auto cycles = o.Get("cycles");
      if (!cycles.IsArray() || cycles.As<Napi::Array>().Length() != 2)
        fail("cycles must be [x, y]");
      const auto a = cycles.As<Napi::Array>();
      for (uint32_t i = 0; i < 2; i++) {
        const double n = number(a.Get(i), "cycles");
        if (n < 1 || n > Ring::MAX_CYCLES || n != std::floor(n))
          fail("cycles must be integers from 1 to 16");
        (i ? ring.cycles_y : ring.cycles_x) = uint8_t(n);
      }
    }
    ring.phase_rad = numberOr(o, "phaseRad", 0);
    shape = Shape::ellipse(ring);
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
    shape.raster.axis_rad = numberOr(o, "axisRad", 0);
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

// The eye model's volts → homography chain at double precision: `v2a`,
// `drift` and `a2h`, 9 rows, one per homography element, of the 6 quadratic
// terms x² xy y² x y 1; null without an `a2h`.
std::shared_ptr<const SteeringMap> steeringOf(const Napi::Value &value, const EyeModel &model) {
  if (model.raw || !value.IsObject())
    return nullptr;
  const auto o = value.As<Object>();
  const auto a2h = o.Get("a2h");
  if (a2h.IsUndefined() || a2h.IsNull())
    return nullptr;
  if (!a2h.IsArray() || a2h.As<Array>().Length() != 9)
    fail("a2h must list 9 rows");
  auto map = std::make_shared<SteeringMap>();
  const auto v2a = object(o.Get("v2a"), "v2a");
  for (uint32_t axis = 0; axis < 2; axis++) {
    const auto list = v2a.Get(axis ? "y" : "x").As<Array>();
    for (uint32_t i = 0; i < 10; i++)
      map->v2a[axis][i] = number(list.Get(i), "v2a");
  }
  map->drift = model.drift;
  for (uint32_t e = 0; e < 9; e++) {
    const auto row = a2h.As<Array>().Get(e);
    if (!row.IsArray() || row.As<Array>().Length() != SteeringMap::TERMS)
      fail("a2h rows must list 6 coefficients");
    for (uint32_t k = 0; k < SteeringMap::TERMS; k++)
      map->a2h[e][k] = number(row.As<Array>().Get(k), "a2h");
  }
  return map;
}

::Calibration::Bounded boundedOf(const Napi::Value &value, const char *what) {
  if (value.IsNumber()) {
    const float v = float(number(value, what));
    return {v, v, v};
  }
  const auto o = object(value, what);
  const float v = float(number(o.Get("value"), what));
  return {v, float(numberOr(o, "min", v)), float(numberOr(o, "max", v))};
}

::Calibration::MirrorAxis mirrorAxisOf(const Napi::Value &value) {
  const auto o = object(value, "mirror axis");
  return {boundedOf(o.Get("resonanceHz"), "resonanceHz"), boundedOf(o.Get("q"), "q"),
          boundedOf(o.Get("gainRadPerVolt"), "gainRadPerVolt"),
          boundedOf(o.Get("delayUs"), "delayUs"),
          float(number(o.Get("tiltLimitRad"), "tiltLimitRad"))};
}

::Calibration::MirrorFilter mirrorFilterOf(const Napi::Value &value) {
  const auto o = object(value, "mirror filter");
  ::Calibration::MirrorFilter f{};
  const std::string model = o.Get("model").ToString().Utf8Value();
  if (model == "bessel5")
    f.model = uint8_t(::Calibration::FilterModel::Bessel5);
  else if (model != "none")
    fail("filter model must be \"none\" or \"bessel5\"");
  const auto setting = [](const Napi::Value &v, const char *what) {
    const double hz = number(v, what);
    if (hz < 0 || hz > UINT16_MAX || hz != std::floor(hz))
      fail(std::string(what) + " must be a whole number of Hz");
    return uint16_t(hz);
  };
  f.measured_hz = setting(o.Get("measuredHz"), "measuredHz");
  const auto profiles = o.Get("profileHz");
  if (!isPair(profiles))
    fail("profileHz must list the baseline and lifted settings");
  for (uint32_t p = 0; p < 2; p++)
    f.profile_hz[p] = setting(profiles.As<Array>().Get(p), "profileHz");
  f.corner_per_setting = float(numberOr(o, "cornerPerSetting", 0));
  return f;
}

// One Calibration::Mirror record, field for field.
::Calibration::Mirror mirrorRecordOf(const Napi::Value &value) {
  const auto o = object(value, "mirror record");
  ::Calibration::Mirror m{};
  m.x = mirrorAxisOf(o.Get("x"));
  m.y = mirrorAxisOf(o.Get("y"));
  m.filter = mirrorFilterOf(o.Get("filter"));
  m.voltage_limit = float(number(o.Get("voltageLimit"), "voltageLimit"));
  m.slew_volts_per_ms = float(number(o.Get("slewVoltsPerMs"), "slewVoltsPerMs"));
  const double headroom = numberOr(o, "headroomVolts", 0);
  if (headroom < 0 || headroom > UINT8_MAX || headroom != std::floor(headroom))
    fail("headroomVolts must be a whole number of volts");
  m.filter.headroom_volts = uint8_t(headroom);
  if (!::Calibration::plausible(m))
    fail("mirror record is not plausible");
  return m;
}

// `{ records: [L, R], blendPeriods? }`.
void mirrorModelOf(const Napi::Value &value, CalibrationInput &c) {
  const auto o = object(value, "mirror");
  const auto records = o.Get("records");
  if (!isPair(records))
    fail("mirror.records must list the L and R records");
  const ::Calibration::Mirror m[2] = {mirrorRecordOf(records.As<Array>().Get(0u)),
                                      mirrorRecordOf(records.As<Array>().Get(1u))};
  applyMirrors(m, c);
  c.blendPeriods = numberOr(o, "blendPeriods", 0);
  if (c.blendPeriods < 0)
    fail("blendPeriods must not be negative");
}

Profile profileOf(const Napi::Value &value) {
  const std::string name = value.IsString() ? value.As<String>().Utf8Value() : "";
  if (name == "baseline")
    return Profile::Baseline;
  if (name == "lifted")
    return Profile::Lifted;
  fail("profile must be \"baseline\" or \"lifted\"");
}

const char *profileName(Profile p) { return p == Profile::Lifted ? "lifted" : "baseline"; }

// A planner refusal: a JS Error whose `code` is the kernel's fault name.
struct Refused : std::runtime_error {
  Refusal refusal;
  Refused(const char *what, Refusal r)
      : std::runtime_error(std::string(what) + " refused: " + code(r) +
                           (r.lane < 0 ? "" : r.lane ? " (R)" : " (L)") +
                           (r.index < 0 ? "" : " at visit " + std::to_string(r.index))),
        refusal(r) {}
  static const char *code(const Refusal &r) { return r.superseded ? "Superseded" : faultName(r.fault); }
  Napi::Error error(Napi::Env env) const {
    auto error = Napi::Error::New(env, what());
    error.Set("code", String::New(env, code(refusal)));
    error.Set("lane", refusal.lane < 0 ? env.Null() : String::New(env, refusal.lane ? "R" : "L"));
    error.Set("index", refusal.index < 0 ? env.Null() : Number::New(env, refusal.index));
    return error;
  }
};

void refuse(const char *what, Refusal r) {
  if (r.fault != Fault::None || r.superseded)
    throw Refused(what, r);
}

// What a request answers once its search ends, made in JS then: a value or a
// Refused.
struct Answer {
  std::function<Napi::Value(Napi::Env)> make;
};

Napi::Value convert(Napi::Env env, const Napi::Value &, const Answer &answer) {
  try {
    return answer.make(env);
  } catch (const Refused &r) {
    throw r.error(env);
  }
}

// Answers `ask(Known)` at once, or `ask(Search)` from a worker.
Napi::Value answered(Napi::Env env, const std::function<std::optional<Answer>(Motion::Stream::Find)> &ask) {
  if (const std::optional<Answer> known = ask(Motion::Stream::Find::Known)) {
    const auto deferred = Napi::Promise::Deferred::New(env);
    try {
      deferred.Resolve(convert(env, env.Undefined(), *known));
    } catch (const Napi::Error &e) {
      deferred.Reject(e.Value());
    }
    return deferred.Promise();
  }
  return AsyncTask<Answer>::run(env, [ask] { return *ask(Motion::Stream::Find::Search); });
}

// `base`, each key of `limits` given lowering it.
Limits limitsOf(const Napi::Value &value, Limits l) {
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

Object encodeEye(Napi::Env env, const EyeExposure &e) {
  auto o = Object::New(env);
  o.Set("pulseUs", Number::New(env, e.pulseUs));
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
  auto mirror = Array::New(env, e.mirror.size());
  for (uint32_t i = 0; i < e.mirror.size(); i++) {
    auto m = point(env, e.mirror[i].d.x, e.mirror[i].d.y);
    m.Set("tUs", big(env, e.mirror[i].tUs));
    mirror.Set(i, m);
  }
  o.Set("mirror", mirror);
  o.Set("lagUs", point(env, e.lagUs.x, e.lagUs.y));
  o.Set("sweepToleranceD", e.sweepToleranceD > 0 ? Napi::Value(Number::New(env, e.sweepToleranceD)) : env.Null());
  o.Set("reach", Number::New(env, e.reach));
  o.Set("residualRad", e.residualRad >= 0 ? Napi::Value(Number::New(env, e.residualRad)) : env.Null());
  if (e.intended) {
    auto intended = Object::New(env);
    intended.Set("angles", point(env, e.intendedAngle.x, e.intendedAngle.y));
    intended.Set("volts", point(env, e.intendedVolts.x, e.intendedVolts.y));
    intended.Set("center", point(env, e.centerAngle.x, e.centerAngle.y));
    o.Set("intended", intended);
  } else {
    o.Set("intended", env.Null());
  }
  auto updates = Array::New(env, e.trackUpdates.size());
  for (uint32_t i = 0; i < e.trackUpdates.size(); i++)
    updates.Set(i, Number::New(env, double(e.trackUpdates[i])));
  o.Set("trackUpdates", updates);
  if (e.tracked) {
    auto track = Object::New(env);
    track.Set("direction", point(env, e.trackDirection.x, e.trackDirection.y));
    track.Set("ageUs", Number::New(env, e.trackAgeUs));
    track.Set("shiftRad", e.trackShifted ? Value(point(env, e.trackShift.x, e.trackShift.y))
                                         : Value(env.Null()));
    o.Set("track", track);
  } else {
    o.Set("track", env.Null());
  }
  return o;
}

Object encodeExposure(Napi::Env env, const ExposureRecord &r) {
  auto o = Object::New(env);
  o.Set("id", Number::New(env, r.id));
  o.Set("frameId", Number::New(env, r.frameId));
  o.Set("status", String::New(env, r.skipped                                  ? "Skipped"
                                    : r.unpaced                                ? "Unpaced"
                                    : r.unrecorded                             ? "Unrecorded"
                                    : r.offPath                                ? "OffPath"
                                    : r.strobe == ExposureRecord::Strobe::Late  ? "Late"
                                    : r.strobe == ExposureRecord::Strobe::Short ? "Short"
                                                                               : Protocol::Names::status(r.status)));
  o.Set("reason", r.reason.empty() ? env.Null() : Napi::Value(String::New(env, r.reason)));
  o.Set("cameras", cameraNames(env, r.cameras));
  const bool visit = r.origin == ExposureRecord::Origin::Visit;
  o.Set("origin", String::New(env, visit ? "visit" : "request"));
  o.Set("visitId", visit ? Number::New(env, r.visitId) : env.Null());
  o.Set("jumpUs", visit ? Number::New(env, r.jumpUs) : env.Null());
  static constexpr const char *BOUNDS[] = {nullptr, "readout", "code", "transfer", "deadline"};
  const char *bound = visit ? BOUNDS[size_t(r.jumpBound)] : nullptr;
  o.Set("jumpBound", bound ? Napi::Value(String::New(env, bound)) : env.Null());
  o.Set("strayRad", visit && r.strayRad >= 0 ? Number::New(env, r.strayRad) : env.Null());
  o.Set("requestId", visit ? env.Null() : Number::New(env, double(r.requestId)));
  o.Set("occurrence", Number::New(env, r.occurrence));
  o.Set("slot", labelValue(env, r.slot));
  o.Set("program", labelValue(env, r.program));
  o.Set("triggerUs", big(env, r.triggerUs));
  o.Set("releaseUs", big(env, r.releaseUs));
  o.Set("triggerNs", optionalNs(env, r.triggerNs));
  o.Set("releaseNs", optionalNs(env, r.releaseNs));
  o.Set("plannedOpenUs", big(env, r.plannedOpenUs));
  o.Set("pulseUs", Number::New(env, r.pulseUs));
  o.Set("maxLateWriteUs", Number::New(env, r.maxLateWriteUs));
  o.Set("calibrationId", String::New(env, r.calibrationId));
  o.Set("profile", String::New(env, profileName(r.profile)));
  o.Set("modelCheck", env.Null());
  o.Set("left", r.eyes[0].present ? Napi::Value(encodeEye(env, r.eyes[0])) : env.Null());
  o.Set("right", r.eyes[1].present ? Napi::Value(encodeEye(env, r.eyes[1])) : env.Null());
  return o;
}

Napi::Value laneName(Napi::Env env, int lane) {
  return lane == 0 ? String::New(env, "L") : lane == 1 ? String::New(env, "R") : env.Null();
}

Object encodeTiming(Napi::Env env, const ScanTiming &t) {
  auto o = Object::New(env);
  o.Set("periodUs", Number::New(env, t.periodUs));
  o.Set("rows", Number::New(env, t.rows));
  o.Set("rowUs", Number::New(env, t.rowUs));
  o.Set("turnUs", Number::New(env, t.turnUs));
  o.Set("backUs", Number::New(env, t.backUs));
  auto sweeps = Array::New(env, t.sweeps.size());
  for (uint32_t i = 0; i < t.sweeps.size(); i++) {
    auto w = Object::New(env);
    w.Set("startUs", Number::New(env, t.sweeps[i].start_us));
    w.Set("lengthUs", Number::New(env, t.sweeps[i].length_us));
    sweeps.Set(i, w);
  }
  o.Set("sweeps", sweeps);
  o.Set("validFraction", Number::New(env, t.validFraction));
  o.Set("fastest", Boolean::New(env, t.fastest));
  o.Set("reach", Number::New(env, t.reach));
  o.Set("toleranceD", Number::New(env, t.residual.tolerance_d));
  o.Set("residualD", Number::New(env, t.residual.error_d));
  o.Set("residualRad", Number::New(env, t.residual.error_rad));
  auto use = Object::New(env);
  use.Set("acceleration", Number::New(env, t.residual.use.accel));
  use.Set("slew", Number::New(env, t.residual.use.slew));
  use.Set("voltage", Number::New(env, t.residual.use.range));
  o.Set("limitUse", use);
  return o;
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
  o.Set("index", f.index < 0 ? env.Null() : Number::New(env, f.index));
  o.Set("keptRevision", f.kept ? Number::New(env, double(*f.kept)) : env.Null());
  return o;
}

Napi::Value encodePose(Napi::Env env, const EyePose &p) {
  if (!p.valid)
    return env.Null();
  auto o = Object::New(env);
  o.Set("d", point(env, p.d.x, p.d.y));
  o.Set("volts", point(env, dToVolts(p.d.x), dToVolts(p.d.y)));
  o.Set("angles", p.angles ? Napi::Value(point(env, p.angles->x, p.angles->y)) : env.Null());
  o.Set("rate", point(env, p.rate.x, p.rate.y));
  o.Set("held", Boolean::New(env, p.held));
  if (p.mirrorValid) {
    auto m = Object::New(env);
    m.Set("d", point(env, p.mirror.x, p.mirror.y));
    m.Set("volts", point(env, dToVolts(p.mirror.x), dToVolts(p.mirror.y)));
    m.Set("angles", p.mirrorAngles ? Napi::Value(point(env, p.mirrorAngles->x, p.mirrorAngles->y)) : env.Null());
    m.Set("rate", point(env, p.mirrorRate.x, p.mirrorRate.y));
    o.Set("mirror", m);
  } else {
    o.Set("mirror", env.Null());
  }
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
  clock.Set("errorUs", Number::New(env, m.clock.errorUs));
  clock.Set("settling", Boolean::New(env, m.settling));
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
    lo.Set("lagUs", point(env, l.lagUs.x, l.lagUs.y));
    auto program = Object::New(env);
    program.Set("kind", String::New(env, l.program));
    program.Set("revision", Number::New(env, double(l.revision)));
    program.Set("laps", String::New(env, l.laps));
    program.Set("lapSegments", Number::New(env, l.lapSegments));
    program.Set("commandPeakVolts", point(env, l.commandPeakVolts.x, l.commandPeakVolts.y));
    program.Set("timing", l.timing ? Napi::Value(encodeTiming(env, *l.timing)) : env.Null());
    lo.Set("program", program);
    auto limits = Object::New(env);
    limits.Set("rangeVolts", Number::New(env, l.rangeVolts));
    limits.Set("slewVoltsPerMs", Number::New(env, l.slewVoltsPerMs));
    limits.Set("edgeVolts", Number::New(env, l.edgeVolts));
    lo.Set("limits", limits);
    lanes.Set(e, lo);
  }
  o.Set("lanes", lanes);
#define COUNT(NAME) o.Set(#NAME, Number::New(env, double(m.NAME)))
  COUNT(replans);
  COUNT(lateRetries);
  COUNT(skipped);
  COUNT(trackShifts);
  COUNT(unpaced);
  COUNT(unrecorded);
  COUNT(exposureRecordsDropped);
  COUNT(offPath);
  COUNT(strobeLate);
  COUNT(underruns);
  COUNT(clamps);
  COUNT(restarts);
  COUNT(faults);
  COUNT(segmentPackets);
  COUNT(segments);
  COUNT(triggerPackets);
  COUNT(statePackets);
  COUNT(exposures);
  COUNT(triggersQueued);
  COUNT(links);
  COUNT(repeats);
  COUNT(windowsMissed);
  COUNT(triggerHorizonUs);
#undef COUNT
  o.Set("streaming", Boolean::New(env, m.streaming));
  o.Set("enabled", Boolean::New(env, m.enabled));
  o.Set("hostAlive", Boolean::New(env, m.hostAlive));
  o.Set("profile", String::New(env, profileName(m.profile)));
  auto planning = Object::New(env);
  planning.Set("count", Number::New(env, double(m.planning.count)));
  planning.Set("lastUs", Number::New(env, m.planning.lastUs));
  planning.Set("maxUs", Number::New(env, m.planning.maxUs));
  planning.Set("meanUs", Number::New(env, m.planning.meanUs));
  planning.Set("prepareMaxUs", Number::New(env, m.planning.prepareMaxUs));
  planning.Set("trialMaxUs", Number::New(env, m.planning.trialMaxUs));
  planning.Set("leadUs", Number::New(env, m.planning.leadUs));
  planning.Set("reserveUs", Number::New(env, m.planning.reserveUs));
  planning.Set("replyUs", Number::New(env, m.planning.replyUs));
  o.Set("planning", planning);
  auto controller = Object::New(env);
  controller.Set("maxLoopGapUs", Number::New(env, m.maxLoopGapUs));
  controller.Set("tickJitterUs", Number::New(env, m.tickJitterUs));
  controller.Set("maxLateWriteUs", Number::New(env, m.maxLateWriteUs));
  auto envelope = Array::New(env, 2);
  for (uint32_t e = 0; e < 2; e++)
    envelope.Set(e, Number::New(env, m.envelopePeak[e]));
  controller.Set("envelopePeak", envelope);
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

#define REFUSED(...)                                                           \
  catch (const Refused &r) {                                                   \
    r.error(env).ThrowAsJavaScriptException();                                 \
    return __VA_ARGS__;                                                        \
  }

} // namespace

class MotionObject : public ObjectWrap<MotionObject> {
public:
  static Function Init(Napi::Env env) {
    auto cls = DefineClass(env, "Motion",
                           {
                               INSTANCE_METHOD(MotionObject, setCalibration),
                               INSTANCE_METHOD(MotionObject, setProfile),
                               INSTANCE_METHOD(MotionObject, setTrack),
                               INSTANCE_METHOD(MotionObject, dropTrack),
                               INSTANCE_METHOD(MotionObject, follow),
                               INSTANCE_METHOD(MotionObject, shortfall),
                               INSTANCE_METHOD(MotionObject, scan),
                               INSTANCE_METHOD(MotionObject, prepareScan),
                               INSTANCE_METHOD(MotionObject, prepareVisits),
                               INSTANCE_METHOD(MotionObject, visits),
                               INSTANCE_METHOD(MotionObject, expose),
                               INSTANCE_METHOD(MotionObject, cancelExposure),
                               INSTANCE_METHOD(MotionObject, halt),
                               INSTANCE_METHOD(MotionObject, hold),
                               INSTANCE_METHOD(MotionObject, setLaps),
                               INSTANCE_METHOD(MotionObject, setReadout),
                               INSTANCE_METHOD(MotionObject, linkTrack),
                               INSTANCE_METHOD(MotionObject, linkSetpoint),
                               INSTANCE_METHOD(MotionObject, linkExposures),
                               INSTANCE_METHOD(MotionObject, linkPose),
                               INSTANCE_METHOD(MotionObject, linkRecords),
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
    Motion::Stream::Options options;
    try {
      if (info.Length() > 1 && info[1].IsObject()) {
        const auto o = info[1].As<Object>();
        options.leadUs = micros(o, "leadUs", options.leadUs);
        options.trackedDepthUs = micros(o, "trackedDepthUs", options.trackedDepthUs);
        options.repeatedDepthUs = micros(o, "repeatedDepthUs", options.repeatedDepthUs);
        options.repeatLaps = repeats(o.Get("laps"), options.repeatLaps);
        options.periodicDepthUs = micros(o, "periodicDepthUs", options.periodicDepthUs);
        options.reserveUs = micros(o, "reserveUs", options.reserveUs);
      }
    } catch (const std::exception &e) {
      TypeError::New(env, e.what()).ThrowAsJavaScriptException();
      return;
    }
    stream_ = Motion::Stream::open(link, options);
    auto bridge = bridge_;
    exposureSub_ = stream_->onExposure([bridge](const ExposureRecord &r) {
      forward(bridge, &Bridge::onExposure, [r](Napi::Env env) { return encodeExposure(env, r); });
    });
    std::weak_ptr<Motion::Stream> weak = stream_;
    faultSub_ = stream_->onFault([bridge, weak](const FaultRecord &f) {
      forward(bridge, &Bridge::onFault, [f](Napi::Env env) { return encodeFault(env, f); });
      if (f.stop)
        Dispatcher::tryDispatch(bridge->env, [weak](Napi::Env) {
          if (auto s = weak.lock())
            s->stopSeen();
        });
    });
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
  Motion::Stream::Ptr stream_;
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

  Motion::Stream &stream() {
    if (destroyed_ || !stream_)
      fail("motion is closed");
    return *stream_;
  }

  FN(setCalibration) {
    auto env = info.Env();
    try {
      const auto o = object(info[0], "calibration");
      CalibrationInput c;
      const auto models = o.Get("eyeModels");
      if (models.IsArray()) {
        if (models.As<Array>().Length() != 2)
          fail("eyeModels must list the L and R models");
        for (uint32_t e = 0; e < 2; e++) {
          const auto model = models.As<Array>().Get(e);
          c.eyes[e] = eyeModelOf(model);
          c.steering[e] = steeringOf(model, c.eyes[e]);
        }
      } else if (!models.IsUndefined() && !models.IsNull()) {
        fail("eyeModels must be [left, right] or null");
      }
      if (const auto g = o.Get("geometry"); g.IsObject())
        c.geometry = {numberOr(g.As<Object>(), "baselineMm", 0),
                      numberOr(g.As<Object>(), "shiftRad", 0)};
      const Limits bases[PROFILES] = {baselineLimits(), liftedLimits()};
      for (int p = 0; p < PROFILES; p++)
        c.limits[p][0] = c.limits[p][1] = limitsOf(o.Get("limits"), bases[p]);
      const auto mirror = o.Get("mirror");
      const bool modelled = !mirror.IsUndefined() && !mirror.IsNull();
      if (modelled)
        mirrorModelOf(mirror, c);
      if (o.Has("lagUs"))
        fail("lagUs is gone: without mirror records the plant is the nominal mirror");
      if (const auto id = o.Get("id"); id.IsString())
        c.id = id.As<String>().Utf8Value();
      stream().setCalibration(std::move(c));
      return env.Undefined();
    }
    JS_EXCEPT(env.Undefined())
  }

  FN(setProfile) {
    auto env = info.Env();
    try {
      stream().setProfile(profileOf(info[0]));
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
      refuse("follow", stream().follow(eyes, aim));
      return env.Undefined();
    }
    REFUSED(env.Undefined())
    JS_EXCEPT(env.Undefined())
  }

  FN(shortfall) {
    auto env = info.Env();
    try {
      auto out = Object::New(env);
      for (int e = 0; e < 2; e++) {
        const Vec2 volts = stream().shortfall(e);
        out.Set(e ? "R" : "L", point(env, volts.x, volts.y));
      }
      return out;
    }
    JS_EXCEPT(env.Undefined())
  }

  // The scan both calls take: (eye, program, {phaseAnchorNs, carryPhase}).
  uint8_t scanOf(const CallbackInfo &info, Program (&programs)[2]) {
    const uint8_t eyes = eyesOf(info[0]);
    const auto program = object(info[1], "program");
    Aim aim[2];
    const auto center = program.Get("center");
    if (center.IsUndefined() || center.IsNull())
      aim[0].target = aim[1].target =
          eyes == (LEFT | RIGHT) ? Target::direction({}) : Target::angle({});
    else
      aimsOf(eyes, center, aim);
    Shape shape = shapeOf(program.Get("shape"));
    int64_t anchor = 0;
    if (info[2].IsObject() && info[2].As<Object>().Has("phaseAnchorNs"))
      anchor = nanos(info[2].As<Object>().Get("phaseAnchorNs"), "phaseAnchorNs");
    std::optional<Program::Carry> carry;
    if (info[2].IsObject() && info[2].As<Object>().Get("carryPhase").IsObject()) {
      const auto periods = info[2].As<Object>().Get("carryPhase").As<Object>();
      carry = Program::Carry{micros(periods, "fromUs", 0), micros(periods, "toUs", 0)};
      if (!carry->fromUs || !carry->toUs || !anchor)
        fail("carryPhase takes two periods and a phaseAnchorNs");
    }
    std::optional<uint32_t> fastest;
    const auto turns = program.Get("fastest");
    if (turns.IsObject()) {
      fastest = micros(turns.As<Object>(), "periodUs", 0);
      if (turns.As<Object>().Get("keepPitch").ToBoolean().Value())
        shape.raster.pitch_us = shape.raster.stride();
    }
    else if (turns.ToBoolean().Value())
      fastest = 0;
    if (fastest && shape.kind != Shape::Kind::Raster)
      fail("fastest applies to snake and raster shapes");
    const double tolerance = sweepTolerance(program);
    for (int e = 0; e < 2; e++) {
      programs[e] = {Program::Kind::Scan, aim[e], shape, anchor, carry, fastest};
      programs[e].sweepToleranceD = tolerance;
      programs[e].keepTurns = program.Get("keepTurns").ToBoolean().Value();
    }
    return eyes;
  }

  FN(scan) {
    auto env = info.Env();
    try {
      Program programs[2];
      const uint8_t eyes = scanOf(info, programs);
      stream();
      return answered(env, [stream = stream_, claim = stream_->claim(eyes),
                            left = programs[0], right = programs[1]](Motion::Stream::Find find) -> std::optional<Answer> {
        Program both[2] = {left, right};
        const std::optional<Refusal> r = stream->scan(claim, both, find);
        if (!r)
          return std::nullopt;
        return Answer{[r = *r, eyes = claim.eyes, anchor = both[0].phaseAnchorNs, timed = std::array{both[0].timed, both[1].timed}](Napi::Env env) {
          refuse("scan", r);
          auto timing = Object::New(env);
          const char *names[2] = {"left", "right"};
          for (int e = 0; e < 2; e++)
            timing.Set(names[e], eyes & (1 << e) ? Napi::Value(encodeTiming(env, timed[e]->timing)) : env.Null());
          timing.Set("phaseAnchorNs", BigInt::New(env, anchor));
          return Napi::Value(timing);
        }};
      });
    }
    JS_EXCEPT(env.Undefined())
  }

  FN(prepareScan) {
    auto env = info.Env();
    try {
      Program programs[2];
      const uint8_t eyes = scanOf(info, programs);
      stream();
      return AsyncTask<bool>::run(env, [stream = stream_, eyes, left = programs[0], right = programs[1]] {
        Program both[2] = {left, right};
        return stream->prepareScan(eyes, both).fault == Fault::None;
      });
    }
    JS_EXCEPT(env.Undefined())
  }

  static std::vector<VisitRequest> visitsOf(const Napi::CallbackInfo &info, bool &repeat, Jumps &jumps) {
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
      const Napi::Value pulse = o.Get("pulseUs");
      if (pulse.IsArray()) {
        const auto pair = pulse.As<Array>();
        if (pair.Length() != 2)
          fail("pulseUs takes one number or [left, right]");
        for (uint32_t e = 0; e < 2; e++)
          v.pulseUs[e] = microsOf(pair.Get(e), "pulseUs");
      } else if (!pulse.IsUndefined()) {
        v.pulseUs[0] = v.pulseUs[1] = microsOf(pulse, "pulseUs");
      }
      v.codePeriodUs = micros(o, "codePeriodUs", 0);
      if (o.Has("codeAnchorNs") && !o.Get("codeAnchorNs").IsUndefined())
        v.codeAnchorNs = nanos(o.Get("codeAnchorNs"), "codeAnchorNs");
      if (o.Has("deadlineUs") && !o.Get("deadlineUs").IsUndefined()) {
        if (!v.codePeriodUs)
          fail("deadlineUs needs codePeriodUs");
        v.deadlineUs = micros(o, "deadlineUs", 0);
      }
      v.fastest = o.Get("fastest").ToBoolean().Value();
      if (v.fastest && v.shape.kind != Shape::Kind::Raster)
        fail("fastest applies to snake and raster shapes");
      v.sweepToleranceD = sweepTolerance(o);
      out.push_back(std::move(v));
    }
    if (info[1].IsObject()) {
      const auto options = info[1].As<Object>();
      repeat = options.Get("repeat").ToBoolean().Value();
      jumps.manual_us = micros(options, "jumpUs", 0);
      jumps.quality = numberOr(options, "quality", 1);
    }
    return out;
  }

  FN(visits) {
    auto env = info.Env();
    try {
      bool repeat = false;
      Jumps jumps;
      auto list = visitsOf(info, repeat, jumps);
      stream();
      return answered(env, [stream = stream_, claim = stream_->claim(LEFT | RIGHT), list, repeat,
                            jumps](Motion::Stream::Find find) -> std::optional<Answer> {
        auto mine = list;
        const std::optional<Refusal> r = stream->visits(claim, mine, repeat, jumps, find);
        if (!r)
          return std::nullopt;
        return Answer{[r = *r](Napi::Env env) {
          refuse("visits", r);
          return env.Undefined();
        }};
      });
    }
    JS_EXCEPT(env.Undefined())
  }

  FN(prepareVisits) {
    auto env = info.Env();
    try {
      bool repeat = false;
      Jumps jumps;
      auto list = visitsOf(info, repeat, jumps);
      stream();
      return AsyncTask<bool>::run(env, [stream = stream_, list, quality = std::clamp(jumps.quality, 0.0, 1.0)] {
        auto mine = list;
        return stream->prepareVisits(mine, quality).fault == Fault::None;
      });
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
      const bool every = !o.Get("everyUs").IsUndefined(), rate = !o.Get("rateHz").IsUndefined();
      if (every && rate)
        fail("give everyUs or rateHz, not both");
      if (every)
        r.everyUs = micros(o, "everyUs", 0);
      if (rate) {
        const double hz = number(o.Get("rateHz"), "rateHz");
        if (!(hz > 0))
          fail("rateHz must be positive");
        r.everyUs = uint32_t(std::lround(1e6 / hz));
      }
      if ((every || rate) && r.everyUs <= r.pulseUs)
        fail("a repeating exposure needs a period longer than its pulse");
      const double count = numberOr(o, "count", 0);
      if (count < 0 || count > UINT32_MAX || count != std::floor(count))
        fail("count must be a whole number");
      r.count = uint32_t(count);
      r.always = o.Get("always").ToBoolean().Value();
      r.throughTransfers = o.Get("throughTransfers").ToBoolean().Value();
      if (!r.everyUs && (r.count || r.always || r.throughTransfers || r.afterSettleUs))
        fail("count, always, throughTransfers and afterSettleUs apply to a repeating exposure");
      if (!r.everyUs && !r.atNs)
        fail("a single exposure needs atNs");
      if (o.Get("replaces").IsArray()) {
        const auto ids = o.Get("replaces").As<Array>();
        for (uint32_t i = 0; i < ids.Length(); i++)
          r.replaces.push_back(uint64_t(ids.Get(i).ToNumber().Int64Value()));
      }
      r.slot = labelOf(o, "slot");
      r.program = labelOf(o, "program");
      return Number::New(env, double(stream().expose(r)));
    }
    JS_EXCEPT(env.Undefined())
  }

  FN(cancelExposure) {
    auto env = info.Env();
    try {
      const double id = number(info[0], "request ID");
      if (id < 1 || id != std::floor(id))
        fail("request ID must be one expose() returned");
      stream().cancelExposure(uint64_t(id));
      return env.Undefined();
    }
    JS_EXCEPT(env.Undefined())
  }

  FN(halt) {
    auto env = info.Env();
    try {
      stream().halt(info[0].IsUndefined() ? LEFT | RIGHT : eyesOf(info[0]));
      return env.Undefined();
    }
    JS_EXCEPT(env.Undefined())
  }

  FN(hold) {
    auto env = info.Env();
    try {
      stream().hold(eyesOf(info[0]));
      return env.Undefined();
    }
    JS_EXCEPT(env.Undefined())
  }

  FN(setLaps) {
    auto env = info.Env();
    try {
      stream().setRepeatLaps(repeats(info[0], {}));
    }
    JS_EXCEPT(env.Undefined())
    return env.Undefined();
  }

  FN(setReadout) {
    auto env = info.Env();
    try {
      const auto o = object(info[0], "readout");
      PerCamera us{};
      const char *names[CAMERAS] = {"C", "L", "R"};
      for (unsigned c = 0; c < CAMERAS; c++)
        us[c] = micros(o, names[c], 0);
      stream().setReadout(us);
      return env.Undefined();
    }
    JS_EXCEPT(env.Undefined())
  }

  // An unlink function that releases `link`; idempotent.
  static Napi::Value unlinker(Napi::Env env, Motion::Stream::LinkPtr link) {
    return Function::New(env, [link](const CallbackInfo &info) -> Napi::Value {
      link->release();
      return info.Env().Undefined();
    });
  }

  FN(linkTrack) {
    auto env = info.Env();
    try {
      const double id = number(info[0], "track ID");
      if (id < 0 || id > UINT32_MAX || id != std::floor(id))
        fail("track ID must be an integer");
      return unlinker(env, stream().linkTrack(uint32_t(id), *outPortOf(info[1], "motion_out")));
    }
    JS_EXCEPT(env.Undefined())
  }

  FN(linkSetpoint) {
    auto env = info.Env();
    try {
      const uint8_t eyes = eyesOf(info[0]);
      return unlinker(env, stream().linkSetpoint(eyes, *outPortOf(info[1], "setpoint_out")));
    }
    JS_EXCEPT(env.Undefined())
  }

  FN(linkExposures) {
    auto env = info.Env();
    try {
      const uint8_t camera = cameraOf(info[0]);
      return unlinker(env, stream().linkExposures(camera, *inPortOf(info[1], "exposures")));
    }
    JS_EXCEPT(env.Undefined())
  }

  FN(linkPose) {
    auto env = info.Env();
    try {
      const uint8_t eye = eyesOf(info[0]);
      if (eye != LEFT && eye != RIGHT)
        fail("pose links one eye, L or R");
      return unlinker(env, stream().linkPose(eye, *inPortOf(info[1], "pose")));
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

  FN(linkRecords) {
    auto env = info.Env();
    try {
      return unlinker(env, stream().linkRecords(*inPortOf(info[0], "exposures")));
    }
    JS_EXCEPT(env.Undefined())
  }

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
      const Object o = info.Length() > 1 && info[1].IsObject() ? info[1].As<Object>() : Object::New(env);
      stream().stall(uint32_t(number(info[0], "ms")), uint32_t(numberOr(o, "everyMs", 0)),
                     uint32_t(numberOr(o, "times", 1)));
      return env.Undefined();
    }
    JS_EXCEPT(env.Undefined())
  }
};

// ---- synthetic sources (tests) ---------------------------------------------

// A brick emitting `make(nowNs)` at a fixed rate on its own thread.
template <class P> class SyntheticSource : public ::Stream<P> {
public:
  using Ptr = std::shared_ptr<SyntheticSource>;
  SyntheticSource(std::string node, double rateHz, std::function<P(int64_t)> make)
      : node(std::move(node)), periodNs_(int64_t(1e9 / rateHz)), make_(std::move(make)) {}
  ~SyntheticSource() { this->shutdown(); }

  // Stops the thread and ejects every link, as a brick closing does.
  void end() { this->shutdown(); }
  uint64_t emitted() const { return emitted_; }

  const std::string node;

protected:
  void start() override { nextNs_ = Arv::steadyNowNs(); }
  void stop() override {}
  P iterate() override {
    nextNs_ += periodNs_;
    if (const int64_t wait = nextNs_ - Arv::steadyNowNs(); wait > 0)
      std::this_thread::sleep_for(std::chrono::nanoseconds(wait));
    emitted_++;
    return make_(Arv::steadyNowNs());
  }

private:
  const int64_t periodNs_;
  const std::function<P(int64_t)> make_;
  int64_t nextNs_ = 0;
  std::atomic<uint64_t> emitted_{0};
};

using TrackSynth = SyntheticSource<TrackSample::Ptr>;

// Setpoints that count the ones the stream refused, by fault.
class SetpointSynth : public SyntheticSource<Setpoint::Ptr> {
public:
  using SyntheticSource::SyntheticSource;
  struct Refused {
    std::mutex mtx;
    std::map<std::string, uint32_t> counts;
  };
  std::shared_ptr<Refused> refused;
};

template <class Self, class P> class SyntheticObject
    : public CoreObject<Self, typename SyntheticSource<P>::Ptr> {
public:
  using CoreObject<Self, typename SyntheticSource<P>::Ptr>::CoreObject;

protected:
  Napi::Value emittedValue(Napi::Env env) { return Number::New(env, double(this->core()->emitted())); }
  Napi::Value endSource(Napi::Env env) {
    this->core()->end();
    return env.Undefined();
  }

  Napi::Value port(Napi::Env env, const char *name, const char *tag) {
    if (port_.IsEmpty()) {
      auto source = this->core();
      port_ = Napi::Persistent(
          PortPipe::createOutPortJs(env, PortPipe::makeOutPort<P>(source->node, name, tag, source,
                                                                  source.get()))
              .template As<Object>());
    }
    return port_.Value();
  }

private:
  Napi::ObjectReference port_;
};

class MotionTrackSourceObject : public SyntheticObject<MotionTrackSourceObject, TrackSample::Ptr> {
public:
  static inline const std::string name = "MotionTrackSource";
  static std::string describe(const MotionTrackSourceObject *) { return name; }
  static Function Init(Napi::Env env) {
    return DefineClass(env, name.c_str(),
                       {CORE_OBJECT_REGISTER(MotionTrackSourceObject, env),
                        INSTANCE_METHOD(MotionTrackSourceObject, emitted),
                        INSTANCE_METHOD(MotionTrackSourceObject, end),
                        INSTANCE_GETTER(MotionTrackSourceObject, motion_out)});
  }
  CORE_OBJECT_DECL(MotionTrackSourceObject)
  MotionTrackSourceObject(const CallbackInfo &info) : SyntheticObject(info) {}
  FN(emitted) { return emittedValue(info.Env()); }
  FN(end) { return endSource(info.Env()); }
  GET(motion_out) { return port(info.Env(), "motion", TRACK_TAG); }
};

CORE_OBJECT(MotionTrackSourceObject)

class MotionSetpointSourceObject
    : public SyntheticObject<MotionSetpointSourceObject, Setpoint::Ptr> {
public:
  static inline const std::string name = "MotionSetpointSource";
  static std::string describe(const MotionSetpointSourceObject *) { return name; }
  static Function Init(Napi::Env env) {
    return DefineClass(env, name.c_str(),
                       {CORE_OBJECT_REGISTER(MotionSetpointSourceObject, env),
                        INSTANCE_METHOD(MotionSetpointSourceObject, emitted),
                        INSTANCE_METHOD(MotionSetpointSourceObject, end),
                        INSTANCE_METHOD(MotionSetpointSourceObject, refused),
                        INSTANCE_GETTER(MotionSetpointSourceObject, setpoint_out)});
  }
  CORE_OBJECT_DECL(MotionSetpointSourceObject)
  MotionSetpointSourceObject(const CallbackInfo &info) : SyntheticObject(info) {}
  FN(emitted) { return emittedValue(info.Env()); }
  FN(end) { return endSource(info.Env()); }
  FN(refused) {
    auto o = Object::New(info.Env());
    const auto refused = std::static_pointer_cast<SetpointSynth>(this->core())->refused;
    std::scoped_lock lk(refused->mtx);
    for (const auto &[fault, count] : refused->counts)
      o.Set(fault, Number::New(info.Env(), count));
    return o;
  }
  GET(setpoint_out) { return port(info.Env(), "setpoint", SETPOINT_TAG); }
};

CORE_OBJECT(MotionSetpointSourceObject)

namespace {

double rateOf(const Object &o) {
  const double hz = number(o.Get("rateHz"), "rateHz");
  if (!(hz > 0 && hz <= 10'000))
    fail("rateHz must be in (0, 10000]");
  return hz;
}

// Stamps the first `aheadFirst` samples `aheadMs` ahead of the time given.
std::function<int64_t(int64_t)> stamperOf(const Object &o) {
  const auto aheadNs = int64_t(numberOr(o, "aheadMs", 0) * 1e6);
  return [aheadNs, left = int64_t(numberOr(o, "aheadFirst", 0))](int64_t now) mutable {
    return left-- > 0 ? now + aheadNs : now;
  };
}

std::string nodeOf(const Object &o, const char *fallback) {
  const auto v = o.Get("name");
  return v.IsString() ? v.As<String>().Utf8Value() : fallback;
}

// A test brick's value, passed on as given, NaN too.
Vec2 rawVec2(const Napi::Value &v, const char *what) {
  const auto o = object(v, what);
  return {o.Get("x").ToNumber().DoubleValue(), o.Get("y").ToNumber().DoubleValue()};
}

} // namespace

// A track moving at `velocity` rad/s from `direction`, sampled at `rateHz`.
static FN(__testTrackSource) {
  auto env = info.Env();
  try {
    const auto o = object(info[0], "options");
    const Vec2 from = rawVec2(o.Get("direction"), "direction");
    const Vec2 velocity = o.Has("velocity") ? vec2(o.Get("velocity"), "velocity") : Vec2{};
    const double distance = numberOr(o, "distanceMm", PARALLEL);
    const uint32_t maxAge = micros(o, "maxAgeUs", 1'000'000);
    const int64_t t0 = Arv::steadyNowNs();
    auto source = std::make_shared<TrackSynth>(
        nodeOf(o, "test-track"), rateOf(o), [=, stamp = stamperOf(o)](int64_t now) mutable {
          auto t = TrackSample::create();
          t->direction = from + velocity * (double(now - t0) / 1e9);
          t->velocity = velocity;
          t->distanceMm = distance;
          t->atNs = stamp(now);
          t->maxAgeUs = maxAge;
          return t;
        });
    return MotionTrackSourceObject::Create(env, source);
  }
  JS_EXCEPT(env.Undefined())
}

// Volts or own angles (a value or an [L, R] pair) moving at `velocity`
// units per second, or a wide-frame `direction`, sampled at `rateHz`.
static FN(__testSetpointSource) {
  auto env = info.Env();
  try {
    const auto o = object(info[0], "options");
    Setpoint shape;
    const char *key = o.Has("volts") ? "volts" : o.Has("angles") ? "angles" : "direction";
    shape.kind = o.Has("volts")    ? Setpoint::Kind::Volts
                 : o.Has("angles") ? Setpoint::Kind::Angles
                                   : Setpoint::Kind::Direction;
    const auto v = o.Get(key);
    for (uint32_t e = 0; e < 2; e++)
      shape.value[e] = rawVec2(isPair(v) ? v.As<Array>().Get(e) : v, key);
    shape.distanceMm = numberOr(o, "distanceMm", PARALLEL);
    const Vec2 velocity = o.Has("velocity") ? vec2(o.Get("velocity"), "velocity") : Vec2{};
    const int64_t t0 = Arv::steadyNowNs();
    const auto refused = std::make_shared<SetpointSynth::Refused>();
    auto source = std::make_shared<SetpointSynth>(
        nodeOf(o, "test-setpoint"), rateOf(o), [=, stamp = stamperOf(o)](int64_t now) mutable {
          auto p = Setpoint::create(shape);
          p->answer = [refused](Fault f, int) {
            if (f == Fault::None)
              return;
            std::scoped_lock lk(refused->mtx);
            refused->counts[faultName(f)]++;
          };
          for (auto &value : p->value)
            value = value + velocity * (double(now - t0) / 1e9);
          p->atNs = stamp(now);
          return p;
        });
    source->refused = refused;
    return MotionSetpointSourceObject::Create(env, source);
  }
  JS_EXCEPT(env.Undefined())
}

// The native steering chain of one eye model at `volts`; null without an a2h.
static FN(__steeringHomography) {
  auto env = info.Env();
  try {
    const auto map = steeringOf(info[0], eyeModelOf(info[0]));
    if (!map)
      return env.Null();
    const auto h = map->homography(vec2(info[1], "volts"));
    auto out = Array::New(env, h.size());
    for (uint32_t i = 0; i < h.size(); i++)
      out.Set(i, Number::New(env, h[i]));
    return out;
  }
  JS_EXCEPT(env.Undefined())
}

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
  MotionTrackSourceObject::Export(env, exports);
  MotionSetpointSourceObject::Export(env, exports);
  exports.Set("__testTrackSource", Function::New<__testTrackSource>(env, "__testTrackSource"));
  exports.Set("__testSetpointSource",
              Function::New<__testSetpointSource>(env, "__testSetpointSource"));
  exports.Set("__steeringHomography",
              Function::New<__steeringHomography>(env, "__steeringHomography"));
}
